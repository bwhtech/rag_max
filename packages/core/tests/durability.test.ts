// What must hold across a restart of the server.
import { beforeAll, expect, test } from "bun:test"
import { createRag, migrate, sql } from "../src"
import { recover } from "../src/runs/runs"
import { worker } from "../src/sources/worker"
import { makePdf } from "../src/testing"

beforeAll(async () => {
  await migrate()
  await sql`delete from knowledge_bases where id like 'durability-%'`
})

test("a run that was in progress when the server stopped is failed as interrupted and is not repeated", async () => {
  await sql`insert into knowledge_bases (id) values ('durability-runs')`
  const [row] = await sql`
    insert into runs (knowledge_base, key, input_hash, question, input, status)
    values ('durability-runs', 'k1', 'h', 'A question?', '{}'::jsonb, 'running') returning id::text`
  const callsBefore = (await sql`select count(*)::int as n from model_calls`)[0].n
  await recover()
  const run = createRag().run(row.id)
  const snapshot = await run.get()
  expect(snapshot.status).toBe("failed")
  expect(snapshot.error).toMatchObject({ code: "interrupted", retryable: true })
  const events = []
  for await (const event of run.events()) events.push(event)
  expect(events.map((event) => event.type)).toEqual(["failed"])
  expect((await sql`select count(*)::int as n from model_calls`)[0].n).toBe(callsBefore)
})

test("a source that was in progress when the server stopped is read on, and pages that were read are kept", async () => {
  const rag = createRag()
  const kb = rag.knowledgeBase("durability-sources")
  const source = await kb.sources.add({ name: "two-pages.pdf", bytes: makePdf([["Page one says the fee is 40 dollars for each visit."], ["Page two says the fee is waived for members."]]) })
  // As if the last process stopped after it read page 1: the page is stored with a mark that a new read would lose.
  await sql`update sources set status = 'reading', progress = 0.4 where id = ${source.id}`
  await sql`insert into pages (source_id, page, text_layer, text_markdown) values (${source.id}, 1, 'kept', 'Page one, as it was read before the restart, says the fee is 40 dollars.')`
  await worker.start()
  await worker.idle()
  worker.stop()
  expect((await kb.sources.get(source.id)).status).toBe("ready")
  const pages = await kb.readPages(source.id, { from: 1, to: 2 })
  expect(pages[0].text).toContain("as it was read before the restart")
  expect(pages[1].text).toContain("waived for members")
})
