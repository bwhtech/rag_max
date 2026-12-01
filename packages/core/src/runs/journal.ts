import { sql } from "../db"

/** The event journal: one ordered list of events for each run and each source. Events are stored in Postgres, so a
 * caller can read them again at any time, and passed on in memory to the callers that follow a stream now.
 * One server process writes a stream; `seq` starts at 1 and has no gaps. */

export type Stored<T> = T & { seq: number; at: string }
type Listener = (event: Stored<{ type: string }>) => void

const listeners = new Map<string, Set<Listener>>()
const lastSeqs = new Map<string, Promise<number>>()
const writes = new Map<string, Promise<unknown>>()

/** Adds an event to a stream. It returns at once; the write to Postgres follows in order. */
export function append<T extends { type: string }>(stream: string, event: T): void {
  const write = (writes.get(stream) ?? Promise.resolve()).then(async () => {
    lastSeqs.set(stream, lastSeqs.get(stream) ?? storedLastSeq(stream))
    const seq = (await lastSeqs.get(stream)!) + 1
    lastSeqs.set(stream, Promise.resolve(seq))
    const { type, ...data } = event
    const [row] = await sql`insert into events (stream, seq, type, data) values (${stream}, ${seq}, ${type}, ${data as any}::jsonb) returning at`
    const stored = { ...event, seq, at: new Date(row.at).toISOString() }
    for (const listener of listeners.get(stream) ?? []) listener(stored)
  })
  writes.set(stream, write.catch((error) => console.error(`journal ${stream}:`, error)))
}

/** Resolves when every event appended so far is stored. */
export function flushed(stream: string) {
  return writes.get(stream) ?? Promise.resolve()
}

async function storedLastSeq(stream: string) {
  const [row] = await sql`select coalesce(max(seq), 0)::int as seq from events where stream = ${stream}`
  return row.seq as number
}

export async function lastSeq(stream: string) {
  await flushed(stream)
  return storedLastSeq(stream)
}

async function read(stream: string, after: number) {
  const rows = await sql`select seq, type, data, at from events where stream = ${stream} and seq > ${after} order by seq`
  return rows.map((row: any) => ({ ...row.data, type: row.type, seq: row.seq, at: new Date(row.at).toISOString() }))
}

/** The stream's events after `after`, stored ones first and then live ones, until an event of a `terminal` type. */
export async function* follow<T extends { type: string }>(stream: string, after: number, terminal: string[]): AsyncGenerator<Stored<T>> {
  const queue: Stored<{ type: string }>[] = []
  let wake: (() => void) | undefined
  const listener: Listener = (event) => {
    queue.push(event)
    wake?.()
  }
  const set = listeners.get(stream) ?? new Set()
  listeners.set(stream, set)
  set.add(listener)
  try {
    // Listen first, then read what is stored: an event is then in the stored rows, in the queue, or in both.
    await flushed(stream)
    const [ended] = await sql`select 1 from events where stream = ${stream} and type in ${sql(terminal)} limit 1`
    let last = after
    for (const event of await read(stream, after)) {
      last = event.seq
      yield event
      if (terminal.includes(event.type)) return
    }
    // The stream ended at or before `after`: nothing more will come.
    if (ended) return
    for (;;) {
      while (queue.length) {
        const event = queue.shift()!
        if (event.seq <= last) continue
        last = event.seq
        yield event as Stored<T>
        if (terminal.includes(event.type)) return
      }
      await new Promise<void>((resolve) => (wake = resolve))
      wake = undefined
    }
  } finally {
    set.delete(listener)
    if (!set.size) listeners.delete(stream)
  }
}

/** Frees the memory kept for a stream that has ended. Its stored events stay. */
export async function close(stream: string) {
  await flushed(stream)
  lastSeqs.delete(stream)
  writes.delete(stream)
}

/** Removes a stream's events, when its run or source is removed. */
export async function drop(streams: string[]) {
  if (!streams.length) return
  await Promise.all(streams.map((stream) => flushed(stream)))
  await sql`delete from events where stream in ${sql(streams)}`
  for (const stream of streams) {
    lastSeqs.delete(stream)
    writes.delete(stream)
  }
}
