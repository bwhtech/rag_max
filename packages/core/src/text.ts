import { encode, decode } from "gpt-tokenizer"

export function tokens(text: string) {
  return encode(text).length
}

/** Token windows of `size` with `overlap`. */
export function splitTokens(text: string, size: number, overlap: number) {
  const ids = encode(text)
  const parts: string[] = []
  for (let start = 0; start < ids.length; start += size - overlap) {
    parts.push(decode(ids.slice(start, start + size)))
    if (start + size >= ids.length) break
  }
  return parts
}

/** Lower-case words, for keyword terms and loose comparisons. */
export function normalize(text: string) {
  return (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).join(" ")
}

/** Text that ends a sentence or a self-contained line: a full stop, a closing bracket or quote, a table row. A colon
 * does not count: it introduces what follows. */
export function endsCleanly(text: string) {
  return /[.?!;"”’)\]|]\s*$/.test(text.trimEnd())
}

/** Text that carries on from what came before: it starts in lowercase, or with a list item such as "(b)" or "- ". */
export function continues(text: string) {
  const start = text.trimStart()
  return /^[a-z]/.test(start) || /^(\(?[a-z0-9]{1,3}\)|[-•*])\s/.test(start)
}

/** Quote comparison keeps operators and units, drops Markdown and HTML. */
export function normalizeQuote(text: string) {
  const plain = text
    .replace(/\*\*|__/g, "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll("≥", ">=")
    .replaceAll("≤", "<=")
  return (plain.match(/<=|>=|[<>=±%]|[\p{L}\p{N}_]+/gu) ?? []).join(" ")
}

const STOP = new Set(
  "a an and are as at be by can do does for from how i in is it of on or that the their this to was we what when where which who with would".split(" "),
)

/** Identifier-like tokens of a question, as written: a case number, a complaint ID, a date, an amount ("12-20030",
 * "CC-2016-007641", "1/30/2025", "1.253"). Postgres indexes "12-20030" as "12" and "-20030", so the plain words
 * "12" and "20030" never match it; these tokens are searched as phrases with the index's own parser. */
export function identifierTerms(text: string) {
  const tokens = text.split(/\s+/).map((token) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
  return [...new Set(tokens.filter((token) => /\p{N}/u.test(token) && /[\p{L}\p{N}][-./:,][\p{L}\p{N}]/u.test(token) && token.length < 40))]
}

export function queryTerms(text: string) {
  return [...new Set(normalize(text).split(" "))].filter((word) => word && !STOP.has(word) && word.length < 40)
}

/** Models sometimes wrap JSON in fences or prose, or leave invalid escapes such as \| from Markdown tables. */
export function parseJsonReply(text: string): any {
  try {
    return parseLoose(text)
  } catch {
    return parseLoose(text.replace(/\\(?!["\\/bfnrtu])/g, "\\\\"))
  }
}

function parseLoose(text: string): any {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse()
  for (const candidate of fenced) {
    try {
      return JSON.parse(candidate.trim())
    } catch {}
  }
  try {
    return JSON.parse(text.trim())
  } catch {
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1))
    throw new Error("The model did not return JSON.")
  }
}

export function numbersIn(text: string) {
  return new Set(text.match(/\d+(?:[.,]\d+)?/g) ?? [])
}

export async function pool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>) {
  const results = new Array<R>(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

export function hashJson(value: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16)
}
