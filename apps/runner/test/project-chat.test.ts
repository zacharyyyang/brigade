// A project's chat on the runner (docs/project-chat.md): its lead's tools and instructions, which
// no other thread gets, and the turns its threads' news starts, quiet when they told the person
// nothing. The harness is a stand-in whose turns end when told.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-chat-'))
process.env.BRIGADE_HOME = home
await mkdir(join(home, 'state'), { recursive: true })
const { Threads, quietTurn } = await import('../src/threads.js')
const { EventMapper } = await import('../src/harness/events.js')
const { asksOpenAtOnce } = await import('../src/harness/codex-asks.js')
const { chatTools, childTools } = await import('../src/harness/tools.js')
const { instructions } = await import('../src/instructions.js')
const { layerMemory } = await import('../src/memory-layers.js')

const at = '2026-12-25T09:00:00.000Z'

/** Ends the turn running now, after what its harness emits. */
let end: (...events: AgentEvent[]) => void = () => {}
const told: string[] = []
const seats: { news?: { said: boolean; ended: boolean }; parkTimer?: NodeJS.Timeout }[] = []
const out: AgentEvent[] = []
let allowed = false
let checks = 0
const admissionStarted = Promise.withResolvers<void>()
const admissionGate = Promise.withResolvers<{ allowed: boolean }>()
const threads = new Threads({
  concurrency: 4,
  callSchedule: async (id: string) => {
    if (id === 'mid-check') {
      admissionStarted.resolve()
      return admissionGate.promise
    }
    if (id === 'unstable' && ++checks === 1) throw new Error('disconnected')
    return { allowed: id !== 'suspended' || allowed, news: id === 'retry-news' }
  },
  emit: (_: string, event: AgentEvent) => out.push(event),
  folders: {
    arrive: async () => undefined,
    ready: async () => undefined,
    takeNote: async () => '',
    touch: () => undefined,
  },
  previews: { threadBusy: async () => undefined },
  attachments: { deliver: async () => [] },
  context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
} as unknown as ConstructorParameters<typeof Threads>[0])
;(threads as unknown as { harness: (thread: unknown, spec: ThreadSpec) => unknown }).harness = (
  _,
  spec,
) => {
  const seat = {
    news: undefined as { said: boolean; ended: boolean } | undefined,
    harness: {
      active: false,
      run: async (turn: { text?: string }) => {
        told.push(turn.text ?? '')
        const events = await new Promise<AgentEvent[]>((resolve) => (end = (...e) => resolve(e)))
        // As the harness's own events pass: marked with what the turn told the person.
        for (const event of events) out.push(seat.news ? quietTurn(seat.news, event) : event)
        return { status: 'idle' }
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
      forkable: false,
      stopDrain: async () => undefined,
    },
    folder: { key: `${spec.sessionId}-riley`, workDir: join(home, spec.sessionId) },
    parkTimer: undefined,
    turn: [],
    waiting: false,
    told: new Set(),
  }
  seats.push(seat as never)
  return seat
}
test.after(async () => {
  for (const thread of (
    threads as unknown as { threads: Map<string, { quietTimer?: NodeJS.Timeout }> }
  ).threads.values())
    clearTimeout(thread.quietTimer)
  for (const seat of seats) clearTimeout(seat.parkTimer)
  await rm(home, { recursive: true, force: true })
})

const riley = { id: 'riley', name: 'Riley', harness: 'claude_code' }
let sent = 0
const prompt = (sessionId: string, text: string, memberId: string | null, chat?: object) =>
  threads.handle({
    type: 'thread.prompt',
    commandId: `c${++sent}`,
    thread: {
      sessionId,
      teammate: riley,
      teammates: [riley],
      account: { id: 'acct' },
      attachments: [],
      ...(chat ? { chat } : {}),
    } as unknown as ThreadSpec,
    text,
    memberId,
    then: [],
    attachments: [],
  } as never)
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await sleep(10)
  }
  assert.fail(`timed out waiting for ${what}`)
}

const ended = (extra: object = {}): AgentEvent =>
  ({ at, type: 'turn.completed', finishReason: 'stop', ...extra }) as AgentEvent
const endTurn = {
  at,
  type: 'tool.started',
  toolCallId: 'e1',
  toolName: 'mcp__harness-tools__end_turn',
  input: { reason: 'Nothing new' },
} as AgentEvent
const said = { at, type: 'message.done', id: 'm1', text: 'It is live.', said: true } as AgentEvent

/** Runs one turn to its end; its last event. */
async function turn(
  sessionId: string,
  text: string,
  memberId: string | null,
  events: AgentEvent[],
  chat: object | null = { roster: 'Your project’s threads as of now:\nNone yet.' },
) {
  const before = told.length
  void prompt(sessionId, text, memberId, chat ?? undefined)
  await until(() => told.length > before, 'the turn')
  const from = out.length
  end(...events)
  await until(() => out.slice(from).some((e) => e.type === 'turn.completed'), 'its end')
  await sleep(20)
  return out.slice(from).find((e) => e.type === 'turn.completed') as { quiet?: true }
}

test('a project turn interrupted during admission has a retryable input', async () => {
  const sessionId = 'mid-check'
  const from = out.length
  const calls = told.length
  prompt(sessionId, 'Review this file', 'm1', { roster: 'Roster' })
  await admissionStarted.promise
  threads.handle({ type: 'thread.interrupt', commandId: 'hold', sessionId } as never)
  await until(
    () => out.slice(from).some((e) => e.type === 'error' && e.beforeProjectTurn),
    'retryable admission failure',
  )
  admissionGate.resolve({ allowed: true })
  assert.equal(told.length, calls)
  retry(sessionId)
  await until(() => told.length > calls, 'retry the interrupted input')
  end(ended())
  await until(() => out.slice(from).some((e) => e.type === 'turn.completed'), 'end')
  assert.match(told.at(-1)!, /Review this file/)
})

test('a project turn already on the runner respects a workspace pause before calling a model', async () => {
  const before = told.length
  const from = out.length
  await prompt('suspended', 'Queued before the pause', 'm1', { roster: 'None' })
  await until(
    () => out.slice(from).some((e) => e.type === 'error' && e.message.includes('paused')),
    'workspace hold',
  )
  assert.equal(told.length, before)
  allowed = true
  retry('suspended')
  await until(() => told.length > before, 'retry after release')
  end(ended())
  await until(() => out.slice(from).some((e) => e.type === 'turn.completed'), 'end')
  assert.match(told.at(-1)!, /Current roster/)
  assert.match(told.at(-1)!, /Queued before the pause/)
})

function retry(sessionId: string, unstarted?: object) {
  threads.handle({
    type: 'thread.retry',
    commandId: 'retry-' + sessionId,
    unstarted,
    memberId: 'm1',
    error: 'Project chats are paused. Retry after they resume.',
    thread: {
      sessionId,
      teammate: riley,
      teammates: [riley],
      account: { id: 'acct' },
      attachments: [],
      chat: { roster: 'Current roster' },
    },
  } as never)
}

test('a brief disconnect retries admission before consuming the prompt', async () => {
  await turn('unstable', 'Check this', 'm1', [ended()])
  assert.equal(checks, 2)
  assert.match(told.at(-1)!, /Check this/)
})

test('a new runner retries the held prompt without substituting an earlier conversation', async () => {
  const before = told.length
  const from = out.length
  retry('cold-retry', { kind: 'prompt', text: 'Question before restart' })
  await until(() => told.length > before, 'cold retry')
  end(ended())
  await until(() => out.slice(from).some((e) => e.type === 'turn.completed'), 'end')
  assert.match(told.at(-1)!, /Current roster\n\nQuestion before restart$/)
})
test('recovered news can still finish quietly', async () => {
  const before = told.length
  const from = out.length
  retry('retry-news')
  await until(() => told.length > before, 'news retry')
  end(endTurn, ended())
  await until(() => out.slice(from).some((e) => e.type === 'turn.completed'), 'end')
  assert.ok(out.slice(from).some((e) => e.type === 'turn.completed' && e.quiet))
})
test('each turn of a chat starts with its roster; any other thread’s does not', async () => {
  await turn('roster', 'Ship it', 'm1', [ended()])
  assert.match(told.at(-1)!, /None yet\.\n\nShip it$/)
  await turn('plain', 'Ship it', 'm1', [ended()], null)
  assert.doesNotMatch(told.at(-1)!, /None yet/)
})

test('a news turn that ends with nothing to tell is quiet; the person’s own turn never is', async () => {
  assert.equal((await turn('quiet', 'News', null, [endTurn, ended()])).quiet, true)
  assert.equal((await turn('quiet', 'News', null, [said, endTurn, ended()])).quiet, undefined)
  assert.equal((await turn('quiet', 'News', null, [ended()])).quiet, undefined)
  // Still waiting on work in the background: it is not over.
  assert.equal(
    (await turn('quiet', 'News', null, [endTurn, ended({ waiting: true })])).quiet,
    undefined,
  )
  assert.equal((await turn('quiet', 'Hello', 'm1', [endTurn, ended()])).quiet, undefined)
  // And the turn after theirs is judged on its own.
  assert.equal((await turn('quiet', 'News', null, [endTurn, ended()])).quiet, true)
  assert.equal((await turn('other', 'News', null, [endTurn, ended()], null)).quiet, undefined)
})

test('message_user is the teammate’s message, marked as said to the person', () => {
  const events: AgentEvent[] = []
  const mapper = new EventMapper(
    (event) => events.push(event),
    undefined,
    undefined,
    undefined,
    () => 'msg2',
  )
  const call = { toolCallId: 'c1', toolName: 'mcp__harness-tools__message_user' }
  mapper.map({ type: 'tool-call', ...call, input: { text: ' It is live.\n' } } as never)
  mapper.map({ type: 'tool-result', ...call, output: {} } as never)
  assert.deepEqual(
    events.map(({ at: _, ...event }) => event),
    [{ type: 'message.done', id: 'c1', text: 'It is live.', said: true }],
  )
})

test('message_user puts suggested replies under the update once and cannot close the chat', () => {
  const events: AgentEvent[] = []
  const mapper = new EventMapper(
    (event) => events.push(event),
    undefined,
    undefined,
    undefined,
    () => 'msg2',
    true,
  )
  const call = { toolCallId: 'c1', toolName: 'mcp__harness-tools__message_user' }
  const text =
    'I found the cause.\n\n```replies\nFix the install bug\nNot now\n```\n```done\nDone\n```'
  const part = { type: 'tool-call', ...call, input: { text } } as const
  mapper.map(part)
  mapper.map(part)
  mapper.map({ type: 'tool-result', ...call, output: {} } as never)
  const card = { toolCallId: 'c1:suggest_replies', toolName: 'suggest_replies' }
  assert.deepEqual(
    events.map(({ at: _, ...event }) => event),
    [
      { type: 'message.done', id: 'c1', text: 'I found the cause.', said: true },
      { type: 'tool.started', ...card, input: { replies: ['Fix the install bug', 'Not now'] } },
      { type: 'tool.finished', ...card, output: { shown: 2 }, isError: false },
    ],
  )
})

test('message_user cannot offer a merge against the last PR opened in the chat', () => {
  const events: AgentEvent[] = []
  const mapper = new EventMapper((event) => events.push(event))
  const pull = { toolName: 'github_create_pull_request', toolCallId: 'site' }
  mapper.map({ type: 'tool-call', ...pull, input: { repository: 'acme/site' } })
  mapper.map({
    type: 'tool-result',
    ...pull,
    output: { url: 'https://github.com/acme/site/pull/42' },
  })
  const news = 'The API fix is ready. https://github.com/acme/api/pull/42'
  mapper.map({
    type: 'tool-call',
    toolName: 'message_user',
    toolCallId: 'api',
    input: { text: news + '\n```replies\n[merge] Merge #42\nNot now\n```' },
  })
  const [message, card] = events.slice(2)
  assert.ok(message?.type === 'message.done' && message.text === news && message.said)
  assert.ok(card?.type === 'tool.started' && card.toolName === 'suggest_replies')
  assert.deepEqual(card.input, { replies: ['Not now'] })
})

test('message_user refuses an empty message', async () => {
  const run = (input: unknown) =>
    chatTools.message_user!.execute!(input as never, { toolCallId: 'c1', messages: [] } as never)
  await assert.rejects(async () => run({ text: ' ' }), /Give your message/)
})

test('a chat’s start_child takes a model and an effort, and no wait; any other’s is as before', () => {
  const nothing = async () => ({})
  const tree = { level: 0, rootId: 'r' }
  const fields = (chat: boolean) =>
    Object.keys(
      (
        childTools(nothing, { child: false, follow: true, tree, chat }).start_child!
          .inputSchema as unknown as { jsonSchema: { properties: object } }
      ).jsonSchema.properties,
    )
  assert.ok(['model', 'effort'].every((f) => fields(true).includes(f)))
  assert.ok(!['wait', 'wake', 'timeoutMinutes'].some((f) => fields(true).includes(f)))
  assert.ok(!['model', 'effort'].some((f) => fields(false).includes(f)))
  assert.ok(fields(false).includes('wait'))
})

test('a chat’s tickets hold no turn on Claude Code', () => {
  assert.ok(asksOpenAtOnce('claude_code', true).has('open_ticket'))
  assert.ok(!asksOpenAtOnce('claude_code').has('open_ticket'))
})

test('a chat’s lead is told how to lead, and never to declare it done; other threads are not', () => {
  const memory = {
    dir: '/t',
    workspace: layerMemory('', 'workspace'),
    project: layerMemory('', 'project'),
    teammate: layerMemory('', 'teammate'),
  }
  const spec = (extra: object) =>
    ({
      sessionId: 's',
      starter: true,
      origin: 'member',
      teammate: { ...riley, kind: 'teammate', instructions: '' },
      connectors: [],
      fallbacks: [],
      harnesses: ['claude_code'],
      skills: [],
      items: [],
      designSystems: [],
      projects: [],
      project: {
        id: 'p',
        name: 'Launch',
        brief: '',
        memory: '',
        folder: null,
        repositories: [],
        connections: [],
        reviewPolicy: 'teammate',
      },
      library: 'read',
      libraryFolders: [],
      tree: { level: 0, rootId: 's' },
      ...extra,
    }) as unknown as ThreadSpec
  const text = (extra: object) =>
    instructions(spec(extra), memory as never, '/lib', { ready: true } as never)
  const chat = text({ chat: { roster: '' } })
  assert.match(chat, /## You lead the project “Launch”/)
  assert.match(chat, /including edits/)
  assert.match(chat, /save checkpoint and next/)
  assert.match(chat, /Keep the project moving without being asked/)
  assert.match(chat, /never ask before you investigate/)
  assert.match(chat, /Ask before you merge, send, publish, pay, delete/)
  assert.doesNotMatch(chat, /Auto-merge is on, which is their yes/)
  assert.match(
    text({ chat: { roster: '' }, autoMerge: true }),
    /Auto-merge is on, which is their yes/,
  )
  assert.match(chat, /Never use timers, sleep or repeated read_child/)
  assert.doesNotMatch(chat, /Hand over what changes code/)
  assert.doesNotMatch(chat, /^## Done$/m)
  assert.doesNotMatch(chat, /Do work in this thread by default/)
  const other = text({})
  assert.match(other, /^## Done$/m)
  assert.doesNotMatch(other, /You lead|message_user|end_turn/)
})

test('only leads can select request IDs and save project decisions', async () => {
  const calls: unknown[] = []
  const send = async ({ operation }: { operation: unknown }) => {
    calls.push(operation)
    return {}
  }
  const { startedThreadTools } = await import('../src/harness/tools.js')
  const ordinary = childTools(send, { child: false })
  assert.equal(ordinary.project_requests, undefined)
  for (const name of ['create_project_task', 'project_tasks', 'update_project_task'])
    assert.equal(ordinary[name], undefined)
  assert.equal(ordinary.update_project_work, undefined)
  const tools = {
    ...childTools(send, { child: false, chat: true }),
    ...startedThreadTools(send, { playbook: false, chat: true }),
  }
  assert.equal(tools.start_thread, undefined)
  const ops = [
    {
      name: 'start_child',
      title: 'Brief',
      instructions: 'Draft copy',
      expected: 'A draft',
      requestIds: [1, 6],
      dependsOn: ['a'],
    },
    { name: 'message_thread', threadId: 'b', text: 'Shorter', requestIds: [10] },
    { name: 'project_requests', before: 10 },
    {
      name: 'create_project_task',
      goal: 'Tests',
      expected: 'Pass',
      priority: 'high',
      requestIds: [6],
    },
    {
      name: 'update_project_task',
      taskId: 'a',
      version: 4,
      action: 'yield',
      checkpoint: 'Build succeeded',
      next: 'Check CI',
    },
    { name: 'project_tasks', taskId: 'a' },
    {
      name: 'start_child',
      taskId: 'a',
      taskVersion: 5,
      title: 'Continue',
      instructions: 'Check CI',
      wait: true,
    },
    { name: 'update_project_work', threadId: 'b', decision: 'Use the short version' },
  ]
  for (const { name, ...input } of ops) {
    await tools[name]!.execute!(input as never, { toolCallId: name, messages: [] } as never)
  }
  assert.deepEqual(calls, [{ ...ops[0], wait: true }, ...ops.slice(1)])
})

test('a project task can finish with an empty next step, but yielding still needs one', async () => {
  const { ScheduleOperation } = await import('@brigade/contracts')
  const tools = childTools(async ({ operation }) => ScheduleOperation.parse(operation), {
    child: false,
    chat: true,
  })
  const send = async (input: object) =>
    tools.update_project_task!.execute!(
      input as never,
      { toolCallId: 'finish', messages: [] } as never,
    )
  const task = { taskId: 'a', version: 5, checkpoint: 'Verified the discount' }
  const finish = { ...task, name: 'update_project_task', result: '116.40' }
  assert.deepEqual(await send({ ...task, action: 'finish', result: finish.result, next: '' }), {
    ...finish,
    action: 'finish',
  })
  assert.deepEqual(await send({ ...task, result: finish.result, next: ' ' }), finish)
  await assert.rejects(send({ ...task, action: 'yield', next: '' }), /next/)
})

test('a pause says what it waits for, and only a lead suggests goals', async () => {
  const { ScheduleOperation } = await import('@brigade/contracts')
  const tools = childTools(async ({ operation }) => ScheduleOperation.parse(operation), {
    child: false,
    chat: true,
  })
  const run = async (tool: string, input: object) =>
    tools[tool]!.execute!(input as never, { toolCallId: 'pause', messages: [] } as never)
  const pause = { taskId: 'a', version: 2, action: 'pause' }
  await assert.rejects(run('update_project_task', pause), /what the task waits for/)
  // Codex sends an empty string for a field it leaves out.
  await assert.rejects(run('update_project_task', { ...pause, ask: '' }), /what the task waits for/)
  const name = 'update_project_task'
  assert.deepEqual(await run(name, { ...pause, ask: 'Approve?', waitFor: '', until: '' }), {
    ...pause,
    name,
    ask: 'Approve?',
  })
  const date = { waitFor: 'Google', until: '2027-01-04T09:00:00+01:00' }
  assert.deepEqual(await run(name, { ...pause, ...date }), { ...pause, name, ...date })
  const goal = { goal: 'Recover the backlinks', expected: 'They work', why: '12 are broken' }
  assert.deepEqual(await run('suggest_project_goal', goal), {
    ...goal,
    name: 'suggest_project_goal',
  })
  assert.equal(childTools(async () => ({}), { child: false }).suggest_project_goal, undefined)
})
