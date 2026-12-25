import { strToU8, unzipSync, zipSync } from "fflate"
import * as mupdf from "mupdf"
import { utils, write, type CellObject } from "xlsx"

/** A small PDF with a text layer, one list of lines for each page. For tests and for trying the server by hand. */
export function makePdf(pages: string[][]): Uint8Array {
  const doc = new mupdf.PDFDocument()
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"))
  const resources = doc.addObject({ Font: { F1: font } })
  for (const lines of pages) {
    const text = lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join(" ")
    const page = doc.addPage([0, 0, 595, 842], 0, resources, `BT /F1 11 Tf 15 TL 60 780 Td ${text} ET`)
    doc.insertPage(-1, page)
  }
  const bytes = doc.saveToBuffer("").asUint8Array()
  doc.destroy()
  return new Uint8Array(bytes)
}

const WORD = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const NUMBERING = `<w:numbering ${WORD}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`

/** A small Word file with this body. Its list 1 numbers clauses "1." and "1.1". */
export function makeDocx(body: string): Uint8Array {
  return zipSync({ "word/document.xml": strToU8(`<w:document ${WORD}><w:body>${body}</w:body></w:document>`), "word/numbering.xml": strToU8(NUMBERING) })
}

/** A small Excel file, one list of rows for each sheet. `parts` replaces files inside it. */
export function makeXlsx(sheets: Record<string, (string | number | Partial<CellObject>)[][]>, hidden: string[] = [], parts: Record<string, string> = {}): Uint8Array {
  const book = utils.book_new()
  for (const [name, rows] of Object.entries(sheets)) {
    const cells = rows.map((row) => row.map((value) => (typeof value === "object" ? { t: "n", ...value } : value)))
    utils.book_append_sheet(book, utils.aoa_to_sheet(cells), name)
  }
  book.Workbook = { Sheets: book.SheetNames.map((name) => ({ name, Hidden: hidden.includes(name) ? 1 : 0 })) }
  const bytes = new Uint8Array(write(book, { type: "array", bookType: "xlsx" }))
  return zipSync({ ...unzipSync(bytes), ...Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, strToU8(text)])) })
}
