import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { EventMapper } from '../src/harness/events.js'
import { HarnessThread } from '../src/harness/index.js'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'
import type { ScheduleCaller } from '../src/harness/tools.js'

// Harnesses like @ai-sdk/harness-acp reset their per-turn block counter (`acp-text-1`, `acp-text-2`,
// ...) on every turn. EventMapper qualifies each newly started block with a unique message id so
// message.delta, message.done, message.images and card/done toolCallIds never collide across turns,
// while preserving the id of an in-progress block handed over across a runner update.

test('reused harness block ids get distinct emitted ids across blocks and cards', () => {
  const events: AgentEvent[] = []
  let seq = 0
  const texts = new Map<string, string>()
  const textIds = new Map<string, string>()
  const mapper = new EventMapper(
    (e) => events.push(e),
    new Map(),
    texts,
    new Map(),
    () => undefined,
    true,
    () => [],
    textIds,
    (raw) => `u${++seq}:${raw}`,
  )

  const reply = (body: string) => {
    mapper.map({ type: 'text-start', id: 'acp-text-3' })
    mapper.map({ type: 'text-delta', id: 'acp-text-3', text: `${body} ` })
    mapper.map({
      type: 'text-delta',
      id: 'acp-text-3',
      text: '\n\n```replies\nContinue\n```\n\n```done\nShipped\n```',
    })
    mapper.map({ type: 'text-end', id: 'acp-text-3' })
  }

  reply('First reply')
  reply('Second reply')

  const deltas = events.filter((e) => e.type === 'message.delta')
  const dones = events.filter((e) => e.type === 'message.done')
  const cards = events.filter((e) => e.type === 'tool.started' && e.toolName === 'suggest_replies')
  const closes = events.filter((e) => e.type === 'tool.started' && e.toolName === 'complete_thread')

  assert.deepEqual(
    deltas.map((e) => e.id),
    ['u1:acp-text-3', 'u2:acp-text-3'],
  )
  assert.deepEqual(
    dones.map((e) => ({ id: e.id, text: e.text })),
    [
      { id: 'u1:acp-text-3', text: 'First reply' },
      { id: 'u2:acp-text-3', text: 'Second reply' },
    ],
  )
  assert.deepEqual(
    cards.map((e) => e.toolCallId),
    ['u1:acp-text-3:suggest_replies', 'u2:acp-text-3:suggest_replies'],
  )
  assert.deepEqual(
    closes.map((e) => e.toolCallId),
    ['u1:acp-text-3:complete_thread', 'u2:acp-text-3:complete_thread'],
  )
  assert.equal(textIds.size, 0, 'completed blocks are cleared from textIds')
})

test('a block handed over mid-stream finishes under the same emitted id', () => {
  const events: AgentEvent[] = []
  let seq = 0
  const texts = new Map<string, string>()
  const textIds = new Map<string, string>()
  const makeId = (raw: string) => `u${++seq}:${raw}`

  const first = new EventMapper(
    (e) => events.push(e),
    new Map(),
    texts,
    new Map(),
    () => undefined,
    false,
    () => [],
    textIds,
    makeId,
  )
  first.map({ type: 'text-delta', id: 'acp-text-5', text: 'Hello ' })
  first.flush()

  // Simulate handOver persisting texts + textIds and restoring them in the next runner.
  const restoredTexts = new Map([...texts])
  const restoredIds = new Map([...textIds])
  const second = new EventMapper(
    (e) => events.push(e),
    new Map(),
    restoredTexts,
    new Map(),
    () => undefined,
    false,
    () => [],
    restoredIds,
    makeId,
  )
  second.map({ type: 'text-delta', id: 'acp-text-5', text: 'world ' })
  second.map({ type: 'text-end', id: 'acp-text-5' })

  // A subsequent block reusing the same raw id gets a fresh emitted id.
  second.map({ type: 'text-delta', id: 'acp-text-5', text: 'Next ' })
  second.map({ type: 'text-end', id: 'acp-text-5' })

  assert.deepEqual(
    events
      .filter((e) => e.type === 'message.delta' || e.type === 'message.done')
      .map((e) => [e.type, e.id, e.text]),
    [
      ['message.delta', 'u1:acp-text-5', 'Hello '],
      ['message.delta', 'u1:acp-text-5', 'world '],
      ['message.done', 'u1:acp-text-5', 'Hello world '],
      ['message.delta', 'u2:acp-text-5', 'Next '],
      ['message.done', 'u2:acp-text-5', 'Next '],
    ],
  )
})

test('a block handed over from an older runner without textIds keeps its raw id until text-end', () => {
  const events: AgentEvent[] = []
  let seq = 0
  const texts = new Map<string, string>([['acp-text-5', 'Already streamed ']])
  const textIds = new Map<string, string>()

  const mapper = new EventMapper(
    (e) => events.push(e),
    new Map(),
    texts,
    new Map(),
    () => undefined,
    false,
    () => [],
    textIds,
    (raw) => `u${++seq}:${raw}`,
  )
  mapper.map({ type: 'text-delta', id: 'acp-text-5', text: 'finish.' })
  mapper.map({ type: 'text-end', id: 'acp-text-5' })
  // Next block after that gets a qualified id.
  mapper.map({ type: 'text-delta', id: 'acp-text-5', text: 'Fresh' })
  mapper.map({ type: 'text-end', id: 'acp-text-5' })

  const dones = events.filter((e) => e.type === 'message.done')
  assert.deepEqual(
    dones.map((e) => [e.id, e.text]),
    [
      ['acp-text-5', 'Already streamed finish.'],
      ['u1:acp-text-5', 'Fresh'],
    ],
  )
})

test('HarnessThread emits distinct message and card ids across turns when the harness reuses acp-text-N', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-block-ids-'))
  const events: AgentEvent[] = []
  const spec = {
    sessionId: 'block-ids',
    starter: true,
    teammate: { id: 'neon', name: 'Neon', harness: 'antigravity', kind: 'teammate' },
    account: { id: 'acct', provider: 'antigravity' },
    connectors: [],
    fallbacks: [],
  } as unknown as ThreadSpec

  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  }
  let turnNum = 0
  const harness = {
    harnessId: 'scripted-acp',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: false,
    doStart: async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      isResume: false,
      doPromptTurn: async ({ emit }: { emit: (part: unknown) => void }) => {
        const n = ++turnNum
        emit({ type: 'stream-start', modelId: 'scripted-acp' })
        // Mimics @ai-sdk/harness-acp resetting blockCounter to 0 on every turn.
        emit({ type: 'text-start', id: 'acp-text-3' })
        emit({
          type: 'text-delta',
          id: 'acp-text-3',
          delta: `Reply ${n}\n\n\`\`\`replies\nNext ${n}\n\`\`\``,
        })
        emit({ type: 'text-end', id: 'acp-text-3' })
        emit({ type: 'finish-step', finishReason: { unified: 'stop', raw: 'stop' }, usage })
        return { submitToolResult: async () => {}, done: Promise.resolve() }
      },
      doContinueTurn: async () => ({ submitToolResult: async () => {}, done: Promise.resolve() }),
      doStop: async () => ({
        type: 'resume-session',
        harnessId: 'scripted-acp',
        specificationVersion: 'harness-v1',
        data: {},
      }),
      doDestroy: async () => {},
    }),
  }

  const callSchedule: ScheduleCaller = async () => ({ ok: true })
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
    harness: harness as never,
    tools: {},
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: 'block-ids',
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

  try {
    await thread.run({ kind: 'prompt', text: 'First question' }, spec, new AbortController().signal)
    await thread.run(
      { kind: 'prompt', text: 'Second question' },
      spec,
      new AbortController().signal,
    )

    const dones = events.filter((e) => e.type === 'message.done')
    const cards = events.filter(
      (e) => e.type === 'tool.started' && e.toolName === 'suggest_replies',
    )
    assert.equal(dones.length, 2)
    assert.equal(cards.length, 2)
    assert.notEqual(dones[0]!.id, dones[1]!.id)
    assert.notEqual(cards[0]!.toolCallId, cards[1]!.toolCallId)
    assert.ok(dones[0]!.id.endsWith(':acp-text-3'))
    assert.ok(dones[1]!.id.endsWith(':acp-text-3'))
    assert.equal(cards[0]!.toolCallId, `${dones[0]!.id}:suggest_replies`)
    assert.equal(cards[1]!.toolCallId, `${dones[1]!.id}:suggest_replies`)
  } finally {
    await sandbox.destroy().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})
