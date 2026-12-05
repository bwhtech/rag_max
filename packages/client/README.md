# @ragmax/client

A typed client for a RAG Max server. RAG Max answers questions from PDF documents, with a checked quote and page for each claim.

This package has:

- the interface of the server, as TypeScript types;
- `createRagClient`, an HTTP client with no dependencies;
- `sourceTools`, tools that an application gives its own model: `ask_sources`, `search_sources`, `read_pages`, `view_page` and `list_sources`.

```ts
import { createRagClient } from "@ragmax/client"

const rag = createRagClient({ url: "http://127.0.0.1:4980", apiKey })
const kb = rag.knowledgeBase("workspace-42")

const source = await kb.sources.add({ name: "handbook.pdf", bytes })
for await (const event of kb.sources.events(source.id)) console.log(event)

const run = await kb.ask("How many days of annual leave do part-time staff get?", { key: `${replyId}/${toolCallId}` })
for await (const event of run.events()) {
  if (event.type === "checked") show(event.answer)      // quotes checked
  if (event.type === "final") show(event.result.answer) // the answer to keep
}
```

An ask is a durable run. The same key returns the same run and is never paid twice. After a disconnect, `run.events(lastSeq)` gives the rest.

You need a RAG Max server and an API key for it. The package works in Node 20 or later, Bun, Deno and browsers.

## License

MIT. See [LICENSE](./LICENSE).
