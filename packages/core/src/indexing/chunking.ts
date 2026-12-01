import { continues, endsCleanly, normalize, splitTokens, tokens } from "../text"

/** Where a chunk's text came from: the PDF text layer, or the vision model's reading of the page. */
export type Reading = "text" | "vision"

export type PageRow = {
  page: number
  text_layer: string
  text_markdown: string
  vision_markdown: string | null
  /** Set when the vision policy picks the page (see reading/vision-policy.ts). */
  vision_reason?: string | null
}
export type Chunk = {
  page: number
  ordinal: number
  reading: Reading
  section: string
  parentKey: string
  text: string
  breadcrumb: string
  tokens: number
}

const PARENT_TOKENS = 1200

/** Bump when chunking or search text changes, so sources indexed by the old code are indexed again (sources/worker.ts).
 * The numbers continue the playground's:
 * 3: table rows are also indexed with their column names.
 * 5: only lines at the top or bottom of a page count as running headers and footers, and they stay searchable. */
export const CHUNKER_VERSION = 5

/** Splits a source's pages into chunks and groups them into parents: the text layer for every page, and the vision
 * reading too where the vision policy picked the page. */
export function chunkDocument(docName: string, pages: PageRow[], chunkTokens: number): Chunk[] {
  const text = withParents(chunkReading(docName, pages, chunkTokens, "text"))
  const picked = pages.filter((page) => page.vision_reason && page.vision_markdown)
  return [...text, ...withParents(chunkReading(docName, picked, chunkTokens, "vision"))]
}

function chunkReading(docName: string, pages: PageRow[], chunkTokens: number, reading: Reading) {
  const texts = pages.map((page) => (reading === "vision" ? (page.vision_markdown ?? "") : page.text_markdown))
  const running = runningLines(texts)
  const stripped = texts.map((text, index) => clean(text, running, pages[index].page))
  const cleaned = stripped.map((page) => page.text)
  joinPageSeams(cleaned)
  const chunks: Chunk[] = []
  let section = docName
  pages.forEach((page, index) => {
    const text = cleaned[index]
    const heading = text.match(/^#{1,4}\s+(.+)$/m)?.[1]
    if (heading) section = heading.replace(/[*_<>#]/g, "").trim().slice(0, 180)
    const bodies = paragraphChunks(text, chunkTokens)
    bodies.forEach((body, ordinal) => {
      if (normalize(body).length < 30) return
      // The removed header and footer lines stay in the search text: on a form or a lab report they name the person or the case.
      const edges = stripped[index].dropped.join("; ").slice(0, 240)
      const breadcrumb = `${docName}. Section: ${section}. PDF page ${page.page}.${edges ? ` Page header and footer: ${edges}.` : ""}`
      chunks.push({ page: page.page, ordinal, reading, section, parentKey: "", text: body, breadcrumb, tokens: tokens(body) })
    })
  })
  return chunks
}

/** Running headers often carry the page number, so digits do not count. */
export function lineKey(line: string) {
  return normalize(line).replace(/\d+/g, "#")
}

/** Lines on at least 30% of pages are running headers or footers. */
export function repeatedLines(texts: string[]) {
  const counts = new Map<string, number>()
  for (const text of texts) {
    for (const line of new Set(text.split("\n").map(lineKey).filter((row) => row.length > 3))) counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  const threshold = Math.max(3, texts.length * 0.3)
  return new Set([...counts].filter(([, count]) => count >= threshold).map(([line]) => line))
}

const EDGE_LINES = 4
const RUNNING_LETTERS = 4

/** Running headers and footers: lines among the first or last four of a page, on at least 30% of pages. A line in
 * the body is never one, however often it repeats: on forms, statements and lab reports the repeated lines are the
 * content ("Negative", a table row, a number). A line needs four letters to count, so bare numbers never match. */
export function runningLines(texts: string[]) {
  const counts = new Map<string, number>()
  for (const text of texts) {
    const lines = text.split("\n")
    const { top, bottom } = edgeIndexes(lines)
    const keys = new Set([...top, ...bottom].map((i) => lines[i]).filter(canRun).map(lineKey))
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const threshold = Math.max(3, texts.length * 0.3)
  return new Set([...counts].filter(([, count]) => count >= threshold).map(([line]) => line))
}

function canRun(line: string) {
  return !line.trim().startsWith("|") && (lineKey(line).match(/\p{L}/gu)?.length ?? 0) >= RUNNING_LETTERS
}

/** The indexes of the first and last four lines that have text, each from the page edge inward. */
function edgeIndexes(lines: string[]) {
  const filled = lines.map((line, i) => (line.trim() ? i : -1)).filter((i) => i >= 0)
  return { top: filled.slice(0, EDGE_LINES), bottom: filled.slice(-EDGE_LINES).reverse() }
}

/** Drops the running lines that form an unbroken block at the top or the bottom of the page. The first line that is
 * not a running line ends the block, so content between two footers is never taken for one. */
function clean(text: string, running: Set<string>, page: number) {
  const lines = text.split("\n")
  const { top, bottom } = edgeIndexes(lines)
  const drop = new Set<number>()
  for (const edge of [top, bottom]) {
    for (const i of edge) {
      if (normalize(lines[i]) === String(page)) continue
      if (!canRun(lines[i]) || !running.has(lineKey(lines[i]))) break
      drop.add(i)
    }
  }
  const dropped = [...drop].sort((x, y) => x - y).map((i) => lines[i].replace(/[*_#]/g, "").trim())
  const kept = lines.filter((line, i) => !drop.has(i) && normalize(line) !== String(page))
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), dropped }
}

/** A sentence cut by a page break: the next page starts in lowercase and the page before does not end cleanly. The
 * rest of the sentence moves back to the page where it starts, so no chunk begins mid-sentence. */
function joinPageSeams(texts: string[]) {
  for (let i = 1; i < texts.length; i++) {
    if (!texts[i - 1] || endsCleanly(texts[i - 1]) || !/^[a-z]/.test(texts[i].trimStart())) continue
    const rest = texts[i].match(/^[\s\S]{0,600}?[.?!;](?=\s|$)/)?.[0]
    if (!rest) continue
    texts[i - 1] = `${texts[i - 1].trimEnd()} ${rest.trim()}`
    texts[i] = texts[i].slice(rest.length).trim()
  }
}

/** Paragraph packing up to the target size, cutting only between sentences, list items or table rows.
 * - Blocks that a PDF line gap split mid-sentence are joined first.
 * - A block over the limit is split at sentence ends; only a single sentence over the limit is cut by tokens.
 * - A part that carries on from the one before (a lowercase start, a list item, or after a colon) may grow the
 *   chunk past the target, up to the limit, so a rule stays with its conditions. */
function paragraphChunks(text: string, target: number) {
  const limit = Math.round(target * 1.85)
  const blocks: string[] = []
  for (const block of text.split(/\n\s*\n/)) {
    const previous = blocks.at(-1)
    if (previous && !endsCleanly(previous) && /^[a-z]/.test(block.trimStart())) blocks[blocks.length - 1] = `${previous.trimEnd()} ${block.trim()}`
    else blocks.push(block)
  }
  const parts: string[] = []
  for (const block of blocks) {
    if (block.includes("|") && block.split("\n").length > 2) parts.push(...splitTable(block, limit))
    else if (tokens(block) > limit) parts.push(...splitSentences(block, limit))
    else parts.push(block)
  }
  const result: string[] = []
  let current: string[] = []
  for (const part of parts) {
    const size = tokens([...current, part].join("\n\n"))
    const carriesOn = continues(part) || /:\s*$/.test(current.at(-1) ?? "")
    if (current.length && size > target && !(carriesOn && size <= limit)) {
      result.push(current.join("\n\n"))
      current = []
    }
    current.push(part)
  }
  if (current.length) result.push(current.join("\n\n"))
  return result
}

/** Sentences packed up to the limit. */
function splitSentences(block: string, limit: number) {
  const sentences = block.split(/(?<=[.?!;])\s+(?=[A-Z(“"•\-\d])/)
  const result: string[] = []
  let current = ""
  for (const sentence of sentences) {
    if (tokens(sentence) > limit) {
      if (current) result.push(current)
      result.push(...splitTokens(sentence, limit, 45))
      current = ""
    } else if (current && tokens(`${current} ${sentence}`) > limit) {
      result.push(current)
      current = sentence
    } else current = current ? `${current} ${sentence}` : sentence
  }
  if (current) result.push(current)
  return result
}

function splitTable(block: string, limit: number) {
  const lines = block.split("\n")
  if (tokens(block) <= limit) return [block]
  const header = lines.slice(0, 2)
  const result: string[] = []
  let group = [...header]
  for (const row of lines.slice(2)) {
    if (group.length > 2 && tokens([...group, row].join("\n")) > limit) {
      result.push(group.join("\n"))
      group = [...header]
    }
    group.push(row)
  }
  result.push(group.join("\n"))
  return result
}

/** Each row of a Markdown table in the chunk as "Column: value" pairs, one row a line, so a cell can be found by its
 * column name. Search text only; answers quote the original table. Only tables that start with a header and a
 * separator row count: a chunk that starts mid-table has no header, and code blocks hold ASCII drawings. */
export function columnNamedRows(text: string) {
  return tableBlocks(text)
    .flatMap(([header, separator, ...rows]) => (separator && isSeparator(separator) ? rows.filter((row) => !isSeparator(row)).map((row) => namedRow(header, row)) : []))
    .filter(Boolean)
    .join("\n")
}

/** Runs of lines that start with "|", outside code blocks, as cell lists. */
function tableBlocks(text: string) {
  const blocks: string[][][] = []
  let fenced = false
  let current: string[][] = []
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("```")) fenced = !fenced
    if (!fenced && line.trim().startsWith("|")) current.push(tableCells(line))
    else if (current.length) {
      blocks.push(current)
      current = []
    }
  }
  if (current.length) blocks.push(current)
  return blocks
}

function namedRow(header: string[], row: string[]) {
  return row.map((cell, i) => (cell && header[i] ? `${header[i]}: ${cell}` : cell)).filter(Boolean).join("; ")
}

function isSeparator(cells: string[]) {
  return cells.every((cell) => !cell || /^:?-{2,}:?$/.test(cell))
}

function tableCells(line: string) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.replace(/[*_]/g, "").trim())
}

/** Contiguous chunks in one section on adjacent pages, up to 1,200 tokens, share a parent. */
function withParents(chunks: Chunk[]) {
  let parent = 0
  let size = 0
  chunks.forEach((chunk, index) => {
    const previous = chunks[index - 1]
    const length = chunk.tokens + 15
    if (previous && (previous.section !== chunk.section || chunk.page > previous.page + 1 || size + length > PARENT_TOKENS)) {
      parent++
      size = 0
    }
    chunk.parentKey = `${chunk.reading}-${parent}`
    size += length
  })
  return chunks
}
