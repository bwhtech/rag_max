import type { UserContent } from "ai"
import type { z } from "zod"

/** What one model call cost. */
export type CallUsage = { promptTokens: number; completionTokens: number; usd: number; ms: number }

export type ChatContent = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[]

export type ChatOptions = { model: string; system: string; user: ChatContent; maxTokens?: number; kind: string; json?: boolean }

export type StructuredOptions<T> = {
  model: string
  system: string
  content: UserContent
  schema: z.ZodType<T>
  /** Names the call's purpose ("answer", "agent.plan"). Recorded with its cost. */
  kind: string
  maxTokens?: number
  /** Called with the unfinished object while the model writes it. The call then streams. */
  onPartial?: (partial: unknown) => void
}

/** The port to the model provider. Two adapters: OpenRouter (zero data retention on every call) and a fake that
 * answers from the prompt without any network call, for tests and for a consumer's development. */
export interface Models {
  /** A plain chat reply. */
  chat(options: ChatOptions): Promise<{ text: string; usage: CallUsage }>
  /** A chat reply parsed as JSON. */
  json(options: ChatOptions): Promise<{ value: any; usage: CallUsage }>
  /** A reply that matches a schema, streamed when `onPartial` is given. */
  structured<T>(options: StructuredOptions<T>): Promise<{ value: T; usage: CallUsage }>
  /** Embeddings for an index build: any number of texts, in batches. */
  embed(texts: string[], kind: string): Promise<{ vectors: number[][]; usage: CallUsage }>
  /** Embeddings for search queries, where a person is waiting. */
  embedQueries(texts: string[], kind: string): Promise<{ vectors: number[][]; usage: CallUsage }>
  rerank(query: string, documents: string[], topN: number): Promise<{ order: { index: number; score: number }[]; usage: CallUsage }>
}

export function addUsage(total: CallUsage, usage: CallUsage) {
  total.promptTokens += usage.promptTokens
  total.completionTokens += usage.completionTokens
  total.usd += usage.usd
  total.ms += usage.ms
}

export function emptyUsage(): CallUsage {
  return { promptTokens: 0, completionTokens: 0, usd: 0, ms: 0 }
}
