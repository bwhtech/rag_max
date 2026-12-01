import { config } from "../config"
import { fakeModels } from "./fake"
import { EMBED_MODEL, OpenRouterClient, RERANK_MODEL } from "./openrouter"
import type { Models } from "./port"
import { structured } from "./structured"
import { recorded } from "./usage"

export { EMBED_MODEL, RERANK_MODEL, QUERY_INSTRUCTION } from "./openrouter"
export { addUsage, emptyUsage, type CallUsage, type ChatContent, type Models } from "./port"
export { fakeModels } from "./fake"

const http = new OpenRouterClient()

/** The OpenRouter adapter of the Models port. Every call routes only to zero-data-retention endpoints. */
export const openRouterModels: Models = {
  chat: (options) => http.chat(options),
  json: (options) => http.json(options),
  structured,
  embed: (texts, kind) => http.embed(texts, kind),
  embedQueries: (texts, kind) => http.embedQueries(texts, kind),
  rerank: (query, documents, topN) => http.rerank(query, documents, topN),
}

let adapter: Models = config.models === "fake" ? fakeModels : openRouterModels

/** Replaces the adapter. For tests. */
export function useModels(next: Models) {
  adapter = next
}

/** The Models port as the other modules call it. Every call goes through the ledger (usage.ts). */
export const models: Models = {
  chat: (options) => recorded(options.kind, options.model, () => adapter.chat(options)),
  json: (options) => recorded(options.kind, options.model, () => adapter.json(options)),
  structured: (options) => recorded(options.kind, options.model, () => adapter.structured(options)),
  embed: (texts, kind) => recorded(kind, EMBED_MODEL, () => adapter.embed(texts, kind)),
  embedQueries: (texts, kind) => recorded(kind, EMBED_MODEL, () => adapter.embedQueries(texts, kind)),
  rerank: (query, documents, topN) => recorded("rerank", RERANK_MODEL, () => adapter.rerank(query, documents, topN)),
}
