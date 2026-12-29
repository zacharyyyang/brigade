// Buffers events until the API acknowledges them, so nothing is lost while
// disconnected. On reconnect, everything after the last ack is replayed.
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { AgentEvent, ApiToRunner, SequencedEvent, ThreadSpec } from '@brigade/contracts'

/** These commands can be the first event source after a computer replacement. */
export function arrivalOf(
  message: ApiToRunner,
): Pick<ThreadSpec, 'sessionId' | 'moved'> | undefined {
  if ('thread' in message) return message.thread
  if (message.type === 'thread.queued' || message.type === 'thread.settle') return message
  return undefined
}

/** Events after which a thread is no longer running a turn. */
const OUT_OF_TURN = new Set<AgentEvent['type']>([
  'approval.requested',
  'question.asked',
  'ticket.opened',
  'control.changed',
])

export function turnEnded(event: AgentEvent) {
  return (
    event.type === 'turn.completed' ||
    event.type === 'error' ||
    (event.type === 'account.switched' && event.toAccountId === null)
  )
}

export function outOfTurn(event: AgentEvent) {
  return OUT_OF_TURN.has(event.type) || turnEnded(event)
}

type Stream = {
  lastSeq: number
  acked: number
  pending: SequencedEvent[]
  /**
   * When each pending event was buffered, by seq: by this runner, or when it read them back. On
   * the awake clock, which stops while the computer sleeps.
   */
  bufferedAt: Map<number, number>
  /** Since when its oldest pending event waits, as last told (waiting): it holds still. */
  since?: { seq: number; at: number }
}

/** How often the awake clock looks at the time: a longer gap between two looks was sleep. */
const TICK_MS = 1_000
/** A gap past this between two looks: the computer slept (or the process was stopped). */
const ASLEEP_MS = 5_000

/**
 * A clock that stops while the computer sleeps, in ms. No system clock does so everywhere: on
 * macOS, Node's monotonic clock (mach_continuous_time) goes on through sleep, and so does
 * Date.now(). So it ticks every second, and any look at it, a tick or not, first takes a gap
 * longer than ASLEEP_MS since the last look as sleep: whatever runs first at a wake (an ack, an
 * event, the heartbeat) sees the sleep already taken out. An event waits for the API only while
 * the computer is awake: a Mac that slept ten minutes with one unacknowledged must not report it
 * as waiting ten minutes, and alert, as it wakes (Dec 1, 2026).
 */
export function sleepAwareClock(wall: () => number = Date.now) {
  let last = wall()
  let asleep = 0
  return () => {
    const now = wall()
    if (now - last > ASLEEP_MS) asleep += now - last - TICK_MS
    last = now
    return now - asleep
  }
}

/** The runner's awake clock, ticking for as long as the process runs. */
export const awakeClock = sleepAwareClock()
setInterval(awakeClock, TICK_MS).unref()

export class Outbox {
  private streams = new Map<string, Stream>()
  private readonly metaFile: string
  /** When each thread last moved to this computer (ThreadSpec.moved), taken in once. */
  private readonly arrivalsFile: string
  private arrivals: Record<string, string>

  constructor(
    private readonly dir: string,
    private readonly awake: () => number = awakeClock,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.metaFile = join(dir, 'acked.json')
    this.arrivalsFile = join(dir, 'arrivals.json')
    this.arrivals = this.readJson<Record<string, string>>(this.arrivalsFile) ?? {}
    const acked = this.readJson<Record<string, number>>(this.metaFile) ?? {}
    for (const [sessionId, seq] of Object.entries(acked))
      this.streams.set(sessionId, { lastSeq: seq, acked: seq, pending: [], bufferedAt: new Map() })
    const now = this.awake()
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      const sessionId = file.slice(0, -'.jsonl'.length)
      const stream = this.stream(sessionId)
      let torn = false
      for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
        // A line cut short when the computer lost power: that event never left.
        const event = parseLine(line)
        if (!event) {
          torn ||= line.length > 0
          continue
        }
        stream.lastSeq = Math.max(stream.lastSeq, event.seq)
        if (event.seq > stream.acked) {
          stream.pending.push(event)
          stream.bufferedAt.set(event.seq, now)
        }
      }
      // Rewritten without it, or the next event appended would join that line and be lost too.
      if (torn)
        writeAtomic(join(dir, file), stream.pending.map((e) => JSON.stringify(e) + '\n').join(''))
    }
  }

  /** Assign the next sequence number and buffer the event on disk. */
  push(sessionId: string, event: AgentEvent): SequencedEvent {
    const stream = this.stream(sessionId)
    const sequenced = { sessionId, seq: ++stream.lastSeq, event }
    stream.pending.push(sequenced)
    stream.bufferedAt.set(sequenced.seq, this.awake())
    appendFileSync(this.file(sessionId), JSON.stringify(sequenced) + '\n', { mode: 0o600 })
    return sequenced
  }

  ack(sessionId: string, seq: number) {
    const stream = this.streams.get(sessionId)
    if (!stream || seq < stream.acked) return
    // The API holds the thread's events up to `seq`: this runner numbers its own after them.
    // One it numbered below (it took the thread in without its arrival) the API dropped.
    stream.lastSeq = Math.max(stream.lastSeq, seq)
    if (seq === stream.acked && !stream.pending.some((e) => e.seq <= seq)) return
    stream.acked = seq
    stream.pending = stream.pending.filter((e) => e.seq > seq)
    for (const buffered of stream.bufferedAt.keys())
      if (buffered <= seq) stream.bufferedAt.delete(buffered)
    if (stream.pending.length === 0) rmSync(this.file(sessionId), { force: true })
    else
      writeAtomic(
        this.file(sessionId),
        stream.pending.map((e) => JSON.stringify(e) + '\n').join(''),
      )
    writeAtomic(
      this.metaFile,
      JSON.stringify(Object.fromEntries([...this.streams].map(([id, s]) => [id, s.acked]))),
    )
  }

  /**
   * Keep these events in place of the pending ones with the same seq: their files taken
   * out (event-files.ts). Those acknowledged since are left alone.
   */
  replace(sessionId: string, events: SequencedEvent[]) {
    const stream = this.streams.get(sessionId)
    if (!stream) return
    const bySeq = new Map(events.map((e) => [e.seq, e]))
    let changed = false
    stream.pending = stream.pending.map((e) => {
      const replaced = bySeq.get(e.seq)
      if (!replaced) return e
      changed = true
      return replaced
    })
    if (changed)
      writeAtomic(
        this.file(sessionId),
        stream.pending.map((e) => JSON.stringify(e) + '\n').join(''),
      )
  }

  /** Forget a thread's pending events, as if acknowledged: it was deleted. */
  drop(sessionId: string) {
    const stream = this.streams.get(sessionId)
    if (stream) this.ack(sessionId, stream.lastSeq)
  }

  /**
   * The thread moved to this computer, its last event then numbered `seq`:
   * its events here go on after it. Whatever this computer still held of it
   * from before it left is out of date: dropped. True on a new arrival.
   */
  arrive(sessionId: string, at: string, seq: number) {
    if (this.arrivals[sessionId] === at) return false
    const stream = this.stream(sessionId)
    stream.pending = []
    stream.bufferedAt.clear()
    stream.lastSeq = stream.acked = seq
    rmSync(this.file(sessionId), { force: true })
    writeAtomic(
      this.metaFile,
      JSON.stringify(Object.fromEntries([...this.streams].map(([id, s]) => [id, s.acked]))),
    )
    this.arrivals[sessionId] = at
    writeAtomic(this.arrivalsFile, JSON.stringify(this.arrivals))
    return true
  }

  /** Every event of the thread is acknowledged: nothing of it left to send. */
  settled(sessionId: string) {
    return (this.streams.get(sessionId)?.pending.length ?? 0) === 0
  }

  /** Last pending turn state for welcome. A queue edit or log line
   * after a pause must not make the runner resume the paused turn. */
  lastUnacknowledged(sessionId: string): AgentEvent | undefined {
    return this.streams.get(sessionId)?.pending.findLast(
      ({ event }) =>
        outOfTurn(event) ||
        event.type === 'turn.started' ||
        event.type === 'account.switched' ||
        (event.type === 'message.user' && event.side?.route !== 'answer') ||
        // Project decisions are receipts until their own turn starts.
        // An unstarted answer must not hide a preceding usage pause.
        ((event.type === 'question.answered' ||
          event.type === 'ticket.answered' ||
          event.type === 'approval.resolved') &&
          !event.projectInputId),
    )?.event
  }

  /** A thread's events the API has not acknowledged yet, in order. */
  unacknowledgedFor(sessionId: string): AgentEvent[] {
    return this.streams.get(sessionId)?.pending.map((e) => e.event) ?? []
  }

  /**
   * The threads whose oldest unacknowledged event has waited more than `ms` awake: since when
   * (Date.now(), as if it had waited awake all along), and their unacknowledged events in order.
   * `awake`: now on the awake clock.
   */
  waiting(ms: number, now = Date.now(), awake = this.awake()) {
    const waiting: { sessionId: string; since: number; events: SequencedEvent[] }[] = []
    for (const [sessionId, stream] of this.streams) {
      const oldest = stream.pending[0]
      if (!oldest) continue
      const waited = awake - (stream.bufferedAt.get(oldest.seq) ?? awake)
      if (waited <= ms) continue
      // The two clocks drift by a millisecond now and then: the same wait keeps its time, or
      // the API would hear of it again at each heartbeat. A sleep moves it.
      const kept = stream.since
      const since = now - waited
      if (!kept || kept.seq !== oldest.seq || Math.abs(kept.at - since) >= 1000)
        stream.since = { seq: oldest.seq, at: since }
      waiting.push({ sessionId, since: stream.since!.at, events: stream.pending })
    }
    return waiting
  }

  /** Tell the API which turns won't have a completion in this replay.
   * A crash can leave turn.started here while the API still sees idle. */
  replayThrough() {
    const through = []
    for (const [sessionId, { pending }] of this.streams) {
      const last = pending.at(-1)
      if (!last) continue
      // The old account's error may already have reached the API.
      // A successful switch continues the turn with the same responder,
      // even when its original start is no longer in the outbox.
      const boundary = pending.findLast(
        ({ event }) =>
          event.type === 'turn.started' ||
          outOfTurn(event) ||
          (event.type === 'account.switched' && !!event.teammateId),
      )
      through.push({
        sessionId,
        seq: last.seq,
        ...(boundary && !outOfTurn(boundary.event) && boundary.event.teammateId
          ? { started: { seq: boundary.seq, teammateId: boundary.event.teammateId } }
          : {}),
      })
    }
    return through
  }

  /** Every event the API has not acknowledged yet, in order per thread. */
  unacknowledged(): SequencedEvent[] {
    return [...this.streams.values()].flatMap((s) => s.pending)
  }

  private stream(sessionId: string) {
    let stream = this.streams.get(sessionId)
    if (!stream)
      this.streams.set(
        sessionId,
        (stream = { lastSeq: 0, acked: 0, pending: [], bufferedAt: new Map() }),
      )
    return stream
  }

  private file(sessionId: string) {
    return join(this.dir, `${sessionId}.jsonl`)
  }

  private readJson<T>(file: string): T | null {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch {
      return null
    }
  }
}

function parseLine(line: string): SequencedEvent | null {
  if (!line) return null
  try {
    return JSON.parse(line) as SequencedEvent
  } catch {
    return null
  }
}

/** Replace a file whole: a crash leaves the old one or the new one, never half of each. */
function writeAtomic(file: string, text: string) {
  const temp = `${file}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameSync(temp, file)
}
