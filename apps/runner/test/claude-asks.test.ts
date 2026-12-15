// Claude Code's own question tool (AskUserQuestion) went through a hook Claude Code gives up on
// after 10 minutes, while Brigade still waited on the person: on Nov 28 Claude Code went on alone,
// unseen, and its next call of a Brigade tool, which nothing served, held the turn 53 minutes. So
// Claude Code asks with Brigade's ask_user, which opens the question and returns at once, as on
// Codex (asksOpenAtOnce in codex-asks.ts); the answer comes as a message. Its tickets still wait.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AgentEvent, TeammateHarness, ThreadSpec } from '@brigade/contracts'
import { asksAtOnce, asksOpenAtOnce } from '../src/harness/codex-asks.js'
import type { WaitingCall } from '../src/harness/closed-turn.js'
import { HarnessThread } from '../src/harness/index.js'

const QUESTIONS = {
  questions: [
    {
      id: 'approach',
      question: 'Which version should I build?',
      options: [
        { id: 'safe', label: 'Declared operations only' },
        { id: 'copy', label: "Copy Claude's" },
      ],
    },
  ],
}
const TICKET = {
  title: 'Sign in to X',
  asks: [{ id: 'x_login', type: 'action', title: 'Sign in as the team account', browser: true }],
}

test('which asks open without waiting, by harness', () => {
  const names = (harness: TeammateHarness) => [...asksOpenAtOnce(harness)].sort()
  assert.deepEqual(names('claude_code'), ['ask_user'])
  assert.deepEqual(names('codex'), ['ask_user', 'open_ticket'])
  assert.deepEqual(names('antigravity'), ['ask_user', 'open_ticket'])
  assert.deepEqual(names('pi'), [])
})

test("Claude Code's ask_user opens the question and returns at once; no ticket tool replaces its own", async () => {
  const opened: WaitingCall[] = []
  const tools = asksAtOnce('claude_code', async (call) => void opened.push(call))
  assert.deepEqual(Object.keys(tools), ['ask_user'])
  assert.match(String(tools.ask_user!.description), /^Ask the person .* It does not wait for them/)
  const result = await tools.ask_user!.execute!(QUESTIONS, { toolCallId: 'q1', messages: [] })
  assert.equal((result as { asked: boolean }).asked, true)
  assert.match((result as { note: string }).note, /End your turn now/)
  assert.deepEqual(opened, [{ toolCallId: 'q1', toolName: 'ask_user', input: QUESTIONS }])
  // On Pi, both still wait (its own tools, unchanged).
  assert.deepEqual(Object.keys(asksAtOnce('pi', async () => {})), [])
})

async function thread(harness: TeammateHarness) {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-claude-asks-'))
  const spec = {
    sessionId: 'claude-asks',
    starter: true,
    teammate: { id: 'riley', name: 'Riley', harness, kind: 'teammate' },
    account: { id: 'acct' },
    connectors: [],
    fallbacks: [],
  } as unknown as ThreadSpec
  const t = new HarnessThread(
    spec,
    dir,
    dir,
    () => {},
    async () => ({ output: null, attachments: [] }),
    async () => null,
    {} as never,
  )
  const inner = t as unknown as {
    toolCalls: Map<string, { toolName: string; input: unknown }>
    codexAsk: (event: AgentEvent) => Promise<AgentEvent[]> | undefined
  }
  /** The event the mapper made for a call, as the turn hands it on: held until kept, or not. */
  const shown = (toolName: string, input: unknown, event: AgentEvent) => {
    inner.toolCalls.set('call-1', { toolName, input })
    return inner.codexAsk(event)
  }
  const later = async () =>
    (
      JSON.parse(await readFile(join(dir, 'claude-asks.json'), 'utf8').catch(() => '{}')) as {
        later?: WaitingCall[]
      }
    ).later ?? []
  return { shown, later, done: () => rm(dir, { recursive: true, force: true }) }
}

const asked = {
  at: new Date().toISOString(),
  type: 'question.asked',
  questionId: 'call-1',
  questions: QUESTIONS.questions,
} as unknown as AgentEvent
const ticket = {
  at: new Date().toISOString(),
  type: 'ticket.opened',
  requestId: 'call-1',
  title: TICKET.title,
  asks: TICKET.asks,
} as unknown as AgentEvent

test("on Claude Code, a question shows once kept, to be answered by a message; Claude Code's name too", async () => {
  for (const name of ['ask_user', 'mcp__harness-tools__ask_user']) {
    const t = await thread('claude_code')
    try {
      const held = t.shown(name, QUESTIONS, asked)
      assert.ok(held, name)
      assert.deepEqual(await held, [asked])
      assert.deepEqual(
        (await t.later()).map((c) => c.toolCallId),
        ['call-1'],
      )
    } finally {
      await t.done()
    }
  }
})

test('on Claude Code a ticket still waits, and on Pi a question does: nothing is set aside', async () => {
  const claude = await thread('claude_code')
  const pi = await thread('pi')
  try {
    assert.equal(claude.shown('open_ticket', TICKET, ticket), undefined)
    assert.equal(pi.shown('ask_user', QUESTIONS, asked), undefined)
    assert.deepEqual(await claude.later(), [])
    assert.deepEqual(await pi.later(), [])
  } finally {
    await claude.done()
    await pi.done()
  }
})
