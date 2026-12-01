import type { Claim, PageRef, Passage } from "rag-max-client"
import { models } from "../models"
import { PROFILE } from "../profile"
import type { StepHandle } from "../tracer"
import type { Labels } from "./answer"

/** Key pages: the smallest set of cited pages a reader needs to check the answer. An answer often cites pages that
 * only give context; a small model reads the answer and the cited pages' text and keeps the pages where the answered
 * value is stated. The claims and their citations are not changed. */
const PAGE_CHARS = 7000

export const KEY_PAGES_SYSTEM =
  "You check the page citations of an answer. You get a question, the answer, and the text of the pages the answer cites. " +
  "Return the smallest set of pages that a reader needs to verify the answer: the page or pages where the answered value is actually stated. " +
  "Most answers rest on one page. Keep several only when the answer combines facts that sit on different pages (a list spread over pages, a comparison, a calculation from two pages). " +
  "Drop pages that only repeat context, define terms, give a table of contents, or mention the topic without the answered value. " +
  'When two pages state the same value, keep the one that states it most directly. Never return an empty list. Return JSON {"keep": ["P1"]}.'

export async function keyPages(step: StepHandle, question: string, result: { answer: string; claims: Claim[] }, context: Passage[], labels: Labels): Promise<PageRef[]> {
  const cited = [...new Map(result.claims.flatMap((claim) => claim.citations.filter((c) => c.valid)).map((c) => [`${c.sourceId}|${c.page}`, { sourceId: c.sourceId, sourceName: c.sourceName, page: c.page }])).values()]
  if (cited.length < 2) return cited
  const pages = cited.map((page, i) => {
    const text = context.filter((p) => p.sourceId === page.sourceId && p.page === page.page).map((p) => p.text).join("\n\n")
    return `[P${i + 1}] ${labels.get(page.sourceId)?.label} "${page.sourceName}" page ${page.page}\n${text.slice(0, PAGE_CHARS)}`
  })
  try {
    const reply = await models.json({ model: PROFILE.answer.keyPagesModel, system: KEY_PAGES_SYSTEM, user: `QUESTION:\n${question}\n\nANSWER:\n${result.answer}\n\nCITED PAGES:\n\n${pages.join("\n\n")}`, maxTokens: 2000, kind: "answer.cite" })
    step.add(reply.usage)
    const keep = (Array.isArray(reply.value?.keep) ? reply.value.keep : []).map((label: unknown) => cited[Number(String(label).replace(/\D/g, "")) - 1]).filter(Boolean)
    return keep.length ? [...new Set<PageRef>(keep)] : cited
  } catch {
    return cited
  }
}
