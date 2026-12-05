import type { Passage, QuoteInput, QuoteVerdict } from "@ragmax/client"
import { pagePassages } from "../indexing/lookup"
import { normalizeQuote } from "../text"

/** The quote check: a comparison of a quote with a page's text. No model reads anything. */

/** The quote's words appear on the page in order, as whole words. Up to MAX_GAP other words may come between two
 * quote words, for table cells and dropped list markers. Needs at least 3 letters or digits, so "0.42" or "ExCo" count. */
export function quoteFound(quote: string, passages: Pick<Passage, "text">[]) {
  const needle = normalizeQuote(quote).split(" ").filter(Boolean)
  if (needle.join("").length < 3) return false
  return passages.some((p) => inOrder(needle, normalizeQuote(p.text).split(" ")))
}

const MAX_GAP = 3

function inOrder(needle: string[], hay: string[]) {
  for (let start = hay.indexOf(needle[0]); start >= 0; start = hay.indexOf(needle[0], start + 1)) {
    let at = start
    const matched = needle.slice(1).every((word) => {
      const next = hay.indexOf(word, at + 1)
      if (next < 0 || next - at - 1 > MAX_GAP) return false
      at = next
      return true
    })
    if (matched) return true
  }
  return false
}

/** The quote check alone: each quote against every passage of its page, in both readings of the page. */
export async function checkQuotes(sourceIds: string[], quotes: QuoteInput[]): Promise<QuoteVerdict[]> {
  const allowed = new Set(sourceIds)
  const pages = quotes.filter((q) => allowed.has(q.sourceId)).map((q) => ({ sourceId: q.sourceId, page: q.page }))
  const rows = await pagePassages(sourceIds, pages)
  return quotes.map((quote) => ({
    ...quote,
    found: quoteFound(quote.quote, rows.filter((row) => row.source_id === quote.sourceId && row.page === quote.page)),
  }))
}
