// A turn whose harness stream goes quiet with nothing running (stall.ts): on 2026-11-22 a
// member's Mac slept mid-response and Claude Code's model request never came back, the thread
// running with no event for over two hours. The runner stops such a stream once it has been
// quiet for BRIGADE_STALL_MS, and the turn fails with an error the thread shows; quiet while a
// tool call runs is expected, and parts that keep coming keep the turn going. The harness is
// scripted, the session the runner's own (HarnessThread), as in stale-wait.test.ts.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'

// Read as the module loads: a quiet of a fraction of a second, for the test.
const STALL_MS = 300
process.env.BRIGADE_STALL_MS = String(STALL_MS)
// Open work in a scheduled run: bounded at twice that.
const WORK_STALL_MS = 600
process.env.BRIGADE_WORK_STALL_MS = String(WORK_STALL_MS)
const { HarnessThread, handedOpenCalls } = await import('../src/harness/index.js')
const { StallWatch, stalledMessage, stalledWorkMessage } = await import('../src/harness/stall.js')

type Emit = (part: Record<string, unknown>) => void

/**
 * A harness whose model starts its response, plays `parts`, then sends nothing until stopped. A turn
 * continued (a frozen one, handed over) does the same.
 */
function quietHarness(parts: Record<string, unknown>[], played: { emit?: Emit }) {
  const play = async ({ emit, abortSignal }: { emit: Emit; abortSignal?: AbortSignal }) => {
    played.emit = emit
    emit({ type: 'stream-start', modelId: 'scripted' })
    for (const part of parts) emit(part)
    const done = new Promise<void>((resolve) => {
      if (abortSignal?.aborted) return resolve()
      abortSignal?.addEventListener('abort', () => resolve(), { once: true })
    })
    return { submitToolResult: async () => {}, done }
  }
  return {
    harnessId: 'scripted',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: true,
    doStart: async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      isResume: false,
      doPromptTurn: play,
      doContinueTurn: play,
      doStop: async () => ({
        type: 'resume-session',
        harnessId: 'scripted',
        specificationVersion: 'harness-v1',
        data: {},
      }),
      doDestroy: async () => {},
    }),
  }
}

async function quietTurn(
  parts: Record<string, unknown>[],
  signal = new AbortController().signal,
  callSchedule: (call: unknown) => Promise<unknown> = async () => ({}),
  origin?: 'schedule',
) {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-stall-'))
  const events: AgentEvent[] = []
  const played: { emit?: Emit } = {}
  const spec = {
    sessionId: 'stall',
    starter: true,
    teammate: { id: 'riley', name: 'Riley', harness: 'claude-code', kind: 'teammate' },
    account: { id: 'acct' },
    connectors: [],
    fallbacks: [],
    ...(origin ? { origin } : {}),
  } as unknown as ThreadSpec
  const thread = new HarnessThread(
    spec,
    dir,
    dir,
    (event) => events.push(event),
    async () => ({ output: null, attachments: [] }),
    async () => null,
    { callSchedule } as never,
  )
  const agent = new HarnessAgent({
    harness: quietHarness(parts, played) as never,
    tools: {} as never,
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: 'stall',
    workingDirectory: dir,
    port: 0,
    env: {},
  })
  Object.assign(thread, {
    attach: async function (this: { live?: unknown }) {
      if (this.live) return this.live
      const session = await agent.createSession({ sandboxSession: sandbox })
      this.live = {
        agent,
        session,
        sandbox,
        account: spec.account,
        credentials: { cleanup: async () => {} },
        made: JSON.stringify([null, [], undefined]),
        tools: { digests: {}, changed: [] },
      }
      return this.live
    },
  })
  const started = Date.now()
  const outcome = thread.run({ kind: 'prompt', text: 'Write the report' }, spec, signal)
  return {
    outcome,
    events,
    played,
    started,
    thread,
    errors: () =>
      events.filter((e) => e.type === 'error').map((e) => (e as { message: string }).message),
    async cleanup() {
      await sandbox.destroy().catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits until `ok` holds, looked at every few ms. */
async function until(ok: () => boolean) {
  while (!ok()) await sleep(5)
}

/** What a turn's harness, stubbed, gives an update handing it over (handOver). */
function handable(thread: unknown) {
  const internals = thread as {
    live: { sandbox: object; session: object }
    saved?: { handedOver?: { open?: string[] } }
  }
  Object.assign(internals.live.sandbox, { groups: () => [4242] })
  Object.assign(internals.live.session, {
    detach: async () => ({
      type: 'resume-session',
      harnessId: 'scripted',
      specificationVersion: 'harness-v1',
      data: {},
    }),
  })
  return internals
}

test(
  'a response that stops coming with nothing running fails the turn, with an error the thread shows',
  { timeout: 20_000 },
  async () => {
    // The model began to write, then nothing more: a request lost while the computer slept.
    const t = await quietTurn([
      { type: 'text-start', id: 'r' },
      { type: 'text-delta', id: 'r', delta: 'Now the second document.' },
    ])
    try {
      const outcome = await t.outcome
      assert.equal(outcome.status, 'failed')
      assert.equal((outcome as { error?: string }).error, stalledMessage(STALL_MS))
      assert.deepEqual(t.errors(), [stalledMessage(STALL_MS)], 'shown once in the thread')
      assert.ok(Date.now() - t.started >= STALL_MS, 'not before the quiet lasted')
      // What it had written still went out.
      assert.ok(t.events.some((e) => e.type === 'message.delta' || e.type === 'message.done'))
    } finally {
      await t.cleanup()
    }
  },
)

test(
  'a quiet tool call keeps the turn open: a long command is not a stall',
  { timeout: 20_000 },
  async () => {
    const stop = new AbortController()
    const t = await quietTurn(
      [
        {
          type: 'tool-call',
          toolCallId: 'bash-1',
          toolName: 'bash',
          input: '{"command":"pnpm test"}',
          providerExecuted: true,
          dynamic: true,
        },
      ],
      stop.signal,
    )
    try {
      await sleep(STALL_MS * 4)
      assert.deepEqual(t.errors(), [], 'still running its command')
      // Its command ends; the model then sends nothing: quiet counts from then on.
      const ended = Date.now()
      t.played.emit!({
        type: 'tool-result',
        toolCallId: 'bash-1',
        toolName: 'bash',
        result: 'ok',
        providerExecuted: true,
        dynamic: true,
      })
      const outcome = await t.outcome
      assert.equal(outcome.status, 'failed')
      assert.ok(Date.now() - ended >= STALL_MS, 'the quiet counted from the end of the command')
      assert.deepEqual(t.errors(), [stalledMessage(STALL_MS)])
    } finally {
      stop.abort()
      await t.outcome
      await t.cleanup()
    }
  },
)

test(
  "a done block's call, refused, is over: the quiet after it still stalls the turn",
  { timeout: 20_000 },
  async () => {
    // The reply declares the thread done; Brigade refuses (a pull request still open), and the
    // model then sends nothing more. That call finishes through the outbox, not the mapper.
    const t = await quietTurn(
      [
        { type: 'text-start', id: 'r' },
        { type: 'text-delta', id: 'r', delta: 'Merged.\n\n```done\nCSV export merged\n```' },
        { type: 'text-end', id: 'r' },
      ],
      undefined,
      async () => {
        throw new Error('A pull request of this thread is still open')
      },
    )
    try {
      const outcome = await t.outcome
      assert.ok(
        t.events.some((e) => e.type === 'tool.finished' && e.toolName === 'complete_thread'),
        'the refusal went out',
      )
      assert.equal(outcome.status, 'failed')
      assert.deepEqual(t.errors(), [stalledMessage(STALL_MS)])
    } finally {
      await t.cleanup()
    }
  },
)

test('a response that keeps coming is never stopped', { timeout: 20_000 }, async () => {
  const stop = new AbortController()
  const t = await quietTurn([{ type: 'text-start', id: 'r' }], stop.signal)
  try {
    while (!t.played.emit) await sleep(1)
    // Slowly, but always within the quiet allowed: four times as long as it, all told.
    for (let i = 0; i < 12; i++) {
      await sleep(STALL_MS / 3)
      t.played.emit({ type: 'text-delta', id: 'r', delta: `${i} ` })
    }
    assert.deepEqual(t.errors(), [])
  } finally {
    stop.abort()
    await t.outcome
    await t.cleanup()
  }
})

test('time asleep is not quiet: only the monotonic clock counts', () => {
  // performance.now stands still while the computer sleeps; the wall clock moves on.
  let mono = 0
  const stalls: string[] = []
  const watch = new StallWatch({
    busy: () => false,
    onStall: (message) => stalls.push(message),
    now: () => mono,
    quietMs: 1000,
  })
  const done = watch.streaming()
  try {
    mono += 999
    watch.check()
    assert.deepEqual(stalls, [])
    mono += 1
    watch.check()
    assert.equal(stalls.length, 1)
    // Once.
    mono += 5000
    watch.check()
    assert.equal(stalls.length, 1)
  } finally {
    done()
    watch.stop()
  }
})

test('quiet while busy is not counted, and counts again from when it ends', () => {
  let mono = 0
  let busy = true
  const stalls: string[] = []
  const watch = new StallWatch({
    busy: () => busy,
    onStall: (message) => stalls.push(message),
    now: () => mono,
    quietMs: 1000,
  })
  const done = watch.streaming()
  try {
    mono += 10_000
    watch.check()
    assert.deepEqual(stalls, [])
    busy = false
    mono += 999
    watch.check()
    assert.deepEqual(stalls, [], 'counted from the last look while busy')
    mono += 1
    watch.check()
    assert.equal(stalls.length, 1)
  } finally {
    done()
    watch.stop()
  }
})

/** A command run in the foreground, which then sends nothing more. */
const openCommand = {
  type: 'tool-call',
  toolCallId: 'bash-1',
  toolName: 'bash',
  input: '{"command":"sleep 14400"}',
  providerExecuted: true,
  dynamic: true,
}

test(
  'in a scheduled run, a tool call quiet past the bound fails the turn, with an error the thread shows',
  { timeout: 20_000 },
  async () => {
    // On 2026-12-03 a scheduled run's thread showed running with nothing for 4 hours: nobody
    // watches one, and a call that never returns must not keep it open.
    const stop = new AbortController()
    const t = await quietTurn([openCommand], stop.signal, undefined, 'schedule')
    try {
      const outcome = await t.outcome
      assert.equal(outcome.status, 'failed')
      assert.equal((outcome as { error?: string }).error, stalledWorkMessage(WORK_STALL_MS))
      assert.deepEqual(t.errors(), [stalledWorkMessage(WORK_STALL_MS)], 'shown once')
      assert.ok(Date.now() - t.started >= WORK_STALL_MS, 'not before the bound')
    } finally {
      stop.abort()
      await t.outcome
      await t.cleanup()
    }
  },
)

test(
  'outside a scheduled run, the same quiet tool call keeps the turn open',
  { timeout: 20_000 },
  async () => {
    const stop = new AbortController()
    const t = await quietTurn([openCommand], stop.signal)
    try {
      await sleep(WORK_STALL_MS * 2)
      assert.deepEqual(t.errors(), [])
    } finally {
      stop.abort()
      await t.outcome
      await t.cleanup()
    }
  },
)

test('open work is bounded by the time since the harness last spoke; an approval is not', () => {
  let mono = 0
  let busy: boolean | 'work' = 'work'
  const stalls: string[] = []
  const watch = new StallWatch({
    busy: () => busy,
    onStall: (message) => stalls.push(message),
    now: () => mono,
    quietMs: 1000,
    workQuietMs: 5000,
  })
  const done = watch.streaming()
  try {
    mono += 4000
    watch.check()
    // A part of the stream (a sub-agent's progress, say): the bound counts from it.
    watch.heard()
    mono += 4999
    watch.check()
    assert.deepEqual(stalls, [])
    // Waiting on a person's approval: never bounded.
    busy = true
    mono += 60_000
    watch.check()
    assert.deepEqual(stalls, [])
    busy = 'work'
    watch.check()
    assert.deepEqual(stalls, [stalledWorkMessage(5000)])
  } finally {
    done()
    watch.stop()
  }
})

test('without a bound, open work is never a stall', () => {
  let mono = 0
  const stalls: string[] = []
  const watch = new StallWatch({
    busy: () => 'work',
    onStall: (message) => stalls.push(message),
    now: () => mono,
    quietMs: 1000,
  })
  const done = watch.streaming()
  try {
    mono += 24 * 3600_000
    watch.check()
    assert.deepEqual(stalls, [])
  } finally {
    done()
    watch.stop()
  }
})

// 2026-12-15: an Antigravity routine's run waited on Antigravity's own 43-minute timer, a tool call
// open all along. An update handed the turn over; the next runner forgot that call, and stopped the
// turn 20 minutes later as a model gone quiet, before the timer fired.
test(
  'an update hands the open tool calls over with the turn',
  // Windows hands no turn over (docs/windows.md).
  { skip: process.platform === 'win32', timeout: 20_000 },
  async () => {
    const stop = new AbortController()
    const t = await quietTurn(
      [
        {
          type: 'tool-call',
          toolCallId: 'schedule-1',
          toolName: 'schedule',
          input: '{"DurationSeconds":2580}',
          providerExecuted: true,
          dynamic: true,
        },
      ],
      stop.signal,
    )
    try {
      await until(() => t.events.some((e) => e.type === 'tool.started'))
      const internals = handable(t.thread)
      assert.deepEqual(await t.thread.handOver(), [{ pgid: 4242 }])
      assert.deepEqual(internals.saved?.handedOver?.open, ['schedule-1'])
    } finally {
      stop.abort()
      await t.outcome
      await t.cleanup()
    }
  },
)

// From the review of #1162: a done block's call ends through this runner's outbox, never through
// the bridge the next runner adopts. Carried over, it would stay open there, and the turn never stall.
test(
  "a done block's call still waiting on Brigade is not handed over as open",
  { skip: process.platform === 'win32', timeout: 20_000 },
  async () => {
    const stop = new AbortController()
    const t = await quietTurn(
      [
        { type: 'text-start', id: 'r' },
        { type: 'text-delta', id: 'r', delta: 'Merged.\n\n```done\nCSV export merged\n```' },
        { type: 'text-end', id: 'r' },
      ],
      stop.signal,
      // Brigade has not answered yet when the update comes.
      () => new Promise(() => {}),
    )
    try {
      await until(() =>
        t.events.some((e) => e.type === 'tool.started' && e.toolName === 'complete_thread'),
      )
      const internals = handable(t.thread)
      assert.deepEqual(await t.thread.handOver(), [{ pgid: 4242 }])
      assert.equal(internals.saved?.handedOver?.open, undefined)
    } finally {
      stop.abort()
      await t.outcome
      await t.cleanup()
    }
  },
)

test('a call the bridge waits on this runner for is not handed over as open', () => {
  // The frozen turn waits on a result of this runner's tool (brigade_call): the next runner never
  // gives it, so it is not one to wait on there. A result given while it froze is the harness's.
  const open = new Set(['bash-1', 'brigade-1', 'answered-1', 'done:complete_thread'])
  const calls = new Map([
    ['bash-1', {}],
    ['brigade-1', {}],
    ['answered-1', {}],
  ])
  const resume = {
    continueFrom: {
      pendingToolResults: [
        { toolCallId: 'brigade-1' },
        { toolCallId: 'answered-1', completedResult: { output: 'ok' } },
      ],
    },
  }
  assert.deepEqual(handedOpenCalls(open, calls, resume), ['bash-1', 'answered-1'])
  assert.deepEqual(handedOpenCalls(open, calls, undefined), ['bash-1', 'brigade-1', 'answered-1'])
})

test(
  'a tool call still open in a turn handed over keeps it going in the next runner',
  { timeout: 20_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'brigade-stall-'))
    const events: AgentEvent[] = []
    const played: { emit?: Emit } = {}
    const spec = {
      sessionId: 'stall',
      starter: true,
      teammate: { id: 'neon', name: 'Neon', harness: 'antigravity', kind: 'teammate' },
      account: { id: 'acct' },
      connectors: [],
      fallbacks: [],
    } as unknown as ThreadSpec
    const thread = new HarnessThread(
      spec,
      dir,
      dir,
      (event) => events.push(event),
      async () => ({ output: null, attachments: [] }),
      async () => null,
      { callSchedule: async () => ({}) } as never,
    )
    // The harness the runner before handed over: its turn frozen mid-run, still in it.
    const frozen = {
      type: 'resume-session',
      harnessId: 'scripted',
      specificationVersion: 'harness-v1',
      data: {},
      continueFrom: {
        type: 'continue-turn',
        harnessId: 'scripted',
        specificationVersion: 'harness-v1',
        data: {},
      },
    }
    const agent = new HarnessAgent({
      harness: quietHarness([], played) as never,
      tools: {} as never,
      permissionMode: 'allow-all',
      sandboxConfig: { workDir: '.' },
    })
    const sandbox = createLocalSandboxSession({
      id: 'stall',
      workingDirectory: dir,
      port: 0,
      env: {},
    })
    const internals = thread as unknown as {
      live?: unknown
      frozen: boolean
      saved?: Record<string, unknown>
      takeHandedOver: (account: unknown) => Promise<number[]>
    }
    Object.assign(thread, {
      // The handed-over harness answers on its port.
      bridgeAnswers: async () => true,
      attach: async function (this: typeof internals) {
        if (this.live) return this.live
        // As a session starting under the harness an update handed over (start, begin).
        await this.takeHandedOver(spec.account)
        const session = await agent.createSession({ sandboxSession: sandbox, resumeFrom: frozen })
        this.frozen = true
        this.live = {
          agent,
          session,
          sandbox,
          account: spec.account,
          credentials: { cleanup: async () => {} },
          made: JSON.stringify([null, [], undefined]),
          tools: { digests: {}, changed: [] },
        }
        return this.live
      },
    })
    // What the runner before wrote as it handed the turn over, its timer's call open.
    await (thread as unknown as { load: () => Promise<void> }).load()
    internals.saved = {
      accountId: 'acct',
      transcript: [],
      resume: frozen,
      handedOver: {
        groups: [999_999],
        calls: [{ toolCallId: 'schedule-1', toolName: 'schedule', input: {} }],
        open: ['schedule-1'],
      },
    }
    const outcome = thread.run({ kind: 'resume', text: '' }, spec, new AbortController().signal)
    const errors = () =>
      events.filter((e) => e.type === 'error').map((e) => (e as { message: string }).message)
    try {
      await sleep(STALL_MS * 4)
      assert.deepEqual(errors(), [], 'still waiting on its call')
      // The timer fires; the model then sends nothing: quiet counts from then on.
      const ended = Date.now()
      played.emit!({
        type: 'tool-result',
        toolCallId: 'schedule-1',
        toolName: 'schedule',
        result: {},
        providerExecuted: true,
        dynamic: true,
      })
      const result = await outcome
      assert.equal(result.status, 'failed')
      assert.ok(Date.now() - ended >= STALL_MS, 'the quiet counted from the end of the call')
      assert.deepEqual(errors(), [stalledMessage(STALL_MS)])
    } finally {
      await outcome.catch(() => undefined)
      await sandbox.destroy().catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    }
  },
)
