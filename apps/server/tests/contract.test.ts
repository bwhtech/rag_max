// The contract of the interface, run through both adapters: in-process (@ragmax/core) and HTTP (the server and the
// client package). A consumer sees the same behaviour through either. The models are the fake adapter, so the suite
// calls no network and costs nothing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createRagClient, RagError, sourceTools, type Rag, type RunEvent, type Source } from "@ragmax/client"
import { createRag, fakeModels, manifest, sql, start, worker } from "@ragmax/core"
import { makeDocx, makePdf } from "@ragmax/core/testing"
import { createApp, createKey } from "../src"

const HANDBOOK = makePdf([
  ["Leave Policy", "Full-time staff get 24 days of annual leave in each calendar year.", "Part-time staff get annual leave in proportion to their weekly hours."],
  ["Travel Policy", "Economy class is booked for every flight that is shorter than 6 hours.", "Hotel bookings need approval from the line manager before travel."],
])
const OTHER = makePdf([["Security Manual", "Visitors must wear a badge at all times inside the data centre."]])

let server: ReturnType<typeof Bun.serve>
const adapters: { name: string; rag: () => Rag }[] = []

beforeAll(async () => {
  await start()
  await sql`truncate knowledge_bases, api_keys, events, model_calls cascade`
  server = Bun.serve({ port: 0, fetch: createApp().fetch })
  const { key } = await createKey("contract tests", null)
  const client = createRagClient({ url: `http://127.0.0.1:${server.port}`, apiKey: key })
  adapters.push({ name: "in-process", rag: () => createRag() }, { name: "http", rag: () => client })
})

afterAll(async () => {
  worker.stop()
  await server?.stop(true)
})

async function code(work: Promise<unknown>) {
  try {
    await work
    return "no error"
  } catch (error) {
    return error instanceof RagError ? error.code : `not a RagError: ${error}`
  }
}

async function collect<T>(events: AsyncIterable<T>) {
  const all: T[] = []
  for await (const event of events) all.push(event)
  return all
}

for (const name of ["in-process", "http"]) {
  describe(name, () => {
    const rag = () => adapters.find((adapter) => adapter.name === name)!.rag()
    const kb = () => rag().knowledgeBase(`contract-${name}`)
    let handbook: Source

    test("a source is added at once, read by the worker, and reports its progress", async () => {
      const added = await kb().sources.add({ name: "handbook.pdf", bytes: HANDBOOK })
      expect(added.status).toBe("queued")
      expect(added.pages).toBe(2)
      const events = await collect(kb().sources.events(added.id))
      expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i + 1))
      expect(events.at(-1)!.type).toBe("ready")
      handbook = await kb().sources.get(added.id)
      expect(handbook.status).toBe("ready")
      expect(handbook.progress).toBe(1)
      // Both pages are short, so the vision policy picks them, and the index is embedded: three calls at least.
      expect(handbook.usage.calls).toBeGreaterThanOrEqual(3)
      expect(handbook.usage.unresolvedCalls).toBe(0)
    })

    test("the same file added twice is one source", async () => {
      const again = await kb().sources.add({ name: "copy-of-handbook.pdf", bytes: HANDBOOK })
      expect(again.id).toBe(handbook.id)
      expect(again.name).toBe("handbook.pdf")
      expect(await kb().sources.list()).toHaveLength(1)
    })

    test("a file that is not a PDF is refused", async () => {
      expect(await code(kb().sources.add({ name: "notes.pdf", bytes: new TextEncoder().encode("plain text") }))).toBe("invalid")
    })

    test("a Word file is read, searched and shown by page like a PDF", async () => {
      const base = rag().knowledgeBase(`contract-word-${name}`)
      const bytes = makeDocx("<w:p><w:r><w:t>Interns get 12 days of annual leave in each calendar year.</w:t></w:r></w:p>")
      const added = await base.sources.add({ name: "interns.docx", bytes })
      expect((await collect(base.sources.events(added.id))).at(-1)!.type).toBe("ready")
      expect((await base.readPages(added.id, { from: 1 }))[0]).toMatchObject({ sourceName: "interns.docx", reading: "text", text: "Interns get 12 days of annual leave in each calendar year." })
      expect((await base.search("annual leave for interns")).context.passages[0]).toMatchObject({ sourceName: "interns.docx", page: 1 })
      const image = await base.pageImage(added.id, 1, { highlight: "12 days of annual leave" })
      expect(image.bytes.length).toBeGreaterThan(0)
      expect(image.highlight).toHaveLength(1)
      await base.remove()
    })

    test("search returns the packed context and its cost, and writes no answer", async () => {
      const result = await kb().search("How many days of annual leave do full-time staff get?")
      expect(result.context.passages.some((passage) => passage.text.includes("24 days of annual leave"))).toBe(true)
      expect(result.context.passages[0]).toMatchObject({ sourceId: handbook.id, sourceName: "handbook.pdf" })
      expect(result.context.tokens).toBeGreaterThan(0)
      expect(result.context.partial).toBe(false)
      // One embedding call and one rerank call.
      expect(result.usage.calls).toBe(2)
    })

    test("search with an empty source list finds nothing, and an unknown source is an error", async () => {
      expect((await kb().search("annual leave", { sources: [] })).context.passages).toEqual([])
      expect(await code(kb().search("annual leave", { sources: ["00000000-0000-4000-8000-000000000000"] }))).toBe("not_found")
    })

    test("a search past its deadline still returns", async () => {
      const result = await kb().search("annual leave for part-time staff", { deadlineMs: 1 })
      expect(Array.isArray(result.context.passages)).toBe(true)
      if (result.context.partial) expect(result.context.partialReason).toContain("deadline")
    })

    test("pages are read as text, within limits", async () => {
      const pages = await kb().readPages(handbook.id, { from: 1, to: 2 })
      expect(pages.map((page) => page.page)).toEqual([1, 2])
      expect(pages[1].text).toContain("Economy class")
      expect(await code(kb().readPages(handbook.id, { from: 7 }))).toBe("not_found")
      expect(await code(kb().readPages(handbook.id, { from: 1, to: 40 }))).toBe("invalid")
    })

    test("a page image comes with the place of a quote", async () => {
      const image = await kb().pageImage(handbook.id, 1, { highlight: "24 days of annual leave" })
      expect([image.bytes[0], image.bytes[1]]).toEqual([0xff, 0xd8])
      expect(image.highlight.length).toBeGreaterThan(0)
      expect(image.highlight[0].x).toBeGreaterThan(0)
      expect((await kb().pageImage(handbook.id, 2)).highlight).toEqual([])
      expect(await code(kb().pageImage(handbook.id, 9))).toBe("not_found")
    })

    test("the quote check alone gives one verdict for each quote, in order", async () => {
      const verdicts = await kb().checkQuotes([
        { sourceId: handbook.id, page: 1, quote: "24 days of annual leave" },
        { sourceId: handbook.id, page: 1, quote: "30 days of annual leave" },
        { sourceId: handbook.id, page: 2, quote: "24 days of annual leave" },
      ])
      expect(verdicts.map((verdict) => verdict.found)).toEqual([true, false, false])
    })

    test("ask is a durable run: numbered events, drafts, then one final checked answer", async () => {
      const run = await kb().ask("How many days of annual leave do full-time staff get?", { key: "leave-1" })
      const events = await collect(run.events())
      expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i + 1))
      expect(events.filter((event) => event.type === "draft").length).toBeGreaterThan(0)
      // The checked answer comes once, before the verify step and the final answer.
      const checked = events.filter((event) => event.type === "checked")
      expect(checked).toHaveLength(1)
      expect(events.findIndex((event) => event.type === "checked")).toBeLessThan(events.findIndex((event) => event.type === "step" && event.step.name === "Verify"))
      expect(events.filter((event) => event.type === "final" || event.type === "failed")).toHaveLength(1)
      const final = events.at(-1) as Extract<RunEvent, { type: "final" }>
      expect(final.type).toBe("final")
      const { answer, profile, usage, execution } = final.result
      expect(answer.found).toBe(true)
      expect(answer.text).toContain("24 days")
      expect(answer.claims[0].citations[0]).toMatchObject({ sourceId: handbook.id, page: 1, valid: true, evidence: "text" })
      expect(answer.keyPages).toEqual([{ sourceId: handbook.id, sourceName: "handbook.pdf", page: 1 }])
      expect(answer.verification).toMatchObject({ verdict: "same", revisedFrom: null })
      expect(checked[0]).toMatchObject({ answer: { found: true, text: answer.text, claims: answer.claims, keyPages: answer.keyPages, verification: null } })
      expect(profile).toEqual({ id: "rag-max-1", hash: manifest.hash, departures: [] })
      expect(execution).toBe("complete")
      expect(usage.calls).toBeGreaterThanOrEqual(4)
      expect(usage.usd).toBeGreaterThan(0)
      expect(await run.result()).toEqual(final.result)
      const snapshot = await run.get()
      expect(snapshot).toMatchObject({ status: "done", lastSeq: events.length, key: "leave-1" })
      expect(snapshot.usage).toEqual(usage)
    })

    test("the same key returns the same run and pays nothing more; other input is a conflict", async () => {
      const first = await kb().ask("How many days of annual leave do full-time staff get?", { key: "leave-1" })
      const before = (await first.get()).usage
      const again = await kb().ask("How many days of annual leave do full-time staff get?", { key: "leave-1" })
      expect(again.id).toBe(first.id)
      await again.result()
      expect((await again.get()).usage).toEqual(before)
      expect(await code(kb().ask("What class is booked for flights?", { key: "leave-1" }))).toBe("conflict")
      expect(await code(kb().ask("How many days of annual leave do full-time staff get?", { key: "leave-1", bestEffort: true }))).toBe("conflict")
    })

    test("a caller attaches again after any event, also when the run has ended", async () => {
      const run = await kb().ask("How many days of annual leave do full-time staff get?", { key: "leave-1" })
      const all = await collect(run.events())
      const tail = await collect(rag().run(run.id).events(all.length - 2))
      expect(tail.map((event) => event.seq)).toEqual([all.length - 1, all.length])
      expect(await collect(rag().run(run.id).events(all.length))).toEqual([])
    })

    test("a question the sources do not answer gives 'not found', not a guess", async () => {
      const result = await (await kb().ask("What is the boiling point of tungsten?", { key: "tungsten" })).result()
      expect(result.answer.found).toBe(false)
      expect(result.answer.claims).toEqual([])
      expect(result.answer.keyPages).toBeNull()
      expect(result.answer.verification).toBeNull()
      expect((await collect(rag().run((await kb().ask("What is the boiling point of tungsten?", { key: "tungsten" })).id).events())).some((event) => event.type === "checked")).toBe(false)
    })

    test("options that leave the measured profile are recorded as departures", async () => {
      const result = await (await kb().ask("What class is booked for short flights?", { key: "flights-departures", bestEffort: true, answerModel: "test/other-answer-model" })).result()
      expect(result.profile.departures).toEqual(["answerModel=test/other-answer-model", "bestEffort"])
      expect(await code(kb().ask("What class is booked for short flights?", { key: "flights-unlisted", answerModel: "test/not-on-the-list" }))).toBe("invalid")
    })

    test("the verify step replaces a wrong answer and rebuilds its claims", async () => {
      const restore = fakeModels.on("answer.verify", () => ({ verdict: "different", answer: "25 days", where: "the first line of the leave policy" }))
      try {
        const result = await (await kb().ask("How many days of annual leave do full-time staff get in a year?", { key: "leave-verify" })).result()
        expect(result.answer.text).toBe("25 days")
        expect(result.answer.verification).toMatchObject({ verdict: "different", where: "the first line of the leave policy" })
        expect(result.answer.verification!.revisedFrom).toContain("24 days")
        expect(result.answer.claims).toEqual([{ text: "25 days", citations: [{ sourceId: handbook.id, sourceName: "handbook.pdf", page: 1, quote: "", valid: true, evidence: "image" }] }])
      } finally {
        restore()
      }
    })

    test("a run that reaches its cost limit stops early and says so", async () => {
      const result = await (await kb().ask("Who approves hotel bookings before travel?", { key: "hotel-limit", maxUsd: 0.00001 })).result()
      expect(result.execution).toBe("partial")
      expect(result.partialReason).toContain("cost limit")
      expect(result.answer.found).toBe(true)
      expect(result.answer.keyPages).toBeNull()
    })

    test("an ask needs a key and a question, and named sources must be ready", async () => {
      expect(await code(kb().ask("A question", { key: "" }))).toBe("invalid")
      expect(await code(kb().ask("  ", { key: "empty-question" }))).toBe("invalid")
      expect(await code(kb().ask("A question", { key: "unknown-source", sources: ["00000000-0000-4000-8000-000000000000"] }))).toBe("not_found")
      expect(await code(rag().run("00000000-0000-4000-8000-000000000000").get())).toBe("not_found")
    })

    test("an empty knowledge base answers 'not found' without a model call", async () => {
      const result = await (await rag().knowledgeBase(`empty-${name}`).ask("Anything?", { key: "empty" })).result()
      expect(result.answer.found).toBe(false)
      expect(result.usage.calls).toBe(0)
    })

    test("the tools for a consumer's model: an ask completes the reply, and a replayed call is the same run", async () => {
      const tools = sourceTools(kb(), { turnKey: `reply-${name}` })
      const seen: string[] = []
      const first = await tools.ask_sources.execute({ question: "What class is booked for flights shorter than 6 hours?" }, { toolCallId: "call-1", onRunEvent: (event) => seen.push(event.type) })
      expect(first.completesReply).toBe(true)
      expect(first.output.answer.text).toContain("Economy class")
      expect(seen.at(-1)).toBe("final")
      const replay = await tools.ask_sources.execute({ question: "What class is booked for flights shorter than 6 hours?" }, { toolCallId: "call-1" })
      expect(replay.runId).toBe(first.runId)
      expect(replay.usage).toEqual(first.usage)

      const listed = await tools.list_sources.execute({}, { toolCallId: "call-2" })
      expect(listed.output.sources).toEqual([{ id: handbook.id, name: "handbook.pdf", pages: 2, status: "ready" }])
      const found = await tools.search_sources.execute({ query: "hotel bookings approval", source_id: handbook.id }, { toolCallId: "call-3" })
      expect(found.completesReply).toBe(false)
      expect(found.output.passages.some((passage) => passage.text.includes("line manager"))).toBe(true)
      const read = await tools.read_pages.execute({ source_id: handbook.id, from: 2 }, { toolCallId: "call-4" })
      expect(read.output.pages[0].text).toContain("Economy class")
      const viewed = await tools.view_page.execute({ source_id: handbook.id, page: 1 }, { toolCallId: "call-5" })
      expect(viewed.output.base64.startsWith("/9j/")).toBe(true)
      const missing = await tools.ask_sources.execute({ question: "What is the boiling point of tungsten?" }, { toolCallId: "call-6" })
      expect(missing.output.answer.found).toBe(false)
      expect(missing.completesReply).toBe(false)
    })

    test("tools limited to some sources cannot reach another source", async () => {
      const other = await kb().sources.add({ name: "security.pdf", bytes: OTHER })
      await collect(kb().sources.events(other.id))
      const tools = sourceTools(kb(), { turnKey: `scoped-${name}`, sources: [handbook.id] })
      expect((await tools.list_sources.execute({}, { toolCallId: "c1" })).output.sources.map((source) => source.name)).toEqual(["handbook.pdf"])
      expect(await code(tools.search_sources.execute({ query: "badge", source_id: other.id }, { toolCallId: "c2" }))).toBe("not_found")
      expect(await code(tools.read_pages.execute({ source_id: other.id, from: 1 }, { toolCallId: "c3" }))).toBe("not_found")
      const scoped = await tools.search_sources.execute({ query: "visitors badge data centre" }, { toolCallId: "c4" })
      expect(scoped.output.passages.every((passage) => passage.sourceName === "handbook.pdf")).toBe(true)
      const wide = await kb().search("visitors badge data centre")
      expect(wide.context.passages.some((passage) => passage.sourceName === "security.pdf")).toBe(true)
    })

    test("a removed source is gone from the list and from search", async () => {
      const other = (await kb().sources.list()).find((source) => source.name === "security.pdf")!
      const { usage } = await kb().sources.remove(other.id)
      expect(usage.calls).toBeGreaterThan(0)
      expect((await kb().sources.list()).map((source) => source.name)).toEqual(["handbook.pdf"])
      expect((await kb().search("visitors badge data centre")).context.passages.every((passage) => passage.sourceName === "handbook.pdf")).toBe(true)
      expect(await code(kb().sources.get(other.id))).toBe("not_found")
      expect(await code(collect(kb().sources.events(other.id)))).toBe("not_found")
    })

    test("a removed knowledge base is empty", async () => {
      const base = rag().knowledgeBase(`removed-${name}`)
      const source = await base.sources.add({ name: "security.pdf", bytes: OTHER })
      await collect(base.sources.events(source.id))
      await base.remove()
      expect(await base.sources.list()).toEqual([])
      expect((await base.search("badge")).context.passages).toEqual([])
    })
  })
}

describe("API keys", () => {
  const url = () => `http://127.0.0.1:${server.port}`

  test("no key or an unknown key is refused", async () => {
    expect((await fetch(`${url()}/v1/profile`)).status).toBe(401)
    expect(await code(createRagClient({ url: url(), apiKey: "rag_unknown" }).profile())).toBe("unauthorized")
    expect((await fetch(`${url()}/health`)).status).toBe(200)
  })

  test("a key reaches only its knowledge bases, and only their runs", async () => {
    const { key } = await createKey("one knowledge base", ["keys-allowed"])
    const client = createRagClient({ url: url(), apiKey: key })
    expect(await client.knowledgeBase("keys-allowed").sources.list()).toEqual([])
    expect(await code(client.knowledgeBase("contract-http").sources.list())).toBe("forbidden")
    const foreign = await createRag().knowledgeBase("contract-http").ask("How many days of annual leave do full-time staff get?", { key: "leave-1" })
    expect(await code(client.run(foreign.id).get())).toBe("not_found")
    expect(await code(collect(client.run(foreign.id).events()))).toBe("not_found")
  })
})
