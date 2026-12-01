import { RagError, type AnswerResult, type KnowledgeBase, type Rect, type RunEvent, type Usage } from "./interface.js"

/** Tools for a consumer's model, built on the interface. A tool is plain data and one function, so it fits any agent
 * loop: give `name`, `description` and `inputSchema` (JSON Schema) to the model, and call `execute` with its input.
 *
 * The consumer's code sets what a tool may reach: the knowledge base handle and, when wanted, a list of sources. The
 * model's input can narrow that to one source, and can never widen it. */

export type SourceToolName = "ask_sources" | "search_sources" | "read_pages" | "view_page" | "list_sources"

export type SourceToolCall = {
  /** The id the model gave this tool call. Part of the run's key, so a replayed call gets the same run. */
  toolCallId: string
  /** ask_sources: called for each event of the run, to show progress and the answer while it is written. */
  onRunEvent?: (event: RunEvent, run: { id: string }) => void
}

export type SourceToolResult<Output = unknown> = {
  /** What the model gets back. */
  output: Output
  /** True when ask_sources found an answer: it is complete and checked. Show it to the person as it is and end the
   * reply; do not let the model write it again. False for "not found": the model then goes on, and can say so, search
   * in another way or use its other tools. */
  completesReply: boolean
  /** What the call cost. null when it called no model. */
  usage: Usage | null
  /** ask_sources: the run, to attach to it again or to record its cost under a stable id. */
  runId: string | null
}

export type SourceToolSpec = { name: SourceToolName; description: string; inputSchema: Record<string, unknown> }

export type SourceTool<Output = unknown> = SourceToolSpec & {
  execute(input: unknown, call: SourceToolCall): Promise<SourceToolResult<Output>>
}

export type SourceToolOptions = {
  /** Unique for one reply of the consumer's model (a reply id). An ask's key is `${turnKey}/${toolCallId}`: a retry
   * or a replay of the same tool call returns the same run and is never paid twice. */
  turnKey: string
  /** Limit every tool to these sources. Absent: all sources of the knowledge base. */
  sources?: string[]
  /** Passed to each ask. */
  answerModel?: string
  maxUsd?: number
  /** The deadline of search_sources, in milliseconds. 5000 when absent. */
  searchDeadlineMs?: number
}

export type AskSourcesOutput = AnswerResult & { runId: string }
export type SearchSourcesOutput = { passages: { sourceId: string; sourceName: string; page: number; text: string }[]; partial: boolean; note: string | null }
export type ReadPagesOutput = { sourceId: string; sourceName: string; pages: { page: number; text: string }[] }
export type ViewPageOutput = { sourceId: string; page: number; mediaType: "image/jpeg"; base64: string; highlight: Rect[] }
export type ListSourcesOutput = { sources: { id: string; name: string; pages: number; status: string }[] }

export type SourceTools = {
  ask_sources: SourceTool<AskSourcesOutput>
  search_sources: SourceTool<SearchSourcesOutput>
  read_pages: SourceTool<ReadPagesOutput>
  view_page: SourceTool<ViewPageOutput>
  list_sources: SourceTool<ListSourcesOutput>
}

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false })
const SOURCE_ID = { type: "string", description: "A source id from list_sources." }

/** Each tool's name, description and input schema (JSON Schema), as plain data: what a model is told of the tools.
 * It needs no connection to the server, so an agent loop can build its tool list from it at any time. */
export const SOURCE_TOOL_SPECS: Record<SourceToolName, SourceToolSpec> = {
  ask_sources: {
    name: "ask_sources",
    description:
      "Answers a question from the person's sources (their uploaded documents). Returns a finished answer with citations; every quote was " +
        "checked against its page. Use it for any question the sources may answer. This tool does not see the conversation: write `question` as " +
        "one complete question that stands alone, with the names, dates and documents that earlier messages established. An answer that is found " +
        "is shown to the person as it is, with its citations, and ends your reply. When the result says `found: false`, the sources do not hold " +
        "the answer: say so, and do not answer from your own knowledge as if it came from the sources.",
    inputSchema: object({ question: { type: "string", description: "The full question, understandable without the conversation." } }, ["question"]),
  },
  search_sources: {
    name: "search_sources",
    description:
      "Finds passages in the person's sources for a query and returns their text with source and page. It writes no answer. Use it when you need " +
        "the text itself for a task other than answering a question: a summary, a comparison, a draft. For a question, use ask_sources. " +
        "Cite what you use by source name and page.",
    inputSchema: object({ query: { type: "string", description: "What to look for, in the words the documents would use." }, source_id: { ...SOURCE_ID, description: "Search only this source. Leave out to search all." } }, ["query"]),
  },
  read_pages: {
    name: "read_pages",
    description: "Returns the text of pages of one source, at most 20 pages a call. Use it to read on from a passage, or to read a short source in full.",
    inputSchema: object({ source_id: SOURCE_ID, from: { type: "integer", minimum: 1, description: "The first page." }, to: { type: "integer", minimum: 1, description: "The last page. Leave out for one page." } }, ["source_id", "from"]),
  },
  view_page: {
    name: "view_page",
    description: "Returns the image of one page of a source. Use it for a form, a table, a chart or a scan, where the text can lose values or layout.",
    inputSchema: object({ source_id: SOURCE_ID, page: { type: "integer", minimum: 1 }, highlight: { type: "string", description: "A quote from the page to find on it." } }, ["source_id", "page"]),
  },
  list_sources: {
    name: "list_sources",
    description: "Lists the person's sources: id, name, page count and whether each is ready to be searched.",
    inputSchema: object({}, []),
  },
}

export function sourceTools(kb: KnowledgeBase, options: SourceToolOptions): SourceTools {
  const allowed = options.sources
  /** The sources a call may use: the consumer's list, narrowed to the one the model named. */
  const narrow = (sourceId: unknown): string[] | undefined => {
    if (sourceId === undefined || sourceId === null || sourceId === "") return allowed
    const id = need(sourceId, "source_id")
    if (allowed && !allowed.includes(id)) throw new RagError({ code: "not_found", message: `No source ${id} here. Use list_sources to see the sources.`, retryable: false })
    return [id]
  }
  const one = (sourceId: unknown) => narrow(need(sourceId, "source_id"))![0]

  return {
    ask_sources: {
      ...SOURCE_TOOL_SPECS.ask_sources,
      async execute(input, call) {
        const question = need((input as { question?: unknown })?.question, "question")
        const run = await kb.ask(question, { key: `${options.turnKey}/${call.toolCallId}`, sources: allowed, answerModel: options.answerModel, maxUsd: options.maxUsd })
        for await (const event of run.events()) {
          call.onRunEvent?.(event, run)
          if (event.type === "final") return { output: { ...event.result, runId: run.id }, completesReply: event.result.answer.found, usage: event.result.usage, runId: run.id }
          if (event.type === "failed") throw new RagError(event.error)
        }
        throw new RagError({ code: "internal", message: `Run ${run.id} ended without a result.`, retryable: false })
      },
    },
    search_sources: {
      ...SOURCE_TOOL_SPECS.search_sources,
      async execute(input) {
        const { query, source_id } = (input ?? {}) as { query?: unknown; source_id?: unknown }
        const result = await kb.search(need(query, "query"), { sources: narrow(source_id), deadlineMs: options.searchDeadlineMs ?? 5000 })
        const passages = result.context.passages.map(({ sourceId, sourceName, page, text }) => ({ sourceId, sourceName, page, text }))
        return { output: { passages, partial: result.context.partial, note: result.context.partialReason }, completesReply: false, usage: result.usage, runId: null }
      },
    },
    read_pages: {
      ...SOURCE_TOOL_SPECS.read_pages,
      async execute(input) {
        const { source_id, from, to } = (input ?? {}) as { source_id?: unknown; from?: unknown; to?: unknown }
        const pages = await kb.readPages(one(source_id), { from: Number(from), to: to === undefined || to === null ? undefined : Number(to) })
        return { output: { sourceId: pages[0].sourceId, sourceName: pages[0].sourceName, pages: pages.map(({ page, text }) => ({ page, text })) }, completesReply: false, usage: null, runId: null }
      },
    },
    view_page: {
      ...SOURCE_TOOL_SPECS.view_page,
      async execute(input) {
        const { source_id, page, highlight } = (input ?? {}) as { source_id?: unknown; page?: unknown; highlight?: unknown }
        const image = await kb.pageImage(one(source_id), Number(page), { highlight: typeof highlight === "string" ? highlight : undefined })
        return { output: { sourceId: image.sourceId, page: image.page, mediaType: image.mediaType, base64: toBase64(image.bytes), highlight: image.highlight }, completesReply: false, usage: null, runId: null }
      },
    },
    list_sources: {
      ...SOURCE_TOOL_SPECS.list_sources,
      async execute() {
        const sources = (await kb.sources.list()).filter((source) => !allowed || allowed.includes(source.id))
        return { output: { sources: sources.map(({ id, name, pages, status }) => ({ id, name, pages, status })) }, completesReply: false, usage: null, runId: null }
      },
    },
  }
}

function need(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new RagError({ code: "invalid", message: `Give \`${name}\` as text.`, retryable: false })
  return value.trim()
}

function toBase64(bytes: Uint8Array) {
  let binary = ""
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  return btoa(binary)
}
