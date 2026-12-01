import { sql, vec } from "../db"
import { models } from "../models"
import { PROFILE } from "../profile"
import { chunkDocument, columnNamedRows, type PageRow } from "./chunking"

/** Builds the index of one source from its pages: passages with an embedding and a full-text vector. It replaces the
 * source's earlier passages, so it is safe to run again. */
export async function buildIndex(sourceId: string, progress: (fraction: number, stage: string) => Promise<void>) {
  const [source] = await sql`select name from sources where id = ${sourceId}`
  const pages: PageRow[] = await sql`select page, text_layer, text_markdown, vision_markdown, vision_reason from pages where source_id = ${sourceId} order by page`
  const chunks = chunkDocument(source.name, pages, PROFILE.index.chunkTokens)
  // The search text: where the chunk is, its words, and each table row again with its column names.
  const searchTexts = chunks.map((chunk) => [chunk.breadcrumb, chunk.text, columnNamedRows(chunk.text)].filter(Boolean).join("\n"))
  await progress(0, `Embedding ${chunks.length} passages`)
  const { vectors } = await models.embed(searchTexts, "index.embed")
  await sql`delete from passages where source_id = ${sourceId}`
  for (let start = 0; start < chunks.length; start += 200) {
    const rows = chunks.slice(start, start + 200).map((chunk, offset) => {
      const i = start + offset
      return {
        source_id: sourceId,
        page: chunk.page,
        ordinal: chunk.ordinal,
        reading: chunk.reading,
        section: chunk.section,
        parent_key: chunk.parentKey,
        text: chunk.text,
        search_text: searchTexts[i],
        tokens: chunk.tokens,
        embedding: vec(vectors[i]),
      }
    })
    await sql`insert into passages ${sql(rows)}`
    await progress((start + rows.length) / chunks.length, `Saved ${start + rows.length}/${chunks.length} passages`)
  }
  return { passages: chunks.length }
}
