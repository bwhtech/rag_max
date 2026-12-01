import { sql, vec } from "../db"
import { identifierTerms, queryTerms } from "../text"

/** A passage as the index stores it. */
export type PassageRow = {
  id: string
  source_id: string
  page: number
  ordinal: number
  parent_key: string
  reading: string
  text: string
  search_text: string
  tokens: number
  score: number
}

/** One line of a ranking, for a run's trace. */
export type Candidate = { passageId: string; sourceId: string; sourceName: string; page: number; score: number; rank: number; preview: string }

const COLUMNS = sql`id::text, source_id::text, page, ordinal, parent_key, reading, text, search_text, tokens`

/** Nearest passages by cosine similarity. Iterative scan keeps HNSW useful when the source filter is narrow. */
export async function denseSearch(sourceIds: string[], vector: number[], k: number): Promise<PassageRow[]> {
  const rows = await sql.begin(async (tx) => {
    await tx`set local hnsw.iterative_scan = relaxed_order`
    await tx`select set_config('hnsw.ef_search', ${String(Math.max(100, k * 3))}, true)`
    return tx`
      select ${COLUMNS}, 1 - (embedding <=> ${vec(vector)}::vector) as score from passages
      where source_id in ${tx(sourceIds)}
      order by embedding <=> ${vec(vector)}::vector limit ${k}`
  })
  return [...rows].sort((a: PassageRow, b: PassageRow) => b.score - a.score)
}

// A term in more than this share of the passages is too common to pick candidates by, when rarer terms exist.
const COMMON_SHARE = 0.15
// Separates list items in a query parameter: a tsquery in text form has spaces.
const SEP = "\u001f"

/** Postgres full-text search over the search text, any query term matching, ranked with rare terms weighted up.
 * `ts_rank` alone counts how often terms occur and ignores how rare they are, so in a large knowledge base a name or
 * an identifier loses to passages that repeat the question's common words. Each term's score is its inverse document
 * frequency (as in BM25) times a saturating frequency part. */
export async function keywordSearch(sourceIds: string[], query: string, k: number): Promise<PassageRow[]> {
  const words = queryTerms(query)
  const phrases = identifierTerms(query)
  if (!words.length && !phrases.length) return []
  const texts = [...words, ...phrases].join(SEP)
  const kinds = [...words.map(() => "w"), ...phrases.map(() => "p")].join(SEP)
  const [{ total }] = await sql`select count(*)::int as total from passages where source_id in ${sql(sourceIds)}`
  // Each term as a tsquery in text form: a word through to_tsquery, an identifier through phraseto_tsquery.
  const counts = await sql`
    select t.tq, count(c.id)::int as df
    from (
      select distinct (case when u.kind = 'p' then phraseto_tsquery('english', u.text) else to_tsquery('english', u.text) end)::text as tq
      from unnest(string_to_array(${texts}, ${SEP}), string_to_array(${kinds}, ${SEP})) as u(text, kind)
    ) t
    left join passages c on c.tsv @@ t.tq::tsquery and c.source_id in ${sql(sourceIds)}
    where t.tq <> ''
    group by t.tq`
  const found = counts.filter((row: any) => row.df > 0)
  if (!found.length) return []
  const idf = (df: number) => Math.log(1 + (total - df + 0.5) / (df + 0.5))
  const rare = found.filter((row: any) => row.df <= total * COMMON_SHARE)
  const pick = (rare.length ? rare : found).map((row: any) => `(${row.tq})`).join(" | ")
  return sql`
    with q as (
      select tq::tsquery as tq, weight::float8 as weight
      from unnest(string_to_array(${found.map((row: any) => row.tq).join(SEP)}, ${SEP}), string_to_array(${found.map((row: any) => idf(row.df)).join(SEP)}, ${SEP})) as t(tq, weight)
    ), hits as (
      select c.id, sum(q.weight * (0.5 + ts_rank(c.tsv, q.tq, 32))) as score
      from passages c join q on c.tsv @@ q.tq
      where c.source_id in ${sql(sourceIds)} and c.tsv @@ ${pick}::tsquery
      group by c.id order by score desc limit ${k}
    )
    select ${COLUMNS}, hits.score::float8 as score from hits join passages using (id) order by hits.score desc`
}

/** Reciprocal rank fusion of the rankings that ran. */
export function fuse(rankings: PassageRow[][], k: number) {
  const scores = new Map<string, { hit: PassageRow; score: number; ranks: (number | null)[] }>()
  rankings.forEach((ranking, which) => {
    ranking.forEach((hit, rank) => {
      const entry = scores.get(hit.id) ?? { hit, score: 0, ranks: rankings.map(() => null) }
      entry.score += 1 / (k + rank + 1)
      entry.ranks[which] = rank + 1
      scores.set(hit.id, entry)
    })
  })
  return [...scores.values()].sort((a, b) => b.score - a.score)
}

export function candidate(hit: PassageRow, rank: number, score: number, sourceNames: Map<string, string>): Candidate {
  return {
    passageId: hit.id,
    sourceId: hit.source_id,
    sourceName: sourceNames.get(hit.source_id) ?? "",
    page: hit.page,
    score,
    rank,
    preview: hit.text.replace(/\s+/g, " ").slice(0, 160),
  }
}

/** Passages by id, for the neighbours of a parent group. Passage ids follow reading order within a source and
 * reading, because the index build inserts them in that order. */
export async function passagesById(ids: string[]): Promise<PassageRow[]> {
  if (!ids.length) return []
  return sql`select ${COLUMNS}, 0::float as score from passages where id in ${sql(ids)}`
}

/** All passages of the given parents, in reading order. */
export async function parentPassages(keys: { source_id: string; parent_key: string }[]): Promise<PassageRow[]> {
  if (!keys.length) return []
  const pairs = keys.map((key) => `${key.source_id}|${key.parent_key}`)
  return sql`
    select ${COLUMNS}, 0::float as score from passages
    where (source_id::text || '|' || parent_key) in ${sql(pairs)}
    order by source_id, page, ordinal`
}

/** Every passage of the short sources among `wanted` (at most `mostPages` pages each), in reading order. The sources
 * keep the order given. For a short form, letter or report, the rest of the document is likely to hold what a
 * passage from it lacks. */
export async function shortSourcePassages(sourceIds: string[], wanted: string[], mostPages: number): Promise<PassageRow[]> {
  if (!wanted.length) return []
  const rows: PassageRow[] = await sql`
    select ${sql.unsafe("c.id::text, c.source_id::text, c.page, c.ordinal, c.parent_key, c.reading, c.text, c.search_text, c.tokens")}, 0::float as score
    from passages c join sources d on d.id = c.source_id
    where c.source_id in ${sql(sourceIds)} and c.source_id in ${sql(wanted)} and d.pages <= ${mostPages}
    order by c.page, c.reading, c.ordinal`
  return wanted.flatMap((id) => rows.filter((row) => row.source_id === id))
}

/** Every passage on the given pages, in reading order. */
export async function pagePassages(sourceIds: string[], pages: { sourceId: string; page: number }[]): Promise<PassageRow[]> {
  if (!pages.length) return []
  const keys = pages.map((p) => `${p.sourceId}|${p.page}`)
  return sql`
    select ${COLUMNS}, 0::float as score from passages
    where source_id in ${sql(sourceIds)} and source_id::text || '|' || page in ${sql(keys)}
    order by source_id, page, reading, ordinal`
}
