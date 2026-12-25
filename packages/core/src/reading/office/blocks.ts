/** What a Word or Excel file becomes before it is laid out: paragraphs, pictures and table rows, in reading order. */

/** `startsPage`: the file itself starts a new page here (a page break, or a new sheet). */
export type TextBlock = { kind: "text"; html: string; markdown: string; lines: number; startsPage?: boolean }
export type RowBlock = { kind: "row"; table: Table; cells: Cell[]; startsPage?: boolean }
export type Block = TextBlock | RowBlock

/** `columns` are the header row's names. They stand above the table's rows on every page it covers. `width` is in points. */
export type Table = { columns: string[]; width?: number }
/** A sheet's columns are as wide as their text, up to this. */
export const WIDEST_COLUMN_CHARS = 40
/** `text` can have line breaks. `repeated`: a cell merged with the one above, which only the Markdown says again. */
export type Cell = { text: string; span?: number; repeated?: boolean }

/** `ownPages`: the page breaks are the file's own, so a page's number is the one its reader sees in Word. */
export type Content = { blocks: Block[]; ownPages: boolean }

export type OfficePage = { html: string; markdown: string; width: number; height: number }

/** A file that cannot be used. The message is for a person and follows the file's name: "… is protected with a password." */
export class Unreadable extends Error {}

export function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

export function markdownCell(text: string) {
  return text.trim().replaceAll("|", "\\|").replace(/\s*\n\s*/g, "<br>")
}
