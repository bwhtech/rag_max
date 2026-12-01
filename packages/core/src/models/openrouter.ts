import { config } from "../config"
import { DIMENSIONS } from "../db"
import { parseJsonReply } from "../text"
import { addUsage, type CallUsage, type ChatOptions } from "./port"

export const EMBED_MODEL = "qwen/qwen3-embedding-8b"
export const RERANK_MODEL = "qwen/qwen3-reranker-8b"
/** Search queries go to the fastest zero-data-retention provider of the embedding model first: about 0.3 seconds, against
 * 1.5 to 9 for the router's own pick. Its vectors match the other provider's (cosine 0.997 or more on the same text). */
// Index builds use the router's default provider. RAG_EMBED_PROVIDERS=<name>,<name> sets an order, for a large
// collection that runs into one provider's rate limit.
const INDEX_EMBED_PROVIDER: Record<string, unknown> = process.env.RAG_EMBED_PROVIDERS ? { order: process.env.RAG_EMBED_PROVIDERS.split(",") } : {}
const QUERY_EMBED_PROVIDERS = ["DeepInfra"]
export const QUERY_INSTRUCTION = "Instruct: Retrieve passages from the uploaded documents that answer the question.\nQuery: "

/** Every call routes only to Zero Data Retention endpoints. */
const PRIVATE = { zdr: true, data_collection: "deny", sort: "latency" }
const BASE = "https://openrouter.ai/api/v1/"

/** OpenRouter over plain HTTP: chat, JSON replies, embeddings and the reranker. */
export class OpenRouterClient {
  /** A JSON reply from a chat model. */
  async json(options: ChatOptions): Promise<{ value: any; usage: CallUsage }> {
    const { text, usage } = await this.chat({ ...options, json: true })
    return { value: parseJsonReply(text), usage }
  }

  async chat(options: ChatOptions): Promise<{ text: string; usage: CallUsage }> {
    const payload: Record<string, unknown> = {
      model: options.model,
      messages: [
        { role: "system", content: options.system },
        { role: "user", content: options.user },
      ],
      temperature: 0,
      max_tokens: options.maxTokens ?? 2000,
    }
    if (options.json) payload.response_format = { type: "json_object" }
    const { data, usage } = await this.post("chat/completions", payload, options.kind, options.model)
    const choice = data.choices?.[0]
    const text = choice?.message?.content
    if (typeof text !== "string" || !text) throw new Error(`${options.model} returned no content (${choice?.finish_reason ?? "no choice"}).`)
    return { text, usage }
  }

  async embed(texts: string[], kind: string, provider: Record<string, unknown> = INDEX_EMBED_PROVIDER): Promise<{ vectors: number[][]; usage: CallUsage }> {
    const total: CallUsage = { promptTokens: 0, completionTokens: 0, usd: 0, ms: 0 }
    const vectors: number[][] = []
    for (let start = 0; start < texts.length; start += 64) {
      const batch = texts.slice(start, start + 64).map((text) => text.slice(0, 24_000) || " ")
      const part = await this.embedBatch(batch, kind, provider)
      vectors.push(...part.vectors)
      addUsage(total, part.usage)
    }
    return { vectors, usage: total }
  }

  /** One embeddings request. A batch a provider refuses (too many tokens at once) is sent again as two halves. */
  private async embedBatch(batch: string[], kind: string, provider: Record<string, unknown>): Promise<{ vectors: number[][]; usage: CallUsage }> {
    try {
      const { data, usage } = await this.post("embeddings", { model: EMBED_MODEL, input: batch, dimensions: DIMENSIONS }, kind, EMBED_MODEL, provider)
      const rows = [...data.data].sort((a: any, b: any) => a.index - b.index)
      return { vectors: rows.map((row: any) => unit(row.embedding)), usage }
    } catch (error) {
      if (batch.length === 1) throw error
      const half = Math.ceil(batch.length / 2)
      const [first, second] = [await this.embedBatch(batch.slice(0, half), kind, provider), await this.embedBatch(batch.slice(half), kind, provider)]
      const usage: CallUsage = { promptTokens: 0, completionTokens: 0, usd: 0, ms: 0 }
      addUsage(usage, first.usage)
      addUsage(usage, second.usage)
      return { vectors: [...first.vectors, ...second.vectors], usage }
    }
  }

  /** Embeds search queries, where a person is waiting: one batch, sent to the fast provider first. */
  async embedQueries(texts: string[], kind: string) {
    return this.embed(texts, kind, { order: QUERY_EMBED_PROVIDERS })
  }

  async rerank(query: string, documents: string[], topN: number): Promise<{ order: { index: number; score: number }[]; usage: CallUsage }> {
    const payload = { model: RERANK_MODEL, query, documents, top_n: topN }
    const { data, usage } = await this.post("rerank", payload, "rerank", RERANK_MODEL)
    const order = (data.results ?? []).map((row: any) => ({ index: row.index, score: row.relevance_score ?? row.score ?? 0 }))
    return { order, usage }
  }

  async get(path: string) {
    const response = await fetch(BASE + path, { headers: this.headers(), signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error(`OpenRouter ${path}: HTTP ${response.status}`)
    return response.json()
  }

  private async post(endpoint: string, payload: Record<string, unknown>, _kind: string, _model: string, provider: Record<string, unknown> = {}) {
    const started = performance.now()
    const data = await this.send(endpoint, { ...payload, provider: { ...PRIVATE, ...provider } })
    const usage: CallUsage = {
      promptTokens: data.usage?.prompt_tokens ?? 0,
      completionTokens: data.usage?.completion_tokens ?? 0,
      usd: Number(data.usage?.cost ?? 0),
      ms: performance.now() - started,
    }
    return { data, usage }
  }

  private async send(endpoint: string, payload: Record<string, unknown>) {
    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await fetch(BASE + endpoint, {
          method: "POST",
          headers: { ...this.headers(), "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(240_000),
        })
      } catch (error) {
        if (attempt >= 3) throw new Error(`OpenRouter could not be reached: ${String(error)}`)
        await Bun.sleep(1000 * 2 ** attempt)
        continue
      }
      // A rate limit clears with time, so it gets more tries than a server error: up to about a minute of waiting.
      if ((response.status === 429 && attempt < 7) || ([500, 502, 503, 504].includes(response.status) && attempt < 3)) {
        await Bun.sleep(Math.min(16_000, 1000 * 2 ** attempt))
        continue
      }
      const data: any = await response.json().catch(() => ({}))
      // A provider's rate limit can arrive inside a 200 reply.
      if (data.error && (data.error.code === 429 || /HTTP 429|rate limit/i.test(String(data.error.message))) && attempt < 7) {
        await Bun.sleep(Math.min(16_000, 1000 * 2 ** attempt))
        continue
      }
      if (!response.ok || data.error) {
        const message = String(data.error?.message ?? `HTTP ${response.status}`).slice(0, 300)
        throw new Error(`OpenRouter ${endpoint} (${payload.model}): ${message}`)
      }
      return data
    }
  }

  private headers() {
    if (!config.openRouterKey) throw new Error("No OpenRouter key. Set OPENROUTER_API_KEY or OPENROUTER_API_KEY_FILE.")
    return { Authorization: `Bearer ${config.openRouterKey}`, "X-Title": "RAG Max" }
  }
}

function unit(vector: number[]) {
  const norm = Math.hypot(...vector) || 1
  return vector.map((value) => value / norm)
}
