// A call Brigade keeps waiting for a person's approval (an email to send) returns without its
// result when the connection drops (STILL_WAITING). When the turn then ran out of usage, the
// thread went on on the next account in a new session, told only what was said: it made the
// call again, reworded, and the person had two emails to approve for one reply (Dec 14). The new
// session is now told the calls still waiting. The harness is scripted, the session the runner's
// own (HarnessThread), as in rate-limit.test.ts.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { STILL_WAITING } from '../src/connection.js'
import {
  forgetHeldIn,
  heldSection,
  keepHeld,
  stillWaiting,
  stillWaitingOn,
  HELD_KEPT,
} from '../src/harness/held.js'
import { agentKey, HarnessThread } from '../src/harness/index.js'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'

/** Claude's own limit, with when it resets (`|epoch`). */
const OUT_OF_USAGE = 'Claude AI usage limit reached|1764800000'
const EMAIL = { to: ['customer@example.com'], subject: 'Re: Sitemap import', body: 'Hello' }

type Emit = (part: Record<string, unknown>) => void

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0 },
}

/**
 * Claude Code as a thread sees it. Its first turn sends the email, which comes back as `result`
 * (still waiting for a person, say); then, with `settles`, that turn ends and the next runs out
 * of usage, else that same turn runs out. The turn after, on the next account, answers. What
 * each turn was given is kept, in order.
 */
function scripted(heard: string[], result: string, settles: boolean) {
  let turns = 0
  const outOfUsage = (emit: Emit) => {
    emit({ type: 'error', error: OUT_OF_USAGE })
    return { submitToolResult: async () => {}, done: Promise.resolve() }
  }
  const answer = (emit: Emit, text: string) => {
    emit({ type: 'text-start', id: `r${turns}` })
    emit({ type: 'text-delta', id: `r${turns}`, delta: text })
    emit({ type: 'text-end', id: `r${turns}` })
    emit({ type: 'finish-step', finishReason: { unified: 'stop', raw: 'stop' }, usage })
    return { submitToolResult: async () => {}, done: Promise.resolve() }
  }
  return {
    harnessId: 'scripted',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: true,
    doStart: async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      isResume: false,
      doPromptTurn: async ({ emit, prompt }: { emit: Emit; prompt: unknown }) => {
        heard.push(typeof prompt === 'string' ? prompt : JSON.stringify(prompt))
        emit({ type: 'stream-start', modelId: 'scripted' })
        const turn = turns++
        if (turn === 0) {
          emit({
            type: 'tool-call',
            toolCallId: 'send-1',
            toolName: 'gmail_send',
            input: JSON.stringify(EMAIL),
            providerExecuted: true,
            dynamic: true,
          })
          emit({
            type: 'tool-result',
            toolCallId: 'send-1',
            toolName: 'gmail_send',
            result: JSON.stringify({ error: `Error: ${result}` }),
            isError: true,
            dynamic: true,
          })
          return settles ? answer(emit, 'Waiting on its ticket.') : outOfUsage(emit)
        }
        if (turn === 1 && settles) return outOfUsage(emit)
        return answer(emit, 'Carrying on.')
      },
      doContinueTurn: async () => ({ submitToolResult: async () => {}, done: Promise.resolve() }),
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

async function switched(result: string, { settle = undefined as string | undefined } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-held-handoff-'))
  const events: AgentEvent[] = []
  const heard: string[] = []
  const spec = {
    sessionId: 'held-handoff',
    starter: true,
    teammate: { id: 'riley', name: 'Riley', harness: 'claude_code', model: null, kind: 'teammate' },
    account: { id: 'first', provider: 'claude_code', source: 'machine' },
    connectors: [],
    fallbacks: [{ id: 'second', provider: 'claude_code', source: 'machine' }],
  } as unknown as ThreadSpec
  const thread = new HarnessThread(
    spec,
    dir,
    dir,
    (event) => events.push(event),
    async () => ({ output: null, attachments: [] }),
    async () => null,
    {} as never,
  )
  const agent = new HarnessAgent({
    harness: scripted(heard, result, settle !== undefined) as never,
    tools: {},
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandboxes: ReturnType<typeof createLocalSandboxSession>[] = []
  Object.assign(thread, {
    attach: async function (this: { live?: unknown; spec: ThreadSpec }) {
      if (this.live) return this.live
      const sandbox = createLocalSandboxSession({
        id: `held-handoff-${sandboxes.length}`,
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
        made: agentKey(spec),
        harness: 'claude_code',
        tools: { digests: {}, changed: [] },
      }
      return this.live
    },
  })
  try {
    let outcome = await thread.run(
      { kind: 'prompt', text: 'Answer the customer' },
      spec,
      new AbortController().signal,
    )
    if (settle !== undefined) {
      // The person decides the ticket (thread.settle), then the thread's next turn runs out.
      await thread.settleHeld(settle)
      outcome = await thread.run(
        { kind: 'prompt', text: 'A person approved what you asked for earlier' },
        spec,
        new AbortController().signal,
      )
    }
    return { outcome, events, heard }
  } finally {
    for (const sandbox of sandboxes) await Promise.resolve(sandbox.destroy()).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
}

test('a call still waiting for a person is told to the session on the next account', async () => {
  const { outcome, events, heard } = await switched(stillWaitingOn('ticket-1'))
  assert.equal(outcome.status, 'idle')
  const moved = events.find((e) => e.type === 'account.switched')
  assert.equal(moved?.type === 'account.switched' && moved.toAccountId, 'second')
  assert.equal(heard.length, 2)
  const handoff = heard[1]!
  assert.match(handoff, /still waiting for a person to approve them/)
  assert.match(handoff, /Do not make any of them again/)
  const line = handoff.split('\n').find((l) => l.startsWith('- gmail_send ('))
  assert.match(line ?? '', /customer@example\.com/)
  assert.match(line ?? '', /Re: Sitemap import/)
})

test('once its ticket is decided, the call is no longer told as waiting', async () => {
  // A credential's approval asks for the call again: told not to, the new session could not.
  const { outcome, heard } = await switched(stillWaitingOn('ticket-1'), { settle: 'ticket-1' })
  assert.equal(outcome.status, 'idle')
  assert.equal(heard.length, 3)
  assert.doesNotMatch(heard[2]!, /still waiting for a person/)
})

test('another ticket decided leaves the call told as waiting', async () => {
  const { heard } = await switched(stillWaitingOn('ticket-1'), { settle: 'ticket-2' })
  assert.equal(heard.length, 3)
  assert.match(heard[2]!, /- gmail_send \(/)
})

test('a call that failed otherwise is not told as waiting', async () => {
  const { heard } = await switched('Lost the connection to Brigade during this call; try again')
  assert.equal(heard.length, 2)
  assert.doesNotMatch(heard[1]!, /still waiting for a person/)
})

test('kept: once per call, the newest, and not past a week', () => {
  const now = Date.parse('2026-12-14T14:00:00Z')
  const note = (id: string, at = '2026-12-14T13:40:00Z') => ({
    toolCallId: id,
    toolName: 'gmail_send',
    input: EMAIL,
    at,
    ticketId: `t-${id}`,
  })
  assert.deepEqual(
    keepHeld([note('a')], note('a'), now).map((h) => h.toolCallId),
    ['a'],
  )
  let held = keepHeld(undefined, note('old', '2026-12-01T00:00:00Z'), now)
  assert.deepEqual(held, [])
  for (let i = 0; i < HELD_KEPT + 3; i++) held = keepHeld(held, note(`c${i}`), now)
  assert.equal(held.length, HELD_KEPT)
  assert.equal(held.at(-1)!.toolCallId, `c${HELD_KEPT + 2}`)
  assert.equal(heldSection([], now), undefined)
  assert.equal(stillWaiting(JSON.stringify({ error: `Error: ${stillWaitingOn('t-9')}` })), 't-9')
  // Named no ticket (an older runner's words): no decision could end it, so not kept.
  assert.equal(stillWaiting(STILL_WAITING), undefined)
  assert.equal(
    stillWaiting('Lost the connection to Brigade during this call; try again'),
    undefined,
  )
})

test('a long field first in the call does not cut who it is to and what about', () => {
  const now = Date.parse('2026-12-14T14:00:00Z')
  const input = { body: 'x'.repeat(2000), to: ['customer@example.com'], subject: 'Re: Sitemap' }
  const told = heldSection(
    [{ toolCallId: 'a', toolName: 'gmail_send', input, at: '2026-12-14T13:40:00Z', ticketId: 't' }],
    now,
  )!
  assert.match(told, /customer@example\.com/)
  assert.match(told, /Re: Sitemap/)
  assert.match(told, /\[cut\]/)
})

test('a ticket decided with no session loaded leaves the saved state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-held-file-'))
  try {
    const file = join(dir, 'thread.json')
    const held = (ticketId: string) => ({
      toolCallId: ticketId,
      toolName: 'gmail_send',
      input: EMAIL,
      at: '2026-12-14T13:40:00Z',
      ticketId,
    })
    await writeFile(
      file,
      JSON.stringify({ accountId: 'a', transcript: [], held: [held('t1'), held('t2')] }),
    )
    assert.equal(await forgetHeldIn(file, 't3'), false)
    assert.equal(await forgetHeldIn(file, 't1'), true)
    const state = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(
      state.held.map((h: { ticketId: string }) => h.ticketId),
      ['t2'],
    )
    assert.equal(state.accountId, 'a')
    await forgetHeldIn(file, 't2')
    assert.equal(JSON.parse(await readFile(file, 'utf8')).held, undefined)
    assert.equal(await forgetHeldIn(join(dir, 'missing.json'), 't1'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a decision whose write failed, sent again, writes the state on a loaded session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-held-loaded-'))
  const stateDir = join(dir, 'state')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(stateDir)
  const file = join(stateDir, 'held-loaded.json')
  const note = (ticketId: string) => ({
    toolCallId: ticketId,
    toolName: 'gmail_send',
    input: EMAIL,
    at: new Date().toISOString(),
    ticketId,
  })
  await writeFile(
    file,
    JSON.stringify({ accountId: 'first', transcript: [], held: [note('t0'), note('t1')] }),
  )
  const spec = {
    sessionId: 'held-loaded',
    starter: true,
    teammate: { id: 'riley', name: 'Riley', harness: 'claude_code', model: null, kind: 'teammate' },
    account: { id: 'first', provider: 'claude_code', source: 'machine' },
    connectors: [],
  } as unknown as ThreadSpec
  const thread = new HarnessThread(
    spec,
    dir,
    stateDir,
    () => undefined,
    async () => ({ output: null, attachments: [] }),
    async () => null,
    {} as never,
  )
  try {
    // Loaded, as a session in use: its state is in memory from here on.
    await thread.settleHeld('t0')
    // Its write fails, on any system: a folder (not empty) stands where the state goes.
    await rm(file)
    await mkdir(join(file, 'in-the-way'), { recursive: true })
    await assert.rejects(thread.settleHeld('t1'))
    await rm(file, { recursive: true, force: true })
    // Sent again: the note is gone from memory already, and the state is written all the same.
    await thread.settleHeld('t1')
    const state = JSON.parse(await readFile(file, 'utf8')) as { held?: unknown[] }
    assert.equal(state.held, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
