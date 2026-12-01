import { existsSync, unlinkSync } from "node:fs"
import { config, PROFILE, start } from "rag-max-core"
import { createApp } from "./http"

// The RAG Max server: one process with its own Postgres database. See README.md for the settings.
if (config.models === "openrouter" && !config.openRouterKey) {
  console.error("No OpenRouter key. Set OPENROUTER_API_KEY or OPENROUTER_API_KEY_FILE, or run with RAG_MODELS=fake to try the server without any model.")
  process.exit(1)
}
await start()
const app = createApp()
const shared = { fetch: app.fetch, maxRequestBodySize: config.maxUploadBytes }
if (config.socket) {
  if (existsSync(config.socket)) unlinkSync(config.socket)
  Bun.serve({ ...shared, unix: config.socket })
  console.log(`RAG Max (${PROFILE.id}, models: ${config.models}) on unix:${config.socket}`)
} else {
  // 255 seconds is the longest idle time Bun allows; event streams send a keep-alive line well within it.
  Bun.serve({ ...shared, idleTimeout: 255, hostname: config.host, port: config.port })
  console.log(`RAG Max (${PROFILE.id}, models: ${config.models}) on http://${config.host}:${config.port}`)
}
