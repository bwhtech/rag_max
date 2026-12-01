import { expect, test } from "bun:test"
import { quoteFound } from "./quotes"

const page = (text: string) => [{ text }]
const table = page("United States\n1.00\nUSD\n1.00\nCanada\n0.88\nCAD\n\nBrazil\n0.42\nBRL\n5.50\n\nExCo\nGroup Executive Committee")

test("short table values and abbreviations count", () => {
  expect(quoteFound("0.42", table)).toBe(true)
  expect(quoteFound("ExCo", table)).toBe(true)
})

test("a quote must match whole words", () => {
  expect(quoteFound("0.4", table)).toBe(false)
  expect(quoteFound("10.42", table)).toBe(false)
})

test("small gaps between quote words are allowed, changed words are not", () => {
  expect(quoteFound("Brazil 0.42 5.50", table)).toBe(true)
  expect(quoteFound("Brazil 5.50", table)).toBe(true)
  expect(quoteFound("Brazil 0.88", table)).toBe(false)
  expect(quoteFound("Group Executive Board", table)).toBe(false)
})

test("Markdown formatting is ignored", () => {
  expect(quoteFound("**Group** Executive Committee", table)).toBe(true)
})

test("quotes under 3 letters or digits do not count", () => {
  expect(quoteFound("US", page("US"))).toBe(false)
})
