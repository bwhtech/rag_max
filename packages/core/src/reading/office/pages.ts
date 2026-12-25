import type * as mupdf from "mupdf"
import type { Rect } from "@ragmax/client"
import { SourcePages, type ExtractedPage, type PageLayout } from "../pdf"
import type { OfficePage } from "./blocks"
import { openHtml, withOfficeFonts } from "./render"

/** The pages made from a Word or Excel file (convert.ts). Their text is the file's own, with its tables. */
export class OfficePages extends SourcePages {
  private shown: mupdf.Document | undefined

  constructor(private pages: OfficePage[]) {
    super()
  }

  get pageCount() {
    return this.pages.length
  }

  protected load(page: number) {
    this.destroy()
    this.shown = openHtml(this.pages[page - 1])
    return this.shown.loadPage(0)
  }

  extract(page: number): ExtractedPage {
    const { markdown, width, height } = this.pages[page - 1]
    return { page, text: markdown, markdown, width, height }
  }

  /** A page with little text and no picture has nothing more to see: its text did not come from a scan. */
  layout(page: number): PageLayout {
    const layout = withOfficeFonts(() => super.layout(page))
    return layout.imageShare ? layout : { ...layout, chars: Infinity }
  }

  render(page: number, dpi: number, quality = 70) {
    return withOfficeFonts(() => super.render(page, dpi, quality))
  }

  /** A quote from a table has bars between its cells. The page has none. */
  highlight(page: number, quote: string): Rect[] {
    return withOfficeFonts(() => super.highlight(page, quote.replace(/<br>|\\?\|/g, " ")))
  }

  destroy() {
    this.shown?.destroy()
    this.shown = undefined
  }
}
