import {
  RagError,
  type AnswerResult,
  type KnowledgeBase,
  type PageImage,
  type Rag,
  type RagErrorData,
  type Run,
  type RunEvent,
  type RunSnapshot,
  type SourceEvent,
} from "./interface.js"

export type ClientOptions = {
  /** Where the server listens, for example "http://127.0.0.1:4980". */
  url: string
  apiKey: string
  /** Another fetch, for a Unix socket (Bun: `(input, init) => fetch(input, { ...init, unix: "/path/rag.sock" })`;
   * Node: a fetch with an undici Agent that has `connect: { socketPath }`). */
  fetch?: typeof fetch
  /** How often an event stream attaches again after the connection drops, before it gives up. 5 when absent. */
  streamRetries?: number
}

/** The HTTP adapter of the interface, for a consumer in another process. It has no dependency and runs wherever
 * `fetch` does. */
export function createRagClient(options: ClientOptions): Rag {
  const base = options.url.replace(/\/+$/, "") + "/v1"
  const call = options.fetch ?? fetch
  const headers = { Authorization: `Bearer ${options.apiKey}` }

  async function send(method: string, path: string, body?: unknown, accept = "application/json"): Promise<Response> {
    let response: Response
    try {
      const form = typeof FormData !== "undefined" && body instanceof FormData
      response = await call(base + path, {
        method,
        headers: { ...headers, Accept: accept, ...(body !== undefined && !form ? { "Content-Type": "application/json" } : {}) },
        body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body),
      })
    } catch (error) {
      throw new RagError({ code: "unavailable", message: `The RAG server at ${options.url} cannot be reached: ${error instanceof Error ? error.message : String(error)}`, retryable: true })
    }
    if (response.ok) return response
    const data = (await response.json().catch(() => null)) as { error?: RagErrorData } | null
    throw new RagError(data?.error?.code ? data.error : { code: response.status >= 500 ? "unavailable" : "internal", message: `The RAG server replied HTTP ${response.status}.`, retryable: response.status >= 500 })
  }

  const json = async <T>(method: string, path: string, body?: unknown) => (await (await send(method, path, body)).json()) as T

  /** Events of a stream after `after`, until an event of an `ends` type. Attaches again when the connection drops. */
  async function* events<T extends { seq: number; type: string }>(path: string, after: number, ends: string[]): AsyncGenerator<T> {
    let last = after
    let failures = 0
    for (;;) {
      try {
        const response = await send("GET", `${path}?after=${last}`, undefined, "text/event-stream")
        for await (const { name, data } of serverSentEvents(response)) {
          // The server ends every complete stream with an "end" event. A close without one is a dropped connection.
          if (name === "end") return
          const event = JSON.parse(data) as T
          if (event.seq <= last) continue
          last = event.seq
          failures = 0
          yield event
          if (ends.includes(event.type)) return
        }
        // The stream closed without an end event: attach again from the last event seen.
      } catch (error) {
        if (!(error instanceof RagError) || !error.retryable) throw error
      }
      if (++failures > (options.streamRetries ?? 5)) throw new RagError({ code: "unavailable", message: "The event stream of the RAG server keeps dropping.", retryable: true })
      await new Promise((resolve) => setTimeout(resolve, Math.min(4000, 250 * 2 ** failures)))
    }
  }

  const run = (id: string): Run => {
    const path = `/runs/${encodeURIComponent(id)}`
    const get = () => json<RunSnapshot>("GET", path)
    const follow = (after = 0) => events<RunEvent>(`${path}/events`, after, ["final", "failed"])
    return {
      id,
      get,
      events: follow,
      async result(): Promise<AnswerResult> {
        const snapshot = await get()
        if (snapshot.result) return snapshot.result
        if (snapshot.error) throw new RagError(snapshot.error)
        for await (const event of follow(snapshot.lastSeq)) {
          if (event.type === "final") return event.result
          if (event.type === "failed") throw new RagError(event.error)
        }
        throw new RagError({ code: "internal", message: `Run ${id} ended without a result.`, retryable: false })
      },
    }
  }

  const knowledgeBase = (id: string): KnowledgeBase => {
    const kb = `/knowledge-bases/${encodeURIComponent(id)}`
    const source = (sourceId: string) => `${kb}/sources/${encodeURIComponent(sourceId)}`
    return {
      id,
      sources: {
        async add(file) {
          const form = new FormData()
          const blob = file.bytes instanceof Blob ? file.bytes : new Blob([file.bytes as ArrayBuffer], { type: "application/pdf" })
          form.append("file", blob, file.name)
          return json("POST", `${kb}/sources`, form)
        },
        get: (sourceId) => json("GET", source(sourceId)),
        list: () => json("GET", `${kb}/sources`),
        retry: (sourceId) => json("POST", `${source(sourceId)}/retry`),
        remove: (sourceId) => json("DELETE", source(sourceId)),
        events: (sourceId, after = 0) => events<SourceEvent>(`${source(sourceId)}/events`, after, ["ready", "failed", "removed"]),
      },
      async ask(question, askCall) {
        return run((await json<RunSnapshot>("POST", `${kb}/runs`, { question, ...askCall })).id)
      },
      search: (query, searchOptions = {}) => json("POST", `${kb}/search`, { query, ...searchOptions }),
      readPages: (sourceId, pages) => json("GET", `${source(sourceId)}/pages?from=${pages.from}&to=${pages.to ?? pages.from}`),
      async pageImage(sourceId, page, imageOptions = {}): Promise<PageImage> {
        const path = `${source(sourceId)}/pages/${page}`
        const [image, marks] = await Promise.all([
          send("GET", `${path}/image`, undefined, "image/jpeg").then((response) => response.arrayBuffer()),
          imageOptions.highlight?.trim() ? json<{ highlight: PageImage["highlight"] }>("GET", `${path}/highlight?quote=${encodeURIComponent(imageOptions.highlight)}`) : { highlight: [] },
        ])
        return { sourceId, page, mediaType: "image/jpeg", bytes: new Uint8Array(image), highlight: marks.highlight }
      },
      checkQuotes: (quotes) => json("POST", `${kb}/quote-checks`, { quotes }),
      async remove() {
        await json("DELETE", kb)
      },
    }
  }

  return { knowledgeBase, run, profile: () => json("GET", "/profile") }
}

/** The name and the data of each server-sent event of a response, in order. Comment lines are skipped. */
async function* serverSentEvents(response: Response): AsyncGenerator<{ name: string; data: string }> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n")
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const lines = block.split("\n")
        const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n")
        const name = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ?? "message"
        if (data) yield { name, data }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
