import type { Answer, PageRef, Passage, Verification } from "rag-max-client"
import { paths } from "../config"
import { pagePassages } from "../indexing/lookup"
import { firstSearch, followUpSearch, type SearchScope } from "../retrieval/search"
import type { Tracer } from "../tracer"
import { answer, sourceLabels, type Checked, type Labels, type PageImage } from "./answer"
import { keyPages } from "./key-pages"
import { describePlan, PLAN_ROUNDS, planNext, type PageRef as Page } from "./planner"
import { verify } from "./verify"

export type AskInput = {
  question: string
  /** The ready sources the answer may use, oldest first. Their order gives the labels D1, D2, … of the prompts. */
  sources: { id: string; name: string }[]
  answerModel: string
  /** Benchmark option: after everything else, ask once more for the best-supported answer in place of "not found". */
  bestEffort: boolean
  tracer: Tracer
  /** Gets the answer text while it is written. Each call replaces the text of the call before. */
  onDraft: (text: string) => void
  /** Gets the answer once its quotes are checked, before the verify step. Called at most once, for a found answer. */
  onChecked: (answer: Answer) => void
  /** Asked before each step after the first answer. True: start no further step (the run has reached its cost limit). */
  stop: () => Promise<boolean>
}

export type AskOutput = { answer: Answer; context: Passage[]; partialReason: string | null }

type Attempt = Checked & { needs: string[]; context: Passage[] }
type Ask = (name: string, context: Passage[], images?: PageImage[], force?: boolean) => Promise<Checked & { needs: string[] }>

/** One question through the measured pipeline: search, answer, the planner loop while the answer lacks something,
 * then key pages and the verify step. */
export async function answerQuestion(input: AskInput): Promise<AskOutput> {
  const { question, tracer } = input
  const labels = sourceLabels(input.sources)
  const scope: SearchScope = { tracer, question, sourceIds: input.sources.map((s) => s.id), sourceNames: new Map(input.sources.map((s) => [s.id, s.name])) }
  const { passages } = await firstSearch(scope)

  // The answer shows while it is written, as a draft that each longer draft replaces. The checked answer follows.
  let drafted = 0
  const onDraft = (text: string) => {
    if (text.length < drafted + 24 && drafted) return
    drafted = text.length
    input.onDraft(text)
  }
  const ask: Ask = (name, context, images = [], force = false) =>
    tracer.step(name, async (step) => {
      drafted = 0
      const result = await answer(step, input.answerModel, question, context, labels, onDraft, images, force)
      step.summary = (images.length ? `Read ${images.length} page images. ` : "") + (result.abstain ? `Abstained${result.errors.length ? `: ${result.errors[0]}` : ""}` : `${result.claims.length} claims, citations checked`)
      return result
    })

  let partialReason: string | null = null
  const stopped = async (before: string) => {
    if (partialReason || !(await input.stop())) return Boolean(partialReason)
    partialReason = `The cost limit was reached before: ${before}`
    return true
  }

  const first = await ask("Answer", passages)
  let { needs, context, ...result } = await answerLoop(scope, labels, ask, { ...first, context: passages }, stopped)

  if (input.bestEffort && result.abstain && !(await stopped("best-effort answer"))) {
    const forced = await ask("Best-effort answer", context, await pageImages(context), true).catch(() => null)
    if (forced && !forced.abstain) ({ needs, ...result } = forced)
  }

  let picked: PageRef[] | null = null
  if (!result.abstain && !(await stopped("key pages"))) {
    picked = await tracer.step("Key pages", async (step) => {
      const pages = await keyPages(step, question, result, context, labels)
      step.summary = `${pages.length} key pages: ${pages.map((p) => `${labels.get(p.sourceId)?.label} p${p.page}`).join(", ")}`
      return pages
    })
  }

  let verification: Verification | null = null
  if (!result.abstain && !(await stopped("verify"))) {
    // The verify step is the slowest step after the answer and seldom changes it: the caller can show this answer now.
    input.onChecked({ found: true, text: result.answer, claims: result.claims, missing: needs, keyPages: picked, verification: null, errors: result.errors })
    const cited = picked ?? citedPages(result)
    const verdict = await tracer.step("Verify", async (step) => {
      const verdict = await verify(step, question, result.answer, cited)
      step.summary = verdict.verdict === "different" ? `The page images show another answer (${verdict.where.slice(0, 160)})` : `Verdict: ${verdict.verdict}`
      return verdict
    })
    verification = { verdict: verdict.verdict, model: verdict.model, where: verdict.where, revisedFrom: null }
    if (verdict.verdict === "different") {
      // The second reader's answer replaces the first, as in the measured run. Its claims are rebuilt, so the answer
      // never stands under quotes that belong to the answer it replaced.
      verification.revisedFrom = result.answer
      result = {
        ...result,
        answer: verdict.answer,
        claims: [{ text: verdict.answer, citations: verdict.shown.map((page) => ({ ...page, quote: "", valid: true, evidence: "image" as const })) }],
      }
    }
  }

  return {
    answer: { found: !result.abstain, text: result.answer, claims: result.claims, missing: needs, keyPages: picked, verification, errors: result.errors },
    context,
    partialReason,
  }
}

/** The planner loop. While the answer abstains or names a missing part: plan, fetch, answer again. A round that plans
 * nothing, or fetches nothing new, ends it. Page images stay for the later rounds, newest first, up to 8. */
async function answerLoop(scope: SearchScope, labels: Labels, ask: Ask, first: Attempt, stopped: (before: string) => Promise<boolean>): Promise<Attempt> {
  const { tracer, question, sourceNames } = scope
  let attempt = first
  let looked: Page[] = []
  const tried: string[] = []
  for (let round = 1; round <= PLAN_ROUNDS && (attempt.abstain || attempt.needs.length); round++) {
    if (await stopped(`plan round ${round}`)) break
    const plan = await tracer.step(`Plan round ${round}`, async (step) => {
      const next = await planNext(step, question, attempt.answer, attempt.needs, tried, attempt.context, labels)
      step.summary = describePlan(next, labels).join(" | ") || "Nothing more to fetch"
      return next
    })
    const lines = describePlan(plan, labels)
    if (!lines.length) break
    tried.push(...lines)
    const seen = () => new Set(attempt.context.map((p) => p.id))
    let context = attempt.context
    const add = (passages: Passage[]) => (context = [...context, ...passages.filter((p) => !context.some((have) => have.id === p.id))])
    // Searches in the whole knowledge base run as one follow-up search; in round 1 it also takes the gaps the answer
    // named, and the question is rewritten there.
    const wide = plan.searches.filter((s) => !s.sourceId).map((s) => s.query)
    const named = round === 1 ? attempt.needs : []
    if (wide.length || named.length || round === 1) add(await followUpSearch(scope, [...named, ...wide], context, round, round === 1))
    for (const sourceId of new Set(plan.searches.flatMap((s) => (s.sourceId ? [s.sourceId] : [])))) {
      const queries = plan.searches.filter((s) => s.sourceId === sourceId).map((s) => s.query)
      add(await followUpSearch(scope, queries, context, round, false, { sourceIds: [sourceId], label: labels.get(sourceId)?.label ?? "" }))
    }
    if (plan.read.length) {
      add(
        await tracer.step(`Read pages ${round}`, async (step) => {
          // Kept as measured: a passage read here carries the bare passage id, and a packed one carries "c" before
          // it. So a page read here comes in whole, also when some of its passages are already packed.
          const have = seen()
          const rows = (await pagePassages(scope.sourceIds, plan.read)).filter((row) => !have.has(row.id))
          step.summary = `${rows.length} new passages from ${plan.read.length} pages`
          return rows.map((row) => ({ id: row.id, sourceId: row.source_id, sourceName: sourceNames.get(row.source_id) ?? "", page: row.page, text: row.text }))
        }),
      )
    }
    const fresh = plan.look.filter((p) => !looked.some((have) => have.sourceId === p.sourceId && have.page === p.page))
    if (context.length === attempt.context.length && !fresh.length) break
    looked = [...fresh, ...looked].slice(0, PAGE_LOOK_PAGES)
    const images = await pageImages(looked)
    // A provider can refuse an image (too many pixels, for one); the round then answers from the text.
    const next = await ask(`Answer after round ${round}`, context, images).catch(() => ask(`Answer after round ${round}`, context))
    attempt = { ...next, context }
  }
  return attempt
}

const PAGE_LOOK_PAGES = 8
const MAX_PAGE_IMAGE_BYTES = 2_000_000

/** Images of the first pages in the list, which are the best ranked. Pages without a stored image are skipped. */
async function pageImages(context: { sourceId: string; page: number }[]): Promise<PageImage[]> {
  const pages = [...new Map(context.map((p) => [`${p.sourceId}|${p.page}`, p])).values()].slice(0, PAGE_LOOK_PAGES)
  const images: PageImage[] = []
  for (const { sourceId, page } of pages) {
    const file = Bun.file(paths.image(sourceId, page))
    // An oversized page render (a huge plan or poster) is refused by the model provider; such a page is left out.
    if ((await file.exists()) && file.size <= MAX_PAGE_IMAGE_BYTES) images.push({ sourceId, page, base64: Buffer.from(await file.arrayBuffer()).toString("base64") })
  }
  return images
}

/** The pages of the valid citations, each once, in the order the claims cite them. */
function citedPages(result: Checked): PageRef[] {
  return [...new Map(result.claims.flatMap((claim) => claim.citations.filter((c) => c.valid)).map((c) => [`${c.sourceId}|${c.page}`, { sourceId: c.sourceId, sourceName: c.sourceName, page: c.page }])).values()]
}
