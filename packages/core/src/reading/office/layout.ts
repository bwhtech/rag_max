import { escapeHtml, markdownCell, Unreadable, WIDEST_COLUMN_CHARS, type Block, type Content, type OfficePage, type RowBlock, type Table } from "./blocks"
import { openHtml } from "./render"

const WIDTH = 595
const HEIGHT = 842
const WIDEST = 2400
const MARGINS = 72
const LINES_A_PAGE = 50
/** A page of the file's own that holds more than this was not measured by Word: it is cut like any other. */
const MOST_LINES_OF_OWN_PAGE = 150
const MAX_PAGES = 2000
/** A paragraph or a cell longer than this is cut into parts, so no page grows without end. */
const MOST_CHARS_OF_BLOCK = 3000
const TALLEST = 4 * HEIGHT

/** Puts the blocks on pages. Each page is laid out alone, so its Markdown is exactly what its picture shows. */
export function layOut({ blocks, ownPages }: Content): OfficePage[] {
  const pages: Block[][] = []
  let lines = 0
  for (const block of blocks.flatMap(cut)) {
    const height = block.kind === "text" ? block.lines : rowLines(block)
    const full = lines + height > (ownPages ? MOST_LINES_OF_OWN_PAGE : LINES_A_PAGE)
    if (!pages.length || block.startsPage || full) {
      // A heading never stands alone at the end of a page that was cut here.
      const last = pages.at(-1) ?? []
      const heading = !block.startsPage && last.length > 1 && isHeading(last.at(-1)!) ? last.pop()! : null
      pages.push(heading ? [heading] : [])
      lines = 0
      if (pages.length > MAX_PAGES) throw new Unreadable(`is too long to read: it has more than ${MAX_PAGES.toLocaleString("en")} pages.`)
    }
    pages.at(-1)!.push(block)
    lines += height
  }
  if (!pages.length) throw new Unreadable("has no text to read.")
  const laid = pages.flatMap(toPages)
  if (laid.length > MAX_PAGES) throw new Unreadable(`is too long to read: it has more than ${MAX_PAGES.toLocaleString("en")} pages.`)
  return laid
}

/** A block in parts of at most MOST_CHARS_OF_BLOCK characters. */
function cut(block: Block): Block[] {
  const length = block.kind === "text" ? block.markdown.length : Math.max(...block.cells.map((cell) => cell.text.length))
  const parts = Math.ceil(length / MOST_CHARS_OF_BLOCK)
  if (parts <= 1) return [block]
  const part = (text: string, index: number) => text.slice(index * MOST_CHARS_OF_BLOCK, (index + 1) * MOST_CHARS_OF_BLOCK)
  return Array.from({ length: parts }, (_, index): Block => {
    const startsPage = index === 0 && block.startsPage
    if (block.kind === "row") return { ...block, startsPage, cells: block.cells.map((cell) => ({ ...cell, text: part(cell.text, index) })) }
    const markdown = part(block.markdown, index)
    return { ...block, startsPage, markdown, html: `<p>${escapeHtml(markdown).replaceAll("\n", "<br/>")}</p>`, lines: block.lines / parts }
  })
}

function isHeading(block: Block) {
  return block.kind === "text" && block.markdown.startsWith("#")
}

function rowLines({ table, cells }: RowBlock) {
  const chars = table.width ? WIDEST_COLUMN_CHARS : Math.max(8, 95 / table.columns.length)
  return 1.6 + Math.max(...cells.map((cell) => cell.text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / chars)), 0))) - 1
}

function toPages(blocks: Block[]): OfficePage[] {
  const page = buildPage(blocks)
  const fit = fittingHeight(page)
  if (!fit.overflows || blocks.length <= 1) return [{ ...page, height: fit.height }]
  const mid = Math.ceil(blocks.length / 2)
  return [...toPages(blocks.slice(0, mid)), ...toPages(blocks.slice(mid))]
}

function buildPage(blocks: Block[]): OfficePage {
  const html: string[] = []
  const markdown: string[] = []
  let width = WIDTH
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block.kind === "text") {
      html.push(block.html)
      if (block.markdown) markdown.push(block.markdown)
      continue
    }
    const { table } = block
    const rows: RowBlock[] = []
    for (; i < blocks.length; i++) {
      const row = blocks[i]
      if (row.kind !== "row" || row.table !== table) break
      rows.push(row)
    }
    i--
    width = Math.min(WIDEST, Math.max(width, (table.width ?? 0) + MARGINS))
    html.push(tableHtml(table, rows))
    markdown.push(tableMarkdown(table, rows))
  }
  return { html: html.join("\n"), markdown: markdown.join("\n\n"), width, height: HEIGHT }
}

/** The estimate of what fits a page can be short of the real height. The page grows up to TALLEST; if it still
 * overflows, the caller splits the page's blocks so nothing is clipped from the rendered image. */
function fittingHeight(page: OfficePage) {
  let height = page.height
  for (;;) {
    const document = openHtml({ ...page, height })
    const needed = document.countPages()
    document.destroy()
    if (needed <= 1) return { height, overflows: false }
    if (height >= TALLEST) return { height, overflows: true }
    height = Math.min(TALLEST, height + (needed - 1) * HEIGHT)
  }
}

function tableHtml(table: Table, rows: RowBlock[]) {
  const cell = (tag: string, text: string, span = 1) => `<${tag}${span > 1 ? ` colspan="${span}"` : ""}>${escapeHtml(text).replaceAll("\n", "<br/>")}</${tag}>`
  const body = rows.map((row) => `<tr>${row.cells.map((part) => cell("td", part.text, part.span)).join("")}</tr>`)
  return `<table><tr>${table.columns.map((name) => cell("th", name)).join("")}</tr>${body.join("")}</table>`
}

function tableMarkdown(table: Table, rows: RowBlock[]) {
  const line = (cells: string[]) => `| ${cells.map(markdownCell).join(" | ")} |`
  const body = rows.map((row) => line(row.cells.flatMap((cell) => [cell.text, ...Array((cell.span ?? 1) - 1).fill("")])))
  return [line(table.columns), `|${" --- |".repeat(table.columns.length)}`, ...body].join("\n")
}
