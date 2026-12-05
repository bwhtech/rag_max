import type { Passage } from "@ragmax/client"
import { parentPassages, passagesById, type PassageRow } from "../indexing/lookup"
import { continues, endsCleanly } from "../text"

// The token budget is the only limit on how much context is packed. Each passage counts 15 tokens for its label.
const PASSAGE_OVERHEAD = 15

/** Fills the token budget in ranked order. A hit goes in with its whole parent group when the group fits. */
export async function pack(ranking: PassageRow[], budget: number) {
  const keys = uniqueParents(ranking)
  const children = await parentPassages(keys)
  const byParent = new Map<string, PassageRow[]>()
  for (const chunk of children) {
    const key = parentId(chunk)
    byParent.set(key, [...(byParent.get(key) ?? []), chunk])
  }
  const edges = await edgeNeighbours(byParent)
  const passages: Passage[] = []
  const seen = new Set<string>()
  let total = 0
  let expansions = 0
  for (const hit of ranking) {
    if (seen.has(hit.id)) continue
    const parent = byParent.get(parentId(hit))
    const edge = edges.get(parentId(hit))
    const withEdges = parent && [...(edge?.before ? [edge.before] : []), ...parent, ...(edge?.after ? [edge.after] : [])]
    const size = (chunks: PassageRow[]) => chunks.reduce((sum, c) => sum + c.tokens + PASSAGE_OVERHEAD, 0)
    const options = [withEdges, parent].map((chunks) => chunks?.filter((c) => !seen.has(c.id)))
    const group = options.find((chunks) => chunks && total + size(chunks) <= budget)
    const groupTokens = group ? size(group) : Infinity
    if (group) {
      group.forEach((c) => (seen.add(c.id), passages.push(toPassage(c))))
      total += groupTokens
      expansions += group.length > 1 ? 1 : 0
      continue
    }
    if (total + hit.tokens + PASSAGE_OVERHEAD > budget) continue
    seen.add(hit.id)
    passages.push(toPassage(hit))
    total += hit.tokens + PASSAGE_OVERHEAD
  }
  return { passages, tokens: total, expansions }
}

/** A parent group stops at about 1,200 tokens, so its edge can cut a sentence or a list. Where it does, the passage on
 * the other side of the edge joins the group: the one before when the group starts mid-sentence or with a list item,
 * the one after when the group ends without a full stop or with a colon. */
async function edgeNeighbours(byParent: Map<string, PassageRow[]>) {
  const wanted = new Map<string, { key: string; side: "before" | "after"; chunk: PassageRow }>()
  for (const [key, chunks] of byParent) {
    const first = chunks[0]
    const last = chunks.at(-1)!
    wanted.set(String(Number(first.id) - 1), { key, side: "before", chunk: first })
    wanted.set(String(Number(last.id) + 1), { key, side: "after", chunk: last })
  }
  const edges = new Map<string, { before?: PassageRow; after?: PassageRow }>()
  for (const neighbour of await passagesById([...wanted.keys()])) {
    const want = wanted.get(neighbour.id)!
    const same = neighbour.source_id === want.chunk.source_id && neighbour.reading === want.chunk.reading
    if (!same || parentId(neighbour) === want.key) continue
    const cut =
      want.side === "before" ? continues(want.chunk.text) || !endsCleanly(neighbour.text) : !endsCleanly(want.chunk.text) || continues(neighbour.text)
    if (cut) edges.set(want.key, { ...edges.get(want.key), [want.side]: neighbour })
  }
  return edges
}

function uniqueParents(ranking: PassageRow[]) {
  const seen = new Map<string, { source_id: string; parent_key: string }>()
  for (const hit of ranking.slice(0, 30)) seen.set(parentId(hit), { source_id: hit.source_id, parent_key: hit.parent_key })
  return [...seen.values()]
}

function parentId(hit: PassageRow) {
  return `${hit.source_id}|${hit.parent_key}`
}

export function toPassage(hit: PassageRow): Passage {
  return { id: `c${hit.id}`, sourceId: hit.source_id, sourceName: "", page: hit.page, text: hit.text }
}
