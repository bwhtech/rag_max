import { RagError, type AnswerResult, type KnowledgeBase, type Rag, type Run, type RunEvent, type SearchResult, type SourceEvent } from "rag-max-client"
import { checkQuotes } from "./citations/quotes"
import { profile } from "./manifest"
import { NO_USAGE, usageOf, withOperation } from "./models/usage"
import { PROFILE } from "./profile"
import { firstSearch, type Deadline } from "./retrieval/search"
import { accept, getRun, runEvents } from "./runs/runs"
import { addSource, getSource, listSources, pageImage, readPages, readySources, removeKnowledgeBase, removeSource, retrySource, sourceEvents } from "./sources/sources"
import { Tracer } from "./tracer"

/** The in-process adapter of the interface: the modules, wired together. The HTTP server calls it, and so do the
 * evals and the tests. `allow` limits it to some knowledge bases (those of an API key); null allows all. */
export function createRag(options: { allow?: string[] | null } = {}): Rag {
  const allow = options.allow ?? null
  const permit = (knowledgeBase: string) => {
    if (allow && !allow.includes(knowledgeBase)) throw new RagError({ code: "forbidden", message: `This key gives no access to knowledge base ${knowledgeBase}.`, retryable: false })
  }

  const run = (id: string): Run => ({
    id,
    get: () => getRun(id, allow),
    async *events(after = 0): AsyncGenerator<RunEvent> {
      await getRun(id, allow)
      yield* runEvents(id, after)
    },
    async result(): Promise<AnswerResult> {
      const snapshot = await getRun(id, allow)
      if (snapshot.result) return snapshot.result
      if (snapshot.error) throw new RagError(snapshot.error)
      for await (const event of runEvents(id, snapshot.lastSeq)) {
        if (event.type === "final") return event.result
        if (event.type === "failed") throw new RagError(event.error)
      }
      throw new RagError({ code: "internal", message: `Run ${id} ended without a result.`, retryable: false })
    },
  })

  const knowledgeBase = (id: string): KnowledgeBase => {
    permit(id)
    return {
      id,
      sources: {
        add: (file) => addSource(id, file),
        get: (sourceId) => getSource(id, sourceId),
        list: () => listSources(id),
        retry: (sourceId) => retrySource(id, sourceId),
        remove: (sourceId) => removeSource(id, sourceId),
        async *events(sourceId, after = 0): AsyncGenerator<SourceEvent> {
          await getSource(id, sourceId)
          yield* sourceEvents(sourceId, after)
        },
      },
      async ask(question, call) {
        return run((await accept(id, question, call)).id)
      },
      async search(query, searchOptions = {}): Promise<SearchResult> {
        if (!query?.trim()) throw new RagError({ code: "invalid", message: "The query is empty.", retryable: false })
        const started = performance.now()
        const sources = await readySources(id, searchOptions.sources)
        const { budget } = PROFILE.search
        if (!sources.length) return { context: { passages: [], tokens: 0, budget, partial: false, partialReason: null }, usage: { ...NO_USAGE }, ms: 0 }
        const deadline: Deadline | undefined = searchOptions.deadlineMs ? { at: Date.now() + searchOptions.deadlineMs, missed: [] } : undefined
        const operation = `search:${crypto.randomUUID()}`
        const scope = { tracer: new Tracer(), question: query, sourceIds: sources.map((s) => s.id), sourceNames: new Map(sources.map((s) => [s.id, s.name])) }
        const packed = await withOperation(operation, () => firstSearch(scope, deadline))
        const missed = deadline?.missed ?? []
        return {
          context: { ...packed, partial: missed.length > 0, partialReason: missed.length ? `The deadline passed before: ${missed.join(", ")}` : null },
          usage: await usageOf(operation),
          ms: Math.round(performance.now() - started),
        }
      },
      readPages: (sourceId, pages) => readPages(id, sourceId, pages.from, pages.to),
      async pageImage(sourceId, page, imageOptions = {}) {
        const image = await pageImage(id, sourceId, page, imageOptions.highlight)
        return { sourceId, page, mediaType: "image/jpeg", ...image }
      },
      async checkQuotes(quotes) {
        return checkQuotes((await listSources(id)).filter((source) => source.status === "ready").map((source) => source.id), quotes)
      },
      remove: () => removeKnowledgeBase(id),
    }
  }

  return { knowledgeBase, run, profile: async () => profile() }
}
