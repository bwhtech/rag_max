import { DIMENSIONS } from "./db"
import { EMBED_MODEL, RERANK_MODEL } from "./models/openrouter"

/** The one answer profile: the settings and models of the pipeline as it was measured. `ask` and `search` use it
 * unchanged. Change a value only together with a new measurement (evals/README.md); the profile's hash then changes,
 * and every result says which profile made it. */
export const PROFILE = {
  id: "rag-max-1",
  description:
    "Hybrid search (dense and keyword, rank fusion, reranker), packed context with parent passages, an answer with quotes, " +
    "the quote check with one repair, a planner loop of up to 4 rounds, key pages and a verify pass on the cited page images. " +
    "The pipeline of the MADQA submission of 30 November 2026 (93.4% accuracy, 85.0 page F1).",
  index: {
    /** Reads the pages that the vision policy picks. */
    readModel: "google/gemini-3.8-flash",
    renderDpi: 110,
    chunkTokens: 350,
    embedModel: EMBED_MODEL,
    dimensions: DIMENSIONS,
  },
  search: {
    rrfK: 60,
    topK: 40,
    rerankModel: RERANK_MODEL,
    rerankTopN: 30,
    /** Tokens of packed context for the first answer. */
    budget: 8000,
    rewriteModel: "google/gemini-3.5-flash-lite",
  },
  answer: {
    model: "anthropic/claude-sonnet-5.5",
    planModel: "google/gemini-3.5-flash",
    planRounds: 4,
    keyPagesModel: "google/gemini-3.5-flash",
    verifyModel: "google/gemini-4-argon",
  },
} as const
