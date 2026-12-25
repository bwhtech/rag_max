import { RagError } from "@ragmax/client"
import type { OfficePage } from "./blocks"

/** Word and Excel files become pages here. The parsing runs in a process of its own: a file from outside cannot
 * hold up the server, reach its keys, or live past the time limit. */

const TIME_LIMIT_MS = 60_000
const MOST_OUTPUT_BYTES = 400 * 1024 * 1024

export type Converted = { pages: OfficePage[] } | { problem: string }

let last: Promise<unknown> = Promise.resolve()

/** One file at a time, as a large one takes much memory. */
export function convertOffice(name: string, bytes: Uint8Array): Promise<OfficePage[]> {
  const turn = last.then(() => convert(name, bytes))
  last = turn.catch(() => {})
  return turn
}

async function convert(name: string, bytes: Uint8Array): Promise<OfficePage[]> {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/process.ts`], {
    cwd: import.meta.dir,
    env: {},
    stdin: bytes,
    stdout: "pipe",
    stderr: "ignore",
    timeout: TIME_LIMIT_MS,
    killSignal: "SIGKILL",
    maxBuffer: MOST_OUTPUT_BYTES,
  })
  const output = await new Response(child.stdout).text()
  const failed = (await child.exited) !== 0
  if (failed) throw invalid(`${name} ${child.signalCode ? "takes too long to read." : "cannot be opened."}`)
  const converted = JSON.parse(output) as Converted
  if ("problem" in converted) throw invalid(`${name} ${converted.problem}`)
  return converted.pages
}

function invalid(message: string) {
  return new RagError({ code: "invalid", message, retryable: false })
}
