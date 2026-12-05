import { AsyncLocalStorage } from "node:async_hooks"
import { RagError, type Usage } from "@ragmax/client"
import { config } from "../config"
import { sql } from "../db"
import type { CallUsage } from "./port"

/** The ledger of model calls. Every call is written before it is sent and completed when its reply arrives, so an
 * operation's usage survives a restart, and a call lost in a crash stays visible as unresolved. */

const current = new AsyncLocalStorage<string>()

/** Runs `work` as one operation ("run:<id>", "source:<id>", "search:<id>"): model calls inside it are recorded under it. */
export function withOperation<T>(op: string, work: () => Promise<T>): Promise<T> {
  return current.run(op, work)
}

/** Records one model call around `call`. Refuses to start it when the day's spend has reached the cap. */
export async function recorded<T extends { usage: CallUsage }>(kind: string, model: string, call: () => Promise<T>): Promise<T> {
  await assertUnderCap()
  const [{ id }] = await sql`insert into model_calls (op, kind, model) values (${current.getStore() ?? "none"}, ${kind}, ${model}) returning id`
  try {
    const reply = await call()
    const { promptTokens, completionTokens, usd, ms } = reply.usage
    await sql`update model_calls set status = 'done', prompt_tokens = ${Math.round(promptTokens)}, completion_tokens = ${Math.round(completionTokens)}, usd = ${usd}, ms = ${ms} where id = ${id}`
    return reply
  } catch (error) {
    await sql`update model_calls set status = 'failed' where id = ${id}`
    throw error
  }
}

async function assertUnderCap() {
  const [{ today }] = await sql`select coalesce(sum(usd), 0)::float8 as today from model_calls where at >= date_trunc('day', now())`
  if (today >= config.dailyCapUsd) {
    throw new RagError({ code: "spend_cap", message: `The daily spend cap is reached ($${today.toFixed(2)} of $${config.dailyCapUsd}). Raise RAG_DAILY_CAP_USD or wait until tomorrow (UTC).`, retryable: true })
  }
}

export const NO_USAGE: Usage = { usd: 0, promptTokens: 0, completionTokens: 0, calls: 0, byModel: [], unresolvedCalls: 0, revision: 0 }

/** The usage of each operation so far, from the ledger. An operation without calls has none. */
export async function usageOfMany(ops: string[]): Promise<Map<string, Usage>> {
  const usage = new Map<string, Usage>()
  if (!ops.length) return usage
  const rows = await sql`
    select op, model, status, count(*)::int as calls, coalesce(sum(usd), 0)::float8 as usd,
      coalesce(sum(prompt_tokens), 0)::int as prompt_tokens, coalesce(sum(completion_tokens), 0)::int as completion_tokens
    from model_calls where op in ${sql(ops)} group by op, model, status order by op, model`
  for (const row of rows) {
    const total = usage.get(row.op) ?? { ...NO_USAGE, byModel: [] }
    usage.set(row.op, total)
    if (row.status === "sent") {
      total.unresolvedCalls += row.calls
      continue
    }
    total.revision += row.calls
    total.calls += row.calls
    total.usd += row.usd
    total.promptTokens += row.prompt_tokens
    total.completionTokens += row.completion_tokens
    const model = total.byModel.find((entry) => entry.model === row.model)
    if (model) {
      model.calls += row.calls
      model.usd += row.usd
      model.promptTokens += row.prompt_tokens
      model.completionTokens += row.completion_tokens
    } else total.byModel.push({ model: row.model, calls: row.calls, usd: row.usd, promptTokens: row.prompt_tokens, completionTokens: row.completion_tokens })
  }
  return usage
}

export async function usageOf(op: string): Promise<Usage> {
  return (await usageOfMany([op])).get(op) ?? { ...NO_USAGE, byModel: [] }
}

/** The run's cost so far, for the cost limit. Cheaper than the full usage. */
export async function spentBy(op: string): Promise<number> {
  const [{ usd }] = await sql`select coalesce(sum(usd), 0)::float8 as usd from model_calls where op = ${op}`
  return usd
}
