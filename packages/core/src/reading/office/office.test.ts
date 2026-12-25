import { describe, expect, test } from "bun:test"
import { strToU8, zipSync } from "fflate"
import { RagError } from "@ragmax/client"
import { makeDocx, makeXlsx } from "../../testing"
import { convertOffice } from "./convert"
import { OfficePages } from "./pages"
import { officeKind } from "./zip"

const text = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
const paragraph = (value: string) => `<w:p>${text(value)}</w:p>`
const clause = (level: number, value: string) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr>${text(value)}</w:p>`
const cell = (value: string, properties = "") => `<w:tc><w:tcPr>${properties}</w:tcPr>${paragraph(value)}</w:tc>`
const markdown = async (name: string, bytes: Uint8Array) => (await convertOffice(name, bytes)).map((page) => page.markdown)

describe("Word files", () => {
  test("clauses keep the numbers that Word shows, also after a paragraph between them", async () => {
    const [page] = await markdown("contract.docx", makeDocx(clause(0, "Payment") + clause(1, "Paid in 45 days") + paragraph("A note.") + clause(1, "Late fee") + clause(0, "Notice") + clause(1, "90 days")))
    expect(page.split("\n\n").map((line) => line.trim())).toEqual(["1. Payment", "1.1 Paid in 45 days", "A note.", "1.2 Late fee", "2. Notice", "2.1 90 days"])
  })

  test("a page starts where Word last showed one, and also at manual breaks and pageBreakBefore", async () => {
    const body =
      `<w:p>${text("Page 1.")}<w:r><w:lastRenderedPageBreak/><w:t>Page 2.</w:t></w:r></w:p>` +
      `<w:p><w:r><w:br w:type="page"/><w:t>Page 3.</w:t></w:r></w:p>` +
      `<w:p><w:pPr><w:pageBreakBefore/></w:pPr>${text("Page 4.")}</w:p>`
    expect(await markdown("report.docx", makeDocx(body))).toEqual(["Page 1.", "Page 2.", "Page 3.", "Page 4."])
  })

  test("grouped shapes keep every text box, and endnotes are read", async () => {
    const group =
      `<w:p><w:r><w:drawing><wpg:wgp xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">` +
      `<wps:wsp><wps:txbx><w:txbxContent>${paragraph("Box one.")}</w:txbxContent></wps:txbx></wps:wsp>` +
      `<wps:wsp><wps:txbx><w:txbxContent>${paragraph("Box two.")}</w:txbxContent></wps:txbx></wps:wsp>` +
      `</wpg:wgp></w:drawing></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>`
    const endnotes = `<?xml version="1.0" encoding="UTF-8"?><w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:endnote w:id="1"><w:p><w:r><w:t>Excludes holidays.</w:t></w:r></w:p></w:endnote></w:endnotes>`
    const bytes = zipSync({
      "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${group}</w:body></w:document>`),
      "word/endnotes.xml": strToU8(endnotes),
    })
    const [page] = await markdown("notes.docx", bytes)
    expect(page).toContain("Box one.")
    expect(page).toContain("Box two.")
    expect(page).toContain("[1] Excludes holidays.")
  })

  test("hidden and deleted text is left out", async () => {
    const hidden = `<w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:del><w:r><w:delText>deleted</w:delText></w:r></w:del>`
    expect(await markdown("letter.docx", makeDocx(`<w:p>${text("Shown.")}${hidden}</w:p>`))).toEqual(["Shown."])
  })

  test("a table keeps its real header under a banner row and repeats vertically merged cells", async () => {
    const rows = [
      cell("Support SLA", '<w:gridSpan w:val="2"/>'),
      cell("Region") + cell("Fee"),
      cell("West", '<w:vMerge w:val="restart"/>') + cell("₹ 1,250"),
      cell("", "<w:vMerge/>") + cell("₹ 900"),
    ]
    const [page] = await markdown("fees.docx", makeDocx(`<w:tbl>${rows.map((row) => `<w:tr>${row}</w:tr>`).join("")}</w:tbl>`))
    expect(page).toBe("Support SLA\n\n| Region | Fee |\n| --- | --- |\n| West | ₹ 1,250 |\n| West | ₹ 900 |")
  })
})

describe("Excel files", () => {
  test("each sheet is a table with its values as Excel shows them, without the hidden sheets", async () => {
    const pages = await markdown("sales.xlsx", makeXlsx({ Sales: [["Date", "Share"], [{ v: 46024, z: "yyyy-mm-dd" }, { v: 0.256, z: "0.0%" }]], Costs: [["Item", "Cost"], ["Rent", 900]] }, ["Costs"]))
    expect(pages).toEqual(["## Sales\n\n| Date | Share |\n| --- | --- |\n| 2026-01-02 | 25.6% |"])
  })

  test("metadata rows stay above the header, vertically merged labels repeat, and key-value sheets stay lines", async () => {
    const wb = {
      SheetNames: ["Rates", "Summary"],
      Sheets: {
        Rates: {
          "!ref": "A1:D5",
          "!merges": [{ s: { r: 2, c: 0 }, e: { r: 4, c: 0 } }],
          A1: { t: "s", v: "Doc:" },
          B1: { t: "s", v: "FY26" },
          A2: { t: "s", v: "Region" },
          B2: { t: "s", v: "Item" },
          C2: { t: "s", v: "SKU" },
          D2: { t: "s", v: "Rate" },
          A3: { t: "s", v: "West" },
          B3: { t: "s", v: "Cloud" },
          C3: { t: "s", v: "C1" },
          D3: { t: "n", v: 100 },
          B4: { t: "s", v: "Backup" },
          C4: { t: "s", v: "B1" },
          D4: { t: "n", v: 50 },
          B5: { t: "s", v: "Audit" },
          C5: { t: "s", v: "A1" },
          D5: { t: "n", v: 75 },
        },
        Summary: {
          "!ref": "A1:B2",
          A1: { t: "s", v: "Threshold" },
          B1: { t: "s", v: "INR 12,00,000" },
          A2: { t: "s", v: "Rebate" },
          B2: { t: "s", v: "7.5%" },
        },
      },
    }
    const { write } = await import("xlsx")
    const pages = await markdown("rates.xlsx", new Uint8Array(write(wb as any, { type: "buffer", bookType: "xlsx" })))
    expect(pages[0]).toBe("## Rates\n\nDoc:  FY26\n\n| Region | Item | SKU | Rate |\n| --- | --- | --- | --- |\n| West | Cloud | C1 | 100 |\n| West | Backup | B1 | 50 |\n| West | Audit | A1 | 75 |")
    expect(pages[1]).toBe("## Summary\n\nThreshold  INR 12,00,000\n\nRebate  7.5%")
  })

  test("the header row stands on every page of a long sheet", async () => {
    const pages = await markdown("ledger.xlsx", makeXlsx({ Ledger: [["Entry", "Amount"], ...Array.from({ length: 100 }, (_, i) => [`Entry ${i + 1}`, i])] }))
    expect(pages.length).toBeGreaterThan(1)
    expect(pages.every((page) => page.includes("| Entry | Amount |"))).toBe(true)
  })

  test("a formula without a saved result is shown as the formula, never as 0", async () => {
    const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><f>A1*3</f><v></v></c></row></sheetData></worksheet>`
    expect(await markdown("export.xlsx", makeXlsx({ Export: [[2, 6]] }, [], { "xl/worksheets/sheet1.xml": sheet }))).toEqual(["## Export\n\n2  =A1*3"])
  })
})

test("a quote from a table row is marked on the page", async () => {
  const pages = new OfficePages(await convertOffice("fees.xlsx", makeXlsx({ Fees: [["Service", "Fee", "Unit"], ["Hip replacement", 1250, "visit"]] })))
  expect(pages.highlight(1, "| Hip replacement | 1250 | visit |").length).toBeGreaterThan(0)
})

test("a file that unpacks to too much is refused", async () => {
  const bomb = zipSync({ "word/document.xml": new Uint8Array(201 * 1024 * 1024) })
  expect(officeKind(bomb)).toBe("docx")
  await expect(convertOffice("bomb.docx", bomb)).rejects.toThrow("bomb.docx is too large to read when it is unpacked.")
})

test("a broken file is refused as invalid", async () => {
  const error = await convertOffice("broken.xlsx", zipSync({ "xl/workbook.xml": strToU8("not xml") })).catch((error) => error)
  expect(error).toBeInstanceOf(RagError)
  expect(error.code).toBe("invalid")
})
