import { RagError, type AnswerResult, type AskCall, type ProfileStamp, type RagErrorData, type RunEvent, type RunEventBody, type RunSnapshot } from "@ragmax/client"
import { answerQuestion } from "../answering/loop"
import { config } from "../config"
import { sql } from "../db"
import { manifest } from "../manifest"
import { spentBy, usageOf, withOperation } from "../models/usage"
import { PROFILE } from "../profile"
import { ensureKnowledgeBase, readySources } from "../sources/sources"
import { hashJson } from "../text"
import { Tracer } from "../tracer"
import { append, close, follow } from "./journal"

/** Durable answer runs. A run is accepted once for each key, runs in this process whether or not a caller listens,
 * writes its events to the journal, and keeps its result. A run is never repeated on its own: a second paid answer
 * needs a new key from the caller. */

const stream = (runId: string) => `run:${runId}`
const operation = (runId: string) => `run:${runId}`
const ENDS = ["final", "failed"]

type Input = {
  question: string
  /** The ready sources at acceptance, oldest first. The run uses exactly these. */
  sources: { id: string; name: string }[]
  answerModel: string
  maxUsd: number | null
  bestEffort: boolean
  trace: "summary" | "full"
  departures: string[]
}

let active = 0
const waiting: (() => void)[] = []

/** Accepts an ask: a new run, or the run that the same key started before. */
export async function accept(knowledgeBase: string, question: string, call: AskCall): Promise<RunSnapshot> {
  const key = String(call?.key ?? "").trim()
  if (!key || key.length > 300) throw invalid("An ask needs a key of 1 to 300 characters.")
  if (!question?.trim()) throw invalid("The question is empty.")
  if (call.maxUsd !== undefined && !(call.maxUsd > 0)) throw invalid("maxUsd must be more than 0.")
  const answerModel = call.answerModel ?? PROFILE.answer.model
  if (answerModel !== PROFILE.answer.model && !config.answerModels.includes(answerModel)) {
    throw invalid(`The answer model ${answerModel} is not on this server's list (RAG_ANSWER_MODELS).`)
  }
  // What the caller asked for. The same key must come with the same request.
  const inputHash = hashJson({ question, sources: call.sources ?? null, answerModel, maxUsd: call.maxUsd ?? null, bestEffort: Boolean(call.bestEffort), trace: call.trace ?? "summary" })
  const existing = await byKey(knowledgeBase, key)
  if (existing) return same(existing, inputHash)

  await ensureKnowledgeBase(knowledgeBase)
  const input: Input = {
    question,
    sources: await readySources(knowledgeBase, call.sources),
    answerModel,
    maxUsd: call.maxUsd ?? null,
    bestEffort: Boolean(call.bestEffort),
    trace: call.trace ?? "summary",
    departures: [...(answerModel !== PROFILE.answer.model ? [`answerModel=${answerModel}`] : []), ...(call.bestEffort ? ["bestEffort"] : [])],
  }
  const [created] = await sql`
    insert into runs (knowledge_base, key, input_hash, question, input) values (${knowledgeBase}, ${key}, ${inputHash}, ${question}, ${input as any}::jsonb)
    on conflict (knowledge_base, key) do nothing returning *`
  // Two calls with one key at the same moment: the other one made the run.
  if (!created) return same((await byKey(knowledgeBase, key))!, inputHash)
  schedule(created.id, input)
  return snapshot(created)
}

async function byKey(knowledgeBase: string, key: string) {
  const [row] = await sql`select * from runs where knowledge_base = ${knowledgeBase} and key = ${key}`
  return row
}

async function same(row: any, inputHash: string) {
  if (row.input_hash !== inputHash) {
    throw new RagError({ code: "conflict", message: `The key ${row.key} was used before with another question or other options.`, retryable: false })
  }
  return snapshot(row)
}

export async function getRun(runId: string, knowledgeBases?: string[] | null): Promise<RunSnapshot> {
  const [row] = /^[0-9a-f-]{36}$/i.test(runId) ? await sql`select * from runs where id = ${runId}` : []
  if (!row || (knowledgeBases && !knowledgeBases.includes(row.knowledge_base))) throw new RagError({ code: "not_found", message: `No run ${runId}.`, retryable: false })
  return snapshot(row)
}

export function runEvents(runId: string, after = 0) {
  return follow<RunEventBody>(stream(runId), after, ENDS) as AsyncGenerator<RunEvent>
}

async function snapshot(row: any): Promise<RunSnapshot> {
  const [{ seq }] = await sql`select coalesce(max(seq), 0)::int as seq from events where stream = ${stream(row.id)}`
  return {
    id: row.id,
    knowledgeBase: row.knowledge_base,
    key: row.key,
    question: row.question,
    status: row.status,
    lastSeq: seq,
    usage: row.result?.usage ?? (await usageOf(operation(row.id))),
    result: row.result ?? null,
    error: row.error ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
  }
}

/** At start: a run that was accepted and not started runs now. A run that was in progress when the last process
 * stopped is failed as interrupted: its model calls cannot be taken back, and it is not repeated. */
export async function recover() {
  const interrupted = await sql`
    update runs set status = 'failed', finished_at = now(),
      error = ${{ code: "interrupted", message: "The server stopped while this run was in progress. Ask again with a new key.", retryable: true } as any}::jsonb
    where status = 'running' returning id::text, error`
  for (const run of interrupted) {
    append(stream(run.id), { type: "failed", error: run.error })
    await close(stream(run.id))
  }
  for (const run of await sql`select id::text, input from runs where status = 'queued' order by created_at`) schedule(run.id, run.input)
}

function schedule(runId: string, input: Input) {
  const start = () => {
    active++
    withOperation(operation(runId), () => execute(runId, input))
      .catch((error) => console.error(`run ${runId}:`, error))
      .finally(() => {
        active--
        waiting.shift()?.()
      })
  }
  if (active < config.runConcurrency) start()
  else waiting.push(start)
}

async function execute(runId: string, input: Input) {
  const emit = (event: RunEventBody) => append(stream(runId), event)
  const started = performance.now()
  await sql`update runs set status = 'running' where id = ${runId}`
  const profile: ProfileStamp = { id: PROFILE.id, hash: manifest.hash, departures: input.departures }
  try {
    const tracer = new Tracer((step) => emit({ type: "step", step }), input.trace === "full")
    const output = input.sources.length
      ? await answerQuestion({
          question: input.question,
          sources: input.sources,
          answerModel: input.answerModel,
          bestEffort: input.bestEffort,
          tracer,
          onDraft: (text) => emit({ type: "draft", text }),
          onChecked: (answer) => emit({ type: "checked", answer }),
          stop: async () => input.maxUsd !== null && (await spentBy(operation(runId))) >= input.maxUsd,
        })
      : { answer: { found: false, text: "This knowledge base has no source that is ready.", claims: [], missing: [], keyPages: null, verification: null, errors: [] }, partialReason: null }
    const result: AnswerResult = {
      answer: output.answer,
      profile,
      execution: output.partialReason ? "partial" : "complete",
      partialReason: output.partialReason,
      usage: await usageOf(operation(runId)),
      ms: Math.round(performance.now() - started),
    }
    await sql`update runs set status = 'done', result = ${result as any}::jsonb, finished_at = now() where id = ${runId}`
    emit({ type: "final", result })
  } catch (error) {
    const data: RagErrorData = error instanceof RagError ? error.toJSON() : { code: "model_error", message: String(error instanceof Error ? error.message : error).slice(0, 500), retryable: true }
    await sql`update runs set status = 'failed', error = ${data as any}::jsonb, finished_at = now() where id = ${runId}`
    emit({ type: "failed", error: data })
  } finally {
    await close(stream(runId))
  }
}

function invalid(message: string) {
  return new RagError({ code: "invalid", message, retryable: false })
}
