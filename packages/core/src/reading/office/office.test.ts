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

  test("a page starts where Word last showed one", async () => {
    const pages = await markdown("report.docx", makeDocx(`<w:p>${text("Before.")}<w:r><w:lastRenderedPageBreak/><w:t>After.</w:t></w:r></w:p>`))
    expect(pages).toEqual(["Before.", "After."])
  })

  test("hidden and deleted text is left out", async () => {
    const hidden = `<w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:del><w:r><w:delText>deleted</w:delText></w:r></w:del>`
    expect(await markdown("letter.docx", makeDocx(`<w:p>${text("Shown.")}${hidden}</w:p>`))).toEqual(["Shown."])
  })

  test("a table stays a table, and a cell merged with the one above says its text again", async () => {
    const rows = [cell("Region") + cell("Fee"), cell("West", '<w:vMerge w:val="restart"/>') + cell("₹ 1,250"), cell("", "<w:vMerge/>") + cell("₹ 900")]
    const [page] = await markdown("fees.docx", makeDocx(`<w:tbl>${rows.map((row) => `<w:tr>${row}</w:tr>`).join("")}</w:tbl>`))
    expect(page).toBe("| Region | Fee |\n| --- | --- |\n| West | ₹ 1,250 |\n| West | ₹ 900 |")
  })
})

describe("Excel files", () => {
  test("each sheet is a table with its values as Excel shows them, without the hidden sheets", async () => {
    const pages = await markdown("sales.xlsx", makeXlsx({ Sales: [["Date", "Share"], [{ v: 46024, z: "yyyy-mm-dd" }, { v: 0.256, z: "0.0%" }]], Costs: [["Item", "Cost"], ["Rent", 900]] }, ["Costs"]))
    expect(pages).toEqual(["## Sales\n\n| Date | Share |\n| --- | --- |\n| 2026-01-02 | 25.6% |"])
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
