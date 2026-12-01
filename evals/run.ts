// Asks a file of questions through the interface, in-process, and saves each answer with what a scorer needs.
// It calls the same `ask` that the HTTP server gives its callers, with the measured profile.
//
// Usage: bun --env-file=evals/.env.<name> evals/run.ts <knowledge base> <questions.jsonl> <out.json>
// A question is a JSON line: { id, question, category?, answerable?, answer? }.
// Switches (environment):
//   FORCE=1        the benchmark option `bestEffort`: never "not found". MADQA gives nothing for "not found".
//   LIMIT=<n>      only the first n questions.   ONLY=<regex>   only ids that match.
//   CONCURRENCY=6  questions in progress at one time (also set RAG_RUN_CONCURRENCY to at least this).
//   RESUME=<file>  the partial file of a run that stopped: its answers are kept, and only the rest are asked.
// Each finished question is appended to <out>.partial.jsonl, so a run that stops keeps its answers.
//
// The saved fields have the names of the playground's eval files, so its scorers read them unchanged
// (madqa-scripts/score.py): id, answer, abstain, cited, allCited, retrieved, followUps, error.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { AnswerResult, Passage, RunEvent, TraceStep } from "rag-max-client"
import { createRag, manifest, PROFILE, start, worker } from "rag-max-core"

const [knowledgeBase, questionsFile, outFile] = process.argv.slice(2)
if (!knowledgeBase || !questionsFile || !outFile) {
  console.error("Usage: bun --env-file=evals/.env.<name> evals/run.ts <knowledge base> <questions.jsonl> <out.json>")
  process.exit(1)
}
const bestEffort = process.env.FORCE === "1"
const concurrency = Number(process.env.CONCURRENCY ?? 6)

type Case = { id: string; question: string; category?: string; answerable?: boolean; answer?: string }
const cases: Case[] = readFileSync(questionsFile, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .filter((item) => !process.env.ONLY || new RegExp(process.env.ONLY).test(item.id))
  .slice(0, Number(process.env.LIMIT ?? Infinity))

await start()
worker.stop()
const kb = createRag().knowledgeBase(knowledgeBase)
const ready = (await kb.sources.list()).filter((source) => source.status === "ready").length
console.log(`${cases.length} questions over ${ready} ready sources in "${knowledgeBase}", profile ${PROFILE.id} (${manifest.hash})${bestEffort ? ", best effort" : ""}`)
if (!ready) throw new Error(`Knowledge base "${knowledgeBase}" has no ready source.`)

// The key of each ask holds the run's stamp, so a new eval run asks again and a resumed one finds its own runs.
const partial = process.env.RESUME ?? `${outFile}.partial.jsonl`
const kept = new Map<string, any>()
if (existsSync(partial)) {
  for (const line of readFileSync(partial, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line)
    if (!row.error) kept.set(row.id, row)
  }
  if (kept.size) console.log(`Resuming: ${kept.size} of ${cases.length} already answered`)
}
const stamp = new Date().toISOString().replace(/[:.]/g, "-")

const unique = (rows: { doc: string; page: number }[]) => [...new Map(rows.map((row) => [`${row.doc}|${row.page}`, row])).values()]

async function ask(item: Case) {
  const started = performance.now()
  const run = await kb.ask(item.question, { key: `eval-${stamp}/${item.id}`, trace: "full", bestEffort })
  let firstDraftMs: number | null = null
  let checkedMs: number | null = null
  const steps = new Map<string, TraceStep>()
  let result: AnswerResult | undefined
  for await (const event of run.events() as AsyncIterable<RunEvent>) {
    if (event.type === "draft") firstDraftMs ??= Math.round(performance.now() - started)
    else if (event.type === "checked") checkedMs ??= Math.round(performance.now() - started)
    else if (event.type === "step") steps.set(event.step.id, event.step)
    else if (event.type === "final") result = event.result
    else if (event.type === "failed") throw new Error(`${event.error.code}: ${event.error.message}`)
  }
  if (!result) throw new Error("The run ended without a result.")
  const { answer } = result
  const done = [...steps.values()].filter((step) => step.status === "done")
  const contexts = done.map((step) => step.detail as { type?: string; passages?: Passage[]; tokens?: number } | undefined).filter((detail) => detail?.type === "context")
  const passages = contexts.flatMap((context) => context!.passages ?? [])
  const followUps = done.filter((step) => step.name.startsWith("Follow-up search") || step.name.startsWith("Plan round")).length
  const valid = unique(answer.claims.flatMap((claim) => claim.citations.filter((citation) => citation.valid).map((citation) => ({ doc: citation.sourceName, page: citation.page }))))
  return {
    id: item.id,
    category: item.category,
    answerable: item.answerable,
    // The playground's own judge gave this field. The benchmark's scorer keeps it beside its own verdict.
    verdict: "unjudged",
    abstain: !answer.found,
    answer: answer.text,
    // Where the answer points: its key pages when the run picked them, else every validly cited page.
    cited: answer.keyPages ? unique(answer.keyPages.map((page) => ({ doc: page.sourceName, page: page.page }))) : valid,
    allCited: valid,
    retrieved: unique(passages.map((passage) => ({ doc: passage.sourceName, page: passage.page }))),
    followUp: followUps > 0,
    followUps,
    contextTokens: contexts.reduce((sum, context) => sum + (context!.tokens ?? 0), 0),
    verify: answer.verification && { model: answer.verification.model, verdict: answer.verification.verdict, where: answer.verification.where },
    ...(answer.verification?.revisedFrom && { answerBefore: answer.verification.revisedFrom }),
    ms: result.ms,
    firstDraftMs,
    checkedMs,
    steps: done.map((step) => ({ name: step.name, ms: Math.round(step.ms ?? 0), promptTokens: step.promptTokens, completionTokens: step.completionTokens, summary: step.summary.slice(0, 400) })),
    usd: result.usage.usd,
    calls: result.usage.calls,
    execution: result.execution,
    departures: result.profile.departures,
    ...(answer.errors.length && { errors: answer.errors }),
  }
}

let next = 0
let finished = 0
const results: any[] = new Array(cases.length)
await Promise.all(
  Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    while (next < cases.length) {
      const index = next++
      const item = cases[index]
      let row = kept.get(item.id)
      if (!row) {
        row = await ask(item).catch((error) => ({ id: item.id, category: item.category, answerable: item.answerable, error: String(error instanceof Error ? error.message : error) }))
        appendFileSync(partial, JSON.stringify(row) + "\n")
      }
      results[index] = row
      console.log(`${++finished}/${cases.length} ${item.id} ${row.error ? `ERROR ${row.error}` : row.abstain ? "not found" : "answered"}${row.followUps ? ` (${row.followUps} rounds)` : ""}`)
    }
  }),
)

const ok = results.filter((row) => !row.error)
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0
const summary = {
  questions: results.length,
  errors: results.length - ok.length,
  notFound: ok.filter((row) => row.abstain).length,
  corrected: ok.filter((row) => row.verify?.verdict === "different").length,
  medianSeconds: median(ok.map((row) => row.ms)) / 1000,
  medianSecondsToCheckedAnswer: median(ok.filter((row) => row.checkedMs).map((row) => row.checkedMs)) / 1000,
  medianSecondsToFirstWords: median(ok.filter((row) => row.firstDraftMs).map((row) => row.firstDraftMs)) / 1000,
  usd: Number(ok.reduce((sum, row) => sum + row.usd, 0).toFixed(3)),
}
console.table(summary)
writeFileSync(outFile, JSON.stringify({ profile: { id: PROFILE.id, hash: manifest.hash }, answerModel: PROFILE.answer.model, bestEffort, knowledgeBase, questions: questionsFile, summary, results }, null, 2))
rmSync(partial, { force: true })
console.log(`Saved ${outFile}`)
process.exit(0)
