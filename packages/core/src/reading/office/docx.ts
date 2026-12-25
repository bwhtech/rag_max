import type { Document, Element } from "@xmldom/xmldom"
import type { Unzipped } from "fflate"
import { escapeHtml, Unreadable, type Block, type Cell, type Content, type RowBlock, type Table } from "./blocks"
import { Numbering } from "./numbering"
import { attribute, child, content, isOn, parseXml, textOf, value } from "./xml"
import { unpack } from "./zip"

const PICTURES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp" }
const PAGE_WIDTH_POINTS = 523
const POINTS_PER_EMU = 1 / 12_700
const LINE_POINTS = 14
const CHARS_A_LINE = 95

/** Reads a Word file: headings, paragraphs, lists with the numbers that Word shows, tables, pictures, footnotes and endnotes.
 * Deleted and hidden text is left out, and so are the running header and footer. */
export function readDocx(bytes: Uint8Array): Content {
  const parts = unpack(bytes, (name) => /^word\/((document|styles|numbering|footnotes|endnotes)\.xml|_rels\/document\.xml\.rels|media\/.+)$/.test(name))
  const document = parseXml(parts, "word/document.xml")
  const body = document && child(document.documentElement, "body")
  if (!body) throw new Unreadable("cannot be opened as a Word document.")
  return new DocxReader(parts, body).read()
}

class DocxReader {
  private blocks: Block[] = []
  private styles: Styles
  private numbering: Numbering
  private pictures: Map<string, string>
  private footnotes: Map<string, string>
  private endnotes: Map<string, string>
  private ownPages: boolean
  private startsPage = false

  constructor(
    private parts: Unzipped,
    private body: Element,
  ) {
    this.styles = readStyles(parseXml(parts, "word/styles.xml"))
    this.numbering = new Numbering(parseXml(parts, "word/numbering.xml"))
    this.pictures = readPictureTargets(parseXml(parts, "word/_rels/document.xml.rels"))
    this.footnotes = this.readNotes(parseXml(parts, "word/footnotes.xml"))
    this.endnotes = this.readNotes(parseXml(parts, "word/endnotes.xml"))
    // Word saves soft page breaks as lastRenderedPageBreak, while hard breaks stay as w:br/pageBreakBefore.
    this.ownPages = body.getElementsByTagNameNS("*", "lastRenderedPageBreak").length > 0
  }

  private isPageBreak(element: Element) {
    return element.localName === "lastRenderedPageBreak" || (element.localName === "br" && attribute(element, "type") === "page")
  }

  read(): Content {
    this.readBlocks(this.body)
    return { blocks: this.blocks, ownPages: this.ownPages }
  }

  private add(block: Block) {
    this.blocks.push(this.startsPage ? { ...block, startsPage: true } : block)
    this.startsPage = false
  }

  private readBlocks(parent: Element) {
    for (const element of content(parent)) {
      if (element.localName === "p") this.readParagraph(element)
      else if (element.localName === "tbl") this.readTable(element)
    }
  }

  private readParagraph(paragraph: Element) {
    const properties = child(paragraph, "pPr")
    const style = this.styles.get(value(properties, "pStyle") ?? "") ?? {}
    const list = numberingOf(properties) ?? style.numbering
    const label = list ? this.numbering.next(list.id, list.level) : null
    const heading = headingLevel(value(properties, "outlineLvl")) ?? style.heading
    if (isOn(child(properties, "pageBreakBefore")) || style.pageBreakBefore) this.startsPage = true

    let text = ""
    let html = ""
    let notes: string[] = []
    const boxes: Element[] = []
    const flush = (first: boolean) => {
      if (text.trim()) this.add(paragraphBlock(text.trim(), html.trim(), first ? label : null, list?.level ?? 0, heading))
      for (const note of notes) this.add({ kind: "text", html: `<p class="note">${escapeHtml(note)}</p>`, markdown: note, lines: linesOf(note) })
      const written = Boolean(text.trim())
      text = html = ""
      notes = []
      return written
    }
    let first = true
    this.eachInline(paragraph, {
      text: (value, bold) => {
        text += value
        const escaped = escapeHtml(value).replaceAll("\n", "<br/>")
        html += bold ? `<b>${escaped}</b>` : escaped
      },
      pageBreak: () => {
        if (flush(first)) first = false
        this.startsPage = true
      },
      picture: (picture) => {
        if (flush(first)) first = false
        this.addPicture(picture)
      },
      note: (id, kind) => {
        const note = (kind === "endnote" ? this.endnotes : this.footnotes).get(id)
        if (!note) return
        text += `[${id}]`
        html += `[${id}]`
        notes.push(`[${id}] ${note}`)
      },
      box: (box) => boxes.push(box),
    })
    flush(first)
    for (const box of boxes) this.readBlocks(box)
    const section = child(properties, "sectPr")
    if (section && value(section, "type") !== "continuous") this.startsPage = true
  }

  /** Walks a paragraph's runs, through links, insertions, fields and content controls. */
  private eachInline(parent: Element, on: Inline) {
    for (const element of content(parent)) {
      if (this.isPageBreak(element)) on.pageBreak?.()
      else if (element.localName === "r") {
        const properties = child(element, "rPr")
        if (isOn(child(properties, "vanish"))) continue
        this.eachRunPart(element, isOn(child(properties, "b")), on)
      } else if (["hyperlink", "smartTag", "fldSimple", "customXml"].includes(element.localName!)) this.eachInline(element, on)
      else if (element.localName === "oMath" || element.localName === "oMathPara") on.text(textOf(element), false)
    }
  }

  private eachRunPart(run: Element, bold: boolean, on: Inline) {
    for (const part of content(run)) {
      if (this.isPageBreak(part)) on.pageBreak?.()
      else if (part.localName === "t") on.text(part.textContent ?? "", bold)
      else if (part.localName === "tab") on.text(" ", bold)
      else if (part.localName === "br" || part.localName === "cr") {
        if (attribute(part, "type") !== "page") on.text("\n", bold)
      } else if (part.localName === "noBreakHyphen") on.text("-", bold)
      else if (part.localName === "footnoteReference") on.note?.(attribute(part, "id") ?? "", "footnote")
      else if (part.localName === "endnoteReference") on.note?.(attribute(part, "id") ?? "", "endnote")
      else if (part.localName === "drawing" || part.localName === "pict") {
        const boxes = textBoxes(part)
        if (boxes.length) for (const box of boxes) on.box?.(box)
        else on.picture?.(part)
      }
    }
  }

  private addPicture(drawing: Element) {
    const blip = drawing.getElementsByTagNameNS("*", "blip")[0]
    const legacy = drawing.getElementsByTagNameNS("*", "imagedata")[0]
    const target = this.pictures.get((blip && attribute(blip, "embed")) || (legacy && attribute(legacy, "id")) || "")
    const type = target && PICTURES[target.split(".").at(-1)!.toLowerCase()]
    const bytes = target && this.parts[target]
    if (!type || !bytes) return
    const extent = drawing.getElementsByTagNameNS("*", "extent")[0]
    const shown = Number(extent && attribute(extent, "cx")) * POINTS_PER_EMU || PAGE_WIDTH_POINTS
    const width = Math.min(PAGE_WIDTH_POINTS, shown)
    const height = Number(extent && attribute(extent, "cy")) * POINTS_PER_EMU * (width / shown) || width / 2
    this.add({
      kind: "text",
      html: `<p><img src="data:${type};base64,${Buffer.from(bytes).toString("base64")}" width="${Math.round(width)}"/></p>`,
      markdown: "",
      lines: Math.ceil(height / LINE_POINTS),
    })
  }

  private readTable(element: Element) {
    const rows = content(element).filter((row) => row.localName === "tr")
    let table: Table | undefined
    let hasRows = false
    let above: string[] = []
    for (const row of rows) {
      const cells: Cell[] = []
      const texts: string[] = []
      for (const cell of content(row).filter((part) => part.localName === "tc")) {
        const properties = child(cell, "tcPr")
        const span = Number(value(properties, "gridSpan") ?? 1) || 1
        const merge = child(properties, "vMerge")
        const repeated = Boolean(merge) && attribute(merge!, "val") !== "restart"
        const text = repeated ? (above[texts.length] ?? "") : this.cellText(cell)
        cells.push({ text, span })
        texts.push(text, ...Array(span - 1).fill(""))
      }
      above = texts
      if (!cells.some((cell) => cell.text)) continue
      // A full-width merged first row is a banner title above the real header row.
      if (!table && cells.length === 1 && (cells[0].span ?? 1) > 1 && rows.length > 1) {
        this.add(paragraphBlock(cells[0].text, `<b>${escapeHtml(cells[0].text).replaceAll("\n", "<br/>")}</b>`, null, 0, undefined))
        continue
      }
      if (table) {
        this.add({ kind: "row", table, cells } satisfies RowBlock)
        hasRows = true
      } else table = { columns: texts }
    }
    // A table of one row is a frame around text, not a table.
    if (!hasRows) for (const text of table?.columns ?? []) if (text) this.add(paragraphBlock(text, escapeHtml(text).replaceAll("\n", "<br/>"), null, 0, undefined))
  }

  private cellText(cell: Element): string {
    const lines: string[] = []
    for (const element of content(cell)) {
      if (element.localName === "p") {
        const properties = child(element, "pPr")
        const style = this.styles.get(value(properties, "pStyle") ?? "") ?? {}
        const list = numberingOf(properties) ?? style.numbering
        const label = list ? this.numbering.next(list.id, list.level) : null
        let text = ""
        const notes: string[] = []
        this.eachInline(element, {
          text: (value) => (text += value),
          pageBreak: () => (this.startsPage = true),
          note: (id, kind) => {
            const note = (kind === "endnote" ? this.endnotes : this.footnotes).get(id)
            if (!note) return
            text += `[${id}]`
            notes.push(`[${id}] ${note}`)
          },
        })
        if (text.trim()) lines.push(label ? `${label} ${text.trim()}` : text.trim())
        lines.push(...notes)
      } else if (element.localName === "tbl") {
        for (const row of content(element).filter((part) => part.localName === "tr"))
          lines.push(content(row).filter((part) => part.localName === "tc").map((part) => this.cellText(part)).join("; "))
      }
    }
    return lines.join("\n")
  }

  private readNotes(document: Document | null) {
    const notes = new Map<string, string>()
    for (const note of document ? content(document.documentElement!) : []) {
      if (attribute(note, "type")) continue
      notes.set(attribute(note, "id") ?? "", textOf(note).trim())
    }
    return notes
  }
}

function textBoxes(element: Element): Element[] {
  const boxes: Element[] = []
  for (const part of content(element)) {
    if (part.localName === "txbxContent") boxes.push(part)
    else boxes.push(...textBoxes(part))
  }
  return boxes
}

type Inline = {
  text: (value: string, bold: boolean) => void
  pageBreak?: () => void
  picture?: (drawing: Element) => void
  note?: (id: string, kind: "footnote" | "endnote") => void
  box?: (content: Element) => void
}

function paragraphBlock(text: string, html: string, label: string | null, level: number, heading: number | undefined): Block {
  const lines = linesOf(text)
  if (heading) {
    const title = `${label ? `${label} ` : ""}${text.replace(/\s*\n\s*/g, " ")}`
    return { kind: "text", html: `<h${heading}>${escapeHtml(title)}</h${heading}>`, markdown: `${"#".repeat(heading)} ${title}`, lines: lines + 2 }
  }
  if (label === null) return { kind: "text", html: `<p>${html}</p>`, markdown: text, lines: lines + 0.6 }
  const indent = `style="margin-left:${(level + 1) * 14}pt"`
  return { kind: "text", html: `<p ${indent}>${escapeHtml(label)} ${html}</p>`, markdown: `${"  ".repeat(level)}${label === "•" ? "-" : label} ${text}`, lines: lines + 0.6 }
}

function linesOf(text: string) {
  return text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / CHARS_A_LINE)), 0)
}

type Style = { heading?: number; numbering?: { id: string; level: number }; pageBreakBefore?: boolean }
type Styles = Map<string, Style>

function readStyles(document: Document | null): Styles {
  const elements = new Map((document ? content(document.documentElement!) : []).filter((style) => style.localName === "style").map((style) => [attribute(style, "styleId") ?? "", style]))
  const resolve = (id: string, seen: Set<string>): Style => {
    const style = elements.get(id)
    if (!style || seen.has(id)) return {}
    const parent = resolve(value(style, "basedOn") ?? "", seen.add(id))
    const properties = child(style, "pPr")
    const heading = value(style, "name")?.toLowerCase() === "title" ? 1 : headingLevel(value(properties, "outlineLvl"))
    const pageBreakBefore = child(properties, "pageBreakBefore") ? isOn(child(properties, "pageBreakBefore")) : parent.pageBreakBefore
    return { heading: heading ?? parent.heading, numbering: numberingOf(properties, parent.numbering) ?? parent.numbering, pageBreakBefore }
  }
  return new Map([...elements.keys()].map((id) => [id, resolve(id, new Set())]))
}

function headingLevel(outline: string | null | undefined) {
  const level = outline ? Number(outline) : NaN
  return level >= 0 && level < 9 ? Math.min(level + 1, 4) : undefined
}

function numberingOf(properties: Element | null, inherited?: { id: string; level: number }) {
  const numbering = child(properties, "numPr")
  const id = value(numbering, "numId") ?? inherited?.id
  return numbering && id ? { id, level: Number(value(numbering, "ilvl") ?? 0) } : undefined
}

function readPictureTargets(document: Document | null) {
  const targets = new Map<string, string>()
  for (const relationship of document ? content(document.documentElement!) : []) {
    // A linked picture has an address, not a part of the file. Nothing is fetched.
    if (attribute(relationship, "TargetMode") === "External") continue
    const target = attribute(relationship, "Target") ?? ""
    targets.set(attribute(relationship, "Id") ?? "", target.startsWith("/") ? target.slice(1) : `word/${target}`)
  }
  return targets
}
