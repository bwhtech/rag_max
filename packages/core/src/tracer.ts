import type { TraceStep } from "@ragmax/client"
import { addUsage, emptyUsage, type CallUsage } from "./models/port"
import type { Candidate } from "./indexing/lookup"
import type { Passage } from "@ragmax/client"

/** What a step looked at, for a full trace. */
export type StepDetail =
  | { type: "candidates"; label: string; items: Candidate[] }
  | { type: "fusion"; items: (Candidate & { denseRank: number | null; keywordRank: number | null })[] }
  | { type: "rerank"; items: (Candidate & { before: number })[] }
  | { type: "context"; tokens: number; budget: number; passages: Passage[]; parentExpansions: number }
  | { type: "text"; text: string }

export class StepHandle {
  summary = ""
  detail: StepDetail | undefined
  readonly usage = emptyUsage()

  add(usage: CallUsage) {
    addUsage(this.usage, usage)
  }
}

/** Reports each pipeline step to a sink as it starts and as it ends. A later report with the same id replaces the
 * earlier one. `full` keeps each step's detail; without it only the summary is reported. */
export class Tracer {
  readonly totals = emptyUsage()
  private readonly started = performance.now()
  private count = 0

  constructor(
    private sink: (step: TraceStep) => void = () => {},
    private full = false,
  ) {}

  async step<T>(name: string, run: (step: StepHandle) => Promise<T>): Promise<T> {
    const id = `step-${++this.count}`
    const handle = new StepHandle()
    const started = performance.now()
    this.sink({ id, name, status: "running", ms: null, promptTokens: 0, completionTokens: 0, usd: 0, summary: "" })
    try {
      const result = await run(handle)
      this.finish(id, name, "done", handle, started)
      return result
    } catch (error) {
      handle.summary = error instanceof Error ? error.message : String(error)
      this.finish(id, name, "failed", handle, started)
      throw error
    }
  }

  skip(name: string, summary: string) {
    this.sink({ id: `step-${++this.count}`, name, status: "skipped", ms: 0, promptTokens: 0, completionTokens: 0, usd: 0, summary })
  }

  elapsed() {
    return performance.now() - this.started
  }

  private finish(id: string, name: string, status: TraceStep["status"], handle: StepHandle, started: number) {
    addUsage(this.totals, handle.usage)
    this.sink({
      id,
      name,
      status,
      ms: performance.now() - started,
      promptTokens: handle.usage.promptTokens,
      completionTokens: handle.usage.completionTokens,
      usd: handle.usage.usd,
      summary: handle.summary,
      ...(this.full && handle.detail && { detail: handle.detail }),
    })
  }
}
