// Runs before every test file: points the server at the test database, a throwaway data folder and the fake models.
// Set RAG_TEST_DATABASE_URL (in the root .env.test, which is not committed) to a database that tests may empty.
// Each package runs its tests from its own folder, so this file reads the root .env.test itself.
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const envFile = join(import.meta.dir, ".env.test")
if (!process.env.RAG_TEST_DATABASE_URL && existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (match) process.env[match[1]] ??= match[2].replace(/^(["'])(.*)\1$/, "$2")
  }
}

const url = process.env.RAG_TEST_DATABASE_URL
if (!url) throw new Error("Set RAG_TEST_DATABASE_URL to a Postgres database with pgvector that the tests may empty.")
if (!/test/i.test(new URL(url).pathname)) throw new Error("RAG_TEST_DATABASE_URL must name a database with \"test\" in its name: the tests empty it.")
process.env.RAG_DATABASE_URL = url
process.env.RAG_DATA_DIR = mkdtempSync(join(tmpdir(), "rag-max-test-"))
process.env.RAG_MODELS = "fake"
process.env.RAG_ANSWER_MODELS = "test/other-answer-model"
process.env.RAG_DAILY_CAP_USD = "1000"
