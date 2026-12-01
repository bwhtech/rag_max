import type { Passage } from "rag-max-client"
import { candidate, denseSearch, fuse, keywordSearch, shortSourcePassages, type PassageRow } from "../indexing/lookup"
import { models, QUERY_INSTRUCTION } from "../models"
import { PROFILE } from "../profile"
import type { Tracer } from "../tracer"
import { AMENDMENT_BUDGET, amendmentsFor } from "./amendments"
import { pack } from "./pack"
import { REWRITE_MODEL, rewriteQuery } from "./rewrite"

/** What a search needs to know: the question, the ready sources it may search, and where to report its steps. */
export type SearchScope = {
  tracer: Tracer
  question: string
  sourceIds: string[]
  sourceNames: Map<string, string>
}

/** A point in time after which a search returns what it has. `missed` collects the steps that were cut. */
export type Deadline = { at: number; missed: string[] }

const { rrfK, topK, rerankTopN, budget } = PROFILE.search

/** The first search for a question: dense and keyword search, rank fusion, rerank, then the packed context.
 * The question is searched as it is; it is rewritten only later, when the first answer lacks something.
 * With a deadline, a step that does not finish in time is left out: the dense search, then the reranker. */
export async function firstSearch(scope: SearchScope, deadline?: Deadline) {
  const { tracer, question, sourceIds, sourceNames } = scope
  const rankings: PassageRow[][] = []
  const labels: string[] = []

  // The question's own embedding starts now, so it runs while the first steps are reported.
  const embedding = models.embedQueries([QUERY_INSTRUCTION + question], "query.embed")
  embedding.catch(() => {})
  tracer.skip("Rewrite query", "Only when needed")

  const dense = await tracer.step("Dense search", async (step) => {
    const part = await within(deadline, "dense search", embedding)
    if (!part) {
      step.summary = "Left out: the deadline passed"
      return null
    }
    step.add(part.usage)
    const hits = await denseSearch(sourceIds, part.vectors[0], topK)
    step.summary = `${hits.length} passages by cosine similarity (pgvector HNSW)`
    step.detail = { type: "candidates", label: "Dense", items: hits.map((h, i) => candidate(h, i + 1, h.score, sourceNames)) }
    return hits
  })
  if (dense) {
    rankings.push(dense)
    labels.push("dense")
  }

  const keyword = await tracer.step("Keyword search", async (step) => {
    const hits = await keywordSearch(sourceIds, question, topK)
    step.summary = `${hits.length} passages by Postgres full-text rank`
    step.detail = { type: "candidates", label: "Keyword", items: hits.map((h, i) => candidate(h, i + 1, h.score, sourceNames)) }
    return hits
  })
  rankings.push(keyword)
  labels.push("keyword")

  let ranking = await tracer.step("Fusion", async (step) => {
    const fused = fuse(rankings, rrfK)
    step.summary = rankings.length > 1 ? `RRF (k=${rrfK}) of ${rankings.length} rankings over ${fused.length} unique passages` : "One retriever, no fusion"
    step.detail = {
      type: "fusion",
      items: fused.slice(0, 60).map((entry, i) => ({
        ...candidate(entry.hit, i + 1, entry.score, sourceNames),
        denseRank: labels.includes("dense") ? entry.ranks[labels.indexOf("dense")] : null,
        keywordRank: labels.includes("keyword") ? entry.ranks[labels.indexOf("keyword")] : null,
      })),
    }
    return fused.map((entry) => entry.hit)
  })

  if (ranking.length) {
    ranking = await tracer.step("Rerank", async (step) => {
      const shortlist = ranking.slice(0, rerankTopN)
      const reply = await within(deadline, "rerank", models.rerank(question, shortlist.map((hit) => hit.search_text), shortlist.length))
      if (!reply) {
        step.summary = "Left out: the deadline passed"
        return ranking
      }
      step.add(reply.usage)
      const reranked = reply.order.map((row) => shortlist[row.index])
      step.summary = `Qwen3 reranker over the top ${shortlist.length}`
      step.detail = {
        type: "rerank",
        items: reply.order.map((row, i) => ({ ...candidate(shortlist[row.index], i + 1, row.score, sourceNames), before: row.index + 1 })),
      }
      return [...reranked, ...ranking.filter((hit) => !reranked.includes(hit))]
    })
  } else tracer.skip("Rerank", "Nothing to rerank")

  return tracer.step("Pack context", async (step) => {
    const packed = await pack(ranking, budget)
    // Amendments ride on top of the budget: they change what the packed clauses say.
    const amendments = await amendmentsFor(sourceIds, packed.passages)
    const extraTokens = amendments.reduce((sum, p) => sum + Math.ceil(p.text.length / 4), 0)
    const passages = [...packed.passages, ...amendments].map((p) => ({ ...p, sourceName: sourceNames.get(p.sourceId) ?? "" }))
    step.summary =
      `${packed.passages.length} passages, ${packed.tokens}/${budget} tokens${packed.expansions ? `, ${packed.expansions} parent expansions` : ""}` +
      (amendments.length ? `, plus ${amendments.length} amendment passages (up to ${AMENDMENT_BUDGET} tokens)` : "")
    step.detail = { type: "context", tokens: packed.tokens + extraTokens, budget, passages, parentExpansions: packed.expansions }
    return { passages, tokens: packed.tokens + extraTokens, budget }
  })
}

/** The result of `work`, or null when the deadline comes first. The work then still finishes on its own. */
async function within<T>(deadline: Deadline | undefined, name: string, work: Promise<T>): Promise<T | null> {
  if (!deadline) return work
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, deadline.at - Date.now()))))
  work.catch(() => {})
  const result = await Promise.race([work, late])
  clearTimeout(timer)
  if (result === null) deadline.missed.push(name)
  return result
}

/** Extra context for what the last answer said was missing: one more dense and keyword search for each need,
 * fused and reranked, packed into FOLLOW_UP_BUDGET tokens of passages the answer has not seen. Runs once a round. */
export const FOLLOW_UP_BUDGET = 3000
const SHORT_SOURCE_PAGES = 8
const SHORT_SOURCE_BUDGET = 5000

/** `narrow` limits the search to some sources (one source, for the planner loop) and names it in the trace. */
export async function followUpSearch(scope: SearchScope, missing: string[], seen: Passage[], round = 1, rewrite = false, narrow?: { sourceIds: string[]; label: string }) {
  const { tracer, question, sourceNames } = scope
  const sourceIds = narrow?.sourceIds ?? scope.sourceIds
  return tracer.step(round === 1 ? "Follow-up search" : `Follow-up search ${round}`, async (step) => {
    // This is where the question is rewritten: its queries join the named gaps.
    const rewritten = rewrite ? await rewriteQuery(question) : null
    if (rewritten?.usage) step.add(rewritten.usage)
    const needs = [...missing, ...(rewritten?.queries ?? [])]
    if (!needs.length) return []
    const { vectors, usage } = await models.embedQueries(needs.map((need) => QUERY_INSTRUCTION + need), "followup.embed")
    step.add(usage)
    const rankings = await Promise.all([
      ...vectors.map((vector) => denseSearch(sourceIds, vector, topK)),
      ...needs.map((need) => keywordSearch(sourceIds, need, topK)),
    ])
    const known = new Set(seen.map((p) => p.id))
    let ranking = fuse(rankings, rrfK).map((entry) => entry.hit).filter((hit) => !known.has(hit.id))
    if (ranking.length) {
      const shortlist = ranking.slice(0, rerankTopN)
      const { order, usage } = await models.rerank(missing.length ? `${question}\nMissing: ${missing.join("; ")}` : question, shortlist.map((hit) => hit.search_text), shortlist.length)
      step.add(usage)
      ranking = order.map((row) => shortlist[row.index])
    }
    const packed = await pack(ranking, FOLLOW_UP_BUDGET)
    const passages = packed.passages.filter((p) => !known.has(p.id)).map((p) => ({ ...p, sourceName: sourceNames.get(p.sourceId) ?? "" }))
    // The rest of the short sources already in the context, best ranked first: the missing part of a short form,
    // letter or report is usually on its other pages, which the search words may not match.
    if (round === 1 && !narrow) {
      const have = new Set([...known, ...passages.map((p) => p.id)])
      const sources = [...new Set(seen.map((p) => p.sourceId))]
      let room = SHORT_SOURCE_BUDGET
      // Kept as measured: these passages carry the bare passage id, and packed ones carry "c" before it, so a
      // passage that is already packed can be added here a second time (see answering/loop.ts).
      for (const chunk of await shortSourcePassages(sourceIds, sources, SHORT_SOURCE_PAGES)) {
        if (have.has(chunk.id) || chunk.tokens > room) continue
        room -= chunk.tokens
        passages.push({ id: chunk.id, sourceId: chunk.source_id, sourceName: sourceNames.get(chunk.source_id) ?? "", page: chunk.page, text: chunk.text })
      }
    }
    step.summary = `${passages.length} new passages${narrow ? ` in ${narrow.label}` : ""} for: ${needs.join("; ").slice(0, 160)}${rewritten ? ` (${rewritten.queries.length} of these are rewritten queries, ${REWRITE_MODEL})` : ""}`
    step.detail = { type: "context", tokens: packed.tokens, budget: FOLLOW_UP_BUDGET, passages, parentExpansions: packed.expansions }
    return passages
  })
}
