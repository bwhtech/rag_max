// Runs before every test file: points the server at the test database, a throwaway data folder and the fake models.
// Set RAG_TEST_DATABASE_URL (in .env.test, which is not committed) to a database that tests may empty.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const url = process.env.RAG_TEST_DATABASE_URL
if (!url) throw new Error("Set RAG_TEST_DATABASE_URL to a Postgres database with pgvector that the tests may empty.")
if (!/test/i.test(new URL(url).pathname)) throw new Error("RAG_TEST_DATABASE_URL must name a database with \"test\" in its name: the tests empty it.")
process.env.RAG_DATABASE_URL = url
process.env.RAG_DATA_DIR = mkdtempSync(join(tmpdir(), "rag-max-test-"))
process.env.RAG_MODELS = "fake"
process.env.RAG_ANSWER_MODELS = "test/other-answer-model"
process.env.RAG_DAILY_CAP_USD = "1000"
