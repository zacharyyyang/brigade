// Where the runner reads the computer's memory, memory decides how many turns run at once:
// past the first few, turns start one at a time, a moment apart, so each sees the memory the
// one before took; and after the memory guard stopped a turn, the computer runs one fewer at
// once for a while, then more again. The harness is a stand-in whose turns end when told.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import {
  TURN_MEMORY_SOURCE,
  TURN_WAITING_SOURCE,
  type AgentEvent,
  type ThreadSpec,
} from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-turn-limit-'))
process.env.BRIGADE_HOME = home
process.env.BRIGADE_TURN_SETTLE_MS = '150'
process.env.BRIGADE_TURN_RAISE_MS = '300'
process.env.BRIGADE_BACKGROUND_PARK_MS = '200'
process.env.BRIGADE_WARM_SEATS = '3'
await mkdir(join(home, 'state'), { recursive: true })
const { Threads } = await import('../src/threads.js')

const made: InstanceType<typeof Threads>[] = []
const seats: { parkTimer?: NodeJS.Timeout }[] = []
test.after(async () => {
  for (const threads of made)
    for (const thread of (
      threads as unknown as { threads: Map<string, { quietTimer?: NodeJS.Timeout }> }
    ).threads.values())
      clearTimeout(thread.quietTimer)
  for (const seat of seats) clearTimeout(seat.parkTimer)
  await rm(home, { recursive: true, force: true })
})

/** A runner whose turns run until `end(sessionId)`, on a computer with memory as `room` says. */
function setup(concurrency: number, room: () => boolean | Promise<boolean>) {
  const events: { sessionId: string; event: AgentEvent; at: number }[] = []
  const ends = new Map<string, () => void>()
  /** The threads whose idle session parked, in order. */
  const parked: string[] = []
  const threads = new Threads({
    concurrency,
    emit: (sessionId, event) => events.push({ sessionId, event, at: Date.now() }),
    folders: {
      arrive: async () => undefined,
      ready: async () => undefined,
      takeNote: async () => '',
      touch: () => undefined,
    },
    previews: { threadBusy: async () => undefined },
    attachments: { deliver: async () => [] },
    context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
    memoryRoom: async () => room(),
  } as unknown as ConstructorParameters<typeof Threads>[0])
  made.push(threads)
  ;(threads as unknown as { harness: (thread: unknown, spec: ThreadSpec) => unknown }).harness = (
    thread,
    spec,
  ) => {
    const harnesses = (thread as { harnesses: Map<string, unknown> }).harnesses
    if (harnesses.has('mark')) return harnesses.get('mark')
    const seat = {
      harness: {
        active: false,
        run: async () => {
          await new Promise<void>((resolve) => ends.set(spec.sessionId, resolve))
          return { status: 'idle' }
        },
        park: async () => void parked.push(spec.sessionId),
        backup: async () => undefined,
        awaitingPerson: async () => false,
        holdsMessages: async () => false,
        decidesNothing: () => false,
        awaitsApproval: async () => true,
        holdsAnswer: () => false,
        keepsAnswer: async () => false,
        answersToGive: async () => [],
      },
      folder: { key: `${spec.sessionId}-mark`, workDir: join(home, spec.sessionId) },
      parkTimer: undefined,
      turn: [],
      waiting: false,
      told: new Set(),
    }
    seats.push(seat)
    harnesses.set('mark', seat)
    return seat
  }
  const message = (sessionId: string, extra: Partial<ThreadSpec> = {}) =>
    threads.handle({
      type: 'thread.prompt',
      commandId: 'c',
      thread: {
        ...extra,
        sessionId,
        teammate: { id: 'mark', name: 'Mark', harness: 'claude_code' },
        teammates: [{ id: 'mark', name: 'Mark', harness: 'claude_code' }],
        account: { id: 'acct' },
        attachments: [],
      } as unknown as ThreadSpec,
      text: 'Go',
      memberId: 'm1',
      then: [],
      attachments: [],
    })
  const startedAt = (sessionId: string) =>
    events.find((e) => e.sessionId === sessionId && e.event.type === 'turn.started')?.at
  const end = (sessionId: string) => ends.get(sessionId)?.()
  return { threads, events, message, startedAt, end, parked }
}

test('past the first few, turns start one at a time, a moment apart', async () => {
  const { message, startedAt, end } = setup(32, () => true)
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  const sent = Date.now()
  for (const id of ids) message(id)
  await sleep(60)
  // The first four at once.
  for (const id of ids.slice(0, 4)) assert.ok(startedAt(id), `${id} started`)
  assert.equal(startedAt('e'), undefined, 'the fifth waits for the fourth to settle')
  await sleep(500)
  const e = startedAt('e')!
  const f = startedAt('f')!
  assert.ok(e && f, 'the fifth and sixth started')
  assert.ok(f - e >= 140, `the sixth started ${f - e} ms after the fifth`)
  assert.ok(e - sent >= 140, `the fifth started ${e - sent} ms after the burst`)
  for (const id of ids) end(id)
})

test('short of memory past the first few, a turn waits until there is room', async () => {
  let room = true
  const { events, message, startedAt, end } = setup(32, () => room)
  for (const id of ['a', 'b', 'c', 'd']) message(id)
  await sleep(60)
  room = false
  message('e')
  await sleep(300)
  assert.equal(startedAt('e'), undefined)
  // The thread says at once that it waits for memory, once; those that had room say nothing.
  const waits = (id: string) =>
    events.filter(
      (e) => e.sessionId === id && e.event.type === 'raw' && e.event.source === TURN_MEMORY_SOURCE,
    )
  assert.equal(waits('e').length, 1, 'e says it waits for memory')
  assert.deepEqual(
    waits('e').map((e) => e.event.type === 'raw' && e.event.value),
    [{ teammateId: 'mark' }],
  )
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(waits(id).length, 0)
  room = true
  // Memory is checked again every 5 s.
  await sleep(5_200)
  assert.ok(startedAt('e'), 'it starts once there is room')
  for (const id of ['a', 'b', 'c', 'd', 'e']) end(id)
})

test('with few turns running, a turn waits for memory only after the guard stopped one', async () => {
  let room = false
  const { threads, message, startedAt, end } = setup(8, () => room)
  message('a')
  await sleep(60)
  assert.ok(startedAt('a'), 'one turn starts though memory reads short')
  threads.stoppedForMemory('a', 'the computer was stuck waiting for memory for 10 s')
  end('a')
  await sleep(30)
  message('b')
  await sleep(300)
  assert.equal(startedAt('b'), undefined, 'after a stop, it waits for memory')
  room = true
  await sleep(5_200)
  assert.ok(startedAt('b'), 'it starts once there is room')
  end('b')
})

test('every turn kept waiting for memory says so, those behind the first too', async () => {
  let room = true
  const { events, message, startedAt, end } = setup(32, () => room)
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  try {
    for (const id of ids.slice(0, 4)) message(id)
    await sleep(60)
    room = false
    message('e')
    message('f')
    const waits = (id: string) =>
      events.filter(
        (e) =>
          e.sessionId === id && e.event.type === 'raw' && e.event.source === TURN_MEMORY_SOURCE,
      ).length
    for (let i = 0; i < 100 && waits('f') === 0; i++) await sleep(20)
    assert.equal(waits('e'), 1, 'e says it waits for memory')
    assert.equal(waits('f'), 1, 'f, behind e, says so too')
    assert.equal(startedAt('f'), undefined)
    room = true
    for (let i = 0; i < 600 && !startedAt('f'); i++) await sleep(20)
    assert.ok(startedAt('e') && startedAt('f'), 'both start once there is room')
    assert.equal(waits('f'), 1, 'said once')
  } finally {
    room = true
    for (const id of ids) end(id)
  }
})

test('after the memory guard stopped a turn, one fewer at once, then more again', async () => {
  const { threads, events, message, startedAt, end } = setup(8, () => true)
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  for (const id of ids) message(id)
  await sleep(600)
  for (const id of ids) assert.ok(startedAt(id), `${id} started`)

  // The guard stops f's turn: six were too many, five at once for a while.
  threads.stoppedForMemory('f', 'the computer was stuck waiting for memory for 10 s')
  end('f')
  await sleep(30)
  message('g')
  await sleep(60)
  assert.equal(startedAt('g'), undefined, 'no slot while five run')
  assert.ok(
    events.some(
      (e) =>
        e.sessionId === 'g' && e.event.type === 'raw' && e.event.source === TURN_WAITING_SOURCE,
    ),
    'g says it waits for a slot',
  )
  // A while without another stop: one more at once.
  await sleep(500)
  assert.ok(startedAt('g'), 'g started once the limit went back up')
  for (const id of [...ids, 'g']) end(id)
})

test('turns waiting to start keep to a cap lowered meanwhile', async () => {
  const { threads, message, startedAt, end } = setup(32, () => true)
  const ids = Array.from({ length: 10 }, (_, i) => `q${i}`)
  for (const id of ids) message(id)
  await sleep(220)
  assert.equal(ids.filter((id) => startedAt(id)).length, 5)
  // The guard stops the fifth: four at once now, and the five still queued wait for a place.
  threads.stoppedForMemory('q4', 'the computer was stuck waiting for memory for 10 s')
  end('q4')
  await sleep(250)
  assert.equal(ids.filter((id) => startedAt(id)).length - 1, 4)
  // A while without another stop, the cap goes back up and they start, one at a time.
  await sleep(3_500)
  assert.equal(ids.filter((id) => startedAt(id)).length - 1, 9)
  for (const id of ids) end(id)
})

test('a cap lowered while a turn reads memory holds that turn back', async () => {
  let reading: Promise<boolean> | undefined
  const { threads, message, startedAt, end } = setup(32, () => reading ?? true)
  const ids = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']
  for (const id of ids) message(id)
  await sleep(600)
  for (const id of ids) assert.ok(startedAt(id), `${id} started`)
  // m6 reads memory; the guard stops m5 before the reading comes back.
  let answer!: (room: boolean) => void
  reading = new Promise<boolean>((resolve) => (answer = resolve))
  message('m6')
  await sleep(200)
  threads.stoppedForMemory('m5', 'the computer was stuck waiting for memory for 10 s')
  end('m5')
  await sleep(30)
  answer(true)
  await sleep(50)
  assert.equal(startedAt('m6'), undefined, 'five run, the cap is five')
  for (const id of [...ids, 'm6']) end(id)
})

test('idle sessions past the three latest park at once, and all of them when memory is short', async () => {
  let room = true
  const { message, startedAt, end, parked } = setup(8, () => room)
  const ids = ['w1', 'w2', 'w3', 'w4', 'w5']
  for (const id of ids) message(id)
  await sleep(300)
  for (const id of ids) assert.ok(startedAt(id), `${id} started`)
  // They end one after the other: the two that ended first park, the three latest stay.
  for (const id of ids) {
    end(id)
    await sleep(20)
  }
  await sleep(50)
  assert.deepEqual(parked, ['w1', 'w2'])
  // A turn that starts short of memory parks the idle ones left, not its own.
  room = false
  message('w5')
  await sleep(100)
  assert.deepEqual(parked.slice(2).sort(), ['w3', 'w4'])
  end('w5')
})

test('a child thread waits for memory even alone, and its idle session parks soon, not kept warm', async () => {
  let room = false
  const { message, startedAt, end, parked } = setup(8, () => room)
  message('child', { parent: { sessionId: 'parent' } } as never)
  await sleep(300)
  assert.equal(startedAt('child'), undefined, 'work in the background waits while memory is short')
  // A person's turn goes ahead meanwhile.
  message('person')
  await sleep(100)
  assert.ok(startedAt('person'), "a person's turn starts at once")
  room = true
  await sleep(5_200)
  assert.ok(startedAt('child'), 'it starts once there is room')
  end('child')
  end('person')
  // BRIGADE_BACKGROUND_PARK_MS is short here: the child's session parks, the person's stays.
  await sleep(400)
  assert.deepEqual(parked, ['child'])
})

test("a memory run waiting for memory does not hold a person's next message in its thread", async () => {
  const { threads, events, message, end } = setup(8, () => false)
  message('quiet')
  await sleep(80)
  end('quiet')
  await sleep(40)
  // The thread goes quiet with something to remember, while memory is short.
  const internals = threads as unknown as {
    threads: Map<string, { log: Promise<{ entries: unknown[] }> }>
    memorize: (sessionId: string) => void
    stopping: boolean
  }
  const log = await internals.threads.get('quiet')!.log
  log.entries.push({ by: 'mark', name: 'Mark', text: 'An answer to remember.' })
  internals.memorize('quiet')
  await sleep(30)
  message('quiet')
  await sleep(150)
  const starts = events.filter(
    (e) => e.sessionId === 'quiet' && e.event.type === 'turn.started',
  ).length
  internals.stopping = true
  assert.equal(starts, 2, "the person's turn starts while the memory run waits")
  end('quiet')
})
