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

/** The rows that have something, without the columns that are empty in all of them. */
function readRows(sheet: WorkSheet): string[][] {
  const range = utils.decode_range(sheet["!ref"] ?? "A1")
  const data = (sheet["!data"] ?? []) as (CellObject | undefined)[][]
  const rows = data.slice(range.s.r, range.e.r + 1).map((row) => Array.from(row ?? [], cellText)).filter((row) => row.some(Boolean))
  const used = new Set(rows.flatMap((row) => row.flatMap((text, column) => (text ? [column] : []))))
  const columns = [...used].sort((a, b) => a - b)
  return rows.map((row) => columns.map((column) => row[column] ?? ""))
}

function cellText(cell: CellObject | undefined) {
  if (cell?.v === undefined) return ""
  return (cell.w ?? String(cell.v)).trim()
}

function sheetBlocks(rows: string[][]): Block[] {
  const filled = (row: string[]) => row.filter(Boolean).length
  const start = rows.slice(0, HEADER_WITHIN_ROWS)
  const widest = start.reduce((most, row) => Math.max(most, filled(row)), 0)
  const header = start.findIndex((row) => filled(row) >= Math.max(2, widest / 2))
  const line = (row: string[]): Block => {
    const text = row.filter(Boolean).join("  ")
    return { kind: "text", html: `<p>${escapeHtml(text)}</p>`, markdown: text, lines: 1.6 }
  }
  if (header < 0 || header === rows.length - 1) return rows.map(line)
  const table: Table = { columns: rows[header], width: tableWidth(rows.slice(header)) }
  return [...rows.slice(0, header).map(line), ...rows.slice(header + 1).map((row): Block => ({ kind: "row", table, cells: row.map((text) => ({ text })) }))]
}

function tableWidth(rows: string[][]) {
  const chars = rows[0].map(() => 3)
  for (const row of rows) row.forEach((text, column) => (chars[column] = Math.max(chars[column], Math.min(text.length, WIDEST_COLUMN_CHARS))))
  return chars.reduce((width, count) => width + count * POINTS_A_CHAR + CELL_PADDING_POINTS, 0)
}
