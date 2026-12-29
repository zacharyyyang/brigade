import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RunnerToApi, SequencedEvent } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-waiting-'))
process.env.BRIGADE_HOME = home
const { Outbox, sleepAwareClock } = await import('../src/outbox.js')
const { Connection, eventBatches } = await import('../src/connection.js')

test.after(() => rm(home, { recursive: true, force: true }))

const event = { at: new Date().toISOString(), type: 'raw', source: 'runner', value: 'x' } as const

/** A connection that is up, with what it sends kept instead. */
function connected(outbox: InstanceType<typeof Outbox>) {
  const connection = new Connection(
    { apiUrl: 'http://127.0.0.1:9', token: 'test' } as never,
    outbox,
    () => undefined,
    async () => ({}),
    () => false,
  )
  const sent: RunnerToApi[] = []
  Object.assign(connection, { ready: true, send: (m: RunnerToApi) => sent.push(m) })
  return {
    connection: connection as unknown as {
      sendEvent(e: SequencedEvent): void
      checkWaiting(now: number): void
      slept(now: number): boolean
      lastBeat: number | undefined
    },
    sent,
  }
}

/** The awake clock of an outbox, moved by hand: it stops while the computer sleeps. */
function clocked(dir: string) {
  const clock = { awake: 0 }
  return { clock, outbox: new Outbox(join(home, dir), () => clock.awake) }
}

test('a thread waits from its oldest unacknowledged event, until the API has them all', () => {
  const { clock, outbox } = clocked('outbox-1')
  const before = Date.now()
  outbox.push('a', event)
  outbox.push('a', event)
  outbox.push('b', event)
  outbox.ack('b', 1)
  clock.awake = 30_000
  assert.deepEqual(outbox.waiting(60_000, before + 30_000), [])
  clock.awake = 120_000
  const [waiting, ...others] = outbox.waiting(60_000, before + 120_000)
  assert.equal(others.length, 0, 'b has nothing left to send')
  assert.equal(waiting!.sessionId, 'a')
  assert.deepEqual(
    waiting!.events.map((e) => e.seq),
    [1, 2],
  )
  assert.equal(waiting!.since, before)
  outbox.ack('a', 1)
  assert.deepEqual(
    outbox.waiting(60_000, before + 120_000)[0]!.events.map((e) => e.seq),
    [2],
  )
  outbox.ack('a', 2)
  assert.deepEqual(outbox.waiting(0, before + 120_000), [])
})

test('events read back after a restart wait from then', () => {
  const { clock, outbox } = clocked('outbox-2')
  outbox.push('a', event)
  clock.awake = 50_000
  const read = Date.now()
  const again = new Outbox(join(home, 'outbox-2'), () => clock.awake)
  clock.awake = 51_000
  const [waiting] = again.waiting(0, read + 1000)
  assert.equal(waiting!.since, read)
})

test('unacknowledged events are sent again, and a thread that waits for minutes is reported once', () => {
  const { clock, outbox } = clocked('outbox-3')
  const { connection, sent } = connected(outbox)
  const t = Date.now()
  const at = (ms: number) => {
    clock.awake = ms
    return t + ms
  }
  connection.sendEvent(outbox.push('a', event))
  assert.deepEqual(
    sent.map((m) => m.type),
    ['events'],
  )

  connection.checkWaiting(at(10_000))
  assert.equal(sent.length, 1, 'not yet: the acknowledgment may be on its way')
  connection.checkWaiting(at(31_000))
  assert.deepEqual(
    sent.map((m) => m.type),
    ['events', 'events'],
  )
  connection.checkWaiting(at(40_000))
  assert.equal(sent.length, 2, 'not again so soon after')

  connection.checkWaiting(at(181_000))
  const report = sent.at(-1)!
  assert.equal(report.type, 'events.waiting')
  assert.equal(report.type === 'events.waiting' && report.threads[0]!.sessionId, 'a')
  const count = sent.length
  // The two clocks drift a little: the same wait is not told again.
  connection.checkWaiting(at(182_000) + 3)
  assert.equal(sent.length, count, 'the same list is not sent again')

  outbox.ack('a', 1)
  connection.checkWaiting(at(240_000))
  assert.deepEqual(sent.at(-1), { type: 'events.waiting', threads: [] })
})

// Dec 1, 2026, 21:17 to 21:28 UTC: a member's Mac slept ten minutes with a thread's event sent
// and not yet acknowledged. Its API had forgotten the silent runner and closed its socket; awake,
// the runner reported the event as unacknowledged for ten minutes on that socket, and it alerted.
test('a computer that slept counts no wait for it, and connects again rather than report', () => {
  const { clock, outbox } = clocked('outbox-sleep')
  const { connection, sent } = connected(outbox)
  const t = Date.now()
  connection.lastBeat = t
  connection.sendEvent(outbox.push('a', event))
  // Beats on time, or a little late: nothing to say.
  clock.awake = 30_000
  assert.equal(connection.slept(t + 30_000), false)
  clock.awake = 75_000
  assert.equal(connection.slept(t + 75_000), false)
  // Asleep ten minutes, the awake clock stopped; the first beat comes 30 s after it woke. An event
  // of a turn that went on as it woke comes just before.
  const woke = t + 75_000 + 10 * 60_000
  clock.awake = 75_000 + 5_000
  outbox.push('fresh', event)
  clock.awake = 75_000 + 30_000
  const beat = woke + 30_000
  assert.equal(connection.slept(beat), true, 'the API forgot this connection: it connects again')

  // On the next connection, whether its close or that beat came first: the event that waited
  // before the sleep waits 105 s awake, under the 3 minutes reported; it is sent again.
  const next = connected(outbox)
  next.connection.checkWaiting(beat)
  assert.ok(!next.sent.some((m) => m.type === 'events.waiting'))
  assert.deepEqual(
    next.sent
      .filter((m) => m.type === 'events')
      .flatMap((m) => (m.type === 'events' ? m.events.map((e) => e.sessionId) : [])),
    ['a'],
  )
  // The one buffered as it woke is sent again 30 s after, as any other.
  clock.awake = 75_000 + 5_000 + 31_000
  next.connection.checkWaiting(beat + 6_000)
  assert.ok(next.sent.some((m) => m.type === 'events' && m.events[0]!.sessionId === 'fresh'))
  // Still unacknowledged minutes after it woke: that is the API's, and reported, from when it
  // would have been had the computer not slept.
  clock.awake = 75_000 + 4 * 60_000
  next.connection.checkWaiting(woke + 4 * 60_000)
  const report = next.sent.at(-1)!
  assert.equal(report.type, 'events.waiting')
  assert.equal(
    report.type === 'events.waiting' && report.threads.find((w) => w.sessionId === 'a')!.since,
    new Date(woke + 4 * 60_000 - (75_000 + 4 * 60_000)).toISOString(),
  )
  assert.deepEqual(
    sent.map((m) => m.type),
    ['events'],
    'nothing more on the old one',
  )
})

// What the clock that stops is made of: Date.now() and mach_continuous_time both go on through a
// Mac's sleep (review of #1037), so the runner sees the sleep as a gap in its own ticks.
test('the awake clock takes a gap in its ticks as sleep, at the first look after the wake', () => {
  let wall = 1_000_000
  const awake = sleepAwareClock(() => wall)
  const outbox = new Outbox(join(home, 'outbox-awake'), awake)
  const tick = (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      wall += 1000
      awake()
    }
  }
  const start = awake()
  outbox.push('a', event)
  tick(60)
  assert.equal(awake() - start, 60_000)
  // Ten minutes asleep: nothing ticked. The first thing to run at the wake (here a replay's
  // event, before any tick or heartbeat) already sees the sleep taken out.
  wall += 10 * 60_000
  outbox.push('woke', event)
  assert.equal(awake() - start, 61_000)
  tick(30)
  // On a new connection, its first heartbeat before the replay's ack: 91 s awake, not reported.
  const { connection, sent } = connected(outbox)
  connection.checkWaiting(wall)
  assert.ok(!sent.some((m) => m.type === 'events.waiting'))
  // The event of the wake waited 30 s, as any other: sent again.
  tick(1)
  connection.checkWaiting(wall)
  assert.ok(sent.some((m) => m.type === 'events' && m.events.some((e) => e.sessionId === 'woke')))
  // Minutes after the wake, still unacknowledged: that is the API's, and reported.
  tick(120)
  connection.checkWaiting(wall)
  const report = sent.at(-1)!
  assert.equal(report.type, 'events.waiting')
  assert.equal(
    report.type === 'events.waiting' && report.threads.find((w) => w.sessionId === 'a')!.since,
    new Date(wall - 212_000).toISOString(),
  )
})

test('a thread waiting for over a day is no longer sent again but on reconnect', () => {
  const { clock, outbox } = clocked('outbox-4')
  const { connection, sent } = connected(outbox)
  const t = Date.now()
  outbox.push('gone', event)
  clock.awake = 25 * 60 * 60_000
  connection.checkWaiting(t + 25 * 60 * 60_000)
  assert.deepEqual(
    sent.map((m) => m.type),
    ['events.waiting'],
  )
})

test('a replay goes in batches small enough for the hub, a large event alone', () => {
  const at = new Date().toISOString()
  const image = (seq: number): SequencedEvent => ({
    sessionId: 's1',
    seq,
    event: {
      at,
      type: 'message.images',
      id: 'm1',
      images: { [`/tmp/${seq}.png`]: `data:image/png;base64,${'A'.repeat(5 * 1024 * 1024)}` },
    },
  })
  const small = (seq: number): SequencedEvent => ({ sessionId: 's1', seq, event })
  const sizes = (events: SequencedEvent[]) =>
    eventBatches(events).map((batch) => batch.map((e) => e.seq))
  // 5 MiB images go one each, apart from the small events around them.
  assert.deepEqual(sizes([small(1), image(2), image(3), small(4), small(5)]), [
    [1],
    [2],
    [3],
    [4, 5],
  ])
  // Small events still go 200 at a time.
  const many = Array.from({ length: 450 }, (_, i) => small(i + 1))
  assert.deepEqual(
    eventBatches(many).map((b) => b.length),
    [200, 200, 50],
  )
  assert.deepEqual(eventBatches([]), [])
})
