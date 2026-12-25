// The interface of the RAG Max server. Every adapter satisfies it: the HTTP client in this package, and the
// in-process adapter in @ragmax/core that the evals and tests use.
//
// Words used here:
// - Knowledge base: a named set of sources. The consumer chooses its id.
// - Source: one uploaded file: PDF, Word (.docx) or Excel (.xlsx).
// - Page: a physical page of a source: its text as read, and its image.
// - Passage: a piece of a page of about 350 tokens.
// - Packed context: the passages that the answer step reads.
// - Answer: text and claims, each claim with citations. Or "not found", with what is missing.
// - Citation: a source, a page and an exact quote from that page.
// - Run: one durable `ask`. It continues when the caller disconnects.

// ---------- Usage ----------

/** What one model cost within an operation. */
export type ModelUsage = { model: string; calls: number; usd: number; promptTokens: number; completionTokens: number }

/** The cost of one operation (a run, a source, a search), in total so far. It is cumulative: store it in place of
 * the last value you stored for the operation, and never add it to that value. `revision` grows with each change. */
export type Usage = {
  usd: number
  promptTokens: number
  completionTokens: number
  calls: number
  byModel: ModelUsage[]
  /** Calls that were sent to the model provider and whose result was lost in a crash. Their cost is not in `usd`. */
  unresolvedCalls: number
  revision: number
}

// ---------- Sources ----------

export type SourceStatus = "queued" | "reading" | "indexing" | "ready" | "failed"

export type Source = {
  id: string
  knowledgeBase: string
  name: string
  pages: number
  bytes: number
  status: SourceStatus
  /** 0 to 1 while the source is read and indexed. */
  progress: number
  /** What the worker does now, in words for a person. */
  stage: string | null
  /** Why the source failed. */
  error: string | null
  usage: Usage
  createdAt: string
  readyAt: string | null
}

export type SourceFile = { name: string; bytes: Uint8Array | ArrayBuffer | Blob }

/** A page as the server read it. `reading` says where the text came from: the PDF text layer, or a vision model. */
export type Page = { sourceId: string; sourceName: string; page: number; text: string; reading: "text" | "vision"; width: number; height: number }

/** Rectangles in page coordinates: each value is a share (0 to 1) of the page width or height. */
export type Rect = { x: number; y: number; w: number; h: number }

export type PageImage = { sourceId: string; page: number; mediaType: "image/jpeg"; bytes: Uint8Array; highlight: Rect[] }

// ---------- Search ----------

export type Passage = { id: string; sourceId: string; sourceName: string; page: number; text: string }

export type PackedContext = {
  passages: Passage[]
  tokens: number
  budget: number
  /** True when the deadline cut a step short. The passages are then the best the finished steps gave. */
  partial: boolean
  partialReason: string | null
}

export type SearchOptions = {
  /** Limit the search to these sources. Absent: all ready sources of the knowledge base. Empty: none. */
  sources?: string[]
  /** Return what is ready after this many milliseconds. */
  deadlineMs?: number
}

export type SearchResult = { context: PackedContext; usage: Usage; ms: number }

// ---------- Quotes ----------

export type QuoteInput = { sourceId: string; page: number; quote: string }
/** `found`: the quote's words are on the page's text, in order. No model reads anything for this check. */
export type QuoteVerdict = QuoteInput & { found: boolean }

// ---------- Answers ----------

/** `evidence` says how a valid citation was checked. "text": the quote is in the page's text. "image": the answer
 * model read it from the page image it was shown, so no text comparison backs it. null: the citation is not valid. */
export type Citation = { sourceId: string; sourceName: string; page: number; quote: string; valid: boolean; evidence: "text" | "image" | null }
export type Claim = { text: string; citations: Citation[] }
export type PageRef = { sourceId: string; sourceName: string; page: number }

/** The verify step: a second model read the images of the cited pages again.
 * - "same": the pages support the answer.
 * - "different": the pages show another value. The answer text is then the second reader's, `revisedFrom` holds the
 *   first answer, and the claims are rebuilt: one claim that cites the checked pages as image evidence.
 * - "unclear": the pages do not hold what is needed to check.
 * - "skipped": no page image was available, or the step failed. */
export type Verification = { verdict: "same" | "different" | "unclear" | "skipped"; model: string; where: string; revisedFrom: string | null }

export type Answer = {
  /** False: the sources do not contain a supported answer. `text` then says so, and `missing` names what was looked for. */
  found: boolean
  text: string
  claims: Claim[]
  missing: string[]
  /** The cited pages that the answer rests on. null when the step did not run. */
  keyPages: PageRef[] | null
  verification: Verification | null
  errors: string[]
}

/** Which answer pipeline produced a result. `id` and `hash` name the fixed, measured profile. `departures` lists every
 * option of this run that differs from it; an empty list means the measured pipeline, unchanged. */
export type ProfileStamp = { id: string; hash: string; departures: string[] }

export type AnswerResult = {
  answer: Answer
  profile: ProfileStamp
  /** "partial": the run stopped early (the cost limit, for one) and returns the best checked answer it had. */
  execution: "complete" | "partial"
  partialReason: string | null
  usage: Usage
  ms: number
}

export type AskCall = {
  /** Chosen by the caller, one per intended answer, for example `${replyId}/${toolCallId}`. The same key with the same
   * question and options returns the same run and never starts a second paid one. The same key with other input is a
   * `conflict` error. */
  key: string
  /** Limit the answer to these sources. Absent: all sources that are ready when the run is accepted. Empty: none. */
  sources?: string[]
  /** Another answer model than the profile's. It must be on the server's list. Recorded as a departure. */
  answerModel?: string
  /** Stop starting new steps when the run has cost this much. One step can pass the limit. */
  maxUsd?: number
  /** Benchmark option: never return "not found"; give the best-supported answer. Off by default. In a product this
   * is a guess. Recorded as a departure. */
  bestEffort?: boolean
  /** "full" adds each step's details (candidates, the packed context) to its events. For evals and debugging. */
  trace?: "summary" | "full"
}

export type TraceStep = {
  id: string
  name: string
  status: "running" | "done" | "failed" | "skipped"
  ms: number | null
  promptTokens: number
  completionTokens: number
  usd: number
  summary: string
  /** Present with `trace: "full"`. */
  detail?: unknown
}

export type RunStatus = "queued" | "running" | "done" | "failed"

/** Events of a run, in order. `seq` starts at 1 and has no gaps.
 * - "step": progress. A later event with the same `step.id` replaces the earlier one.
 * - "draft": the answer text while it is written, before its quotes are checked. Each draft replaces the last one.
 *   A run can start a new draft from the beginning when it answers again.
 * - "checked": the answer with its quotes checked, before the verify step reads the page images again. Sent once,
 *   and only for an answer that was found. The verify step takes several seconds and seldom changes the answer, so
 *   a consumer can show this answer now. "final" follows and is the answer to keep: it is the same answer with its
 *   verification, or the corrected one.
 * - "final" or "failed": exactly one of them ends the run. */
export type RunEvent = { seq: number; at: string } & RunEventBody
export type RunEventBody =
  | { type: "step"; step: TraceStep }
  | { type: "draft"; text: string }
  | { type: "checked"; answer: Answer }
  | { type: "final"; result: AnswerResult }
  | { type: "failed"; error: RagErrorData }

export type RunSnapshot = {
  id: string
  knowledgeBase: string
  key: string
  question: string
  status: RunStatus
  /** The `seq` of the last event so far. */
  lastSeq: number
  usage: Usage
  result: AnswerResult | null
  error: RagErrorData | null
  createdAt: string
  finishedAt: string | null
}

/** Events of a source, in order. "ready", "failed" and "removed" end the stream. */
export type SourceEvent = { seq: number; at: string } & SourceEventBody
export type SourceEventBody =
  | { type: "progress"; status: SourceStatus; progress: number; stage: string | null }
  | { type: "ready"; source: Source }
  | { type: "failed"; error: string }
  | { type: "removed" }

/** The fixed answer profile, for a consumer that wants to show or record it. */
export type Profile = { id: string; hash: string; description: string; answerModel: string; answerModels: string[]; settings: Record<string, unknown> }

// ---------- Errors ----------

export type RagErrorCode =
  | "invalid" // the request is malformed
  | "unauthorized" // no API key, or an unknown one
  | "forbidden" // the key does not give access to this knowledge base
  | "not_found" // no such knowledge base, source, page or run
  | "conflict" // the idempotency key was used with other input
  | "not_ready" // a named source is not ready
  | "interrupted" // the server stopped while the run was in progress; the run is not repeated
  | "model_error" // a model call failed after its retries
  | "spend_cap" // the server's daily spend cap is reached
  | "unavailable" // the server cannot be reached
  | "internal"

export type RagErrorData = { code: RagErrorCode; message: string; retryable: boolean }

export class RagError extends Error {
  readonly code: RagErrorCode
  readonly retryable: boolean
  constructor(data: RagErrorData) {
    super(data.message)
    this.name = "RagError"
    this.code = data.code
    this.retryable = data.retryable
  }
  toJSON(): RagErrorData {
    return { code: this.code, message: this.message, retryable: this.retryable }
  }
}

// ---------- The interface ----------

export interface Rag {
  /** A handle on one knowledge base. It makes no call. The knowledge base is created when its first source is added. */
  knowledgeBase(id: string): KnowledgeBase
  /** A handle on a run by its id, to read it or to attach to its events again. */
  run(id: string): Run
  profile(): Promise<Profile>
}

export interface KnowledgeBase {
  readonly id: string
  readonly sources: Sources
  /** Starts a durable answer run and returns when the server has accepted it. The answer comes from the measured
   * pipeline. The question must stand alone: resolve "and for part-timers?" into a full question before you call. */
  ask(question: string, call: AskCall): Promise<Run>
  /** The packed context for a query: the step before the answer. No answer model runs. */
  search(query: string, options?: SearchOptions): Promise<SearchResult>
  /** The text of pages `from` to `to` (inclusive; `to` defaults to `from`). At most 20 pages a call. */
  readPages(sourceId: string, pages: { from: number; to?: number }): Promise<Page[]>
  /** The image of a page. With `highlight`, also the rectangles where that quote stands. */
  pageImage(sourceId: string, page: number, options?: { highlight?: string }): Promise<PageImage>
  /** The quote check alone: citations in, verdicts out, in the same order. */
  checkQuotes(quotes: QuoteInput[]): Promise<QuoteVerdict[]>
  /** Removes the knowledge base with its sources, files and runs. */
  remove(): Promise<void>
}

export interface Sources {
  /** Adds a file and returns at once; a worker reads and indexes it. The same file (by content) added twice to one
   * knowledge base is one source, and the second call returns it as it is. */
  add(file: SourceFile): Promise<Source>
  get(sourceId: string): Promise<Source>
  list(): Promise<Source[]>
  /** Queues a failed source again. Pages that were read are kept. */
  retry(sourceId: string): Promise<Source>
  /** Removes the source, its files and its passages. Returns its final usage. */
  remove(sourceId: string): Promise<{ usage: Usage }>
  /** Progress events after `after` (a `seq`; 0 or absent for all), until the source is ready, failed or removed. */
  events(sourceId: string, after?: number): AsyncIterable<SourceEvent>
}

export interface Run {
  readonly id: string
  get(): Promise<RunSnapshot>
  /** The run's events after `after` (a `seq`; 0 or absent for all), then live ones until the run ends. Safe to call
   * again after a disconnect with the last `seq` seen. */
  events(after?: number): AsyncIterable<RunEvent>
  /** Waits for the run to end. Throws a RagError when it failed. */
  result(): Promise<AnswerResult>
}
