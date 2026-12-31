// A person writes to a teammate whose turn waits on its ticket, to ask about it rather than
// answer it: the teammate reads the message at once, as the ticket call's result, and the
// ticket stays open; answered later, it comes as a message of its own. The harness is
// scripted, the session the runner's own (HarnessThread), so what goes in is what Claude
// Code would read.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { answerLater, asideAfterRestart } from '../src/harness/aside.js'
import { HarnessThread } from '../src/harness/index.js'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'
import { OPEN_TICKET_TOOL, openTicketTool } from '../src/harness/tools.js'

type Emit = (part: Record<string, unknown>) => void

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0 },
}

const TICKET = {
  title: 'Hyperdrive permission',
  asks: [{ id: 'perm', type: 'action', title: 'Add Hyperdrive: Edit to the token' }],
}

/**
 * Claude Code as a thread sees it: asked to set something up, it opens a ticket (ticket-1,
 * ticket-2…) and waits on its result; a result, or any other prompt, gets a reply. It never
 * echoes a result back. What it was given is kept, in order.
 */
function scriptedHarness(heard: string[], prefix: string, onResult?: () => Promise<void>) {
  let replies = 0
  const reply = (emit: Emit) => {
    const id = `reply-${++replies}`
    emit({ type: 'text-start', id })
    emit({ type: 'text-delta', id, delta: `Reply ${replies}` })
    emit({ type: 'text-end', id })
    emit({ type: 'finish-step', finishReason: { unified: 'stop', raw: 'stop' }, usage })
  }
  let tickets = 0
  let approvals = 0
  return {
    harnessId: 'scripted',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: true,
    doStart: async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      isResume: false,
      doPromptTurn: async ({ emit, prompt }: { emit: Emit; prompt: unknown }) => {
        heard.push(`prompt: ${typeof prompt === 'string' ? prompt : JSON.stringify(prompt)}`)
        let finish!: () => void
        const done = new Promise<void>((resolve) => (finish = resolve))
        emit({ type: 'stream-start', modelId: 'scripted' })
        if (String(typeof prompt === 'string' ? prompt : '').startsWith('Set up')) {
          emit({
            type: 'tool-call',
            toolCallId: `${prefix}-${++tickets}`,
            toolName: OPEN_TICKET_TOOL,
            input: JSON.stringify(TICKET),
            providerExecuted: false,
          })
          emit({
            type: 'finish-step',
            finishReason: { unified: 'tool-calls', raw: 'host-input' },
            usage,
          })
          // Claude Code then waits on the ticket's result: no `finish` until it comes.
        } else if (String(prompt).startsWith('Publish')) {
          // A built-in tool call it asks a person to approve first.
          const n = ++approvals
          emit({
            type: 'tool-call',
            toolCallId: `bash-${n}`,
            toolName: 'bash',
            input: '{"command":"publish"}',
            providerExecuted: true,
            dynamic: true,
          })
          emit({
            type: 'tool-approval-request',
            approvalId: `approval-${n}`,
            toolCallId: `bash-${n}`,
          })
          emit({
            type: 'finish-step',
            finishReason: { unified: 'tool-calls', raw: 'host-input' },
            usage,
          })
        } else {
          reply(emit)
          finish()
        }
        return { submitToolResult: async () => {}, done }
      },
      // The paused turn goes on with the result it waited on.
      doContinueTurn: async ({ emit }: { emit: Emit }) => {
        let finish!: () => void
        const done = new Promise<void>((resolve) => (finish = resolve))
        return {
          submitToolResult: async (input: { toolCallId: string; output?: unknown }) => {
            heard.push(`result ${input.toolCallId}: ${JSON.stringify(input.output)}`)
            await onResult?.()
            reply(emit)
            finish()
          },
          submitToolApproval: async (input: { approvalId: string }) => {
            heard.push(`approved ${input.approvalId}`)
            reply(emit)
            finish()
          },
          done,
        }
      },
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

/**
 * A thread whose session is the scripted harness. `prefix`: its tickets' ids. `onResult`: what
 * the harness does once a result reaches it. `saved`: the state a process before it left.
 */
async function setup({
  prefix = 'ticket',
  onResult,
  saved,
}: { prefix?: string; onResult?: () => Promise<void>; saved?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-aside-'))
  if (saved) await writeFile(join(dir, 'aside-riley.json'), saved)
  const heard: string[] = []
  const events: AgentEvent[] = []
  const spec = {
    sessionId: 'aside',
    teammate: { id: 'riley', name: 'Riley', harness: 'claude-code', kind: 'teammate' },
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
    {} as never,
  )
  const agent = new HarnessAgent({
    // The harness interface is the SDK's internal one; this plays only what a thread uses.
    harness: scriptedHarness(heard, prefix, onResult) as never,
    tools: { [OPEN_TICKET_TOOL]: openTicketTool },
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: 'aside',
    workingDirectory: dir,
    port: 0,
    env: {},
  })
  const session = await agent.createSession({ sandboxSession: sandbox })
  // The session the thread would have started itself (attach), made with the spec's tools
  // and effort as agentKey says.
  Object.assign(thread, {
    live: {
      agent,
      session,
      sandbox,
      account: spec.account,
      credentials: { cleanup: async () => {} },
      made: JSON.stringify([null, [], undefined]),
      tools: { digests: {}, changed: [] },
    },
  })
  const run = (input: Parameters<HarnessThread['run']>[0]) =>
    thread.run(input, spec, new AbortController().signal)
  const done = async () => {
    await sandbox.destroy()
    await rm(dir, { recursive: true, force: true })
  }
  return { thread, run, heard, events, done, dir, spec }
}

const completions = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === 'turn.completed' ? [e.waiting ? 'waiting' : 'idle'] : []))

test('a message while a teammate waits on its ticket reaches it now, and the ticket stays open', async () => {
  const t = await setup()
  try {
    assert.equal((await t.run({ kind: 'prompt', text: 'Set up Hyperdrive' })).status, 'waiting')
    assert.ok(t.events.some((e) => e.type === 'ticket.opened' && e.requestId === 'ticket-1'))
    assert.equal(await t.thread.awaitingPerson(), true)
    // Waiting only on its own ticket: a message is not held for it.
    assert.equal(await t.thread.holdsMessages(), false)
    // Nor does a decision on an approval it never asked for go on with it.
    assert.equal(t.thread.decidesNothing('approval-decided-twice'), true)
    assert.equal(await t.thread.awaitsApproval('approval-decided-twice'), false)

    const asked = await t.run({ kind: 'prompt', text: 'Which token is it?' })
    assert.equal(asked.status, 'idle')
    // The ticket call's result carries the message, and says the ticket is still open.
    const result = t.heard.find((h) => h.startsWith('result ticket-1'))
    assert.match(result ?? '', /"answered":false/)
    assert.match(result ?? '', /Which token is it\?/)
    assert.match(result ?? '', /stays open/)
    assert.ok(t.events.some((e) => e.type === 'message.done' && e.text === 'Reply 1'))
    // Answered, the teammate still waits on the person: the thread shows it.
    assert.deepEqual(completions(t.events), ['waiting'])
    assert.equal(await t.thread.awaitingPerson(), false)

    // The person answers the ticket later: it comes as a message, and the wait is over.
    const answered = await t.run({
      kind: 'ticket',
      requestId: 'ticket-1',
      answer: { action: 'answered', replies: { perm: { type: 'action', done: true } } },
    })
    assert.equal(answered.status, 'idle')
    const later = t.heard.at(-1) ?? ''
    assert.match(later, /^prompt: The person answered your ticket "Hyperdrive permission"/)
    assert.match(later, /"done":true/)
    assert.deepEqual(completions(t.events), ['waiting', 'idle'])
  } finally {
    await t.done()
  }
})

test('a ticket declined after it was set aside comes as a message too, once', async () => {
  const t = await setup()
  try {
    await t.run({ kind: 'prompt', text: 'Set up Hyperdrive' })
    await t.run({ kind: 'prompt', text: 'Why this token?' })
    const decline = {
      kind: 'ticket' as const,
      requestId: 'ticket-1',
      answer: { action: 'declined' as const, note: 'Use the other one' },
    }
    await t.run(decline)
    assert.match(t.heard.at(-1) ?? '', /Use the other one/)
    assert.deepEqual(completions(t.events), ['waiting', 'idle'])
  } finally {
    await t.done()
  }
})

test('a ticket answered before is not set aside with the next one', async () => {
  const t = await setup()
  try {
    await t.run({ kind: 'prompt', text: 'Set up Hyperdrive' })
    await t.run({
      kind: 'ticket',
      requestId: 'ticket-1',
      answer: { action: 'answered', replies: { perm: { type: 'action', done: true } } },
    })
    assert.equal((await t.run({ kind: 'prompt', text: 'Set up the alerts' })).status, 'waiting')
    await t.run({ kind: 'prompt', text: 'Which page is it on?' })
    // Only the open ticket takes the message.
    const results = t.heard.filter((h) => h.startsWith('result '))
    assert.equal(results.length, 2)
    assert.match(results[1]!, /^result ticket-2: .*Which page is it on\?/)
    await t.run({
      kind: 'ticket',
      requestId: 'ticket-2',
      answer: { action: 'answered', replies: { perm: { type: 'action', done: true } } },
    })
    // Its answer ends the wait: nothing else is left asked.
    assert.deepEqual(completions(t.events), ['idle', 'waiting', 'idle'])
  } finally {
    await t.done()
  }
})

const done = (ticket: string) => ({
  kind: 'ticket' as const,
  requestId: ticket,
  answer: {
    action: 'answered' as const,
    replies: { perm: { type: 'action' as const, done: true } },
  },
})

test('a process that stops while the teammate answers keeps the ask set aside', async () => {
  // The harness holds its reply once the message reached it: the process stops there.
  let reached!: () => void
  const atReply = new Promise<void>((resolve) => (reached = resolve))
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const before = await setup({
    prefix: 'old-ticket',
    onResult: async () => {
      reached()
      await held
    },
  })
  let after: Awaited<ReturnType<typeof setup>> | undefined
  try {
    await before.run({ kind: 'prompt', text: 'Set up Hyperdrive' })
    const answering = before.run({ kind: 'prompt', text: 'Which token is it?' })
    await atReply
    // What the next process finds on disk.
    const saved = await readFile(join(before.dir, 'aside-riley.json'), 'utf8')
    // It says the ticket is set aside, and no longer that the turn waits on it.
    const state = JSON.parse(saved) as { later?: { toolCallId: string }[]; waiting?: unknown[] }
    assert.deepEqual(
      state.later?.map((c) => c.toolCallId),
      ['old-ticket-1'],
    )
    assert.deepEqual(state.waiting ?? [], [])
    release()
    await answering
    after = await setup({ prefix: 'new-ticket', saved })
    // It carries on from the cut turn, then opens another ticket.
    await after.run({ kind: 'resume', text: '' })
    assert.equal((await after.run({ kind: 'prompt', text: 'Set up the alerts' })).status, 'waiting')
    // The first ticket is answered: a message, not a result for the turn waiting on the other.
    const answered = await Promise.race([
      after.run(done('old-ticket-1')).then(() => 'answered'),
      new Promise((resolve) => setTimeout(() => resolve('stuck'), 1000)),
    ])
    assert.equal(answered, 'answered')
    // The other ticket stays open: it took the answer as a message, set aside in turn.
    const message = after.heard.at(-1) ?? ''
    assert.match(message, /^result new-ticket-1: /)
    assert.match(message, /The person answered your ticket \\"Hyperdrive permission\\"/)
    assert.match(message, /\\"done\\":true/)
    assert.deepEqual(completions(after.events).at(-1), 'waiting')
  } finally {
    release()
    await before.done()
    await after?.done()
  }
})

test('an answer to a call the turn no longer waits on comes as a message, never stuck', async () => {
  // State a process left with a ticket it saw and nothing saying it was set aside.
  const saved = JSON.stringify({
    accountId: 'acct',
    transcript: [],
    waiting: [{ toolCallId: 'old-ticket-1', toolName: OPEN_TICKET_TOOL, input: TICKET }],
  })
  const t = await setup({ prefix: 'new-ticket', saved })
  try {
    assert.equal((await t.run({ kind: 'prompt', text: 'Set up the alerts' })).status, 'waiting')
    const answered = await Promise.race([
      t.run(done('old-ticket-1')).then(() => 'answered'),
      new Promise((resolve) => setTimeout(() => resolve('stuck'), 1000)),
    ])
    assert.equal(answered, 'answered')
    assert.match(
      t.heard.at(-1) ?? '',
      /^result new-ticket-1: .*answered your ticket \\"Hyperdrive permission\\"/,
    )
  } finally {
    await t.done()
  }
})

test('an answer while the teammate waits on an approval is kept, and goes in once decided', async () => {
  const t = await setup()
  try {
    await t.run({ kind: 'prompt', text: 'Set up Hyperdrive' })
    await t.run({ kind: 'prompt', text: 'Which token is it?' })
    assert.equal((await t.run({ kind: 'prompt', text: 'Publish it' })).status, 'waiting')
    assert.ok(t.events.some((e) => e.type === 'approval.requested'))
    const answer = {
      kind: 'ticket' as const,
      requestId: 'ticket-1',
      answer: {
        action: 'answered' as const,
        replies: { perm: { type: 'action' as const, done: true, note: 'Added it to token 84219' } },
      },
    }
    // Known before its turn starts: the thread waits on the person still.
    assert.equal(t.thread.holdsAnswer(answer), true)
    assert.equal((await t.run(answer)).status, 'waiting')
    // Kept on disk with its ask, nothing given while the approval waits.
    const saved = JSON.parse(await readFile(join(t.dir, 'aside-riley.json'), 'utf8')) as {
      later?: { toolCallId: string; answer?: unknown }[]
    }
    assert.deepEqual(
      saved.later?.map((c) => [c.toolCallId, !!c.answer]),
      [['ticket-1', true]],
    )
    assert.deepEqual(await t.thread.answersToGive(), [])
    await t.run({ kind: 'approval', approvalId: 'approval-1', approved: true })
    assert.ok(t.heard.includes('approved approval-1'))
    // Decided: the answer is given once, and comes as a message.
    const given = await t.thread.answersToGive()
    assert.deepEqual(given, [answer])
    assert.deepEqual(await t.thread.answersToGive(), [])
    await t.run(given[0]!)
    assert.match(t.heard.at(-1) ?? '', /^prompt: The person answered your ticket "Hyperdrive/)
    assert.match(t.heard.at(-1) ?? '', /Added it to token 84219/)
    assert.deepEqual(await t.thread.answersToGive(), [])
  } finally {
    await t.done()
  }
})

/** A ticket set aside, answered while the teammate waits on an approval, which is decided. */
async function keptThenDecided() {
  const t = await setup()
  await t.run({ kind: 'prompt', text: 'Set up Hyperdrive' })
  await t.run({ kind: 'prompt', text: 'Which token is it?' })
  await t.run({ kind: 'prompt', text: 'Publish it' })
  const answer = {
    kind: 'ticket' as const,
    requestId: 'ticket-1',
    answer: {
      action: 'answered' as const,
      replies: { perm: { type: 'action' as const, done: true, note: 'Added it to token 84219' } },
    },
  }
  await t.run(answer)
  await t.run({ kind: 'approval', approvalId: 'approval-1', approved: true })
  return { ...t, answer }
}

test('a kept answer held again by another decision is given again once that is made', async () => {
  const t = await keptThenDecided()
  try {
    assert.deepEqual(await t.thread.answersToGive(), [t.answer])
    // A turn queued before it asks for another approval: the answer waits again.
    assert.equal((await t.run({ kind: 'prompt', text: 'Publish again' })).status, 'waiting')
    assert.equal((await t.run(t.answer)).status, 'waiting')
    assert.deepEqual(await t.thread.answersToGive(), [])
    await t.run({ kind: 'approval', approvalId: 'approval-2', approved: true })
    assert.deepEqual(await t.thread.answersToGive(), [t.answer])
  } finally {
    await t.done()
  }
})

test('a runner that stops before giving a kept answer gives it from what it saved', async () => {
  const before = await keptThenDecided()
  let after: Awaited<ReturnType<typeof setup>> | undefined
  try {
    // The decided turn left the thread in progress: the next runner looks at it (pickUp).
    assert.deepEqual(completions(before.events).at(-1), 'waiting')
    const saved = await readFile(join(before.dir, 'aside-riley.json'), 'utf8')
    after = await setup({ saved })
    Object.assign(after.thread, { live: undefined })
    assert.deepEqual(await after.thread.answersToGive(), [before.answer])
  } finally {
    await before.done()
    await after?.done()
  }
})

test("a closed turn's set-aside ask says it is still open, and its answer names it", () => {
  const call = { toolCallId: 'ticket-1', toolName: OPEN_TICKET_TOOL, input: TICKET }
  const note = asideAfterRestart([call], 'Which token is it?')
  assert.match(note, /cut off your ticket "Hyperdrive permission" above/)
  assert.match(note, /still open for them/)
  assert.match(note, /Which token is it\?/)
  assert.match(answerLater(call, { done: true }), /answered your ticket "Hyperdrive permission"/)
  assert.match(
    answerLater({ toolName: 'ask_user', input: {} }, { answers: [] }),
    /answered your question/,
  )
})

/** Keep the queue still between admitting a reply and starting its turn. */
async function busyQueue() {
  const f = await setup()
  await f.run({ kind: 'prompt', text: 'Set up Hyperdrive' })
  await f.run({ kind: 'prompt', text: 'Which token is it?' })
  const { Threads } = await import('../src/threads.js')
  const received: AgentEvent[] = []
  const runner = new Threads({
    concurrency: 1,
    emit: (_sid: string, e: AgentEvent) => received.push(e),
  } as unknown as ConstructorParameters<typeof Threads>[0])
  const seat = { harness: f.thread }
  const queued: Parameters<HarnessThread['run']>[0][] = []
  const pt = {
    running: { teammateId: f.spec.teammate.id },
    answers: new Map(),
    waiting: new Map(),
    harnesses: new Map([[f.spec.teammate.id, seat]]),
  }
  Object.assign(runner, {
    thread: () => pt,
    harness: () => seat,
    enqueue: (_s: unknown, entry: Parameters<HarnessThread['run']>[0]) => queued.push(entry),
  })
  const send = (requestId: string, done = true) =>
    runner.handle({
      type: 'thread.ticket',
      thread: f.spec,
      commandId: 'reply-' + requestId,
      memberId: 'member',
      requestId,
      answer: { action: 'answered', replies: { perm: { type: 'action', done } } },
    })
  const disk = () => readFile(join(f.dir, 'aside-riley.json'), 'utf8')
  return { ...f, queued, send, disk, received, seat, pt }
}

test('an answer accepted while busy survives a runner change before its turn starts', async () => {
  const f = await busyQueue()
  let next: Awaited<ReturnType<typeof setup>> | undefined
  try {
    await f.send('ticket-1')
    assert.equal(f.received.filter((e) => e.type === 'ticket.answered').length, 1)
    assert.equal(f.queued.length, 1)
    // In this process the queue already has it. The next process has just the state file.
    assert.deepEqual(await f.thread.answersToGive(), [])
    next = await setup({ saved: await f.disk() })
    Object.assign(next.thread, { live: undefined })
    const pending = await next.thread.answersToGive()
    assert.equal(pending.length, 1)
    assert.deepEqual(pending, f.queued)
    assert.deepEqual(await next.thread.answersToGive(), [])
    // In the uninterrupted case consumption also happens exactly once.
    await f.run(f.queued[0]!)
    assert.deepEqual(completions(f.events), ['waiting', 'idle'])
    assert.equal(f.heard.filter((v) => v.startsWith('prompt: The person answered')).length, 1)
    assert.deepEqual(await f.thread.answersToGive(), [])
    assert.deepEqual(JSON.parse(await f.disk()).later, [])
  } finally {
    await f.done()
    await next?.done()
  }
})

test('two deliveries of the same negative reply share the write, event and queue entry', async () => {
  const f = await busyQueue()
  try {
    await Promise.all([f.send('ticket-1', false), f.send('ticket-1', false)])
    assert.equal(f.queued.length, 1)
    assert.equal(f.received.filter((e) => e.type === 'ticket.answered').length, 1)
    const saved = await f.disk()
    assert.equal(JSON.parse(saved).later[0].answer.answer.replies.perm.done, false)
    await assert.rejects(async () => {
      await f.send('ticket-1', true)
    }, /Conflicting queued reply/)
    assert.equal(await f.disk(), saved)
    assert.equal(f.queued.length, 1)
    assert.equal(f.received.filter((e) => e.type === 'ticket.answered').length, 1)
  } finally {
    await f.done()
  }
})

test('a failed write neither confirms a reply nor consumes the open ticket', async () => {
  const f = await busyQueue()
  try {
    const before = await f.disk()
    const save = (f.thread as unknown as { persist: () => Promise<void> }).persist
    Object.assign(f.thread, {
      persist: async () => {
        throw new Error('saving reply failed')
      },
    })
    await assert.rejects(async () => {
      await f.send('ticket-1')
    }, /saving reply failed/)
    assert.equal(f.received.length, 0)
    assert.equal(f.queued.length, 0)
    assert.equal(await f.disk(), before)
    assert.deepEqual(await f.thread.answersToGive(), [])
    Object.assign(f.thread, { persist: save })
    await f.send('ticket-1')
    assert.equal(f.queued.length, 1)
    assert.equal(f.received.filter((e) => e.type === 'ticket.answered').length, 1)
  } finally {
    await f.done()
  }
})

test('an unrelated reply cannot clear or replace the open ticket', async () => {
  const f = await busyQueue()
  try {
    const before = await f.disk()
    assert.equal(
      f.thread.reserveQueuedAnswer({
        kind: 'ticket',
        requestId: 'another',
        answer: { action: 'declined', note: 'Not this one' },
      }),
      true,
    )
    assert.throws(
      () =>
        f.thread.reserveQueuedAnswer({
          kind: 'answer',
          questionId: 'ticket-1',
          answer: { action: 'answered', answers: {} },
        }),
      /Reply kind does not match/,
    )
    assert.equal(await f.disk(), before)
    assert.deepEqual(await f.thread.answersToGive(), [])
    assert.deepEqual(completions(f.events), ['waiting'])
    assert.equal(JSON.parse(before).later.length, 1)
  } finally {
    await f.done()
  }
})

test('a reply received before the first read of state preserves another open ticket', async () => {
  const f = await busyQueue()
  let cold: Awaited<ReturnType<typeof setup>> | undefined
  let restart: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const saved = JSON.parse(await f.disk())
    const other = { toolCallId: 'question-2', toolName: 'ask_user', input: { questions: [] } }
    saved.later.push(other)
    cold = await setup({ saved: JSON.stringify(saved) })
    Object.assign(cold.thread, { live: undefined })
    Object.assign(f.seat, { harness: cold.thread })
    f.pt.harnesses.clear()
    await f.send('ticket-1')
    assert.equal(f.queued.length, 1)
    const text = await readFile(join(cold.dir, 'aside-riley.json'), 'utf8')
    const both = JSON.parse(text)
    assert.deepEqual(both.later[1], other)
    assert.deepEqual(both.later[0].answer, f.queued[0])
    restart = await setup({ saved: text })
    Object.assign(restart.thread, { live: undefined })
    assert.deepEqual(await restart.thread.answersToGive(), f.queued)
    assert.deepEqual(await restart.thread.answersToGive(), [])
    const question = {
      kind: 'answer' as const,
      questionId: 'question-2',
      answer: {
        action: 'answered' as const,
        answers: { tone: { optionIds: [], freeform: 'Casual' } },
      },
    }
    assert.equal(await restart.thread.reserveQueuedAnswer(question), true)
    const again = JSON.parse(await readFile(join(restart.dir, 'aside-riley.json'), 'utf8'))
    assert.deepEqual(again.later[1].answer, question)
    assert.deepEqual(again.later[0], both.later[0])
  } finally {
    await f.done()
    await cold?.done()
    await restart?.done()
  }
})

test('an unreadable saved state cannot confirm a cold reply', async () => {
  const f = await busyQueue()
  let cold: Awaited<ReturnType<typeof setup>> | undefined
  try {
    cold = await setup({ saved: '{incomplete' })
    Object.assign(cold.thread, { live: undefined })
    Object.assign(f.seat, { harness: cold.thread })
    f.pt.harnesses.clear()
    await assert.rejects(async () => {
      await f.send('ticket-1')
    }, SyntaxError)
    assert.equal(f.received.length, 0)
    assert.equal(f.queued.length, 0)
    assert.equal(await readFile(join(cold.dir, 'aside-riley.json'), 'utf8'), '{incomplete')
  } finally {
    await f.done()
    await cold?.done()
  }
})
