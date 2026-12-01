import { DIMENSIONS } from "../db"
import { normalize } from "../text"
import type { CallUsage, ChatOptions, Models, StructuredOptions } from "./port"

/** The fake adapter of the Models port: no network and no cost. It answers from the prompt alone, the same way each
 * time, so the whole server runs with it (RAG_MODELS=fake): sources are read from their text layer, search ranks by
 * shared words, and an answer quotes the passage that shares the most words with the question.
 * A test replaces the reply of one kind of call with `fakeModels.on(kind, handler)`. */

type Handler = (prompt: { system: string; text: string; options: ChatOptions | StructuredOptions<unknown> }) => unknown

const STOP = new Set("a an and are as at be by can do does for from how i in is it of on or that the their this to was we what when where which who with would".split(" "))

function words(text: string) {
  return normalize(text).split(" ").filter((word) => word && !STOP.has(word))
}

function usage(prompt: string, reply: string): CallUsage {
  return { promptTokens: Math.ceil(prompt.length / 4), completionTokens: Math.ceil(reply.length / 4), usd: 0.0001, ms: 1 }
}

/** A bag-of-words vector: texts that share words are close. */
function embedText(text: string) {
  const vector = new Array<number>(DIMENSIONS).fill(0)
  for (const word of words(text)) vector[hash(word) % DIMENSIONS] += 1
  const norm = Math.hypot(...vector) || 1
  return vector.map((value) => value / norm)
}

function hash(word: string) {
  let value = 2166136261
  for (let i = 0; i < word.length; i++) value = Math.imul(value ^ word.charCodeAt(i), 16777619)
  return value >>> 0
}

function overlap(query: string[], text: string) {
  const have = new Set(words(text))
  return query.length ? query.filter((word) => have.has(word)).length / query.length : 0
}

/** The text parts of a prompt, joined. */
function promptText(content: unknown): string {
  if (typeof content === "string") return content
  return (Array.isArray(content) ? content : []).map((part) => (part?.type === "text" ? String(part.text) : "")).join("\n")
}

const defaults: Record<string, Handler> = {
  // The vision read returns the text layer it was given.
  "ingest.vision": ({ text }) => ({ markdown: text.replace(/^PDF PAGE \d+, extracted text layer:\n/, "").replace(/^\(empty\)$/, ""), title: "", summary: "" }),
  "query.rewrite": () => ({ queries: [] }),
  "agent.plan": () => ({ searches: [], read: [], look: [] }),
  "answer.cite": () => ({ keep: ["P1"] }),
  "answer.verify": () => ({ verdict: "same", answer: "", where: "" }),
  answer: ({ text }) => extractiveAnswer(text),
}

/** Quotes the sentence of the supplied passages that shares the most words with the question. Abstains when no
 * sentence shares at least half of them. */
function extractiveAnswer(prompt: string) {
  const question = prompt.match(/^QUESTION:\n([\s\S]*?)\n\nSOURCE PASSAGES:\n/)?.[1] ?? ""
  const terms = [...new Set(words(question))]
  let best: { doc: string; page: number; sentence: string; score: number } | undefined
  // Only the passages: not the question before them, and not page-image labels or a repair request after them.
  const passages = prompt.slice(prompt.indexOf("SOURCE PASSAGES:\n") + "SOURCE PASSAGES:\n".length).split(/\n(?:PAGE IMAGE:|YOUR DRAFT:)/)[0]
  for (const block of passages.split(/\n\n(?=\[D\d+ ")/)) {
    const header = block.match(/\[(D\d+) "[^\n]*" \| PDF PAGE (\d+) \| [^\]]*\]\n/)
    if (!header) continue
    for (const sentence of block.slice(block.indexOf("\n") + 1).split(/(?<=[.?!])\s+|\n+/)) {
      const score = overlap(terms, sentence)
      if (sentence.trim().length > 12 && (!best || score > best.score)) best = { doc: header[1], page: Number(header[2]), sentence: sentence.trim(), score }
    }
  }
  if (!best || best.score < 0.5) {
    return { abstain: true, answer: "The supplied passages do not contain an answer to this question.", claims: [], needs: [] }
  }
  return { abstain: false, answer: best.sentence, claims: [{ text: best.sentence, citations: [{ doc: best.doc, page: best.page, quote: best.sentence.slice(0, 200) }] }] }
}

class FakeModels implements Models {
  private handlers = new Map<string, Handler>()

  /** Replaces the reply for one kind of call. Returns a function that puts the default back. */
  on(kind: string, handler: Handler) {
    this.handlers.set(kind, handler)
    return () => this.handlers.delete(kind)
  }

  reset() {
    this.handlers.clear()
  }

  private reply(kind: string, system: string, text: string, options: ChatOptions | StructuredOptions<unknown>) {
    const handler = this.handlers.get(kind) ?? defaults[kind]
    if (!handler) throw new Error(`The fake models have no reply for "${kind}" calls.`)
    return handler({ system, text, options })
  }

  async chat(options: ChatOptions) {
    const prompt = promptText(options.user)
    const value = this.reply(options.kind, options.system, prompt, options)
    const text = typeof value === "string" ? value : JSON.stringify(value)
    return { text, usage: usage(prompt, text) }
  }

  async json(options: ChatOptions) {
    const prompt = promptText(options.user)
    const value = this.reply(options.kind, options.system, prompt, options)
    return { value, usage: usage(prompt, JSON.stringify(value)) }
  }

  async structured<T>(options: StructuredOptions<T>) {
    const prompt = promptText(options.content)
    const value = options.schema.parse(this.reply(options.kind, options.system, prompt, options as StructuredOptions<unknown>))
    // A streamed call shows the answer text in two parts, as a model would.
    const answer = (value as { abstain?: boolean; answer?: string } | null)?.answer
    if (options.onPartial && typeof answer === "string" && (value as { abstain?: boolean }).abstain === false) {
      options.onPartial({ abstain: false, answer: answer.slice(0, Math.ceil(answer.length / 2)) })
      options.onPartial({ abstain: false, answer })
    }
    return { value, usage: usage(prompt, JSON.stringify(value)) }
  }

  async embed(texts: string[]) {
    return { vectors: texts.map(embedText), usage: usage(texts.join(""), "") }
  }

  async embedQueries(texts: string[]) {
    return this.embed(texts)
  }

  async rerank(query: string, documents: string[], topN: number) {
    const terms = [...new Set(words(query))]
    const order = documents
      .map((text, index) => ({ index, score: overlap(terms, text) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, topN)
    return { order, usage: usage(query + documents.join(""), "") }
  }
}

export const fakeModels = new FakeModels()
