import { strFromU8, strToU8, zipSync } from "fflate"
import { read, utils, type CellObject, type WorkSheet } from "xlsx"
import { escapeHtml, Unreadable, WIDEST_COLUMN_CHARS, type Block, type Content, type Table } from "./blocks"
import { unpack } from "./zip"

/** A header row stands among a sheet's first rows, under a title at most. */
const HEADER_WITHIN_ROWS = 10
const POINTS_A_CHAR = 5.2
const CELL_PADDING_POINTS = 10

/** Reads a workbook: each sheet that is not hidden, its cells as Excel shows them (dates, currencies, percentages).
 * A formula gives its last saved result. */
export function readXlsx(bytes: Uint8Array): Content {
  // SheetJS unpacks a file without a limit, so it gets the parts that were already unpacked under one.
  const parts = unpack(bytes, (name) => /\.(xml|rels)$/i.test(name))
  for (const name of Object.keys(parts)) if (name.startsWith("xl/worksheets/")) parts[name] = showUnsolvedFormulas(parts[name])
  const workbook = read(zipSync(parts, { level: 0 }), { type: "array", dense: true, cellHTML: false, dateNF: "yyyy-mm-dd" })
  const hidden = new Set(workbook.Workbook?.Sheets?.filter((sheet) => sheet.Hidden).map((sheet) => sheet.name))
  const blocks: Block[] = []
  for (const name of workbook.SheetNames) {
    if (hidden.has(name)) continue
    const rows = readRows(workbook.Sheets[name])
    if (rows.length) blocks.push({ kind: "text", html: `<h2>${escapeHtml(name)}</h2>`, markdown: `## ${name}`, lines: 3, startsPage: true }, ...sheetBlocks(rows))
  }
  if (!blocks.length) throw new Unreadable("has no cells with text or numbers.")
  return { blocks, ownPages: false }
}

/** A formula that no spreadsheet application has worked out yet has no result, and SheetJS makes it a 0. The cell gets
 * the formula as its text, since a wrong number is worse than none. A formula whose result is empty text has type "str". */
function showUnsolvedFormulas(sheet: Uint8Array) {
  const unsolved = /<c\b([^>]*)><f\b[^>]*?(?:\/>|>([^<]*)<\/f>)(?:<v\s*\/>|<v>\s*<\/v>)?<\/c>/g
  return strToU8(
    strFromU8(sheet).replace(unsolved, (cell, attributes: string, formula?: string) => {
      if (/\bt="str"/.test(attributes)) return cell
      return `<c${attributes.replace(/\st="[^"]*"/, "")} t="str"><v>${formula ? `=${formula}` : ""}</v></c>`
    }),
  )
}

/** The rows that have something, with vertically merged labels repeated down each row, and without empty columns. */
function readRows(sheet: WorkSheet): string[][] {
  const range = utils.decode_range(sheet["!ref"] ?? "A1")
  const data = (sheet["!data"] ?? []) as (CellObject | undefined)[][]
  const grid: string[][] = Array.from({ length: range.e.r - range.s.r + 1 }, (_, offset) => {
    const row = data[range.s.r + offset] ?? []
    return Array.from({ length: range.e.c - range.s.c + 1 }, (_, col) => cellText(row[range.s.c + col]))
  })
  for (const merge of sheet["!merges"] ?? []) {
    if (merge.e.r <= merge.s.r) continue
    const label = grid[merge.s.r - range.s.r]?.[merge.s.c - range.s.c]
    if (!label) continue
    for (let r = merge.s.r + 1; r <= merge.e.r; r++) {
      const row = grid[r - range.s.r]
      if (row && !row[merge.s.c - range.s.c]) row[merge.s.c - range.s.c] = label
    }
  }
  const rows = grid.filter((row) => row.some(Boolean))
  const used = new Set(rows.flatMap((row) => row.flatMap((text, column) => (text ? [column] : []))))
  const columns = [...used].sort((a, b) => a - b)
  return rows.map((row) => columns.map((column) => row[column] ?? ""))
}

function cellText(cell: CellObject | undefined) {
  if (cell?.v === undefined) return ""
  return (cell.w ?? String(cell.v)).trim()
}

function sheetBlocks(rows: string[][]): Block[] {
  const line = (row: string[]): Block => {
    const text = row.filter(Boolean).join("  ")
    return { kind: "text", html: `<p>${escapeHtml(text)}</p>`, markdown: text, lines: 1.6 }
  }
  const header = findHeader(rows)
  if (header < 0 || header === rows.length - 1) return rows.map(line)
  const table: Table = { columns: rows[header], width: tableWidth(rows.slice(header)) }
  return [...rows.slice(0, header).map(line), ...rows.slice(header + 1).map((row): Block => ({ kind: "row", table, cells: row.map((text) => ({ text })) }))]
}

function findHeader(rows: string[][]) {
  const filled = (row: string[]) => row.filter(Boolean).length
  const widest = rows.slice(0, 50).reduce((most, row) => Math.max(most, filled(row)), 0)
  if (widest < 2) return -1
  const threshold = Math.max(2, Math.ceil(widest * 0.7))
  const limit = Math.min(HEADER_WITHIN_ROWS, rows.length - 1)
  for (let i = 0; i < limit; i++) {
    const row = rows[i]
    if (filled(row) < threshold) continue
    if (row.some((cell) => cell && isDataValue(cell))) return -1
    return i
  }
  return -1
}

/** Values that belong in a data or key-value row rather than a column header (amounts, dates, percentages, "Key:" labels). */
function isDataValue(text: string) {
  if (/:\s*$/.test(text)) return true
  if (/^(19|20)\d{2}$/.test(text)) return false
  return /^[₹$€£¥+-]?\s*\d[\d,./:-]*%?$/.test(text) || /^(?:INR|USD|EUR|GBP|AUD|CAD|SGD|AED)\s+[\d,.]+/i.test(text)
}

function tableWidth(rows: string[][]) {
  const chars = rows[0].map(() => 3)
  for (const row of rows) row.forEach((text, column) => (chars[column] = Math.max(chars[column], Math.min(text.length, WIDEST_COLUMN_CHARS))))
  return chars.reduce((width, count) => width + count * POINTS_A_CHAR + CELL_PADDING_POINTS, 0)
}
