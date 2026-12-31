// A turn that failed tried again: on its own after a passing error (a full disk, the
// network), or when a person asks (thread.retry). The harness is a stand-in that fails
// as told, so the thread's queue, notes and prompts are the runner's own.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-retry-'))
process.env.BRIGADE_HOME = home
process.env.BRIGADE_RETRY_MS = '100'
process.env.BRIGADE_MEMORY_NOTICE_MS = '300'
await mkdir(join(home, 'state'), { recursive: true })
const { Threads } = await import('../src/threads.js')

/** How a turn's folder gets ready (Folders.ready): at once, unless a test holds it. */
let folderReady: () => Promise<unknown> = async () => undefined

/** The runner's timers (parking a session, taking memory) would keep the tests from ending. */
const made: InstanceType<typeof Threads>[] = []
const seats: { parkTimer?: NodeJS.Timeout }[] = []
test.after(async () => {
  for (const threads of made)
    for (const thread of (
      threads as unknown as { threads: Map<string, { quietTimer?: NodeJS.Timeout }> }
    ).threads.values())
      clearTimeout(thread.quietTimer)
  for (const seat of seats) clearTimeout(seat.parkTimer)
  // Windows can report ENOTEMPTY while the last turn is saving its log.
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})

type Outcome = {
  status: 'idle' | 'failed'
  error?: string
  hold?: Promise<void>
  memoryStop?: string
  /** What the turn runs in the background when it ends (Claude Code's tasks). */
  background?: { kind: 'agent' | 'command'; description: string }[]
}

/**
 * A thread whose teammate's turns end as `outcomes` say, in order (then idle). `memoryRoom`:
 * the computer's memory, as the runner reads it on a cloud computer.
 */
function setup(sessionId: string, outcomes: Outcome[], memoryRoom?: () => Promise<boolean>) {
  const events: AgentEvent[] = []
  const sessions: string[] = []
  const prompts: string[] = []
  /** What each turn was given: a prompt, an approval, an answer. */
  const kinds: string[] = []
  /** Which turns came as a failed turn's retry (ThreadInput's `retry`). */
  const retries: boolean[] = []
  /** Whether each turn was to fail on a limit with no end, for a try (HarnessThread.run). */
  const retryLimits: boolean[] = []
  const threads = new Threads({
    concurrency: 2,
    emit: (_, event) => events.push(event),
    folders: {
      arrive: async () => undefined,
      ready: () => folderReady(),
      takeNote: async () => '',
      touch: () => undefined,
    },
    previews: { threadBusy: async () => undefined },
    attachments: { deliver: async () => [] },
    context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
    ...(memoryRoom ? { memoryRoom } : {}),
  } as unknown as ConstructorParameters<typeof Threads>[0])
  made.push(threads)
  const harness = {
    active: false,
    run: async (
      input: { kind: string; text?: string; retry?: boolean },
      spec: ThreadSpec,
      _signal: AbortSignal,
      options: { retryLimits?: boolean } = {},
    ) => {
      sessions.push(spec.sessionId)
      prompts.push(input.text ?? '')
      kinds.push(input.kind)
      retries.push(!!input.retry)
      retryLimits.push(!!options.retryLimits)
      const outcome = outcomes.shift() ?? { status: 'idle' }
      if (outcome.hold) await outcome.hold
      // The memory guard stops the turn while it runs: its harness's process goes with it.
      if (outcome.memoryStop) threads.stoppedForMemory(spec.sessionId, outcome.memoryStop)
      if (outcome.background) seat.background = outcome.background
      // Its error goes through the runner, as a harness's does.
      if (outcome.error)
        events.push(
          (
            threads as unknown as {
              harnessEvent: (thread: unknown, event: AgentEvent) => AgentEvent
              threads: Map<string, unknown>
            }
          ).harnessEvent(
            (threads as unknown as { threads: Map<string, unknown> }).threads.get(spec.sessionId),
            {
              at: new Date().toISOString(),
              type: 'error',
              message: outcome.error,
            },
          ),
        )
      else
        events.push({ at: new Date().toISOString(), type: 'turn.completed', finishReason: 'stop' })
      void spec
      return outcome
    },
    park: async () => undefined,
    backup: async () => undefined,
    awaitingPerson: async () => false,
    holdsMessages: async () => false,
    decidesNothing: () => false,
    awaitsApproval: async () => true,
    holdsAnswer: () => false,
    keepsAnswer: async () => false,
    answersToGive: async () => [],
  }
  // The runner's own seat, with the stand-in in place of a Claude Code session.
  const seat = {
    harness,
    folder: { key: `${sessionId}-mark`, workDir: join(home, sessionId) },
    parkTimer: undefined,
    turn: [],
    waiting: false,
    told: new Set(),
    background: [] as NonNullable<Outcome['background']>,
  }
  seats.push(seat)
  const otherSeats = new Map<string, typeof seat>()
  ;(threads as unknown as { harness: (thread: unknown, spec: ThreadSpec) => unknown }).harness = (
    _,
    spec,
  ) => {
    if (spec.sessionId === sessionId) return seat
    if (!otherSeats.has(spec.sessionId)) {
      const other = { ...seat, parkTimer: undefined, turn: [], told: new Set(), background: [] }
      otherSeats.set(spec.sessionId, other)
      seats.push(other)
    }
    return otherSeats.get(spec.sessionId)
  }
  const spec = {
    sessionId,
    teammate: { id: 'mark', name: 'Mark', harness: 'claude_code' },
    teammates: [{ id: 'mark', name: 'Mark', harness: 'claude_code' }],
    account: { id: 'acct' },
    attachments: [],
  } as unknown as ThreadSpec
  const message = (text: string) =>
    threads.handle({
      type: 'thread.prompt',
      commandId: 'c',
      thread: spec,
      text,
      memberId: 'm1',
      then: [],
      attachments: [],
    })
  const notes = () =>
    events.flatMap((e) => (e.type === 'raw' && typeof e.value === 'string' ? [e.value] : []))
  return { sessions, threads, events, prompts, kinds, retries, retryLimits, spec, message, notes }
}

const turns = (events: AgentEvent[]) => events.filter((e) => e.type === 'turn.started').length

test('a turn that failed on a full disk is tried again on its own, told the error', async () => {
  const t = setup('disk', [{ status: 'failed', error: 'ENOSPC: no space left on device, write' }])
  t.message('Go with 1')
  await sleep(400)
  assert.equal(turns(t.events), 2)
  assert.match(t.notes().join('\n'), /Mark tries again in/)
  assert.match(t.prompts[1]!, /^Your last turn in this thread stopped on an error: ENOSPC/)
  assert.match(t.prompts[1]!, /check what is already done/)
})

test('an error that does not pass waits for a person, who tries it again', async () => {
  const t = setup('bug', [{ status: 'failed', error: 'Claude Code process exited with code 1' }])
  t.message('Do it')
  await sleep(400)
  assert.equal(turns(t.events), 1, 'not tried again on its own')
  assert.deepEqual(t.notes(), [])
  t.threads.handle({
    type: 'thread.retry',
    commandId: 'r',
    thread: t.spec,
    error: 'Claude Code process exited with code 1',
    memberId: 'm1',
  })
  await sleep(100)
  assert.equal(turns(t.events), 2)
  assert.match(t.prompts[1]!, /stopped on an error: Claude Code process exited with code 1/)
})

test('after three tries on its own, it stops and says so', async () => {
  const t = setup(
    'down',
    Array.from({ length: 5 }, () => ({ status: 'failed' as const, error: 'socket hang up' })),
  )
  t.message('Go')
  await sleep(900)
  assert.equal(turns(t.events), 4, 'the turn and three tries')
  assert.match(t.notes().at(-1)!, /Mark tried again 3 times and the error came back/)
})

test('a message sent before the try goes on instead of it', async () => {
  const t = setup('msg', [{ status: 'failed', error: 'ECONNRESET' }])
  t.message('First')
  await sleep(30)
  t.message('Never mind, do this')
  await sleep(400)
  assert.equal(turns(t.events), 2, 'the failed turn and the message, no try')
  assert.equal(t.prompts[1], 'Never mind, do this')
})

const BRIDGE_CLOSED = 'claude-code bridge closed before the turn finished.'

test('a turn whose harness process went away is tried again on its own', async () => {
  const t = setup('bridge', [{ status: 'failed', error: BRIDGE_CLOSED }])
  t.message('Go')
  await sleep(400)
  assert.equal(turns(t.events), 2)
  assert.match(t.notes().join('\n'), /Mark tries again in/)
})

test('a turn whose harness said nothing within its start timeout is tried again on its own', async () => {
  // Claude Code's harness gives up on a turn whose bridge sends no event in 2 minutes: nothing
  // ran yet, and a slow start (the computer just woken, the model slow to answer) passes.
  const t = setup('start-timeout', [
    { status: 'failed', error: 'claude-code bridge did not emit a turn event within 120000ms.' },
  ])
  t.message('Go')
  await sleep(400)
  assert.equal(turns(t.events), 2)
  assert.match(t.notes().join('\n'), /Mark tries again in/)
  assert.deepEqual(t.retries, [false, true])
})

test('a turn the memory guard stopped goes on once the computer has memory again', async () => {
  // Room for the first turn (read only to park idle sessions), none at the first try, then room again.
  const room = [true, false, true, true]
  const t = setup(
    'memory',
    [
      {
        status: 'failed',
        error: BRIDGE_CLOSED,
        memoryStop: 'the computer is nearly out of memory, and it held the most (2.1 GB)',
      },
    ],
    async () => room.shift() ?? true,
  )
  t.message('Go')
  await sleep(600)
  assert.equal(turns(t.events), 2, 'the turn, then once there is memory, the try')
  const notes = t.notes()
  assert.equal(notes.length, 2)
  assert.match(
    notes[0]!,
    /^Mark goes on once the computer has memory again, in .+ at the earliest\.$/,
  )
  assert.equal(
    notes[1],
    'The computer is still short of memory. Mark goes on once it has some again.',
  )
  assert.match(
    t.prompts[1]!,
    /^Your last turn in this thread stopped on an error: Stopped to give the computer memory back: the computer is nearly out of memory, and it held the most \(2\.1 GB\)\./,
  )
  assert.match(t.prompts[1]!, /one at a time/)
  // Said to be a retry: the harness tells it again the message the failed turn answered.
  assert.deepEqual(t.retries, [false, true])
})

test('with few turns running, a turn starts at once even when memory reads short', async () => {
  const t = setup('wait', [], async () => false)
  t.message('Go')
  await sleep(100)
  assert.equal(turns(t.events), 1)
  assert.deepEqual(t.notes(), [])
})

test('waiting for memory does not use up the tries of a turn the guard stopped', async () => {
  let room = true
  const t = setup(
    'budget',
    [{ status: 'failed', error: BRIDGE_CLOSED, memoryStop: 'pressure' }],
    async () => room,
  )
  t.message('Go')
  await sleep(50)
  // Short of memory longer than all three tries would take.
  room = false
  await sleep(500)
  assert.equal(turns(t.events), 1)
  room = true
  await sleep(250)
  assert.equal(turns(t.events), 2, JSON.stringify(t.notes()))
  assert.ok(!t.notes().some((n) => /tried again 3 times/.test(n)))
  assert.equal(t.notes().filter((n) => /still short of memory/.test(n)).length, 1, 'said once')
})

test('a person taking control while a try waits for memory: it does not run', async () => {
  let room = true
  const t = setup('takeover-wait', [{ status: 'failed', error: BRIDGE_CLOSED }], async () => room)
  // The guard stopped a turn elsewhere lately: even alone, a turn waits for memory.
  t.threads.stoppedForMemory('elsewhere', 'pressure')
  t.message('Go')
  await sleep(50)
  // The try is queued, then waits for memory before it starts.
  room = false
  await sleep(200)
  t.threads.takeover(t.spec, 'm1', true)
  room = true
  // Past the wait's next check of memory.
  await sleep(5_300)
  assert.equal(turns(t.events), 1, 'the try ran despite the takeover')
})

test('a turn stopped for memory with sub-agents at work says it goes on, and the try resumes them', async () => {
  const t = setup(
    'agents',
    [
      {
        status: 'failed',
        error: BRIDGE_CLOSED,
        memoryStop: 'pressure',
        background: [
          { kind: 'agent', description: 'Research Linear and Copilot agents' },
          { kind: 'command', description: 'npm test' },
        ],
      },
    ],
    async () => true,
  )
  t.message('Go')
  await sleep(400)
  // Its error says the runner tries again: a child's report waits for the try (children.ts).
  const [error] = t.events.filter((e) => e.type === 'error')
  assert.deepEqual(
    {
      message: (error as { message: string }).message,
      retrying: (error as { retrying?: boolean }).retrying,
    },
    { message: 'Stopped to give the computer memory back: pressure.', retrying: true },
  )
  assert.equal(turns(t.events), 2)
  assert.match(t.prompts[1]!, /This was running in the background, and stopped with it:/)
  assert.match(t.prompts[1]!, /- agent: Research Linear and Copilot agents\n- command: npm test/)
  assert.match(t.prompts[1]!, /resume each one with SendMessage to its id/)
})

test('an error no try follows says nothing of one', async () => {
  const t = setup('no-try', [{ status: 'failed', error: 'Claude Code process exited with code 1' }])
  t.message('Do it')
  await sleep(200)
  const [error] = t.events.filter((e) => e.type === 'error')
  assert.equal((error as { retrying?: boolean }).retrying, undefined)
})

test('the last try that fails says no more come', async () => {
  const t = setup(
    'last-try',
    Array.from({ length: 4 }, () => ({ status: 'failed' as const, error: 'socket hang up' })),
  )
  t.message('Go')
  await sleep(900)
  const retrying = t.events
    .filter((e) => e.type === 'error')
    .map((e) => (e as { retrying?: boolean }).retrying ?? false)
  assert.deepEqual(retrying, [true, true, true, false])
})

const RATE_LIMITED = "Rate limited by the account's provider: API Error: 429 Too many requests"

test('a rate limit with no end is tried four times on its own, then the last turn pauses instead', async () => {
  const t = setup(
    'rate-limited',
    Array.from({ length: 4 }, () => ({ status: 'failed' as const, error: RATE_LIMITED })),
  )
  t.message('Go')
  await sleep(1_000)
  assert.equal(turns(t.events), 5, 'the turn and four tries')
  // The fifth turn is told to pause rather than fail, were it limited again.
  assert.deepEqual(t.retryLimits, [true, true, true, true, false])
  assert.match(t.prompts[1]!, /stopped on an error: Rate limited by the account's provider/)
  assert.match(t.notes().join('\n'), /Mark tries again in/)
  const retrying = t.events
    .filter((e) => e.type === 'error')
    .map((e) => (e as { retrying?: boolean }).retrying ?? false)
  assert.deepEqual(retrying, [true, true, true, true])
})

test('the runner stopping while a rate-limited turn waits for its try: the thread pauses', async () => {
  const t = setup('limited-stop', [{ status: 'failed', error: RATE_LIMITED }])
  t.message('Go')
  await sleep(50)
  await t.threads.stop()
  const paused = t.events.filter((e) => e.type === 'account.switched')
  assert.deepEqual(
    paused.map((e) => e.type === 'account.switched' && [e.toAccountId, e.message]),
    [[null, 'API Error: 429 Too many requests']],
  )
  await sleep(200)
  assert.equal(turns(t.events), 1, 'no try after the stop')
})

test('the runner stopping once the try is due but before it starts: the thread pauses too', async () => {
  const t = setup('limited-due', [{ status: 'failed', error: RATE_LIMITED }])
  t.message('Go')
  await sleep(50)
  // Its timer went off, its try queued for a slot that is not free yet.
  const failed = (
    t.threads as unknown as { threads: Map<string, { failed?: { timer?: NodeJS.Timeout } }> }
  ).threads.get('limited-due')!.failed!
  clearTimeout(failed.timer)
  failed.timer = undefined
  await t.threads.stop()
  assert.deepEqual(
    t.events.flatMap((e) => (e.type === 'account.switched' ? [e.toAccountId] : [])),
    [null],
  )
})

test('the runner stopping while the try gets its folder ready: the thread pauses, and no try starts', async () => {
  const t = setup('limited-preparing', [{ status: 'failed', error: RATE_LIMITED }])
  let release!: () => void
  let preparing!: () => void
  const held = new Promise<void>((resolve) => (preparing = resolve))
  t.message('Go')
  await sleep(50)
  // The try's folder (an archived one, say) takes its time to come back.
  folderReady = () => {
    preparing()
    return new Promise<void>((resolve) => (release = resolve))
  }
  try {
    await held
    const stopped = t.threads.stop()
    release()
    await stopped
  } finally {
    folderReady = async () => undefined
  }
  assert.deepEqual(
    t.events.flatMap((e) => (e.type === 'account.switched' ? [e.toAccountId] : [])),
    [null],
  )
  assert.equal(turns(t.events), 1, 'the try never started')
})

test('a turn whose files could not come back fails, shown, and is tried again on its own', async () => {
  // On 2026-12-03 a scheduled run's folder could not be restored ("fetch failed"): said only as
  // a note, its thread showed running with nothing from its runner for 4 hours.
  const t = setup('restore', [])
  let failures = 1
  folderReady = async () => {
    if (failures-- > 0) throw new TypeError('fetch failed')
  }
  try {
    t.message('Pick a backlog line')
    await sleep(400)
  } finally {
    folderReady = async () => undefined
  }
  const error = t.events.find((e) => e.type === 'error')
  assert.ok(error?.type === 'error', 'the thread shows it failed, and stops showing it running')
  assert.match(error.message, /^Could not put Mark's files .* \(TypeError: fetch failed\)\.$/)
  assert.equal(error.retrying, true, 'tried again on its own: not over yet')
  assert.ok(
    t.events.indexOf(error) < t.events.findIndex((e) => e.type === 'turn.started'),
    'before the try',
  )
  assert.equal(turns(t.events), 1, 'the try ran')
  assert.deepEqual(t.prompts, ['Pick a backlog line'], 'given the message it never got')
  assert.deepEqual(t.retries, [false], 'as that message, not as a turn that stopped')
})

test("a person's decision whose turn's files could not come back is given on the try", async () => {
  // The approval is recorded once decided: a try that told the turn only of an error would
  // leave the call it waits on without its decision.
  const t = setup('restore-approval', [])
  let failures = 1
  folderReady = async () => {
    if (failures-- > 0) throw new TypeError('fetch failed')
  }
  try {
    t.threads.handle({
      type: 'thread.approval',
      commandId: 'ap-1',
      thread: t.spec,
      approvalId: 'ap-1',
      approved: true,
      memberId: 'm1',
    })
    await sleep(400)
  } finally {
    folderReady = async () => undefined
  }
  assert.equal(t.events.find((e) => e.type === 'error')?.type, 'error')
  assert.deepEqual(t.kinds, ['approval'], 'the decision itself, on the try')
})

test('a turn whose files could not come back on an error that does not pass waits for a person', async () => {
  const t = setup('restore-bug', [])
  folderReady = async () => {
    throw new Error('the folder is corrupt')
  }
  try {
    t.message('Go')
    await sleep(300)
  } finally {
    folderReady = async () => undefined
  }
  const error = t.events.find((e) => e.type === 'error')
  assert.ok(error?.type === 'error')
  assert.match(error.message, /Send a message to try again\.$/)
  assert.equal(error.retrying, undefined)
  assert.equal(turns(t.events), 0)
})

test('a Claude bridge readiness timeout retries the scheduled turn', async () => {
  const t = setup('bridge-ready', [
    { status: 'failed', error: 'claude-code bridge did not become ready in time. Exit code: 128.' },
  ])
  t.spec.origin = 'schedule'
  t.message('Check invitations')
  await sleep(400)
  const error = t.events.find((e) => e.type === 'error')
  assert.ok(error?.type === 'error' && error.retrying)
  assert.deepEqual(t.retries, [false, true])
})

test('an interrupted tar restore retries before delivering the prompt', async () => {
  const t = setup('restore-interrupted', [])
  let attempts = 0
  folderReady = async () => {
    if (++attempts === 1) throw new Error('tar stopped by SIGKILL')
  }
  try {
    t.message('Check invitations')
    await sleep(400)
  } finally {
    folderReady = async () => undefined
  }
  const error = t.events.find((e) => e.type === 'error')
  assert.ok(error?.type === 'error' && error.retrying)
  assert.equal(attempts, 2)
  assert.deepEqual(t.prompts, ['Check invitations'])
  assert.deepEqual(t.retries, [false])
})

test(
  'a killed archive command reports its signal',
  { skip: process.platform === 'win32' },
  async () => {
    const { run } = await import('../src/repos.js')
    await assert.rejects(run('sh', ['-c', 'kill -KILL $$']), /sh stopped by SIGKILL/)
  },
)

test('only retry interrupted restores and bridge startup timeouts, not arbitrary exits', async () => {
  const { retriedOnItsOwn } = await import('@brigade/contracts')
  const restore = (reason: string) =>
    retriedOnItsOwn(
      `Could not put Mark's files for this thread back on this computer, so its turn did not start (Error: ${reason}).`,
    )
  assert.ok(restore('tar exited with null'))
  assert.ok(restore('tar stopped by SIGTERM'))
  assert.ok(restore('tar timed out after 900000ms'))
  assert.ok(!restore('tar exited with 2'))
  assert.ok(!retriedOnItsOwn('tar stopped by SIGKILL'))
  assert.ok(!retriedOnItsOwn('Exit code: 128.'))
})

test(
  'tar waiting for input reports its deadline and releases the stream',
  { skip: process.platform === 'win32' },
  async () => {
    const { PassThrough } = await import('node:stream')
    const { run } = await import('../src/repos.js')
    const stdin = new PassThrough()
    await assert.rejects(
      run('tar', ['-tf', '-'], { stdin, timeout: 100 }),
      /tar timed out after 100ms/,
    )
    assert.ok(stdin.destroyed)
  },
)

test('a stdin file that cannot be opened refuses the run and does not stop the runner', async () => {
  const { createReadStream } = await import('node:fs')
  const { run } = await import('../src/repos.js')
  await assert.rejects(
    run(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdin: createReadStream(join(home, 'missing-archive.tar.gz')),
    }),
    /could not read its input: ENOENT/,
  )
})

const RESTORE_TIMEOUT =
  "Could not put Mark's files for this thread back on this computer, so its turn did not start (Error: tar timed out after 900000ms without input progress)."

test('a restore retry cut off by a restart resumes on welcome and delivers the unstarted prompt', async () => {
  const { RESTART_RETRY_NOTE } = await import('@brigade/contracts')
  const t = setup('restart-restore-prompt', [])
  t.threads.resumeRetries(
    [
      {
        thread: t.spec,
        error: RESTORE_TIMEOUT,
        tries: 2,
        failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        unstarted: { kind: 'prompt', text: 'any new users?' },
      },
    ],
    () => [],
  )
  await sleep(200)
  assert.equal(turns(t.events), 1)
  assert.deepEqual(t.prompts, ['any new users?'])
  assert.deepEqual(t.retries, [false], 'unstarted prompt delivered directly, not as a crashed turn')
  assert.ok(
    t.notes().some((n) => n.startsWith(RESTART_RETRY_NOTE)),
    'emits restart-retry note before retrying',
  )
})

test('a restart-resumed unstarted prompt delivers unseen log entries when the thread log survived', async () => {
  const { writeFile } = await import('node:fs/promises')
  const t = setup('restart-restore-log', [])
  await writeFile(
    join(home, 'state', 'restart-restore-log.team.json'),
    JSON.stringify({
      start: 0,
      entries: [
        { by: null, name: 'Georges', text: 'any new users?' },
        { by: null, name: 'Brigade', text: 'A note logged after the prompt.', note: true },
      ],
      seen: {},
    }),
  )
  t.threads.resumeRetries(
    [
      {
        thread: t.spec,
        error: RESTORE_TIMEOUT,
        tries: 1,
        failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        unstarted: { kind: 'prompt', text: 'any new users?' },
      },
    ],
    () => [],
  )
  await sleep(200)
  assert.equal(turns(t.events), 1)
  assert.deepEqual(t.retries, [false])
  assert.match(t.prompts[0]!, /any new users\?/)
  assert.match(t.prompts[0]!, /A note logged after the prompt\./)
})

test('a restart-resumed unstarted approval delivers the decision directly', async () => {
  const t = setup('restart-restore-approval', [])
  t.threads.resumeRetries(
    [
      {
        thread: t.spec,
        error: RESTORE_TIMEOUT,
        tries: 1,
        failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        unstarted: { kind: 'approval', approvalId: 'ap-9', approved: true },
      },
    ],
    () => [],
  )
  await sleep(200)
  assert.equal(turns(t.events), 1)
  assert.deepEqual(t.kinds, ['approval'])
})

test('a restart-resumed mid-turn failure retries with the previous error context', async () => {
  const t = setup('restart-midturn', [])
  t.threads.resumeRetries(
    [
      {
        thread: t.spec,
        error: BRIDGE_CLOSED,
        tries: 1,
        failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      },
    ],
    () => [],
  )
  await sleep(200)
  assert.equal(turns(t.events), 1)
  assert.deepEqual(t.retries, [true])
  assert.match(t.prompts[0]!, /stopped on an error: claude-code bridge closed/)
})

test('a restart-resumed retry respects remaining retry budget and stops after the last try', async () => {
  const t = setup('restart-last-try', [])
  folderReady = async () => {
    throw new Error('tar timed out after 900000ms without input progress')
  }
  try {
    t.threads.resumeRetries(
      [
        {
          thread: t.spec,
          error: RESTORE_TIMEOUT,
          tries: 3,
          failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          unstarted: { kind: 'prompt', text: 'any new users?' },
        },
      ],
      () => [],
    )
    await sleep(300)
  } finally {
    folderReady = async () => undefined
  }
  const errors = t.events.filter((e) => e.type === 'error')
  assert.equal(errors.length, 1)
  assert.equal((errors[0] as { retrying?: boolean }).retrying, undefined, 'no further retry')
  assert.match(t.notes().at(-1)!, /Mark tried again 3 times and the error came back/)
})

test('repeated restarts past the retry cap settle the thread as permanently failed', async () => {
  const t = setup('restart-cap', [])
  let restoreCalls = 0
  folderReady = async () => {
    restoreCalls++
  }
  try {
    t.threads.resumeRetries(
      [
        {
          thread: t.spec,
          error: RESTORE_TIMEOUT,
          tries: 4,
          failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          unstarted: { kind: 'prompt', text: 'any new users?' },
        },
      ],
      () => [],
    )
    await sleep(100)
  } finally {
    folderReady = async () => undefined
  }
  assert.equal(restoreCalls, 0, 'does not attempt another restore past the cap')
  assert.equal(turns(t.events), 0)
  const errors = t.events.filter((e) => e.type === 'error')
  assert.equal(errors.length, 1)
  assert.equal((errors[0] as { retrying?: boolean }).retrying, undefined)
  assert.match(errors[0]!.type === 'error' ? errors[0]!.message : '', /Send a message to try again/)
})

test('a brief reconnect while this runner still holds the retry does not duplicate it', async () => {
  const t = setup('reconnect-dedup', [{ status: 'failed', error: BRIDGE_CLOSED }])
  t.message('Go')
  await sleep(30)
  // Runner did not restart: thread.failed is still live in memory.
  t.threads.resumeRetries(
    [
      {
        thread: t.spec,
        error: BRIDGE_CLOSED,
        tries: 1,
        failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      },
    ],
    () => [],
  )
  await sleep(300)
  assert.equal(turns(t.events), 2, 'only the original turn and its single in-memory retry')
  assert.ok(!t.notes().some((n) => /restarted before the retry/.test(n)))
})

test('unacknowledged turn progress skips a stale welcome retry', async () => {
  const t = setup('unacked-progress', [])
  t.threads.resumeRetries(
    [
      {
        thread: t.spec,
        error: RESTORE_TIMEOUT,
        tries: 1,
        failedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        unstarted: { kind: 'prompt', text: 'any new users?' },
      },
    ],
    () => [{ at: new Date().toISOString(), type: 'turn.started', teammateId: 'mark' }],
  )
  await sleep(150)
  assert.equal(turns(t.events), 0)
})

test('stopping the runner while a restore rejects does not emit a permanent failure', async () => {
  const t = setup('stop-during-restore', [])
  let rejectRestore!: (err: Error) => void
  let preparing!: () => void
  const held = new Promise<void>((resolve) => (preparing = resolve))
  folderReady = () => {
    preparing()
    return new Promise<void>((_, reject) => (rejectRestore = reject))
  }
  try {
    t.message('any new users?')
    await held
    const stopping = t.threads.stop()
    rejectRestore(new Error('tar stopped by SIGTERM'))
    await stopping
  } finally {
    folderReady = async () => undefined
  }
  assert.deepEqual(
    t.events.filter((e) => e.type === 'error'),
    [],
    'no permanent error emitted during shutdown so the next runner resumes it',
  )
})

function resumeLimits(t: ReturnType<typeof setup>, names: string[], tries = 1) {
  t.threads.resumeRetries(
    names.map((sessionId) => ({
      thread: {
        ...t.spec,
        sessionId,
        account: { ...t.spec.account, id: sessionId.endsWith('-other') ? 'other' : 'acct' },
      },
      error: RATE_LIMITED,
      tries,
      failedAt: new Date(0).toISOString(),
    })),
    () => [],
  )
}

async function untilRun(t: ReturnType<typeof setup>, name: string) {
  for (let i = 0; i < 200 && !t.sessions.includes(name); i++) await sleep(10)
  assert.ok(t.sessions.includes(name), 'expected a turn in ' + name)
}

test('simultaneous quota retries share one attempt per account without tying up other slots', async () => {
  const held = Promise.withResolvers<void>()
  const t = setup('quota-a', [{ status: 'idle', hold: held.promise }])
  try {
    // Hold the first account's turn before the independent account can take the mock outcome.
    resumeLimits(t, ['quota-a'])
    await untilRun(t, 'quota-a')
    resumeLimits(t, ['quota-b', 'quota-other'])
    await untilRun(t, 'quota-other')
    assert.deepEqual(t.sessions, ['quota-a', 'quota-other'])
  } finally {
    held.resolve()
  }
  await untilRun(t, 'quota-b')
  assert.deepEqual(t.retries, [true, true, true])
  assert.deepEqual(t.retryLimits, [true, true, true])
})

test('stopping a thread while another tests the account cancels its pending retry', async () => {
  const held = Promise.withResolvers<void>()
  const t = setup('cancel-a', [{ status: 'idle', hold: held.promise }])
  try {
    // Hold the first account's turn before the independent account can take the mock outcome.
    resumeLimits(t, ['cancel-a'])
    await untilRun(t, 'cancel-a')
    resumeLimits(t, ['cancel-b', 'cancel-other'])
    await untilRun(t, 'cancel-other')
    t.threads.handle({ type: 'thread.interrupt', sessionId: 'cancel-b', commandId: 'stop' })
  } finally {
    held.resolve()
  }
  await (t.threads as unknown as { settle: () => Promise<void> }).settle()
  assert.ok(!t.sessions.includes('cancel-b'))
})

test('model progress releases the account before a long retry finishes', async () => {
  const held = Promise.withResolvers<void>()
  const t = setup('progress-a', [{ status: 'idle', hold: held.promise }])
  try {
    resumeLimits(t, ['progress-a', 'progress-b'])
    await untilRun(t, 'progress-a')
    assert.deepEqual(t.sessions, ['progress-a'])
    const runner = t.threads as unknown as {
      threads: Map<string, unknown>
      harnessEvent: (thread: unknown, event: AgentEvent) => AgentEvent
    }
    runner.harnessEvent(runner.threads.get('progress-a'), {
      type: 'message.done',
      at: new Date().toISOString(),
      id: 'msg',
      text: 'Connected.',
    })
    await untilRun(t, 'progress-b')
  } finally {
    held.resolve()
  }
})

test('a second quota failure delays the next due thread without spending its retry budget', async () => {
  const t = setup('again-a', [{ status: 'failed', error: RATE_LIMITED }])
  resumeLimits(t, ['again-a', 'again-b'])
  await (t.threads as unknown as { settle: () => Promise<void> }).settle()
  assert.deepEqual(t.sessions, ['again-a'])
  t.threads.handle({ type: 'thread.interrupt', sessionId: 'again-a', commandId: 'stop' })
  await untilRun(t, 'again-b')
  assert.deepEqual(t.retryLimits, [true, true])
})

test('a manual retry supersedes an automatic one waiting for the account', async () => {
  const held = Promise.withResolvers<void>()
  const t = setup('manual-b', [{ status: 'idle', hold: held.promise }])
  try {
    resumeLimits(t, ['manual-a', 'manual-b'])
    await untilRun(t, 'manual-a')
    t.threads.handle({
      type: 'thread.retry',
      commandId: 'retry',
      thread: t.spec,
      error: RATE_LIMITED,
      memberId: 'member',
    })
    await untilRun(t, 'manual-b')
  } finally {
    held.resolve()
  }
  await (t.threads as unknown as { settle: () => Promise<void> }).settle()
  assert.deepEqual(t.sessions, ['manual-a', 'manual-b'])
})

test('a manual retry just after the automatic one queues does not lose the turn', async () => {
  const t = setup('quota-queued', [])
  resumeLimits(t, ['quota-queued'], 4)
  t.threads.handle({
    type: 'thread.retry',
    commandId: 'manual',
    thread: t.spec,
    error: RATE_LIMITED,
    memberId: 'member',
  })
  await (t.threads as unknown as { settle: () => Promise<void> }).settle()
  assert.deepEqual(t.sessions, ['quota-queued'])
  assert.deepEqual(t.retryLimits, [true], 'the manual request resets the last try’s budget')
})

test('a restart only counts a quota retry once it gets the account', async () => {
  const held = Promise.withResolvers<void>()
  const t = setup('restart-a', [{ status: 'idle', hold: held.promise }])
  const notes = () => t.notes().filter((note) => note.includes('restarted before the retry'))
  try {
    resumeLimits(t, ['restart-a', 'restart-b'], 4)
    await untilRun(t, 'restart-a')
    assert.equal(notes().length, 1, 'a crash here must leave the waiting thread its last try')
  } finally {
    held.resolve()
  }
  await untilRun(t, 'restart-b')
  assert.equal(notes().length, 2)
  assert.deepEqual(t.retryLimits, [false, false])
})
