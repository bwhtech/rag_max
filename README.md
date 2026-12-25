# RAG Max

RAG Max answers questions from PDF, Word and Excel documents and shows where each answer comes from. It runs as one server process with its own Postgres database. Other applications use it over HTTP.

The answer pipeline is the one that scored 93.4% accuracy and 85.0 page F1 on the [MADQA](https://huggingface.co/spaces/OpenDataLab/MADQA) benchmark on 30 November 2026. It was developed in the `rag-playground` repository and moved here. A run of the check set here on 1 December 2026 gave the same result within the noise between two runs ([evals/README.md](evals/README.md)).

## What it does

- **Sources.** You add PDF, Word (.docx) and Excel (.xlsx) files to a knowledge base. A worker reads each page (the text layer, and a vision model for scans and pages with pictures), splits the text into passages and builds a search index.
- **Search.** A query returns the packed context: the passages an answer would be written from, with source and page.
- **Ask.** A question returns a finished answer. Each claim has citations (source, page, exact quote), and every quote is checked against the page. When the sources do not hold the answer, the result is "not found" and not a guess.
- **Pages.** You can read the text of pages and get page images, with the place of a quote marked.

### Word and Excel files

A Word or Excel file becomes pages of its own when it is added ([`packages/core/src/reading/office`](packages/core/src/reading/office)). The text comes from the file itself, so tables stay tables and most pages need no vision model.

- **Word.** Clauses keep the numbers that Word shows. A page starts where Word last showed one, so a citation names the same page; a file that Word never saved is cut into pages here. Hidden and deleted text, and the running header and footer, are left out.
- **Excel.** Each sheet starts a page, and its header row stands on every page. Values are as Excel shows them, and a formula gives its last saved result. Hidden sheets and charts are left out.
- **Limits.** The parsing runs in a separate process without the server's environment, for at most 60 seconds. A file may unpack to 200 MB and have 2,000 pages. Files with a password and the old .doc and .xls formats are refused.

## Run it

You need [Bun](https://bun.sh) 1.4 or later, Postgres 15 or later with the [pgvector](https://github.com/pgvector/pgvector) extension, and an [OpenRouter](https://openrouter.ai) key.

```sh
bun install
cp .env.example .env        # set RAG_DATABASE_URL and OPENROUTER_API_KEY
bun run keys create my-app  # prints an API key once
bun run server              # http://127.0.0.1:4980
```

The server creates its tables at start. Every model call goes to OpenRouter with zero data retention.

To try the server without any model call or cost, start it with `RAG_MODELS=fake`. Sources are then read from their text layer, search ranks by shared words, and an answer quotes the best matching sentence. Use this mode to develop and test an application that calls the server.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `RAG_DATABASE_URL` | | The Postgres database |
| `RAG_DATA_DIR` | `./data` | Uploaded files and page images |
| `RAG_HOST`, `RAG_PORT` | `127.0.0.1`, `4980` | Where the server listens |
| `RAG_SOCKET` | | A Unix socket path. When set, the server listens there and not on the port |
| `OPENROUTER_API_KEY` or `OPENROUTER_API_KEY_FILE` | | The model provider key |
| `RAG_DAILY_CAP_USD` | `50` | No model call starts when the day's spend (UTC) has reached this |
| `RAG_ANSWER_MODELS` | | Answer models a caller may ask for in place of the profile's |
| `RAG_MODELS` | `openrouter` | `fake` runs without any model |
| `RAG_SOURCE_CONCURRENCY`, `RAG_PAGE_CONCURRENCY`, `RAG_RUN_CONCURRENCY` | `3`, `8`, `8` | Sources, pages and answers in progress at one time |

### API keys

```sh
bun run keys create ponder                 # a key for every knowledge base
bun run keys create wiki --kb wiki-main    # a key for one knowledge base
bun run keys create ponder --out /run/secrets/rag-key   # write the key to a file
bun run keys list
bun run keys revoke <key id>
```

The server knows keys and knowledge bases. It does not know people: the application that calls it decides who may ask what.

## Use it from an application

`packages/client` is `@ragmax/client`: the interface as TypeScript types, an HTTP client with no dependencies, and tools for an application's model.

```ts
import { createRagClient } from "@ragmax/client"

const rag = createRagClient({ url: "http://127.0.0.1:4980", apiKey })
const kb = rag.knowledgeBase("workspace-42")           // created when its first source is added

const source = await kb.sources.add({ name: "handbook.pdf", bytes })
for await (const event of kb.sources.events(source.id)) console.log(event)   // progress, then "ready"

const { context } = await kb.search("annual leave for part-time staff", { deadlineMs: 5000 })

const run = await kb.ask("How many days of annual leave do part-time staff get?", { key: `${replyId}/${toolCallId}` })
for await (const event of run.events()) {
  if (event.type === "draft") show(event.text)          // the answer while it is written
  if (event.type === "checked") show(event.answer)      // quotes checked; the second read of the pages still runs
  if (event.type === "final") show(event.result.answer) // the answer to keep, with citations
}
```

Read [`packages/client/src/interface.ts`](packages/client/src/interface.ts) for the full interface. The main rules:

- **An ask is a durable run.** It returns at once and continues when the caller disconnects. Its events have numbers (`seq`). After a disconnect, call `run.events(lastSeq)` to get the rest.
- **The caller gives each ask a key.** The same key with the same question returns the same run and is never paid twice. Use an id that is stable across retries, such as the reply id with the tool call id. A run is never repeated on its own; a second answer needs a new key.
- **Usage is cumulative.** Each run, source and search reports what it cost so far. Store the value in place of the last one; do not add it.
- **The question must stand alone.** The server keeps no conversation. The application turns "and for part-timers?" into a full question before it asks.
- **A source is searchable only when it is ready.** An ask uses the sources that are ready when it is accepted.

### Tools for a model

```ts
import { sourceTools } from "@ragmax/client"

const tools = sourceTools(kb, { turnKey: replyId })
// ask_sources, search_sources, read_pages, view_page, list_sources:
// each has a name, a description, a JSON Schema for its input and an execute function.
const result = await tools.ask_sources.execute({ question }, { toolCallId })
if (result.completesReply) show(result.output.answer)   // show the answer as it is and end the reply
```

The application's code chooses the knowledge base and, when wanted, a list of sources. The model can narrow a call to one of them and can never reach another.

`ask_sources` returns the measured answer. When it found one, `completesReply` is true: show the answer as it is and end the reply. When the answer is "not found", the model goes on and can say so or use its other tools. `search_sources` returns passages for work where the application's own model writes: a summary, a comparison, a draft.

### HTTP

Send `Authorization: Bearer <key>` with every request. Errors are `{"error": {"code", "message", "retryable"}}`.

| Request | Does |
|---|---|
| `POST /v1/knowledge-bases/:kb/sources` (form field `file`) | Adds a source |
| `GET /v1/knowledge-bases/:kb/sources` and `…/sources/:id` | Lists sources; one source |
| `POST …/sources/:id/retry`, `DELETE …/sources/:id` | Tries a failed source again; removes a source |
| `GET …/sources/:id/events?after=` | Progress, as server-sent events |
| `GET …/sources/:id/pages?from=&to=` | Page text |
| `GET …/sources/:id/pages/:page/image`, `…/highlight?quote=` | The page image; where a quote stands on it |
| `POST /v1/knowledge-bases/:kb/search` `{query, sources?, deadlineMs?}` | The packed context |
| `POST /v1/knowledge-bases/:kb/quote-checks` `{quotes}` | The quote check alone |
| `POST /v1/knowledge-bases/:kb/runs` `{question, key, …}` | Starts an ask |
| `GET /v1/runs/:id`, `GET /v1/runs/:id/events?after=` | A run; its events |
| `DELETE /v1/knowledge-bases/:kb` | Removes a knowledge base |
| `GET /v1/profile`, `GET /health` | The answer profile; a liveness check without a key |

## The measured profile

`ask` and `search` use one fixed profile, `rag-max-1` ([`packages/core/src/profile.ts`](packages/core/src/profile.ts)):

1. Dense search (Qwen3 embeddings in pgvector) and keyword search (Postgres full-text search with rare terms weighted up), joined by reciprocal rank fusion.
2. The Qwen3 reranker over the top 30, then the packed context: the best passages with their parent groups, up to 8,000 tokens.
3. An answer from Claude Sonnet 5.5 as claims with exact quotes. Each quote is compared with its page. Failed quotes get one repair call.
4. While the answer lacks something, a planner (Gemini 3.5 Flash) picks what to fetch next: more searches, pages to read, page images to look at. Up to 4 rounds.
5. Key pages: a small model keeps only the cited pages that the answer rests on.
6. Verify: Gemini 4 Argon reads the images of those pages again. When they show another value, its answer replaces the first one.

Every answer carries the profile's id and hash, and a list of departures. An empty list means the measured pipeline, unchanged. Two options depart from it and are off by default: `bestEffort` (never "not found"; for benchmarks that give nothing for it) and `answerModel`.

A change to a prompt or a setting changes the hash, and a test fails until the new hash is written down on purpose. Do that only together with a new measurement.

## How the code is laid out

The repository is a [Turborepo](https://turborepo.com) with Bun workspaces:

```
apps/
  server/   the HTTP adapter, API keys and the process entry
packages/
  client/   @ragmax/client: the interface, the HTTP client, the model tools
  core/     the modules and the in-process adapter (createRag)
    models/     the port to the model provider: OpenRouter and a fake; the ledger of every call
    reading/    PDF to pages: text layer, which pages a vision model reads, the page reader
    indexing/   chunking, the index build, keyword and vector lookup
    retrieval/  the search policy: fusion, rerank, packed context, follow-up search
    citations/  the quote check
    answering/  the answer rules, the planner loop, key pages, verify
    sources/    knowledge bases, source states, the worker
    runs/       durable runs and the event journal
evals/      the eval runner and the playground importer
```

The HTTP server and the client are adapters of one interface. The evals and the tests call the same interface in-process.

A new client of RAG Max (for example a Python client or an MCP adapter) goes in `packages/` when other code imports it, and in `apps/` when it runs as a process. Give it the scripts `build`, `typecheck` and `test` that apply to it, and Turborepo runs them with the others.

## Build, check and test

```sh
echo 'RAG_TEST_DATABASE_URL=postgres://rag:password@127.0.0.1:5432/rag_max_test' > .env.test
bun run check       # build, typecheck and test every package
bun run build       # only the client's dist/
bun run dev         # the server in watch mode, and the client's dist/ in watch mode
```

Turborepo keeps the result of each task in `.turbo/` and runs a task again only when its files change. To run the tasks of one package, add a filter: `bun run test --filter=@ragmax/core`.

The tests need a Postgres database with pgvector that they may empty. They use the fake models, so they call no network and cost nothing. The core and server tests share that database, so the server tests start after the core tests. `apps/server/tests/contract.test.ts` runs one suite through both the in-process and the HTTP adapter.

An application outside this repository that uses the built client (Ponder Chat, for one) needs `packages/client/dist/`. Run `bun run build` after a change to the client, or keep `bun run dev` running.

## Release @ragmax/client

A release has two parts. You choose the version on your computer. GitHub Actions checks the code and publishes it to npm.

1. Check out `main` and pull the latest commits.
2. Run `bun run release:client patch` (or `minor`, `major`, or a version such as `0.2.0-beta.0`).
   - **patch** for fixes, **minor** for new features that do not break existing code, **major** for changes that break existing code.
   - A prerelease, such as `0.2.0-beta.0`, goes to the `next` tag on npm. `latest` stays on the last stable version.

The command runs `bun run check`, sets the version in `packages/client/package.json` and `bun.lock`, commits "Release @ragmax/client v0.1.1", tags `client-v0.1.1` and pushes both.

The tag starts [the release workflow](.github/workflows/release-client.yml). It builds, typechecks and tests everything again (with a Postgres service for the tests), publishes the client to npm and creates a GitHub release.

### How the workflow publishes

The workflow uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers). npm gives the workflow a short-lived token for each run, so no npm token is stored in GitHub. npm also adds a provenance statement to each version, which links it to the commit and the workflow run.

The package settings on npmjs.com hold the trusted publisher:

| Field             | Value                  |
| ----------------- | ---------------------- |
| Publisher         | GitHub Actions         |
| Organization      | `bwhtech`              |
| Repository        | `rag_max`              |
| Workflow filename | `release-client.yml`   |
| Environment       | (empty)                |
| Allowed actions   | Allow `npm publish`    |

Without "Allow `npm publish`", the workflow can only stage a version, and each release waits for approval on npmjs.com. npm does not let you change these fields later: if you rename the workflow file, delete the trusted publisher on npmjs.com and add a new one.

Version 0.1.0 was published by hand on 5 December 2026, because npm sets up a trusted publisher only for a package that exists. npm deletes a trusted publisher that has not published within 2 days of its creation; if that happens, add it again just before the next release. After the first publish from the workflow, set "Publishing access" to "Require two-factor authentication and disallow tokens".

## Not here yet

- An MCP adapter.
- File formats other than PDF.
