import type { Passage } from "rag-max-client"
import { sql } from "../db"
import type { PassageRow } from "../indexing/lookup"
import { toPassage } from "./pack"

/** A passage is part of an amendment when its section heading names a bulletin or an amendment notice. */
const AMENDMENT_SECTION = "Section: [^.]*(bulletin|amendment notice)"
const CLAUSE = /\b\d{1,2}\.\d{1,2}\.\d{1,2}\b/g
const TABLE = /\bTable \d{1,3}\b/g
export const AMENDMENT_BUDGET = 1500

const COLUMNS = sql`id::text, source_id::text, page, ordinal, parent_key, reading, text, search_text, tokens`

/** The amendment passages that change a clause or table named in the packed passages. A bulletin bound in at the
 * back of a manual changes printed clauses without reprinting them, so search alone rarely finds it next to the
 * clause it changes. Up to AMENDMENT_BUDGET tokens, in page order. */
export async function amendmentsFor(sourceIds: string[], passages: Passage[]): Promise<Passage[]> {
  const refs = new Set(passages.flatMap((p) => [...(p.text.match(CLAUSE) ?? []), ...(p.text.match(TABLE) ?? [])]))
  if (!refs.size || !sourceIds.length) return []
  const rows: PassageRow[] = await sql`
    select ${COLUMNS}, 0 as score from passages
    where source_id in ${sql(sourceIds)} and search_text ~* ${AMENDMENT_SECTION}
    order by source_id, page, ordinal`
  const seen = new Set(passages.map((p) => p.id))
  const patterns = [...refs].map((ref) => new RegExp(`\\b${ref.replace(/\./g, "\\.")}\\b`))
  const added: Passage[] = []
  let tokens = 0
  for (const row of rows) {
    const passage = toPassage(row)
    if (seen.has(passage.id) || !patterns.some((pattern) => pattern.test(row.text))) continue
    if (tokens + row.tokens > AMENDMENT_BUDGET) continue
    tokens += row.tokens
    added.push(passage)
  }
  return added
}
