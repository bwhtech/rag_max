import { models, type CallUsage } from "../models"
import { PROFILE } from "../profile"

/** Fast and cheap: about 1 second a question. */
export const REWRITE_MODEL = PROFILE.search.rewriteModel

export const REWRITE_SYSTEM = `You turn a user's question into search queries for a company policy or manual. Users use everyday words; manuals use formal and technical terms. Write 3 short queries that say the same thing in the words such a document would most likely use: the standard technical term, the formal name of the rule, and a key phrase a matching clause would contain. Do not answer the question. Reply as JSON: {"queries": ["...", "...", "..."]}`

/** Up to 3 extra search queries in the words a manual uses ("stock" becomes "inventory"). The search also runs the
 * question itself, so a failed rewrite only loses the extra queries. */
export async function rewriteQuery(question: string): Promise<{ queries: string[]; usage: CallUsage | null; error?: string }> {
  try {
    const { value, usage } = await models.json({ model: REWRITE_MODEL, system: REWRITE_SYSTEM, user: question, maxTokens: 600, kind: "query.rewrite" })
    const queries = (Array.isArray(value?.queries) ? value.queries : [])
      .filter((query: unknown): query is string => typeof query === "string" && query.trim().length > 0)
      .map((query: string) => query.trim().slice(0, 300))
      .slice(0, 3)
    return { queries, usage }
  } catch (error) {
    return { queries: [], usage: null, error: error instanceof Error ? error.message : String(error) }
  }
}
