import { Hono, type Context } from "hono"
import { streamSSE } from "hono/streaming"
import { RagError, type AskCall, type Rag, type RagErrorCode } from "@ragmax/client"
import { config, createRag, PROFILE } from "@ragmax/core"
import { accessOf } from "./keys"

/** The HTTP adapter: each route translates a request into one call of the interface and its result back.
 * It holds no logic of its own beside authentication and that translation. */

const STATUS: Record<RagErrorCode, number> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  not_ready: 409,
  interrupted: 409,
  spend_cap: 429,
  model_error: 502,
  unavailable: 503,
  internal: 500,
}

type Env = { Variables: { rag: Rag } }

export function createApp() {
  const app = new Hono<Env>()

  app.get("/health", (c) => c.json({ ok: true, profile: PROFILE.id, models: config.models }))

  const v1 = new Hono<Env>()
  v1.use(async (c, next) => {
    const key = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]
    const access = key ? await accessOf(key) : undefined
    if (access === undefined) throw new RagError({ code: "unauthorized", message: "Send an API key: Authorization: Bearer <key>.", retryable: false })
    c.set("rag", createRag({ allow: access }))
    await next()
  })
  const kb = (c: Context<Env>) => c.get("rag").knowledgeBase(c.req.param("kb")!)
  const after = (c: Context<Env>) => Number(c.req.query("after") ?? c.req.header("last-event-id") ?? 0) || 0

  v1.get("/profile", async (c) => c.json(await c.get("rag").profile()))

  v1.delete("/knowledge-bases/:kb", async (c) => {
    await kb(c).remove()
    return c.json({ ok: true })
  })

  v1.get("/knowledge-bases/:kb/sources", async (c) => c.json(await kb(c).sources.list()))
  v1.post("/knowledge-bases/:kb/sources", async (c) => {
    const base = kb(c)
    const file = (await c.req.parseBody()).file
    if (!(file instanceof File)) throw new RagError({ code: "invalid", message: "Send the file as the form field `file`.", retryable: false })
    return c.json(await base.sources.add({ name: file.name, bytes: file }))
  })
  v1.get("/knowledge-bases/:kb/sources/:id", async (c) => c.json(await kb(c).sources.get(c.req.param("id"))))
  v1.post("/knowledge-bases/:kb/sources/:id/retry", async (c) => c.json(await kb(c).sources.retry(c.req.param("id"))))
  v1.delete("/knowledge-bases/:kb/sources/:id", async (c) => c.json(await kb(c).sources.remove(c.req.param("id"))))
  v1.get("/knowledge-bases/:kb/sources/:id/events", async (c) => {
    await kb(c).sources.get(c.req.param("id"))
    return events(c, kb(c).sources.events(c.req.param("id"), after(c)))
  })
  v1.get("/knowledge-bases/:kb/sources/:id/pages", async (c) => {
    const from = Number(c.req.query("from") ?? 1)
    return c.json(await kb(c).readPages(c.req.param("id"), { from, to: Number(c.req.query("to") ?? from) }))
  })
  v1.get("/knowledge-bases/:kb/sources/:id/pages/:page/image", async (c) => {
    const image = await kb(c).pageImage(c.req.param("id"), Number(c.req.param("page")))
    return new Response(image.bytes, { headers: { "Content-Type": image.mediaType, "Cache-Control": "private, max-age=86400" } })
  })
  v1.get("/knowledge-bases/:kb/sources/:id/pages/:page/highlight", async (c) => {
    const image = await kb(c).pageImage(c.req.param("id"), Number(c.req.param("page")), { highlight: c.req.query("quote") ?? "" })
    return c.json({ highlight: image.highlight })
  })

  v1.post("/knowledge-bases/:kb/search", async (c) => {
    const body = await json(c)
    return c.json(await kb(c).search(String(body.query ?? ""), { sources: body.sources, deadlineMs: body.deadlineMs }))
  })
  v1.post("/knowledge-bases/:kb/quote-checks", async (c) => {
    const body = await json(c)
    if (!Array.isArray(body.quotes)) throw new RagError({ code: "invalid", message: "Send {\"quotes\": [{sourceId, page, quote}]}.", retryable: false })
    return c.json(await kb(c).checkQuotes(body.quotes))
  })
  v1.post("/knowledge-bases/:kb/runs", async (c) => {
    const { question, ...call } = await json(c)
    const run = await kb(c).ask(String(question ?? ""), call as AskCall)
    return c.json(await run.get(), 202)
  })

  v1.get("/runs/:id", async (c) => c.json(await c.get("rag").run(c.req.param("id")).get()))
  v1.get("/runs/:id/events", async (c) => {
    const run = c.get("rag").run(c.req.param("id"))
    await run.get()
    return events(c, run.events(after(c)))
  })

  app.route("/v1", v1)
  app.notFound((c) => c.json({ error: { code: "not_found", message: `No route ${c.req.method} ${c.req.path}.`, retryable: false } }, 404))
  app.onError((error, c) => {
    if (error instanceof RagError) return c.json({ error: error.toJSON() }, STATUS[error.code] as 400)
    console.error(error)
    return c.json({ error: { code: "internal", message: error instanceof Error ? error.message : String(error), retryable: false } }, 500)
  })
  return app
}

async function json(c: Context<Env>): Promise<Record<string, any>> {
  try {
    const body = await c.req.json()
    if (body && typeof body === "object" && !Array.isArray(body)) return body
  } catch {}
  throw new RagError({ code: "invalid", message: "The request body must be a JSON object.", retryable: false })
}

const KEEP_ALIVE_MS = 8_000

/** Sends a stream of events as server-sent events. Each event's id is its `seq`, so a caller can attach again with
 * `?after=<seq>` or the Last-Event-ID header. The route checks that the run or source exists before it calls this,
 * so "no such run" is a normal error reply and not a broken stream. */
function events<T extends { seq: number; type: string }>(c: Context<Env>, source: AsyncIterable<T>) {
  const iterator = source[Symbol.asyncIterator]()
  let next = iterator.next()
  return streamSSE(c, async (stream) => {
    let open = true
    stream.onAbort(() => {
      open = false
      void iterator.return?.()
    })
    const alive = setInterval(() => void stream.write(": keep-alive\n\n").catch(() => {}), KEEP_ALIVE_MS)
    try {
      while (open) {
        const item = await next
        if (item.done) {
          // Tells the caller that the stream is complete, so it does not take the close for a dropped connection.
          await stream.writeSSE({ event: "end", data: "{}" })
          break
        }
        await stream.writeSSE({ id: String(item.value.seq), event: item.value.type, data: JSON.stringify(item.value) })
        next = iterator.next()
      }
    } finally {
      clearInterval(alive)
    }
  })
}
