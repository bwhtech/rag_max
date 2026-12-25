import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { RagError, type Page, type Rect, type Source, type SourceEvent, type SourceEventBody, type SourceFile, type Usage } from "@ragmax/client"
import { paths } from "../config"
import { sql } from "../db"
import { NO_USAGE, usageOf, usageOfMany } from "../models/usage"
import type { OfficePage } from "../reading/office/blocks"
import { convertOffice } from "../reading/office/convert"
import { OfficePages } from "../reading/office/pages"
import { isLockedOrOldOffice, officeKind } from "../reading/office/zip"
import { Pdf, type SourcePages } from "../reading/pdf"
import { append, close, drop, follow } from "../runs/journal"

/** Knowledge bases and their sources: the rows, the stored files and each source's state. The worker (worker.ts)
 * moves a source from queued to ready. */

export const stream = (sourceId: string) => `source:${sourceId}`
export const operation = (sourceId: string) => `source:${sourceId}`
const ENDS = ["ready", "failed", "removed"]

/** Adds an event to a source's journal. */
export function emit(sourceId: string, event: SourceEventBody) {
  append(stream(sourceId), event)
}

/** Sources removed while the worker may still hold them. The worker checks this before it writes. */
export const removed = new Set<string>()

export async function ensureKnowledgeBase(id: string) {
  if (!id.trim() || id.length > 200) throw new RagError({ code: "invalid", message: "A knowledge base id has 1 to 200 characters.", retryable: false })
  await sql`insert into knowledge_bases (id) values (${id}) on conflict (id) do nothing`
}

export async function removeKnowledgeBase(id: string) {
  const sources = await sql`select id::text from sources where knowledge_base = ${id}`
  for (const source of sources) await removeSource(id, source.id)
  const runs = await sql`select id::text from runs where knowledge_base = ${id}`
  await drop(runs.map((run: any) => `run:${run.id}`))
  await sql`delete from knowledge_bases where id = ${id}`
}

export async function addSource(knowledgeBase: string, file: SourceFile): Promise<Source> {
  const bytes = file.bytes instanceof Blob ? new Uint8Array(await file.bytes.arrayBuffer()) : new Uint8Array(file.bytes as ArrayBuffer)
  const name = file.name.trim()
  if (!name) throw new RagError({ code: "invalid", message: "The file has no name.", retryable: false })
  const officePages = officeKind(bytes) ? await convertOffice(name, bytes) : null
  const pages = officePages?.length ?? countPdfPages(name, bytes)
  await ensureKnowledgeBase(knowledgeBase)
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  // The same file twice in one knowledge base is one source.
  const [created] = await sql`
    insert into sources (knowledge_base, name, sha256, pages, bytes, stage) values (${knowledgeBase}, ${name}, ${sha}, ${pages}, ${bytes.length}, 'Waiting')
    on conflict (knowledge_base, sha256) do nothing returning *`
  if (!created) {
    const [existing] = await sql`select * from sources where knowledge_base = ${knowledgeBase} and sha256 = ${sha}`
    return toSource(existing, await usageOf(operation(existing.id)))
  }
  mkdirSync(dirname(paths.file(created.id)), { recursive: true })
  if (officePages) await Bun.write(paths.officePages(created.id), JSON.stringify(officePages))
  else await Bun.write(paths.file(created.id), bytes)
  emit(created.id, { type: "progress", status: "queued", progress: 0, stage: "Waiting" })
  return toSource(created, { ...NO_USAGE })
}

function countPdfPages(name: string, bytes: Uint8Array) {
  if (isLockedOrOldOffice(bytes)) throw new RagError({ code: "invalid", message: `${name} has a password or an old Office format. Save it as .docx or .xlsx without a password.`, retryable: false })
  if (new TextDecoder().decode(bytes.subarray(0, 1024)).indexOf("%PDF-") < 0) throw new RagError({ code: "invalid", message: `${name} is not a PDF, Word (.docx) or Excel (.xlsx) file.`, retryable: false })
  let pages: number
  try {
    const pdf = new Pdf(bytes)
    pages = pdf.pageCount
    pdf.destroy()
  } catch {
    throw new RagError({ code: "invalid", message: `${name} cannot be opened as a PDF.`, retryable: false })
  }
  if (!pages) throw new RagError({ code: "invalid", message: `${name} has no pages.`, retryable: false })
  return pages
}

async function row(knowledgeBase: string, sourceId: string) {
  const [found] = isUuid(sourceId) ? await sql`select * from sources where id = ${sourceId} and knowledge_base = ${knowledgeBase}` : []
  if (!found) throw new RagError({ code: "not_found", message: `No source ${sourceId} in knowledge base ${knowledgeBase}.`, retryable: false })
  return found
}

export async function getSource(knowledgeBase: string, sourceId: string): Promise<Source> {
  const found = await row(knowledgeBase, sourceId)
  return toSource(found, await usageOf(operation(found.id)))
}

export async function listSources(knowledgeBase: string): Promise<Source[]> {
  const rows = await sql`select * from sources where knowledge_base = ${knowledgeBase} order by created_at, id`
  const usage = await usageOfMany(rows.map((source: any) => operation(source.id)))
  return rows.map((source: any) => toSource(source, usage.get(operation(source.id)) ?? { ...NO_USAGE }))
}

export async function retrySource(knowledgeBase: string, sourceId: string): Promise<Source> {
  const found = await row(knowledgeBase, sourceId)
  if (found.status === "failed") {
    await sql`update sources set status = 'queued', stage = 'Waiting', error = null where id = ${found.id} and status = 'failed'`
    emit(found.id, { type: "progress", status: "queued", progress: found.progress, stage: "Waiting" })
  }
  return getSource(knowledgeBase, sourceId)
}

export async function removeSource(knowledgeBase: string, sourceId: string): Promise<{ usage: Usage }> {
  const found = await row(knowledgeBase, sourceId)
  const usage = await usageOf(operation(found.id))
  removed.add(found.id)
  await sql`delete from sources where id = ${found.id}`
  await removeFiles(found.id)
  emit(found.id, { type: "removed" })
  await drop([stream(found.id)])
  return { usage }
}

export async function removeFiles(sourceId: string) {
  await Bun.$`rm -rf ${paths.pages(sourceId)} ${paths.file(sourceId)} ${paths.officePages(sourceId)}`.quiet().nothrow()
}

export function sourceEvents(sourceId: string, after = 0) {
  return follow<SourceEventBody>(stream(sourceId), after, ENDS) as AsyncGenerator<SourceEvent>
}

/** The ready sources of a knowledge base, oldest first: all of them, or the named ones. A named source that is
 * missing or not ready is an error, so an answer never quietly leaves a source out. */
export async function readySources(knowledgeBase: string, only?: string[]): Promise<{ id: string; name: string }[]> {
  if (only && !only.length) return []
  if (!only) return sql`select id::text, name from sources where knowledge_base = ${knowledgeBase} and status = 'ready' order by created_at, id`
  const rows = only.every(isUuid) ? await sql`select id::text, name, status from sources where knowledge_base = ${knowledgeBase} and id in ${sql(only)} order by created_at, id` : []
  const missing = only.filter((id) => !rows.some((source: any) => source.id === id))
  if (missing.length) throw new RagError({ code: "not_found", message: `No source ${missing.join(", ")} in knowledge base ${knowledgeBase}.`, retryable: false })
  const waiting = rows.filter((source: any) => source.status !== "ready")
  if (waiting.length) throw new RagError({ code: "not_ready", message: `Not ready yet: ${waiting.map((source: any) => source.name).join(", ")}.`, retryable: true })
  return rows.map((source: any) => ({ id: source.id, name: source.name }))
}

const MOST_PAGES_A_CALL = 20

/** The text of pages `from` to `to`: the vision reading where the page has one, else the text layer. */
export async function readPages(knowledgeBase: string, sourceId: string, from: number, to = from): Promise<Page[]> {
  const source = await row(knowledgeBase, sourceId)
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) throw new RagError({ code: "invalid", message: "Give pages as whole numbers, from 1, with `to` not before `from`.", retryable: false })
  if (to - from + 1 > MOST_PAGES_A_CALL) throw new RagError({ code: "invalid", message: `At most ${MOST_PAGES_A_CALL} pages a call.`, retryable: false })
  const rows = await sql`
    select page, text_markdown, vision_markdown, width, height from pages
    where source_id = ${source.id} and page between ${from} and ${to} order by page`
  if (!rows.length) throw new RagError({ code: "not_found", message: `${source.name} has no page ${from}${to > from ? ` to ${to}` : ""} that is read yet (it has ${source.pages} pages).`, retryable: false })
  return rows.map((page: any) => {
    const vision = Boolean(page.vision_markdown)
    return { sourceId: source.id, sourceName: source.name, page: page.page, text: vision ? page.vision_markdown : page.text_markdown, reading: vision ? ("vision" as const) : ("text" as const), width: page.width, height: page.height }
  })
}

export async function openSource(sourceId: string): Promise<SourcePages> {
  const office = Bun.file(paths.officePages(sourceId))
  if (await office.exists()) return new OfficePages((await office.json()) as OfficePage[])
  return new Pdf(await Bun.file(paths.file(sourceId)).arrayBuffer())
}

// Highlights come in bursts for one source, so the last few sources stay open.
const open = new Map<string, SourcePages>()
async function reopen(sourceId: string) {
  const cached = open.get(sourceId)
  if (cached) return cached
  const pages = await openSource(sourceId)
  open.set(sourceId, pages)
  if (open.size > 3) {
    const [oldest] = open.keys()
    open.get(oldest)!.destroy()
    open.delete(oldest)
  }
  return pages
}

export async function pageImage(knowledgeBase: string, sourceId: string, page: number, highlight?: string): Promise<{ bytes: Uint8Array; highlight: Rect[] }> {
  const source = await row(knowledgeBase, sourceId)
  const file = Bun.file(paths.image(source.id, page))
  if (!Number.isInteger(page) || !(await file.exists())) throw new RagError({ code: "not_found", message: `${source.name} has no image of page ${page} yet.`, retryable: false })
  const rects = highlight?.trim() ? (await reopen(source.id)).highlight(page, highlight) : []
  return { bytes: new Uint8Array(await file.arrayBuffer()), highlight: rects }
}

/** Tells the journal and the caches that a source reached its end. */
export async function ended(sourceId: string) {
  open.get(sourceId)?.destroy()
  open.delete(sourceId)
  await close(stream(sourceId))
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export function toSource(source: any, usage: Usage): Source {
  return {
    id: source.id,
    knowledgeBase: source.knowledge_base,
    name: source.name,
    pages: source.pages,
    bytes: Number(source.bytes),
    status: source.status,
    progress: source.progress,
    stage: source.stage,
    error: source.error,
    usage,
    createdAt: new Date(source.created_at).toISOString(),
    readyAt: source.ready_at ? new Date(source.ready_at).toISOString() : null,
  }
}
