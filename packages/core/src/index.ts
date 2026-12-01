// rag-max-core: the modules of the RAG Max server and its in-process adapter.
import { migrate } from "./db"
import { recover } from "./runs/runs"
import { worker } from "./sources/worker"

export { createRag } from "./rag"
export { config, paths } from "./config"
export { sql, migrate } from "./db"
export { fakeModels, useModels } from "./models"
export { manifest } from "./manifest"
export { PROFILE } from "./profile"
export { worker } from "./sources/worker"

/** Prepares the database and starts the background work: the source worker, and the runs the last process left. */
export async function start() {
  await migrate()
  await recover()
  await worker.start()
}
