import * as mupdf from "mupdf"
import type { Rect } from "@ragmax/client"

export type ExtractedPage = { page: number; text: string; markdown: string; width: number; height: number }
/** What a page is made of, measured without any model call. Image shares are of the page area, capped at 1. */
export type PageLayout = { chars: number; imageShare: number; largestImageShare: number }

/** The pages of one opened source. mupdf runs in WASM, so keep a source open only while it is used. */
export abstract class SourcePages {
  abstract readonly pageCount: number
  /** Plain text plus a Markdown rendering. */
  abstract extract(page: number): ExtractedPage
  abstract destroy(): void
  protected abstract load(page: number): mupdf.Page

  layout(page: number): PageLayout {
    const loaded = this.load(page)
    const [x0, y0, x1, y1] = loaded.getBounds()
    const area = Math.max(1, (x1 - x0) * (y1 - y0))
    const json = JSON.parse(loaded.toStructuredText("preserve-images").asJSON())
    let images = 0
    let largest = 0
    let chars = 0
    for (const block of json.blocks ?? []) {
      if (block.type === "image") {
        const share = (block.bbox.w * block.bbox.h) / area
        images += share
        largest = Math.max(largest, share)
      } else for (const line of block.lines ?? []) chars += String(line.text ?? "").replace(/\s/g, "").length
    }
    return { chars, imageShare: Math.min(1, images), largestImageShare: Math.min(1, largest) }
  }

  render(page: number, dpi: number, quality = 70) {
    const loaded = this.load(page)
    const pixmap = loaded.toPixmap(mupdf.Matrix.scale(dpi / 72, dpi / 72), mupdf.ColorSpace.DeviceRGB, false, true)
    return pixmap.asJPEG(quality, false)
  }

  /** Boxes around a quote, relative to the page size. Tries shorter prefixes when the full quote spans lines oddly. */
  highlight(page: number, quote: string): Rect[] {
    const loaded = this.load(page)
    const [x0, y0, x1, y1] = loaded.getBounds()
    const width = x1 - x0
    const height = y1 - y0
    const words = quote.replace(/\s+/g, " ").trim().split(" ")
    for (const size of [words.length, 12, 8, 5, 3]) {
      if (size > words.length) continue
      // The typings ask for a hit limit, but this mupdf build throws "Unused search arguments" when given one.
      const hits = (loaded as unknown as { search(needle: string): number[][][] }).search(words.slice(0, size).join(" "))
      if (!hits.length) continue
      const rects = hits.flat().map((quad) => {
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        const left = Math.min(...xs)
        const top = Math.min(...ys)
        return { x: (left - x0) / width, y: (top - y0) / height, w: (Math.max(...xs) - left) / width, h: (Math.max(...ys) - top) / height }
      })
      return rects
    }
    return []
  }
}

export class Pdf extends SourcePages {
  private doc: mupdf.Document

  constructor(bytes: ArrayBuffer | Uint8Array) {
    super()
    this.doc = mupdf.Document.openDocument(bytes, "application/pdf")
  }

  get pageCount() {
    return this.doc.countPages()
  }

  protected load(page: number) {
    return this.doc.loadPage(page - 1)
  }

  /** The headings of the Markdown come from font sizes and weight. */
  extract(page: number): ExtractedPage {
    const loaded = this.load(page)
    const [x0, y0, x1, y1] = loaded.getBounds()
    const json = JSON.parse(loaded.toStructuredText("preserve-whitespace").asJSON())
    const blocks = textBlocks(json)
    return {
      page,
      text: blocks.map((block) => block.lines.map((line) => line.text).join("\n")).join("\n\n").trim(),
      markdown: toMarkdown(blocks),
      width: x1 - x0,
      height: y1 - y0,
    }
  }

  destroy() {
    this.doc.destroy()
  }
}

type Line = { text: string; size: number; bold: boolean }
type Block = { lines: Line[] }

function textBlocks(json: any): Block[] {
  return (json.blocks ?? [])
    .filter((block: any) => block.type === "text")
    .map((block: any) => ({
      lines: (block.lines ?? [])
        .map((line: any) => ({ text: String(line.text ?? "").replace(/\s+/g, " ").trim(), size: line.font?.size ?? 0, bold: line.font?.weight === "bold" }))
        .filter((line: Line) => line.text),
    }))
    .filter((block: Block) => block.lines.length)
}

/** The body size is the size most characters use. Larger or bold short lines become headings. */
function toMarkdown(blocks: Block[]) {
  const weight = new Map<number, number>()
  for (const line of blocks.flatMap((block) => block.lines)) weight.set(line.size, (weight.get(line.size) ?? 0) + line.text.length)
  const body = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10
  return blocks
    .map((block) => {
      const first = block.lines[0]
      const short = block.lines.length <= 2 && block.lines.map((line) => line.text).join(" ").length < 120
      if (short && first.size >= body * 1.35) return `## ${block.lines.map((line) => line.text).join(" ")}`
      if (short && (first.size >= body * 1.12 || (first.bold && !/[.:;,]$/.test(first.text)))) return `### ${block.lines.map((line) => line.text).join(" ")}`
      return block.lines.map((line) => line.text).join("\n")
    })
    .join("\n\n")
    .trim()
}
