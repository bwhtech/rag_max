import { expect, test } from "bun:test"
import { chunkDocument, columnNamedRows } from "./chunking"

test("table rows get their column names", () => {
  const text = "Allowance by grade:\n\n| Grade | **Rate** | Cap |\n|---|:--:|---|\n| G5 | 10% | 2,000 |\n| G6 |  | 3,000 |\n\nNotes follow."
  expect(columnNamedRows(text)).toBe("Grade: G5; Rate: 10%; Cap: 2,000\nGrade: G6; Cap: 3,000")
})

test("no table, no rows", () => {
  expect(columnNamedRows("A clause with a | pipe inside.")).toBe("")
})

test("a second table uses its own header", () => {
  const text = "| A | B |\n|---|---|\n| 1 | 2 |\ntext\n| C | D |\n|---|---|\n| 3 | 4 |"
  expect(columnNamedRows(text)).toBe("A: 1; B: 2\nC: 3; D: 4")
})

test("a chunk that starts mid-table, and ASCII drawings in code blocks, give no rows", () => {
  expect(columnNamedRows("| G7 | 20% |\n| G8 | 30% |")).toBe("")
  expect(columnNamedRows("```\n| 4 |---| 5 |\n|---|\n| a | b |\n```")).toBe("")
})

test("repeated body lines, table rows and numbers are content, not running headers", () => {
  const page = (id: string, n: number) =>
    ["Acme Laboratories", "", "| Letter Id: | L" + id + " |", "Amphetamine", "Negative", "Negative", "309,097,836", "Total due", "Tramadol", "Negative", "", "Acme footer line one", "Acme footer line two", "DOE, JANE", `Page: ${n} of 4`].join("\n")
  const pages = [1, 2, 3, 4].map((n) => ({ page: n, text_layer: "", text_markdown: page(String(1000 + n), n), vision_markdown: null }))
  const chunks = chunkDocument("report.pdf", pages, 350)
  expect(chunks).toHaveLength(4)
  for (const chunk of chunks) {
    expect(chunk.text).toContain("Negative")
    expect(chunk.text).toContain("309,097,836")
    expect(chunk.text).toContain("Letter Id:")
    expect(chunk.text).not.toContain("Acme Laboratories")
    expect(chunk.text).not.toContain("Acme footer line one")
    expect(chunk.breadcrumb).toContain("DOE, JANE")
  }
})

test("a page the vision policy picked is chunked in both readings", () => {
  const pages = [
    { page: 1, text_layer: "", text_markdown: "The text layer of page one says the rate is 10 percent for all grades.", vision_markdown: null, vision_reason: null },
    { page: 2, text_layer: "", text_markdown: "A scanned form whose text layer is poor and short but present here.", vision_markdown: "The vision reading of page two says the amount is 4,500 dollars.", vision_reason: "scan" },
  ]
  const chunks = chunkDocument("form.pdf", pages, 350)
  expect(chunks.map((chunk) => `${chunk.reading}:${chunk.page}`)).toEqual(["text:1", "text:2", "vision:2"])
  expect(chunks[2].parentKey).toBe("vision-0")
})
