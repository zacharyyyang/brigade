// A thread that once moved to this computer keeps its spec's `moved` for good; the runner takes it
// in once (arrive: a new session told what was said up to the move) and notes so (movedAt). A move
// to another account (out of usage) forgot that note: the next turn took the old move in again and
// started over from the conversation as it was at the move, hours of work since forgotten. A
// teammate then answered about long-done work instead of the person's message.
// And a new session on another account that never ran a turn (its start failed) is still told the
// conversation so far by the next one, rather than only the person's message.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { agentKey, HarnessThread } from '../src/harness/index.js'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'

const OUT_OF_USAGE = 'Claude AI usage limit reached|1764800000'
const MOVED = { at: '2026-12-12T15:00:00.000Z', from: 'the cloud computer' }
const BEFORE_MOVE = 'What was said before the move'
const SINCE = 'Work done since the move'

type Emit = (part: Record<string, unknown>) => void

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0 },
}

/** Refused for want of usage on the accounts in `spent`; answers on the others. What it heard. */
function harness(
  spent: Set<string>,
  account: () => string,
  heard: string[],
  /** Its prompt not sent yet when a Stop lands (as Codex's bridge sends it on a timer): true. */
  unsent: () => boolean = () => false,
) {
  return {
    harnessId: 'claude-code',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: true,
    doStart: async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      isResume: false,
      doPromptTurn: async ({ emit, prompt }: { emit: Emit; prompt: unknown }) => {
        if (unsent()) return { submitToolResult: async () => {}, done: Promise.resolve() }
        heard.push(String(prompt))
        emit({ type: 'stream-start', modelId: 'claude' })
        if (spent.has(account())) emit({ type: 'error', error: OUT_OF_USAGE })
        else {
          emit({ type: 'text-start', id: 'r' })
          emit({ type: 'text-delta', id: 'r', delta: 'On it' })
          emit({ type: 'text-end', id: 'r' })
          emit({ type: 'finish-step', finishReason: { unified: 'stop', raw: 'stop' }, usage })
        }
        return { submitToolResult: async () => {}, done: Promise.resolve() }
      },
      doContinueTurn: async () => ({ submitToolResult: async () => {}, done: Promise.resolve() }),
      doStop: async () => ({
        type: 'resume-session',
        harnessId: 'claude-code',
        specificationVersion: 'harness-v1',
        data: {},
      }),
      doDestroy: async () => {},
    }),
  }
}

const account = (id: string) => ({ id, provider: 'claude_code', source: 'machine' })

function threadSpec(on: string, fallbacks: string[]) {
  return {
    sessionId: 'moved-switch',
    starter: true,
    teammate: { id: 'riley', name: 'Riley', harness: 'claude_code', model: null, kind: 'teammate' },
    account: account(on),
    connectors: [],
    fallbacks: fallbacks.map(account),
    moved: MOVED,
  } as unknown as ThreadSpec
}

/**
 * A thread whose sessions start as the real ones do, but for the accounts in `failing`, whose next
 * start fails (once each). `fetched`: the conversations it asked the API for (arrive).
 */
function setup(
  dir: string,
  spent: Set<string>,
  failing: Set<string>,
  /** Accounts whose next start a Stop interrupts (once each), the session started still. */
  stopped = new Set<string>(),
  /** Accounts whose next prompt a Stop beats to the model (once each): never sent. */
  beaten = new Set<string>(),
) {
  let stop = new AbortController()
  const heard: string[] = []
  const fetched: string[] = []
  const sandboxes: ReturnType<typeof createLocalSandboxSession>[] = []
  const make = (spec: ThreadSpec) => {
    const thread = new HarnessThread(
      spec,
      dir,
      dir,
      (_event: AgentEvent) => {},
      async () => ({ output: null, attachments: [] }),
      async () => null,
      {
        conversation: async (sessionId: string) => {
          fetched.push(sessionId)
          return [{ role: 'user', text: BEFORE_MOVE }]
        },
      } as never,
    )
    Object.assign(thread, {
      attach: async function (this: { live?: unknown; spec: ThreadSpec }) {
        if (this.live) return this.live
        const on = this.spec.account.id
        if (failing.delete(on)) throw new Error(`could not start a session on ${on}`)
        if (stopped.delete(on)) stop.abort()
        const agent = new HarnessAgent({
          harness: harness(
            spent,
            () => on,
            heard,
            () => {
              if (!beaten.delete(on)) return false
              stop.abort()
              return true
            },
          ) as never,
          tools: {},
          permissionMode: 'allow-all',
          sandboxConfig: { workDir: '.' },
        })
        const sandbox = createLocalSandboxSession({
          id: `moved-switch-${sandboxes.length}`,
          workingDirectory: dir,
          port: 0,
          env: {},
        })
        sandboxes.push(sandbox)
        const session = await agent.createSession({ sandboxSession: sandbox })
        this.live = {
          agent,
          session,
          sandbox,
          account: this.spec.account,
          credentials: { cleanup: async () => {} },
          made: agentKey(this.spec),
          harness: 'claude_code',
          tools: { digests: {}, changed: [] },
        }
        return this.live
      },
    })
    return thread
  }
  const run = (thread: HarnessThread, spec: ThreadSpec, text: string) =>
    thread
      .run({ kind: 'prompt', text }, spec, (stop = new AbortController()).signal)
      .catch((error: unknown) => ({ status: 'failed' as const, error: String(error) }))
  const done = async () => {
    for (const sandbox of sandboxes) await Promise.resolve(sandbox.destroy()).catch(() => undefined)
  }
  return { heard, fetched, make, run, done }
}

const kept = async (dir: string) =>
  JSON.parse(await readFile(join(dir, 'moved-switch.json'), 'utf8'))

test('a move to another account keeps the thread’s arrival taken in: its work since is not forgotten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-moved-switch-'))
  const spent = new Set(['first', 'second'])
  const t = setup(dir, spent, new Set())
  try {
    // Arrived long ago, and much said since.
    await writeFile(
      join(dir, 'moved-switch.json'),
      JSON.stringify({
        accountId: 'first',
        movedAt: MOVED.at,
        transcript: [{ role: 'assistant', text: SINCE }],
      }),
    )
    // Out of usage on the first account, then on the fallback: paused.
    const first = threadSpec('first', ['second'])
    assert.deepEqual(await t.run(t.make(first), first, 'Check the CI'), { status: 'paused' })
    const paused = await kept(dir)
    assert.equal(paused.movedAt, MOVED.at)
    // The fallback's session heard the work since, then ran out too: whether it kept it is not
    // known, so it is told again.
    assert.match(t.heard[1]!, new RegExp(SINCE))
    assert.equal(paused.accountId, 'second')
    assert.ok(paused.untold)
    // Usage back: the next message, on that account, goes on from the work since, not from a
    // conversation started over from what was said before the move.
    spent.clear()
    t.heard.length = 0
    const second = threadSpec('second', [])
    assert.deepEqual(await t.run(t.make(second), second, 'The preview is broken'), {
      status: 'idle',
    })
    assert.deepEqual(t.fetched, [])
    assert.equal(t.heard.length, 1)
    assert.match(t.heard[0]!, new RegExp(SINCE))
    assert.match(t.heard[0]!, /The preview is broken/)
    assert.doesNotMatch(t.heard[0]!, new RegExp(BEFORE_MOVE))
    assert.equal((await kept(dir)).untold, undefined)
  } finally {
    await t.done()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the first turn after a move, switched to an account that fails to start: the next is told it all', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-moved-switch-'))
  const spent = new Set(['first'])
  const t = setup(dir, spent, new Set(['second']))
  try {
    // Just arrived: nothing kept here yet.
    const first = threadSpec('first', ['second'])
    const outcome = await t.run(t.make(first), first, 'Check the CI')
    assert.equal(outcome.status, 'failed')
    assert.deepEqual(t.fetched, ['moved-switch'])
    const saved = await kept(dir)
    assert.equal(saved.accountId, 'second')
    assert.ok(saved.untold)
    // The next message, on that account, starts a session told the conversation, the move's
    // included, and the message.
    t.heard.length = 0
    const second = threadSpec('second', [])
    assert.deepEqual(await t.run(t.make(second), second, 'The preview is broken'), {
      status: 'idle',
    })
    assert.equal(t.heard.length, 1)
    assert.match(t.heard[0]!, new RegExp(BEFORE_MOVE))
    assert.match(t.heard[0]!, /Check the CI/)
    assert.match(t.heard[0]!, /The preview is broken/)
    assert.deepEqual(t.fetched, ['moved-switch'])
    // Told once: the session that heard it goes on from its own conversation.
    assert.equal((await kept(dir)).untold, undefined)
  } finally {
    await t.done()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a new message on another account than the last turn’s is told to the new session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-moved-switch-'))
  const t = setup(dir, new Set(), new Set())
  try {
    await writeFile(
      join(dir, 'moved-switch.json'),
      JSON.stringify({
        accountId: 'first',
        movedAt: MOVED.at,
        transcript: [{ role: 'assistant', text: SINCE }],
      }),
    )
    const second = threadSpec('second', [])
    assert.deepEqual(await t.run(t.make(second), second, 'The preview is broken'), {
      status: 'idle',
    })
    assert.equal(t.heard.length, 1)
    assert.match(t.heard[0]!, new RegExp(SINCE))
    assert.match(t.heard[0]!, /The preview is broken/)
  } finally {
    await t.done()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a Stop while the new session starts: the next message still tells it the conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-moved-switch-'))
  const spent = new Set(['first'])
  const t = setup(dir, spent, new Set(), new Set(['second']))
  try {
    const first = threadSpec('first', ['second'])
    const thread = t.make(first)
    await t.run(thread, first, 'Check the CI')
    assert.deepEqual(t.fetched, ['moved-switch'])
    // Stopped before the new session heard anything: still to be told.
    assert.equal(t.heard.length, 1)
    assert.ok((await kept(dir)).untold)
    // The next message, the stopped session still live, tells it all.
    const second = threadSpec('second', [])
    assert.deepEqual(await t.run(thread, second, 'The preview is broken'), { status: 'idle' })
    assert.equal(t.heard.length, 2)
    assert.match(t.heard[1]!, new RegExp(BEFORE_MOVE))
    assert.match(t.heard[1]!, /Check the CI/)
    assert.match(t.heard[1]!, /The preview is broken/)
    assert.equal((await kept(dir)).untold, undefined)
  } finally {
    await t.done()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a Stop before Codex sent the handoff: the next message still tells it the conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-moved-switch-'))
  const spent = new Set(['first'])
  const t = setup(dir, spent, new Set(), new Set(), new Set(['second']))
  try {
    const first = threadSpec('first', ['second'])
    const thread = t.make(first)
    await t.run(thread, first, 'Check the CI')
    // The stream was given back, but the prompt never reached the model.
    assert.equal(t.heard.length, 1)
    assert.ok((await kept(dir)).untold)
    const second = threadSpec('second', [])
    assert.deepEqual(await t.run(thread, second, 'The preview is broken'), { status: 'idle' })
    assert.equal(t.heard.length, 2)
    assert.match(t.heard[1]!, new RegExp(BEFORE_MOVE))
    assert.match(t.heard[1]!, /Check the CI/)
    assert.match(t.heard[1]!, /The preview is broken/)
    assert.equal((await kept(dir)).untold, undefined)
  } finally {
    await t.done()
    await rm(dir, { recursive: true, force: true })
  }
})
