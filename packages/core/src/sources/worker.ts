import { mkdirSync } from "node:fs"
import { RagError } from "@ragmax/client"
import { config, paths } from "../config"
import { sql } from "../db"
import { buildIndex } from "../indexing/build"
import { CHUNKER_VERSION } from "../indexing/chunking"
import { withOperation } from "../models/usage"
import { emptyUsage } from "../models/port"
import { PROFILE } from "../profile"
import { normalizeCard, readPageWithVision } from "../reading/page-reader"
import type { SourcePages } from "../reading/pdf"
import { visionReason } from "../reading/vision-policy"
import { numbersIn, pool } from "../text"
import { emit, ended, getSource, openSource, operation, removed, removeFiles } from "./sources"

const TICK_MS = 1500
/** Reading is the first 80% of a source's progress, the index build the rest. */
const READING_SHARE = 0.8

/** The source worker: an in-process queue over the sources table. Work continues after a restart, because the state
 * lives in Postgres: pages that were read are not read again. */
class Worker {
  private running = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined

  async start() {
    // Sources that the last process left in progress, and ready ones that an older chunker indexed.
    await sql`update sources set status = 'queued' where status in ('reading', 'indexing')`
    await sql`update sources set status = 'queued', stage = 'Waiting to be indexed again' where status = 'ready' and index_version < ${CHUNKER_VERSION}`
    this.timer = setInterval(() => this.tick().catch((error) => console.error("source worker:", error)), TICK_MS)
  }

  stop() {
    clearInterval(this.timer)
  }

  /** Resolves when no source is queued or in progress. For tests and scripts. */
  async idle() {
    for (;;) {
      await this.tick()
      const [{ busy }] = await sql`select count(*)::int as busy from sources where status in ('queued', 'reading', 'indexing')`
      if (!busy && !this.running.size) return
      await Bun.sleep(50)
    }
  }

  private async tick() {
    if (this.running.size >= config.sourceConcurrency) return
    const rows = await sql`select id::text from sources where status = 'queued' order by created_at limit ${config.sourceConcurrency}`
    for (const { id } of rows) {
      if (this.running.has(id) || this.running.size >= config.sourceConcurrency) continue
      this.running.add(id)
      withOperation(operation(id), () => ingest(id))
        .catch((error) => console.error(`source ${id}:`, error))
        .finally(() => this.running.delete(id))
    }
  }
}

export const worker = new Worker()

/** Runs one queued source to the end: read its pages, then build its index. */
async function ingest(id: string) {
  const [source] = await sql`select * from sources where id = ${id}`
  if (!source) return
  let lastEvent = 0
  const report = async (status: "reading" | "indexing", progress: number, stage: string) => {
    await sql`update sources set status = ${status}, progress = ${progress}, stage = ${stage} where id = ${id}`
    // At most one progress event a second, so a long source does not fill the journal.
    if (Date.now() - lastEvent < 1000) return
    lastEvent = Date.now()
    emit(id, { type: "progress", status, progress, stage })
  }
  try {
    await sql`update sources set error = null where id = ${id}`
    await report("reading", source.progress, "Reading pages")
    await readPages(id, source.pages, report)
    if (removed.has(id)) return
    lastEvent = 0
    await report("indexing", READING_SHARE, "Building the index")
    await buildIndex(id, (fraction, stage) => report("indexing", READING_SHARE + (1 - READING_SHARE) * fraction, stage))
    if (removed.has(id)) return
    await sql`update sources set status = 'ready', progress = 1, stage = null, index_version = ${CHUNKER_VERSION}, ready_at = now() where id = ${id}`
    emit(id, { type: "ready", source: await getSource(source.knowledge_base, id) })
  } catch (error) {
    if (removed.has(id)) return
    const message = String(error instanceof Error ? error.message : error)
    await sql`update sources set status = 'failed', error = ${message} where id = ${id}`
    emit(id, { type: "failed", error: message })
  } finally {
    // A source removed while it was in progress: its row is gone; take away what this run wrote after that.
    if (removed.has(id)) {
      await removeFiles(id)
      removed.delete(id)
    }
    await ended(id)
  }
}

/** Pages run in parallel; progress is saved as they finish. */
async function readPages(id: string, pageCount: number, report: (status: "reading", progress: number, stage: string) => Promise<void>) {
  mkdirSync(paths.pages(id), { recursive: true })
  const pages = await openSource(id)
  const done = new Set((await sql`select page from pages where source_id = ${id}`).map((r: any) => r.page))
  const todo = Array.from({ length: pageCount }, (_, i) => i + 1).filter((page) => !done.has(page))
  let finished = done.size
  let read = 0
  try {
    await pool(todo, config.pageConcurrency, async (page) => {
      if (removed.has(id)) return
      const vision = await readPage(pages, id, page)
      finished++
      if (vision) read++
      await report("reading", (READING_SHARE * finished) / pageCount, `Read ${finished}/${pageCount} pages, ${read} with vision`)
    })
  } finally {
    pages.destroy()
  }
}

/** One page: its text layer and its image, and a vision read when the vision policy picks the page. */
async function readPage(pages: SourcePages, id: string, page: number) {
  const extracted = pages.extract(page)
  const layout = pages.layout(page)
  const reason = visionReason(layout)
  const image = pages.render(page, PROFILE.index.renderDpi)
  await Bun.write(paths.image(id, page), image)
  const vision = reason ? await readWithRetry(page, extracted.text, image) : null
  const disagreement = vision ? numbersDisagree(extracted.text, vision.markdown) : false
  if (removed.has(id)) return false
  await sql`
    insert into pages (source_id, page, text_layer, text_markdown, vision_markdown, card, disagreement, width, height, image_share, vision_reason)
    values (${id}, ${page}, ${extracted.text}, ${extracted.markdown}, ${vision?.markdown ?? null}, ${(vision?.card ?? null) as any}::jsonb,
      ${disagreement}, ${extracted.width}, ${extracted.height}, ${layout.imageShare}, ${reason})
    on conflict (source_id, page) do update set text_layer = excluded.text_layer, text_markdown = excluded.text_markdown,
      vision_markdown = excluded.vision_markdown, card = excluded.card, disagreement = excluded.disagreement,
      image_share = excluded.image_share, vision_reason = excluded.vision_reason`
  return Boolean(vision)
}

/** Two tries, then the page keeps only its text layer, so one bad reply does not fail the source. */
async function readWithRetry(page: number, text: string, image: Uint8Array) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await readPageWithVision(PROFILE.index.readModel, page, text, image)
    } catch (error) {
      // The spend cap is not a bad reply: the source fails with that reason and can be tried again.
      if (error instanceof RagError) throw error
      console.warn(`vision read page ${page}:`, error instanceof Error ? error.message : error)
    }
  }
  return { markdown: "", card: normalizeCard({}), usage: emptyUsage() }
}

/** The two readings disagree when the text layer has numbers the vision read lacks, or the reverse. */
function numbersDisagree(text: string, vision: string) {
  const a = numbersIn(text)
  const b = numbersIn(vision)
  if (a.size < 3 || b.size < 3) return false
  const shared = [...a].filter((n) => b.has(n)).length
  return shared / Math.max(a.size, b.size) < 0.6
}
