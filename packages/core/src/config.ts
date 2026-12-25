import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

/** Server settings, from the environment. Secrets come from the environment or from a file, never from a request. */
const dataDir = resolve(process.env.RAG_DATA_DIR ?? "./data")

export const config = {
  host: process.env.RAG_HOST ?? "127.0.0.1",
  port: Number(process.env.RAG_PORT ?? 4980),
  /** When set, the server listens on this Unix socket and not on a TCP port. */
  socket: process.env.RAG_SOCKET ?? "",
  dataDir,
  databaseUrl: process.env.RAG_DATABASE_URL ?? "postgres://rag:rag@127.0.0.1:5432/rag_max",
  dbPool: Number(process.env.RAG_DB_POOL ?? 16),
  /** "openrouter", or "fake" for tests and for a consumer's development: no model is called and nothing is paid. */
  models: (process.env.RAG_MODELS ?? "openrouter") as "openrouter" | "fake",
  openRouterKey: process.env.OPENROUTER_API_KEY || readSecret(process.env.OPENROUTER_API_KEY_FILE),
  /** No model call starts when the day's spend (UTC) has reached this. */
  dailyCapUsd: Number(process.env.RAG_DAILY_CAP_USD ?? 50),
  sourceConcurrency: Number(process.env.RAG_SOURCE_CONCURRENCY ?? 3),
  pageConcurrency: Number(process.env.RAG_PAGE_CONCURRENCY ?? 8),
  runConcurrency: Number(process.env.RAG_RUN_CONCURRENCY ?? 8),
  /** Answer models a caller may ask for in place of the profile's. Comma-separated. */
  answerModels: (process.env.RAG_ANSWER_MODELS ?? "").split(",").map((id) => id.trim()).filter(Boolean),
  maxUploadBytes: Number(process.env.RAG_MAX_UPLOAD_MB ?? 200) * 1024 * 1024,
}

export const paths = {
  file: (sourceId: string) => join(config.dataDir, "sources", `${sourceId}.pdf`),
  /** The pages that a Word or Excel file became. Such a source has this file and no PDF. */
  officePages: (sourceId: string) => join(config.dataDir, "sources", `${sourceId}.pages.json`),
  pages: (sourceId: string) => join(config.dataDir, "pages", sourceId),
  image: (sourceId: string, page: number) => join(config.dataDir, "pages", sourceId, `${page}.jpg`),
}

function readSecret(file: string | undefined) {
  return file && existsSync(file) ? readFileSync(file, "utf8").trim() : ""
}
