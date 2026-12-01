import * as mupdf from "mupdf"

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
