import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { Hono } from 'hono'
import { sessionStub } from './session-stub.js'

// A project's chat (src/project-chat.ts, docs/project-chat.md) against the API's development
// database (apps/api/.env), in an organization of its own removed at the end, with a stand-in for
// the computer's runner: what it is sent, and the events it sends back, as in production. Skipped
// when no database answers.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { prisma, scoped, Prisma } = await import('../src/db.js')
const { inWorkspaceHub } = await import('./in-hub.js')
const {
  CHAT_HELPERS_AT_WORK,
  CHAT_NEWS_TURNS,
  CHAT_THREADS_AT_WORK,
  CHAT_THREADS_A_DAY,
  INBOX_HEAD,
  PROJECT_CHAT_PROTOCOL,
  PROTOCOL_VERSION,
} = await import('@brigade/contracts')
const database = await Promise.race([
  prisma.$queryRaw`select 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

type Sent = { type: string; [key: string]: any }
type Event = { type: string; [key: string]: unknown }

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 250; i++) {
    if (await check()) return
    await pause(20)
  }
  assert.fail(`timed out waiting for ${what}`)
}

describe('a project chat', { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const ids = {} as Record<
    'org' | 'user' | 'member' | 'workspace' | 'computer' | 'runner' | 'account' | 'riley' | 'cody',
    string
  >
  let db: ReturnType<typeof scoped>
  let scope: { organizationId: string; workspaceId: string }
  let app: Hono
  let restore: () => void
  let close: () => void
  let send: (message: object) => void
  const sent: Sent[] = []
  let children: typeof import('../src/children.js')
  let wakeups: typeof import('../src/wakeups.js')
  let chats: typeof import('../src/project-chat.js')
  let flagBefore: Awaited<ReturnType<typeof prisma.featureFlag.findUnique>> = null

  const flag = (on: boolean) =>
    prisma.featureFlag.upsert({
      where: { key: 'project_chat' },
      create: { key: 'project_chat', workspaceIds: on ? [ids.workspace] : [] },
      update: { workspaceIds: on ? [ids.workspace] : [], everyone: false, emails: [] },
    })

  before(async () => {
    children = await import('../src/children.js')
    wakeups = await import('../src/wakeups.js')
    chats = await import('../src/project-chat.js')
    const { auth } = await import('../src/auth.js')
    const { threads } = await import('../src/routes/threads.js')
    const { projects } = await import('../src/routes/projects.js')
    ids.org = `org-chat-${suffix}`
    ids.user = `user-chat-${suffix}`
    ids.member = `m-chat-${suffix}`
    await prisma.organization.create({
      data: { id: ids.org, name: 'Chat', slug: `chat-${suffix}` },
    })
    await prisma.user.create({
      data: { id: ids.user, name: 'Ada', email: `${ids.user}@test.local` },
    })
    await prisma.member.create({
      data: { id: ids.member, organizationId: ids.org, userId: ids.user, role: 'owner' },
    })
    ids.workspace = (
      await prisma.workspace.create({ data: { organizationId: ids.org, name: 'Chat' } })
    ).id
    scope = { organizationId: ids.org, workspaceId: ids.workspace }
    db = scoped(scope)
    ids.computer = (
      await db.computer.create({
        data: { kind: 'member_machine', memberId: ids.member, name: 'Laptop', status: 'running' },
      } as never)
    ).id
    ids.runner = (
      await db.runner.create({
        data: { computerId: ids.computer, tokenHash: `hash-chat-${suffix}` },
      } as never)
    ).id
    const account = await db.account.create({
      data: {
        memberId: ids.member,
        computerId: ids.computer,
        provider: 'claude_code',
        label: 'Claude',
        status: 'ready',
      },
    } as never)
    ids.account = account.id
    ids.riley = (await db.teammate.create({ data: { name: 'Riley' } } as never)).id
    ids.cody = (await db.teammate.create({ data: { name: 'Cody' } } as never)).id
    flagBefore = await prisma.featureFlag.findUnique({ where: { key: 'project_chat' } })
    await flag(true)
    const getSession = auth.api.getSession
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: ids.user },
      session: {
        id: `session-${suffix}`,
        activeOrganizationId: ids.org,
        activeWorkspaceId: ids.workspace,
      },
    }))
    restore = () => ((auth.api as { getSession: unknown }).getSession = getSession)
    app = new Hono().route('/api/threads', threads).route('/api/projects', projects)

    await connectRunner()
  })

  async function connectRunner(
    protocolVersion: number = PROTOCOL_VERSION,
    replayThrough: { sessionId: string; seq: number }[] = [],
    runner = { id: ids.runner, computerId: ids.computer },
  ) {
    const before = sent.length
    const { runnerSocket } = await import('../src/hub.js')
    const handle = runnerSocket({ ...runner, ...scope })
    const ws = {
      send: (raw: string) => {
        const message = JSON.parse(raw) as Sent
        sent.push(message)
        // Each command is taken at once, as a runner does.
        if (message.commandId) send({ type: 'command.ack', commandIds: [message.commandId] })
      },
      close: () => {},
    }
    send = (message) => handle.onMessage(JSON.stringify(message), ws as never)
    await send({
      type: 'hello',
      replayThrough,
      protocolVersion,
      version: '0.0.0',
      platform: 'linux-x64',
    })
    assert.ok(sent.slice(before).some((m) => m.type === 'welcome'))
    close = () => handle.onClose()
  }

  after(async () => {
    close?.()
    restore?.()
    if (flagBefore) {
      const { key: _key, ...rest } = flagBefore
      await prisma.featureFlag.update({ where: { key: 'project_chat' }, data: rest })
    } else await prisma.featureFlag.deleteMany({ where: { key: 'project_chat' } })
    if (ids.workspace) await prisma.workspace.deleteMany({ where: { id: ids.workspace } })
    await prisma.member.deleteMany({ where: { organizationId: ids.org } })
    await prisma.organization.deleteMany({ where: { id: ids.org } })
    await prisma.user.deleteMany({ where: { id: ids.user } })
    await prisma.$disconnect()
  })

  const request = (path: string, method = 'GET', body?: object) =>
    app.request(`/api${path}`, {
      method,
      ...(body
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    })
  const json = async (res: Response) => (await res.json()) as any

  const row = (id: string) => prisma.session.findUniqueOrThrow({ where: { id } })
  const prompts = (id: string) =>
    sent.filter((m) => m.type === 'thread.prompt' && m.thread?.sessionId === id)
  const waitingFor = (id: string) =>
    prisma.wakeup.count({ where: { sessionId: id, status: 'pending' } })

  let events = 0
  /** Events of a thread, as its runner sends them; back once they are stored. */
  async function emit(id: string, ...list: Event[]) {
    const from = (await row(id)).lastSeq
    send({
      type: 'events',
      events: list.map((event, i) => ({
        sessionId: id,
        seq: from + 1 + i,
        event: { at: new Date(Date.now() + ++events).toISOString(), ...event },
      })),
    })
    await until(async () => (await row(id)).lastSeq === from + list.length, 'the events')
  }
  /** Its latest prompt, read: the message in the thread, and its turn under way. */
  async function reads(id: string) {
    const prompt = prompts(id).at(-1)!
    await emit(
      id,
      {
        type: 'message.user',
        text: prompt.text,
        memberId: prompt.memberId ?? null,
        ...(prompt.messageId ? { messageId: prompt.messageId } : {}),
      },
      { type: 'turn.started', teammateId: ids.riley, accountId: ids.account },
    )
  }
  const ends = (id: string, extra: object = {}, ...before: Event[]) =>
    emit(id, ...before, { type: 'turn.completed', finishReason: 'stop', ...extra })

  let projects = 0
  /** A project, and its chat with Riley, whose first turn is under way. */
  async function chat(text = 'Ship the launch page. Keep it short.') {
    const project = await db.project.create({
      data: { name: `Launch ${++projects}` },
    } as never)
    const res = await request('/threads', 'POST', {
      teammateId: ids.riley,
      computerId: ids.computer,
      projectId: project.id,
      projectChat: true,
      text,
    })
    assert.equal(res.status, 201, await res.clone().text())
    const { id } = await json(res)
    await until(() => prompts(id).length === 1, 'its first message on the runner')
    await reads(id)
    return { id: id as string, project }
  }

  const call = async (id: string, op: object, by = { id: ids.riley, name: 'Riley' }) =>
    (await inWorkspaceHub(ids.workspace, async () =>
      children.handleChildCall(db, scope, await row(id), by, op as never),
    )) as Record<string, any>
  const start = (id: string, extra: object = {}) =>
    call(id, {
      name: 'start_child',
      title: 'Write the page',
      instructions: 'Write the launch page.',
      teammate: 'Cody',
      wait: true,
      ...extra,
    })
  /** A thread of the chat reports, and its turn ends. */
  async function report(id: string, summary: string, status = 'report') {
    const out = await call(id, { name: 'report', status, summary }, { id: ids.cody, name: 'Cody' })
    assert.equal(out.error, undefined, JSON.stringify(out))
    await emit(
      id,
      { type: 'turn.started', teammateId: ids.cody, accountId: ids.account },
      { type: 'turn.completed', finishReason: 'stop' },
    )
  }

  test('a follow-up cannot go to an older runner', async () => {
    const { id } = await chat()
    await ends(id)
    const { localHub } = await import('../src/hub/memory-host.js')
    const conn = localHub(ids.workspace).runners.get(ids.computer)!
    const now = conn.protocolVersion
    conn.protocolVersion = PROJECT_CHAT_PROTOCOL - 1
    try {
      await request('/threads/' + id + '/messages', 'POST', { text: 'Do more' })
      assert.equal(prompts(id).length, 1)
    } finally {
      conn.protocolVersion = now
    }
  })
  test('manual mark done is refused', async () => {
    const { id } = await chat()
    await ends(id)
    assert.equal((await request('/threads/' + id + '/done', 'POST', {})).status, 409)
  })
  test('a stopped chat cannot be woken via message_thread', async () => {
    const { id } = await chat()
    const worker = await start(id)
    await request('/threads/' + id + '/interrupt', 'POST', {})
    await ends(id, { finishReason: 'interrupted' })
    const { messageThread } = await import('../src/started-threads.js')
    const result = await inWorkspaceHub(ids.workspace, async () =>
      messageThread(
        db,
        scope,
        await row(worker.threadId),
        { id: ids.cody, name: 'Cody' },
        { threadId: id, text: 'Please help' },
      ),
    )
    assert.equal((await row(id)).chatPause, 'stopped')
    let allowed
    const { handleScheduleCall } = await import('../src/schedules.js')
    await handleScheduleCall(
      { computerId: ids.computer, ...scope },
      {
        type: 'schedule.call',
        callId: randomUUID(),
        sessionId: id,
        teammateId: ids.riley,
        operation: { name: 'project_turn' },
      },
      (m) => {
        if (m.type === 'connector.result' && m.ok) allowed = (m.output as any).allowed
      },
    )
    assert.ok(
      prompts(id).length === 1 && allowed === false,
      JSON.stringify({ result, allowed, delivered: prompts(id).length }),
    )
  })
  test('deleting a project requires releasing its leads first and preserves workers', async () => {
    const { id, project } = await chat()
    const worker = await start(id)
    await report(worker.threadId, 'Finished.')
    await until(async () => !!(await row(worker.threadId)).reportDeliveredAt, 'worker settled')
    await request('/threads/' + id + '/interrupt', 'POST', {})
    await ends(id, { finishReason: 'interrupted' })
    assert.equal((await request('/projects/' + project.id, 'DELETE')).status, 409)
    assert.equal((await request('/threads/' + id, 'DELETE')).status, 200)
    assert.equal((await request('/projects/' + project.id, 'DELETE')).status, 204)
    assert.equal(await db.session.count({ where: { id: worker.threadId } }), 1)
  })
  test('queued work prevents take_back', async () => {
    const { id } = await chat()
    const w = await start(id)
    await emit(w.threadId, { type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
    await request('/threads/' + w.threadId + '/messages', 'POST', {
      text: 'Continue',
      messageId: 'queue1',
    })
    await emit(w.threadId, {
      type: 'message.queued',
      messageId: 'queue1',
      text: 'Continue',
      memberId: ids.member,
      waitingFor: 'turn',
    })
    await ends(w.threadId)
    await until(async () => !!(await row(w.threadId)).reportDeliveredAt, 'first turn reported')
    await emit(w.threadId, {
      type: 'raw',
      source: 'turn.waiting',
      value: { teammateId: ids.cody, running: 4 },
    })
    const item = (await json(await request('/threads/' + id + '/chat/work')))[0]
    assert.equal(item.state, 'queued')
    const result = await call(id, {
      name: 'update_project_task',
      taskId: item.task.id,
      version: item.task.version,
      action: 'take_back',
    })
    assert.ok(result.error, JSON.stringify(result))
  })
  test('a helper created across detachment stays off the old lead’s panel', async () => {
    const { id } = await chat()
    const w = await start(id)
    const before = await row(w.threadId)
    assert.equal(
      (await request('/threads/' + w.threadId + '/chat', 'PUT', { on: false })).status,
      200,
    )
    const helper = await inWorkspaceHub(ids.workspace, () =>
      children.handleChildCall(db, scope, before, { id: ids.cody, name: 'Cody' }, {
        name: 'start_child',
        title: 'New helper',
        instructions: 'Continue',
        wait: true,
      } as never),
    )
    const panel = await json(await request('/threads/' + id + '/chat/work'))
    assert.equal(panel.length, 0, JSON.stringify({ helper, panel }))
  })
  test('unread chat gets no new reply push on a quiet turn', async () => {
    const { id } = await chat()
    await ends(id)
    const { workspaceItems } = await import('../src/notifications.js')
    const notices = async () =>
      (
        await workspaceItems(
          scope,
          [{ id: ids.member, role: 'owner', notify: 'everything' }],
          new Date(),
        )
      ).items
        .get(ids.member)
        ?.filter((t) => t.tag === id)
        .map((t) => t.key)
    const first = await notices()
    await emit(id, { type: 'turn.started', teammateId: ids.riley, accountId: ids.account })
    await ends(id, { quiet: true })
    assert.deepEqual(await notices(), first)
  })
  test('a different member cannot resume a personal stop on a cloud project chat', async () => {
    const { id } = await chat()
    assert.equal((await request('/threads/' + id + '/interrupt', 'POST', {})).status, 200)
    await ends(id, { finishReason: 'interrupted' })
    const { auth } = await import('../src/auth.js')
    const get = auth.api.getSession
    const user = 'u2-' + suffix
    await prisma.user.create({ data: { id: user, email: user + '@test.local', name: 'Bob' } })
    await prisma.member.create({
      data: { id: 'm2-' + suffix, userId: user, organizationId: ids.org, role: 'member' },
    })
    await db.computer.update({
      where: { id: ids.computer },
      data: { kind: 'cloud', memberId: null },
    })
    try {
      ;(auth.api as any).getSession = sessionStub(() => ({
        user: { id: user },
        session: {
          id: 's2-' + suffix,
          activeOrganizationId: ids.org,
          activeWorkspaceId: ids.workspace,
        },
      }))
      const res = await request('/threads/' + id + '/chat/resume', 'POST', {})
      assert.equal(
        (await row(id)).chatPause,
        'stopped',
        'resume by another member: HTTP ' + res.status,
      )
    } finally {
      ;(auth.api as any).getSession = get
      await db.computer.update({
        where: { id: ids.computer },
        data: { kind: 'member_machine', memberId: ids.member },
      })
      await prisma.member.deleteMany({ where: { userId: user } })
      await prisma.user.delete({ where: { id: user } })
    }
  })
  test('a newer report remains pending when a read of the previous report finishes', async () => {
    const { id } = await chat()
    const { threadId } = await start(id)
    await report(threadId, 'Report A')
    await until(async () => (await waitingFor(id)) === 1, 'first wake')
    const delayed = db.$extends({
      query: {
        session: {
          async findFirst({ args, query }) {
            const result = await query(args)
            if (args.where?.id === threadId && args.where?.parentId === id && args.select?.report) {
              await report(threadId, 'Report B')
              await until(async () => (await waitingFor(id)) === 2, 'second wake')
            }
            return result
          },
        },
      },
    })
    const result = await inWorkspaceHub(ids.workspace, async () =>
      children.handleChildCall(
        delayed as never,
        scope,
        await row(id),
        { id: ids.riley, name: 'Riley' },
        { name: 'read_child', threadId },
      ),
    )
    assert.equal((result as any).report.summary, 'Report A')
    assert.equal(await waitingFor(id), 1)
  })
  test('answers to lead questions stay open or queued while paused', async () => {
    const { id } = await chat()
    const q = {
      source: 'harness',
      questionId: 'q',
      questions: [{ id: 'color', question: 'Color?', options: [{ id: 'red', label: 'Red' }] }],
    }
    const ticket = await db.ticket.create({
      data: { sessionId: id, type: 'question', title: 'Color?', payload: q },
    } as never)
    await ends(id, { waiting: true })
    await request('/projects/chat/hold', 'PUT', { paused: true })
    try {
      const answer = await request('/threads/' + id + '/answers', 'POST', {
        questionId: 'q',
        answer: { action: 'answered', answers: { color: { optionIds: ['red'] } } },
      })
      const status = (await db.ticket.findFirst({ where: { id: ticket.id } }))?.status
      const delivered = sent.some((m) => m.type === 'thread.answer' && m.thread.sessionId === id)
      assert.ok(
        !delivered && status === 'open',
        JSON.stringify({ delivered, status, http: answer.status }),
      )
    } finally {
      await request('/projects/chat/hold', 'PUT', { paused: false })
    }
  })
  test('only with its feature, one per member and project, named after the project', async () => {
    const project = await db.project.create({
      data: { name: 'Hidden' },
    } as never)
    const body = {
      teammateId: ids.riley,
      computerId: ids.computer,
      projectId: project.id,
      projectChat: true,
      text: 'Hello',
    }
    await flag(false)
    try {
      assert.equal((await request('/threads', 'POST', body)).status, 404)
      assert.equal((await request(`/projects/${project.id}/chat`)).status, 404)
      assert.equal(await prisma.session.count({ where: { chatOfProjectId: project.id } }), 0)
    } finally {
      await flag(true)
    }
    assert.equal(await json(await request(`/projects/${project.id}/chat`)), null)
    const made = await request('/threads', 'POST', body)
    assert.equal(made.status, 201, await made.clone().text())
    const { id } = await json(made)
    assert.equal((await row(id)).title, 'Hidden chat')
    const again = await request('/threads', 'POST', body)
    assert.equal(again.status, 409)
    assert.match(await again.text(), /already have a chat/)
    assert.equal((await json(await request(`/projects/${project.id}/chat`))).id, id)
    // An ordinary thread of the project is still one, with nothing of the chat's.
    const other = await json(
      await request('/threads', 'POST', { ...body, projectChat: undefined, text: 'Alone' }),
    )
    assert.equal((await row(other.id)).chatOfProjectId, null)
    await until(() => prompts(other.id).length === 1, 'its message')
    assert.equal(prompts(other.id)[0]!.thread.chat ?? null, null)
    assert.ok(prompts(id)[0]!.thread.chat.roster)
  })

  test('two chats of one project started at once: one is made, the other is refused', async () => {
    const project = await db.project.create({
      data: { name: 'Twice' },
    } as never)
    const body = {
      teammateId: ids.riley,
      computerId: ids.computer,
      projectId: project.id,
      projectChat: true,
      text: 'Hello',
    }
    const made = await Promise.all([1, 2].map(() => request('/threads', 'POST', body)))
    assert.deepEqual(made.map((r) => r.status).sort(), [201, 409])
    assert.equal(await prisma.session.count({ where: { chatOfProjectId: project.id } }), 1)
  })

  test('a runner too old for it is refused, with why', async () => {
    const { localHub } = await import('../src/hub/memory-host.js')
    const conn = localHub(ids.workspace).runners.get(ids.computer)!
    const now = conn.protocolVersion
    conn.protocolVersion = PROJECT_CHAT_PROTOCOL - 1
    try {
      const project = await db.project.create({
        data: { name: 'Old' },
      } as never)
      const res = await request('/threads', 'POST', {
        teammateId: ids.riley,
        computerId: ids.computer,
        projectId: project.id,
        projectChat: true,
        text: 'Hello',
      })
      assert.equal(res.status, 409)
      assert.match(await res.text(), /too old for a project chat/)
    } finally {
      conn.protocolVersion = now
    }
  })

  test('its threads carry the person’s words, and their reports come together once it rests', async () => {
    const { id } = await chat()
    const a = await start(id)
    const b = await start(id, { title: 'Draw the logo' })
    assert.ok(a.threadId && b.threadId, JSON.stringify([a, b]))
    const child = await row(a.threadId)
    assert.equal(child.awaited, false)
    assert.equal(child.wakeEach, true)
    await until(() => prompts(a.threadId).length === 1, 'its brief')
    assert.match(prompts(a.threadId)[0]!.text, /> Ship the launch page\. Keep it short\./)

    // Both report while the lead's turn runs: nothing goes yet.
    await report(a.threadId, 'The page is written.')
    await report(b.threadId, 'A first logo.')
    await until(async () => (await waitingFor(id)) === 2, 'both reports kept')
    // One reports again, sent on by the lead: only its latest report is told.
    await prisma.session.update({
      where: { id: b.threadId },
      data: { report: Prisma.DbNull, reportDeliveredAt: null },
    })
    await report(b.threadId, 'The final logo.')
    await until(async () => (await waitingFor(id)) === 3, 'its second report kept')
    assert.equal(prompts(id).length, 1)

    await ends(id)
    await until(() => prompts(id).length === 2, 'the inbox')
    const inbox = prompts(id)[1]!
    assert.equal(inbox.memberId ?? null, null)
    assert.ok(inbox.text.startsWith(INBOX_HEAD), inbox.text)
    assert.match(inbox.text, /“Write the page”.*The page is written\./)
    assert.match(inbox.text, /“Draw the logo”.*The final logo\./)
    assert.doesNotMatch(inbox.text, /A first logo/)
    assert.match(inbox.thread.chat.roster, /“Write the page” .*reported/)
    assert.equal(await waitingFor(id), 0)
    // Nothing more goes while that turn is on its way, or runs.
    await inWorkspaceHub(ids.workspace, () => wakeups.fireDueWakeups(ids.workspace))
    await reads(id)
    await pause(100)
    assert.equal(prompts(id).length, 2)
  })

  test('interleaved requests retain the right source and structured work across turns', async () => {
    const { id } = await chat('Revise billing.')
    await emit(
      id,
      { type: 'message.user', text: 'Write the newsletter.', memberId: ids.member },
      { type: 'message.user', text: 'Use Checkout for billing.', memberId: ids.member },
      { type: 'message.user', text: 'A report, not a request', memberId: null },
    )
    const { requests } = await call(id, { name: 'project_requests' })
    assert.equal(requests.length, 3)
    assert.match((await start(id)).error, /requestIds/)
    assert.match((await start(id, { requestIds: [(await row(id)).lastSeq] })).error, /requestIds/)
    const billing = await start(id, {
      requestIds: [requests[0].id, requests[2].id],
      expected: 'A working checkout',
    })
    assert.ok(billing.threadId, JSON.stringify(billing))
    await until(() => prompts(billing.threadId).length > 0, 'billing')
    const text = prompts(billing.threadId)[0]!.text
    assert.match(text, /Revise billing.*Use Checkout/s)
    assert.doesNotMatch(text, /newsletter/)
    assert.match(
      (await start(id, { requestIds: [requests[1].id], dependsOn: [billing.taskId] })).error,
      /prerequisite/,
    )
    await report(billing.threadId, 'Checkout is ready')
    const verified = await call(id, {
      name: 'update_project_task',
      taskId: billing.taskId,
      version: billing.taskVersion,
      action: 'finish',
      result: 'Checkout verified',
    })
    assert.equal(verified.task?.state, 'done', JSON.stringify(verified))
    const letter = await start(id, { requestIds: [requests[1].id], dependsOn: [billing.taskId] })
    assert.ok(letter.threadId, JSON.stringify(letter))
    const update = {
      name: 'update_project_work',
      threadId: letter.threadId,
      decision: 'Launch on Tuesday',
    }
    assert.match((await call(id, { ...update, threadId: id })).error, /currently lead/)
    assert.match((await call(letter.threadId, update)).error, /Only a project chat/)
    await Promise.all([call(id, update), call(id, { ...update, decision: 'English only' })])
    const work = (await call(id, { name: 'read_child', threadId: letter.threadId })).work
    assert.deepEqual(work.requestIds, [requests[1].id])
    assert.deepEqual(work.dependsOn, [billing.threadId])
    assert.deepEqual(work.decisions.sort(), ['English only', 'Launch on Tuesday'])
    assert.match(await chats.rosterOf(db, id), /English only/)
    await emit(id, { type: 'message.user', text: 'Send me only a draft.', memberId: ids.member })
    const more = await call(id, { name: 'project_requests' })
    const { messageThread } = await import('../src/started-threads.js')
    const follow = await inWorkspaceHub(ids.workspace, async () =>
      messageThread(
        db,
        scope,
        await row(id),
        { id: ids.riley, name: 'Riley' },
        { threadId: letter.threadId, text: 'Draft only', requestIds: [more.requests[0].id] },
      ),
    )
    assert.ok('ok' in follow, JSON.stringify(follow))
    await until(() => prompts(letter.threadId).length === 2, 'linked clarification')
    assert.match(prompts(letter.threadId)[1]!.text, /Send me only a draft/)
    assert.doesNotMatch(prompts(letter.threadId)[1]!.text, /Checkout/)
    const panel = await json(await request('/threads/' + id + '/chat/work'))
    assert.equal(panel.length, 2)
    assert.deepEqual(panel.find((r: any) => r.id === letter.threadId).work.requestIds, [
      requests[1].id,
      more.requests[0].id,
    ])
    assert.equal((await request('/threads/' + letter.threadId + '/chat/work')).status, 404)
    await request('/threads/' + letter.threadId + '/chat', 'PUT', { on: false })
    assert.equal((await row(letter.threadId)).chatWork, null)
  })

  test('direct work keeps checkpoints across preemption and rejects stale versions, cycles and foreign tasks', async () => {
    const { id } = await chat()
    const other = await chat()
    const create = (goal: string, extra: object = {}) =>
      call(id, { name: 'create_project_task', goal, expected: 'verified ' + goal, ...extra })
    const update = (task: any, extra: object) =>
      call(id, { name: 'update_project_task', taskId: task.id, version: task.version, ...extra })
    const a = (await create('Inspect logs')).task
    assert.ok(a)
    assert.equal((await create('Inspect logs')).task.id, a.id)
    const b = (await create('Verify the fix', { dependsOn: [a.id] })).task
    const c = (await create('Urgent invoice', { priority: 'high' })).task
    assert.equal((await call(id, { name: 'project_tasks' })).tasks[0].id, c.id)
    assert.equal((await call(other.id, { name: 'project_tasks', taskId: a.id })).task, undefined)
    assert.match(
      (
        await call(other.id, {
          name: 'create_project_task',
          goal: 'Test',
          expected: 'test',
          dependsOn: [a.id],
        })
      ).error,
      /this chat/,
    )
    assert.match((await update(a, { dependsOn: [b.id] })).error, /cycle/)
    assert.match((await update(b, { action: 'activate' })).error, /prerequisite/)
    assert.match((await start(id, { taskId: b.id, taskVersion: b.version })).error, /prerequisite/)
    assert.equal(
      (await json(await request('/threads/' + id + '/chat/work'))).find((r: any) => r.id === b.id)
        .state,
      'blocked',
    )
    const active = (await update(a, { action: 'activate' })).task
    assert.match((await update(c, { action: 'activate' })).error, /active task/)
    assert.match((await update(a, { priority: 'low' })).error, /changed/)
    assert.match((await update(active, { action: 'yield' })).error, /checkpoint/)
    const yielded = (
      await update(active, {
        action: 'yield',
        checkpoint: 'Log inspected',
        next: 'Check Dashboard',
      })
    ).task
    const urgent = (await update(c, { action: 'activate' })).task
    assert.equal(
      (await update(urgent, { action: 'finish', result: 'Invoice inspected' })).task.state,
      'done',
    )
    const resumed = (await update(yielded, { action: 'activate' })).task
    assert.equal(resumed.work.next, 'Check Dashboard')
    assert.match(await chats.rosterOf(db, id), /Log inspected/)
    await update(resumed, { action: 'finish', result: 'No errors' })
    assert.deepEqual((await call(id, { name: 'project_tasks', taskId: b.id })).task.blockedBy, [])
    assert.equal(await waitingFor(id), 1)
    await ends(id)
    await until(() => prompts(id).length === 2, 'next task ready')
    assert.match(prompts(id)[1]!.thread.chat.roster, /Verify the fix/)
    await reads(id)
    await ends(id)
    await until(async () => (await waitingFor(id)) === 0, 'queue notice settled once')
    assert.equal(prompts(id).length, 2)
  })

  test('delegation binds one worker, preserves context and requires lead verification before unblocking', async () => {
    const { id } = await chat('Please check the release')
    const t = (
      await call(id, {
        name: 'create_project_task',
        goal: 'Check release',
        expected: 'Tests green',
      })
    ).task
    const next = (
      await call(id, {
        name: 'create_project_task',
        goal: 'Draft launch notes',
        expected: 'Draft',
        dependsOn: [t.id],
      })
    ).task
    const update = (task: any, extra: object) =>
      call(id, { name: 'update_project_task', taskId: task.id, version: task.version, ...extra })
    const active = (
      await update(t, {
        action: 'activate',
        decision: 'Use staging',
        checkpoint: 'Already built',
        next: 'Run tests',
      })
    ).task
    await emit(id, { type: 'message.user', text: 'Unrelated shopping list', memberId: ids.member })
    const delegate = () => start(id, { taskId: t.id, taskVersion: active.version })
    const results = await Promise.all([delegate(), delegate()])
    assert.equal(results.filter((r) => r.threadId).length, 1, JSON.stringify(results))
    const worker = results.find((r) => r.threadId)!
    assert.equal(worker.taskId, t.id)
    assert.equal(await db.session.count({ where: { parentId: id } }), 1)
    await until(() => prompts(worker.threadId).length > 0, 'delegation')
    const text = prompts(worker.threadId)[0]!.text
    assert.match(text, /Already built/)
    assert.match(text, /Use staging/)
    assert.match(text, /Please check the release/)
    assert.doesNotMatch(text, /shopping/)
    const read = async (taskId: string) => (await call(id, { name: 'project_tasks', taskId })).task
    assert.match((await update(await read(t.id), { action: 'take_back' })).error, /busy/)
    await report(worker.threadId, 'Tests passed')
    assert.deepEqual((await read(next.id)).blockedBy, [t.id])
    const panel = await json(await request('/threads/' + id + '/chat/work'))
    assert.equal(panel.length, 2)
    assert.equal(panel.find((r: any) => r.task.id === t.id).state, 'review')
    const back = (await update(await read(t.id), { action: 'take_back' })).task
    assert.equal(back.state, 'active')
    assert.equal(back.id, t.id)
    assert.equal(back.work.next, 'Run tests')
    const { messageThread } = await import('../src/started-threads.js')
    const refused = await inWorkspaceHub(ids.workspace, async () =>
      messageThread(
        db,
        scope,
        await row(id),
        { id: ids.riley, name: 'Riley' },
        { threadId: worker.threadId, text: 'Do more' },
      ),
    )
    assert.ok('error' in refused)
    const returned = (
      await update(back, {
        action: 'return_to_thread',
        checkpoint: 'CI green',
        next: 'Verify artifacts',
      })
    ).task
    assert.equal(returned.threadId, worker.threadId)
    const posted = await inWorkspaceHub(ids.workspace, async () =>
      messageThread(
        db,
        scope,
        await row(id),
        { id: ids.riley, name: 'Riley' },
        { threadId: worker.threadId, text: 'Continue' },
      ),
    )
    assert.ok('ok' in posted)
    await until(() => prompts(worker.threadId).length === 2, 'second handoff')
    assert.match(prompts(worker.threadId)[1]!.text, /CI green.*Verify artifacts/s)
    assert.match((await update(returned, { action: 'take_back' })).error, /changed/)
    const followUp = prompts(worker.threadId)[1]!
    await until(
      async () =>
        !!(await db.runnerCommand.count({ where: { id: followUp.commandId, status: 'acked' } })),
      'acknowledgement before queue events',
    )
    assert.match((await update(await read(t.id), { action: 'take_back' })).error, /busy/)
    await emit(worker.threadId, {
      type: 'message.user',
      text: followUp.text,
      memberId: null,
      messageId: followUp.messageId,
    })
    await report(worker.threadId, 'Artifacts checked')
    await update(await read(t.id), { action: 'finish', result: 'Verified CI and artifacts' })
    assert.deepEqual((await read(next.id)).blockedBy, [])
  })

  test('project work follows a computer queue through memory pressure and the actual start', async () => {
    const { id } = await chat()
    const { threadId } = await start(id)
    const work = async () => (await json(await request('/threads/' + id + '/chat/work')))[0]
    const { browserSocket } = await import('../src/hub.js')
    const heard: Sent[] = []
    const dashboard = browserSocket({
      ...scope,
      userId: ids.user,
      memberId: ids.member,
      role: 'owner',
    })
    dashboard.onOpen({
      send: (raw: string) => heard.push(JSON.parse(raw)),
      close: () => {},
    } as never)
    const changed = () =>
      until(
        () =>
          heard.some(
            (m) => m.type === 'thread.updated' && m.sessionId === threadId && m.rootId === id,
          ),
        'the project work strip to hear of the change',
      )
    try {
      const at = new Date().toISOString()
      await emit(threadId, {
        type: 'raw',
        source: 'turn.waiting',
        value: { teammateId: ids.cody, running: 4 },
        at,
      })
      const first = await work()
      assert.equal(first.state, 'queued')
      assert.deepEqual(first.queue, { reason: 'slot', computer: 'Laptop', since: at })
      assert.equal(first.task.state, 'delegated')
      assert.match(await chats.rosterOf(db, id), /queued on its computer/)
      await changed()
      heard.length = 0
      await emit(threadId, { type: 'message.user', text: 'Write the page', memberId: null })
      assert.equal((await work()).state, 'queued')
      await changed()
      heard.length = 0
      await emit(threadId, { type: 'raw', source: 'turn.memory', value: { teammateId: ids.cody } })
      assert.equal((await work()).queue.reason, 'memory')
      await changed()
      heard.length = 0
      await emit(threadId, { type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
      const working = await work()
      assert.equal(working.state, 'working')
      assert.equal(working.queue, undefined)
      assert.doesNotMatch(await chats.rosterOf(db, id), /queued on its computer/)
      await changed()
      await emit(threadId, { type: 'raw', source: 'turn.memory', value: { teammateId: ids.cody } })
      await ends(threadId, { finishReason: 'interrupted' })
      await emit(threadId, { type: 'message.user', text: 'Retry', memberId: null })
      assert.equal((await work()).queue, undefined)
    } finally {
      dashboard.onClose()
    }
  })

  test('a queued lead turn follows only its active task and clears on cancellation', async () => {
    const { id } = await chat()
    const create = async (goal: string) =>
      (await call(id, { name: 'create_project_task', goal, expected: 'Report' })).task
    const active = await create('Check prices')
    await create('Check links')
    await call(id, {
      name: 'update_project_task',
      taskId: active.id,
      version: 1,
      action: 'activate',
    })
    const work = async () => json(await request('/threads/' + id + '/chat/work'))
    await ends(id)
    await emit(id, { type: 'raw', source: 'turn.memory', value: { teammateId: ids.riley } })
    const rows = await work()
    assert.deepEqual(
      rows.map((r: any) => r.state),
      ['queued', 'ready'],
    )
    assert.equal(rows[0].queue.reason, 'memory')
    assert.equal(rows[1].queue, undefined)
    await emit(id, { type: 'message.cancelled', messageId: 'stopped', memberId: ids.member })
    const after = await work()
    assert.equal(after[0].queue, undefined)
    assert.equal(after[0].state, 'waiting')

    // Once the person has answered, the lead can still be waiting for
    // memory. The queue must not ask the person for that decision again.
    for (const decision of [
      { type: 'question.answered', questionId: 'color', answer: { action: 'declined' } },
      { type: 'ticket.answered', requestId: 'review', answer: { action: 'declined' } },
      { type: 'approval.resolved', approvalId: 'access', approved: false },
    ]) {
      const projectInputId = randomUUID()
      await emit(
        id,
        { ...decision, projectInputId, teammateId: ids.riley, memberId: ids.member },
        { type: 'raw', source: 'turn.memory', value: { teammateId: ids.riley } },
      )
      const queued = await work()
      assert.equal(queued[0].state, 'queued', decision.type)
      assert.equal(queued[0].queue.reason, 'memory')
      await emit(id, {
        type: 'turn.started',
        teammateId: ids.riley,
        accountId: ids.account,
        projectInputId,
      })
      assert.equal((await work())[0].state, 'working')
      await ends(id, { waiting: true })
    }
  })

  test('a long queue has a bounded summary, complete pages, one notification and a single active task', async () => {
    const { id } = await chat()
    for (let i = 0; i < 21; i++) {
      await call(id, {
        name: 'create_project_task',
        goal: 'Item ' + i + ' marker',
        expected: 'Pass',
        priority: i === 20 ? 'high' : 'normal',
      })
    }
    const roster = await chats.rosterOf(db, id)
    assert.match(roster, /21 ready, 11 omitted/)
    assert.match(roster, /Item 20 marker.*Item 0 marker/s)
    assert.doesNotMatch(roster, /Item 9 marker/)
    const first = await call(id, { name: 'project_tasks' })
    const last = await call(id, { name: 'project_tasks', offset: first.offset })
    assert.equal(last.tasks.length, 1)
    assert.equal(new Set([...first.tasks, ...last.tasks].map((t) => t.id)).size, 21)
    assert.equal(await waitingFor(id), 1)
    const results = await Promise.all(
      first.tasks.slice(0, 2).map((t: any) =>
        call(id, {
          name: 'update_project_task',
          taskId: t.id,
          version: t.version,
          action: 'activate',
        }),
      ),
    )
    assert.equal(results.filter((r) => r.task?.state === 'active').length, 1)
    const hidden = first.tasks[2].id
    await flag(false)
    try {
      assert.ok(
        (
          await request('/threads/' + id + '/chat/tasks/' + hidden, 'POST', {
            action: 'pause',
            version: 1,
          })
        ).status >= 400,
      )
      assert.ok((await call(id, { name: 'project_tasks' })).error)
    } finally {
      await flag(true)
    }
  })

  test('member controls are versioned, preserve pauses and never finish a task', async () => {
    const { id } = await chat()
    const t = (await call(id, { name: 'create_project_task', goal: 'Audit', expected: 'Report' }))
      .task
    const url = '/threads/' + id + '/chat/tasks/' + t.id
    assert.equal((await request(url, 'POST', { action: 'finish', version: 1 })).status, 400)
    assert.equal((await request(url, 'POST', { action: 'pause', version: 1 })).status, 200)
    assert.equal(await waitingFor(id), 0)
    assert.equal((await request(url, 'POST', { action: 'resume', version: 1 })).status, 409)
    const changed = await json(await request(url, 'POST', { priority: 'high', version: 2 }))
    assert.equal(changed.state, 'paused')
    assert.equal(changed.priority, 'high')
    await chats.pauseChat(scope, await row(id), 'stopped')
    assert.equal((await request(url, 'POST', { action: 'resume', version: 3 })).status, 200)
    assert.equal((await row(id)).chatPause, 'stopped')
    assert.equal(await waitingFor(id), 2, 'the resumed task and the interrupted turn')
  })

  test('a workspace hold blocks existing leads and new starts, keeps reports and preserves individual stops', async () => {
    const first = await chat()
    const second = await chat()
    const child = await start(first.id)
    await chats.pauseChat(scope, await row(second.id), 'stopped')
    const canRun = async () => {
      const { handleScheduleCall } = await import('../src/schedules.js')
      let allowed: boolean | undefined
      await handleScheduleCall(
        { computerId: ids.computer, ...scope },
        {
          type: 'schedule.call',
          callId: randomUUID(),
          sessionId: first.id,
          teammateId: ids.riley,
          operation: { name: 'project_turn' },
        },
        (m) => {
          if (m.type === 'connector.result' && m.ok)
            allowed = (m.output as { allowed: boolean }).allowed
        },
      )
      return allowed
    }
    assert.equal(await canRun(), true)
    const hold = (paused: boolean) => request('/projects/chat/hold', 'PUT', { paused })
    try {
      await prisma.member.update({ where: { id: ids.member }, data: { role: 'member' } })
      try {
        assert.equal((await hold(true)).status, 403)
      } finally {
        await prisma.member.update({ where: { id: ids.member }, data: { role: 'owner' } })
      }
      assert.equal((await hold(true)).status, 200)
      assert.ok(sent.some((m) => m.type === 'thread.interrupt' && m.sessionId === first.id))
      assert.ok(!sent.some((m) => m.type === 'thread.interrupt' && m.sessionId === child.threadId))
      assert.equal((await json(await request('/projects/chat/hold'))).paused, true)
      assert.equal(await canRun(), false)
      assert.match((await start(first.id)).error, /paused/)
      assert.equal(
        (await request('/threads/' + first.id + '/messages', 'POST', { text: 'Next' })).status,
        409,
      )
      await ends(first.id, { finishReason: 'interrupted' })
      await report(child.threadId, 'Pending result.')
      await until(
        async () => (await waitingFor(first.id)) === 2,
        'held report and interrupted turn',
      )
      await inWorkspaceHub(ids.workspace, () => wakeups.fireDueWakeups(ids.workspace))
      assert.equal(prompts(first.id).length, 1)
    } finally {
      await hold(false)
    }
    assert.equal(await canRun(), true)
    await inWorkspaceHub(ids.workspace, () => wakeups.fireDueWakeups(ids.workspace))
    await until(() => prompts(first.id).length === 2, 'resume')
    assert.match(prompts(first.id)[1]!.text, /interrupted/)
    assert.match(prompts(first.id)[1]!.text, /Pending result/)
    assert.equal((await row(second.id)).chatPause, 'stopped')
    await flag(false)
    try {
      assert.match((await start(first.id)).error, /paused/)
      assert.equal(
        (await request('/threads/' + first.id + '/messages', 'POST', { text: 'Hey' })).status,
        409,
      )
    } finally {
      await flag(true)
    }
  })

  for (const finished of [false, true])
    test(`Stop holds an accepted answer after reconnect (original turn finished: ${finished})`, async () => {
      const { id } = await chat()
      await emit(id, {
        type: 'question.asked',
        teammateId: ids.riley,
        questionId: 'color',
        questions: [{ id: 'color', question: 'Which color?', allowFreeForm: true }],
      })
      if (finished) await ends(id, { waiting: true })
      const projectInputId = randomUUID()
      await emit(id, {
        type: 'question.answered',
        questionId: 'color',
        projectInputId,
        teammateId: ids.riley,
        memberId: ids.member,
        answer: { action: 'declined' },
      })
      assert.equal((await request('/threads/' + id + '/interrupt', 'POST', {})).status, 200)
      close()
      const from = sent.length
      await connectRunner()
      const welcome = sent.slice(from).find((m) => m.type === 'welcome')!
      assert.ok(!welcome.resume.some((s: any) => s.sessionId === id))
      const retries = () =>
        sent.slice(from).filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
      assert.equal(retries().length, 0)
      assert.equal(await waitingFor(id), finished ? 0 : 1, 'only a cut-off turn needs a reminder')
      assert.equal((await request('/threads/' + id + '/chat/resume', 'POST')).status, 200)
      await until(() => retries().length === 1, 'the answer after Resume')
      assert.equal(retries()[0]!.projectInputs[0].id, projectInputId)
      await ends(
        id,
        {},
        { type: 'turn.started', teammateId: ids.riley, accountId: ids.account, projectInputId },
      )
    })

  test('stopping a report-only turn retains one reminder to verify the interrupted work', async () => {
    const { id } = await chat()
    const worker = await start(id)
    await report(worker.threadId, 'Ready for verification.')
    await ends(id)
    await until(() => prompts(id).length === 2, 'first report')
    await reads(id)
    await request('/threads/' + id + '/interrupt', 'POST', {})
    await ends(id, { finishReason: 'interrupted' })
    assert.equal(await waitingFor(id), 1)
    await request('/threads/' + id + '/chat/resume', 'POST')
    await until(() => prompts(id).length === 3, 'interrupted report')
    assert.match(prompts(id)[2]!.text, /interrupted/)
    assert.match(prompts(id)[2]!.thread.chat.roster, /Ready for verification/)
  })

  test('Stop retains a live approval turn but not an already completed question', async () => {
    for (const running of [true, false]) {
      const { id } = await chat()
      if (!running) await ends(id, { waiting: true })
      await db.session.updateMany({ where: { id }, data: { status: 'waiting' } })
      await chats.pauseChat(scope, await row(id), 'stopped')
      assert.equal(await waitingFor(id), running ? 1 : 0)
    }
  })

  test('a member turn after a workspace release consumes the unclaimed reminder', async () => {
    const { id } = await chat()
    assert.equal((await request('/projects/chat/hold', 'PUT', { paused: true })).status, 200)
    try {
      await ends(id, { finishReason: 'interrupted' })
      assert.equal(await waitingFor(id), 1)
    } finally {
      assert.equal((await request('/projects/chat/hold', 'PUT', { paused: false })).status, 200)
    }
    const wrote = await request('/threads/' + id + '/messages', 'POST', {
      text: 'Continue the work.',
    })
    assert.equal(wrote.status, 200)
    assert.equal(await waitingFor(id), 0)
  })

  test('a message accepted before Stop cannot undo a later stop', async () => {
    const { id } = await chat()
    const requestedAt = new Date()
    const before = await row(id)
    await chats.pauseChat(scope, before, 'stopped')
    await chats.resumeChat(scope, before, { requestedAt })
    assert.equal((await row(id)).chatPause, 'stopped')
    assert.equal(await waitingFor(id), 1)
    // The delayed request can also finish after Resume but before flushInbox.
    await inWorkspaceHub(ids.workspace, async () =>
      chats.resumeChat(scope, await row(id), 'resume'),
    )
    await chats.resumeChat(scope, before, { requestedAt })
    assert.equal((await row(id)).chatPause, null)
    assert.equal(await waitingFor(id), 1)
  })

  test('manual retry of a lead blocked before admission includes its unstarted answer', async () => {
    const { id } = await chat()
    await ends(id, { waiting: true })
    const answer = { action: 'answered', answers: { color: { optionIds: ['red'] } } }
    await emit(
      id,
      {
        type: 'question.answered',
        questionId: 'q',
        teammateId: ids.riley,
        memberId: ids.member,
        answer,
      },
      {
        type: 'error',
        beforeProjectTurn: true,
        teammateId: ids.riley,
        message: 'Admission failed',
      },
    )
    const res = await request('/threads/' + id + '/retry', 'POST', {})
    assert.equal(res.status, 200, await res.clone().text())
    const retry = sent.find((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
    assert.deepEqual(retry?.unstarted, { kind: 'answer', questionId: 'q', answer })
  })

  test('a held durable command stays pending and reaches the runner after release', async () => {
    const { id } = await chat()
    await ends(id)
    const { keepCommand, resendCommands, giveUp, GIVE_UP_MS } =
      await import('../src/runner-commands.js')
    const commandId = randomUUID()
    await keepCommand({ id: ids.computer, ...scope }, {
      ...prompts(id)[0],
      text: 'Queued message',
      messageId: randomUUID(),
      commandId,
    } as never)
    const sendPending = () =>
      inWorkspaceHub(ids.workspace, () => resendCommands(Date.now(), ids.workspace))
    await prisma.workspace.update({
      where: { id: ids.workspace },
      data: { projectChatsPaused: true },
    })
    try {
      await sendPending()
      await prisma.runnerCommand.update({
        where: { id: commandId },
        data: { createdAt: new Date(Date.now() - GIVE_UP_MS - 10000) },
      })
      await giveUp()
      assert.equal(prompts(id).length, 1)
      assert.equal(
        (await prisma.runnerCommand.findUniqueOrThrow({ where: { id: commandId } })).status,
        'pending',
      )
    } finally {
      assert.equal((await request('/projects/chat/hold', 'PUT', { paused: false })).status, 200)
    }
    // A disconnected computer has not yet acknowledged the original command.
    await giveUp()
    const released = await prisma.runnerCommand.findUniqueOrThrow({ where: { id: commandId } })
    assert.equal(released.status, 'pending')
    assert.ok(
      released.releasedAt &&
        released.releasedAt.getTime() - released.createdAt.getTime() > GIVE_UP_MS,
    )
    await sendPending()
    await until(() => prompts(id).length === 2, 'pending prompt after release')
    assert.equal(prompts(id)[1]!.commandId, commandId)
  })

  test('archiving a worker keeps its task visible and lets the lead take it back and finish', async () => {
    const { id } = await chat()
    const a = await start(id)
    await report(a.threadId, 'Draft')
    assert.equal((await request('/threads/' + a.threadId + '/archive', 'POST', {})).status, 200)
    const rows = await json(await request('/threads/' + id + '/chat/work'))
    assert.equal(rows[0]?.state, 'review')
    const update = (version: number, action: string) =>
      call(id, {
        name: 'update_project_task',
        taskId: a.taskId,
        version,
        action,
        ...(action === 'finish' ? { result: 'Verified' } : {}),
      })
    const taken = await update(a.taskVersion, 'take_back')
    assert.equal(taken.task?.state, 'active')
    await emit(a.threadId, { type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
    const done = await update(taken.task.version, 'finish')
    assert.equal(done.task?.state, 'done')
  })

  test('refusing to delete a chat with a running side chat preserves worker ownership', async () => {
    const { id } = await chat()
    const a = await start(id)
    await ends(id)
    await db.session.create({
      data: {
        title: 'Side',
        side: true,
        parentId: id,
        teammateId: ids.riley,
        startedByMemberId: ids.member,
        computerId: ids.computer,
        status: 'running',
      } as never,
    })
    assert.equal((await request('/threads/' + id, 'DELETE')).status, 409)
    assert.equal((await row(a.threadId)).parentId, id)
    assert.equal(await db.projectChatTask.count({ where: { chatId: id, threadId: a.threadId } }), 1)
  })

  test('a rejected first prompt returns a task to the lead without accumulating phantom workers', async () => {
    const { id } = await chat()
    const { task } = await call(id, {
      name: 'create_project_task',
      goal: 'Check drafts',
      expected: 'Proofread',
    })
    const { localHub } = await import('../src/hub/memory-host.js')
    const hub = localHub(ids.workspace)
    const dispatch = hub.dispatch
    hub.dispatch = async (...args) =>
      args[1].type === 'thread.prompt' ? 'offline' : dispatch.apply(hub, args)
    try {
      assert.match(
        (await start(id, { taskId: task.id, taskVersion: task.version })).error,
        /offline/,
      )
      const after = (await call(id, { name: 'project_tasks', taskId: task.id })).task
      assert.equal(after.state, 'queued')
      assert.equal(after.threadId, null)
      assert.equal(
        await waitingFor(id),
        0,
        'an offline worker does not wake the lead to retry itself',
      )
      assert.ok(after.version > task.version)
      assert.match((await start(id)).error, /offline/)
      assert.equal(await db.projectChatTask.count({ where: { chatId: id } }), 1)
      assert.equal(await db.session.count({ where: { parentId: id } }), 0)
    } finally {
      hub.dispatch = dispatch
    }
  })

  test('a report read in full is not told again', async () => {
    const { id } = await chat()
    const a = await start(id)
    await report(a.threadId, 'Written.')
    await until(async () => (await waitingFor(id)) === 1, 'its report kept')
    assert.match(
      JSON.stringify(await call(id, { name: 'read_child', threadId: a.threadId })),
      /Written/,
    )
    assert.equal(await waitingFor(id), 0)
    await ends(id)
    await pause(150)
    assert.equal(prompts(id).length, 1)
  })

  test('a turn with nothing to tell leaves the chat read; one that says something does not', async () => {
    const { id } = await chat()
    const listed = async () =>
      ((await json(await request('/threads'))) as { id: string; unread: boolean }[]).find(
        (t) => t.id === id,
      )!
    await ends(id)
    await until(async () => (await listed()).unread, 'the answer unread')
    await prisma.threadRead.upsert({
      where: { memberId_sessionId: { memberId: ids.member, sessionId: id } } as never,
      create: {
        ...scope,
        memberId: ids.member,
        sessionId: id,
        seenAt: new Date(Date.now() + 5_000),
      } as never,
      update: { seenAt: new Date(Date.now() + 5_000) },
    })
    await pause(10)
    events += 10_000
    await emit(id, { type: 'turn.started', teammateId: ids.riley, accountId: ids.account })
    await ends(id, { quiet: true })
    assert.equal((await listed()).unread, false)
    events += 10_000
    await emit(id, { type: 'turn.started', teammateId: ids.riley, accountId: ids.account })
    await ends(id, {}, { type: 'message.done', id: 'm1', text: 'It is live.', said: true })
    assert.equal((await listed()).unread, true)
    // The project's page has what was said, not what a quiet turn wrote.
    events += 10_000
    await emit(id, { type: 'turn.started', teammateId: ids.riley, accountId: ids.account })
    await ends(id, { quiet: true }, { type: 'message.done', id: 'm2', text: 'Noted.' })
    const summary = await json(await request(`/projects/${(await row(id)).chatOfProjectId}/chat`))
    assert.equal(summary.said, 'It is live.')
  })

  test('Resume brings back interrupted direct work even with no child to report', async () => {
    const { id } = await chat()
    const { task } = await call(id, {
      name: 'create_project_task',
      goal: 'Check the draft',
      expected: 'Proofread',
    })
    const active = await call(id, {
      name: 'update_project_task',
      taskId: task.id,
      version: 1,
      action: 'activate',
    })
    assert.match(
      (await start(id, { taskId: task.id, taskVersion: active.task.version })).error,
      /checkpoint/,
    )
    await call(id, {
      name: 'update_project_task',
      taskId: task.id,
      version: active.task.version,
      checkpoint: 'First page checked',
      next: 'Read page two',
    })
    assert.equal(await waitingFor(id), 0)
    assert.equal((await request('/threads/' + id + '/interrupt', 'POST', {})).status, 200)
    await ends(id, { finishReason: 'interrupted' })
    assert.equal(await waitingFor(id), 1)
    assert.equal(prompts(id).length, 1)
    assert.equal((await request('/threads/' + id + '/chat/resume', 'POST')).status, 200)
    await until(() => prompts(id).length === 2, 'resume direct work')
    assert.match(prompts(id)[1]!.text, /Direct work was interrupted/)
    assert.match(prompts(id)[1]!.thread.chat.roster, /First page checked.*Read page two/)
    assert.equal(await waitingFor(id), 0)
  })

  test('stopped, it takes nothing until it is resumed or the person writes', async () => {
    const { id } = await chat()
    const a = await start(id)
    assert.equal((await request(`/threads/${id}/interrupt`, 'POST', {})).status, 200)
    await ends(id, { finishReason: 'interrupted' })
    await report(a.threadId, 'Written.')
    await until(async () => (await waitingFor(id)) === 2, 'report and interrupted turn kept')
    const tick = () => inWorkspaceHub(ids.workspace, () => wakeups.fireDueWakeups(ids.workspace))
    await tick()
    await pause(100)
    assert.equal(prompts(id).length, 1)
    assert.equal((await json(await request(`/threads/${id}`))).chatPause, 'stopped')
    // Its lead may start nothing meanwhile.
    assert.match((await start(id)).error, /stopped you/)
    assert.equal((await request(`/threads/${id}/chat/resume`, 'POST')).status, 200)
    await until(() => prompts(id).length === 2, 'the inbox')
    assert.equal((await json(await request(`/threads/${id}`))).chatPause, null)

    // Stopped again: the person's message starts it again, and the news follows their turn.
    await reads(id)
    await request(`/threads/${id}/interrupt`, 'POST', {})
    await ends(id, { finishReason: 'interrupted' })
    const wrote = await request(`/threads/${id}/messages`, 'POST', { text: 'Go on.' })
    assert.equal(wrote.status, 200, await wrote.clone().text())
    assert.equal((await row(id)).chatPause, null)
    await until(
      () => prompts(id).some((p) => p.text === 'Go on.'),
      'message that released the pause',
    )
  })

  test('the minute’s tick brings what an idle chat missed, and leaves a held or busy one', async () => {
    const { id } = await chat()
    // dueWakeups returns entire workspaces. Use a tick before the other
    // fixtures, so their reports cannot make this busy chat look due.
    const tick = new Date('2020-01-01T00:00:00Z')
    const wake = () =>
      prisma.wakeup.create({
        data: {
          ...scope,
          sessionId: id,
          teammateId: ids.riley,
          note: 'Check the deploy.',
          wakeAt: tick,
        } as never,
      })
    await wake()
    const due = () => wakeups.dueWakeups(tick).then((idsDue) => idsDue.includes(ids.workspace))
    assert.equal(await due(), false, 'busy: its turn’s end brings it')
    await prisma.session.update({ where: { id }, data: { status: 'idle' } })
    assert.equal(await due(), true)
    await inWorkspaceHub(ids.workspace, () => wakeups.fireDueWakeups(ids.workspace))
    await until(() => prompts(id).length === 2, 'the wake-up')
    assert.match(prompts(id)[1]!.text, /A wake-up you set is due: Check the deploy\./)
    await prisma.session.update({ where: { id }, data: { status: 'failed' } })
    await wake()
    assert.equal(await due(), false, 'failed: held until it is tried again')
  })

  test('two flushes at once send one prompt', async () => {
    const { id } = await chat()
    await prisma.wakeup.createMany({
      data: [1, 2, 3].map(
        (n) =>
          ({
            ...scope,
            sessionId: id,
            teammateId: ids.riley,
            note: `Note ${n}.`,
            wakeAt: new Date(Date.now() - 1_000),
          }) as never,
      ),
    })
    await prisma.session.update({ where: { id }, data: { status: 'idle' } })
    await inWorkspaceHub(ids.workspace, () =>
      Promise.all([1, 2, 3, 4].map(() => chats.flushInbox(id))),
    )
    await until(() => prompts(id).length > 1, 'the inbox')
    await pause(150)
    assert.equal(prompts(id).length, 2)
    for (const n of [1, 2, 3]) assert.match(prompts(id)[1]!.text, new RegExp(`Note ${n}\\.`))
    assert.equal(await prisma.wakeup.count({ where: { sessionId: id, status: 'fired' } }), 3)
  })

  test('its limits: at work under it, under one of its threads, and in a day', async () => {
    const { id, project } = await chat()
    const under = (parentId: string, n: number, status: string) =>
      prisma.session.createMany({
        data: Array.from(
          { length: n },
          (_, i) =>
            ({
              ...scope,
              teammateId: ids.cody,
              startedByMemberId: ids.member,
              computerId: ids.computer,
              projectId: project.id,
              title: `Part ${i}`,
              status,
              origin: 'child',
              parentId,
              rootId: id,
              ...(status === 'idle' ? { reportDeliveredAt: new Date() } : {}),
            }) as never,
        ),
      })
    await under(id, CHAT_THREADS_AT_WORK - 1, 'running')
    const last = await start(id)
    assert.ok(last.threadId, JSON.stringify(last))
    // The same brief is already in flight. Use distinct work to exercise the
    // native limits independently of the local duplicate-dispatch guard.
    assert.match((await start(id)).error, /REWORK_ACTIVE/)
    assert.match(
      (await start(id, { title: 'Check the release date' })).error,
      /already have 12 threads at work under this one/,
    )
    // Its thread has its own room, less than the chat's.
    const cody = { id: ids.cody, name: 'Cody' }
    const helper = (title: string) =>
      call(last.threadId, { name: 'start_child', title, instructions: 'Help.', wait: true }, cody)
    await under(last.threadId, CHAT_HELPERS_AT_WORK - 1, 'running')
    assert.ok((await helper('Proofread')).threadId)
    assert.match(
      (await helper('Check links')).error,
      /already have 8 threads at work under this one/,
    )
    // All settled, the day's count still holds.
    await prisma.session.updateMany({
      where: { rootId: id },
      data: { status: 'idle', reportDeliveredAt: new Date() },
    })
    await under(id, CHAT_THREADS_A_DAY - CHAT_THREADS_AT_WORK, 'idle')
    assert.match((await start(id)).error, /40 threads in the last 24 hours/)
    await prisma.session.updateMany({
      where: { rootId: id },
      data: { createdAt: new Date(Date.now() - 25 * 60 * 60_000) },
    })
    const next = await start(id, { title: 'Check the release date' })
    assert.ok(next.threadId, JSON.stringify(next))
  })

  test('news alone starts so many turns, then waits for the person', async () => {
    const { id } = await chat()
    await ends(id)
    // As many turns its news started since they wrote, the last of them read.
    const batch = (n: number) => `b${suffix}-${n}`
    await prisma.wakeup.createMany({
      data: Array.from(
        { length: CHAT_NEWS_TURNS },
        (_, i) =>
          ({
            ...scope,
            sessionId: id,
            teammateId: ids.riley,
            note: 'x',
            wakeAt: new Date(),
            status: 'fired',
            firedAt: new Date(Date.now() + 60_000 + i),
            batchId: batch(i),
          }) as never,
      ),
    })
    await emit(
      id,
      {
        type: 'message.user',
        text: 'x',
        memberId: null,
        messageId: wakeups.wakeupMessageId(batch(CHAT_NEWS_TURNS - 1)),
      },
      { type: 'turn.started', teammateId: ids.riley, accountId: ids.account },
    )
    await prisma.wakeup.create({
      data: {
        ...scope,
        sessionId: id,
        teammateId: ids.riley,
        note: 'One more.',
        wakeAt: new Date(Date.now() - 1_000),
      } as never,
    })
    await ends(id)
    await until(async () => (await row(id)).chatPause === 'limit', 'the pause')
    assert.equal(prompts(id).length, 1)
    assert.equal(await waitingFor(id), 1)
  })

  test('its threads’ questions are answered from it, at either level', async () => {
    const { id } = await chat()
    const a = await start(id)
    const cody = { id: ids.cody, name: 'Cody' }
    const deep = await call(
      a.threadId,
      { name: 'start_child', title: 'Deep', instructions: 'Dig.', wait: true },
      cody,
    )
    assert.ok(deep.threadId, JSON.stringify(deep))
    const question = {
      source: 'harness',
      questionId: 'q1',
      questions: [
        { id: 'colour', question: 'Which colour?', options: [{ id: 'red', label: 'Red' }] },
      ],
    }
    await db.ticket.create({
      data: {
        sessionId: deep.threadId,
        type: 'question',
        title: 'Which colour?',
        payload: question,
      },
    } as never)
    await db.ticket.create({
      data: { sessionId: a.threadId, type: 'approval', title: 'Send the email', payload: { x: 1 } },
    } as never)
    const asks = await json(await request(`/threads/${id}/asks`))
    assert.deepEqual(
      asks.map((x: any) => [x.type, x.title, x.thread.id, x.mayAnswer, !!x.payload]),
      [
        ['question', 'Which colour?', deep.threadId, true, true],
        // Only by its title: it is decided in its own thread.
        ['approval', 'Send the email', a.threadId, true, false],
      ],
    )
    const work = await json(await request('/threads/' + id + '/chat/work'))
    assert.equal(work.length, 2)
    assert.ok(work.every((r: any) => r.state === 'needs_you' && r.mayWrite))
    const answered = await request(`/threads/${deep.threadId}/answers`, 'POST', {
      questionId: 'q1',
      answer: { action: 'answered', answers: { colour: { optionIds: ['red'] } } },
    })
    assert.equal(answered.status, 200, await answered.clone().text())
    assert.equal((await json(await request(`/threads/${id}/asks`))).length, 1)
    // Any other thread has none to show.
    assert.deepEqual(await json(await request(`/threads/${a.threadId}/asks`)), [])
  })

  test('a thread is handed to it and taken back, and its own threads survive it', async () => {
    const { id, project } = await chat()
    await ends(id)
    const own = await json(
      await request('/threads', 'POST', {
        teammateId: ids.cody,
        computerId: ids.computer,
        projectId: project.id,
        text: 'Fix the header',
      }),
    )
    await until(() => prompts(own.id).length === 1, 'its message')
    const handed = await request(`/threads/${own.id}/chat`, 'PUT', { on: true })
    assert.equal(handed.status, 200, await handed.clone().text())
    assert.equal((await row(own.id)).parentId, id)
    await until(() => prompts(id).length === 2, 'the chat hears of it')
    assert.match(prompts(id)[1]!.text, /The person handed you their thread “Fix the header”/)
    // A second time, it is the chat's already.
    assert.equal((await request(`/threads/${own.id}/chat`, 'PUT', { on: true })).status, 409)

    assert.equal((await request(`/threads/${own.id}/chat`, 'PUT', { on: false })).status, 200)
    const back = await row(own.id)
    assert.deepEqual([back.parentId, back.rootId, back.origin], [null, null, 'member'])
    assert.equal((await request(`/threads/${own.id}/chat`, 'PUT', { on: false })).status, 409)

    // The chat deleted, the threads it started stay, each on its own.
    const a = await start(id)
    assert.equal((await request(`/threads/${id}`, 'DELETE')).status, 200)
    assert.equal(await prisma.session.count({ where: { id } }), 0)
    const kept = await row(a.threadId)
    assert.deepEqual([kept.parentId, kept.origin], [null, 'member'])
    assert.equal(await json(await request(`/projects/${project.id}/chat`)), null)
  })

  test('it stays in its project, and is never declared done', async () => {
    const { id } = await chat()
    assert.equal((await request(`/threads/${id}/project`, 'PUT', { projectId: null })).status, 409)
    const { completeThread } = await import('../src/thread-done.js')
    const out = (await completeThread(
      db,
      scope,
      (await row(id)) as never,
      { id: ids.riley },
      {
        name: 'complete_thread',
        summary: 'All done',
      },
    )) as { error?: string }
    assert.match(out.error ?? '', /never done/)
  })

  test('a disabled lead with a full inbox does not starve other threads', async () => {
    const { id } = await chat()
    await ends(id)
    const ordinary = await json(
      await request('/threads', 'POST', {
        teammateId: ids.riley,
        computerId: ids.computer,
        text: 'Keep checking',
      }),
    )
    await until(() => prompts(ordinary.id).length === 1, 'ordinary turn')
    await reads(ordinary.id)
    await ends(ordinary.id)
    const due = { ...scope, teammateId: ids.riley, note: 'Check again.' }
    await prisma.wakeup.createMany({
      data: Array.from({ length: 100 }, () => ({
        ...due,
        sessionId: id,
        wakeAt: new Date(Date.now() - 60000),
      })),
    })
    await prisma.wakeup.create({
      data: { ...due, sessionId: ordinary.id, wakeAt: new Date(Date.now() - 1000) },
    })
    await flag(false)
    try {
      await inWorkspaceHub(ids.workspace, () => wakeups.fireDueWakeups(ids.workspace))
      assert.equal(await waitingFor(id), 100)
      assert.equal(await waitingFor(ordinary.id), 0)
      assert.equal(prompts(ordinary.id).length, 2)
    } finally {
      await flag(true)
    }
  })

  test('model and effort are for a chat’s threads only', async () => {
    const alone = await json(
      await request('/threads', 'POST', {
        teammateId: ids.riley,
        computerId: ids.computer,
        text: 'Alone',
      }),
    )
    assert.match(
      (await start(alone.id, { effort: 'low' })).error,
      /only for the threads a project chat/,
    )
    const { id } = await chat()
    const quick = await start(id, { effort: 'low' })
    assert.equal((await row(quick.threadId)).effort, 'low')
  })
  test('Stop during a news limit prevents a delayed message from releasing it', async () => {
    const { id } = await chat()
    await ends(id)
    await chats.pauseChat(scope, await row(id), 'limit')
    const limited = await row(id)
    const requestedAt = new Date()
    await chats.pauseChat(scope, limited, 'stopped')
    await chats.resumeChat(scope, limited, { requestedAt })
    assert.equal((await row(id)).chatPause, 'limit')
    assert.equal((await request('/threads/' + id + '/chat/resume', 'POST', {})).status, 409)
    const res = await request('/threads/' + id + '/messages', 'POST', { text: 'Continue now.' })
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal((await row(id)).chatPause, null)
  })

  test('a message started under the first stop does not undo a second stop', async () => {
    const { id } = await chat()
    await ends(id)
    assert.equal((await request('/threads/' + id + '/interrupt', 'POST', {})).status, 200)
    const req = new Request('http://localhost/api/threads/' + id + '/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Before the second stop.' }),
    })
    const arrived = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const read = req.json.bind(req)
    req.json = async () => {
      arrived.resolve()
      await release.promise
      return read()
    }
    const delayed = app.fetch(req)
    await arrived.promise
    try {
      assert.equal((await request('/threads/' + id + '/chat/resume', 'POST', {})).status, 200)
      assert.equal((await request('/threads/' + id + '/interrupt', 'POST', {})).status, 200)
      assert.equal((await row(id)).chatPause, 'stopped')
    } finally {
      release.resolve()
    }
    const res = await delayed
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal((await row(id)).chatPause, 'stopped', 'delivery count: ' + prompts(id).length)
  })
  test('retry delivers a blocked request to the responder named in the message', async () => {
    const { id } = await chat()
    await ends(id)
    const text = 'Please review this @[Cody](teammate:' + ids.cody + ')'
    const res = await request('/threads/' + id + '/messages', 'POST', { text })
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal(prompts(id).at(-1)?.thread.teammate.id, ids.cody)
    await emit(
      id,
      { type: 'message.user', text, memberId: ids.member },
      {
        type: 'error',
        beforeProjectTurn: true,
        teammateId: ids.cody,
        message: 'Could not check whether project chats are paused. Retry when connected.',
      },
    )
    const r = await request('/threads/' + id + '/retry', 'POST', {})
    assert.equal(r.status, 200, await r.clone().text())
    const retry = sent.find((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
    assert.equal(retry?.unstarted?.text, text)
    assert.equal(
      retry?.thread.teammate.id,
      ids.cody,
      'retry target: ' + retry?.thread.teammate.name,
    )
  })
  test('a decision flagged waiting before preflight is preserved after a runner restart', async () => {
    const { id } = await chat()
    await ends(id, { waiting: true })
    const answer = { action: 'answered', answers: { color: { optionIds: ['red'] } } }
    await emit(
      id,
      {
        type: 'question.answered',
        questionId: 'q',
        teammateId: ids.riley,
        memberId: ids.member,
        answer,
        waiting: true,
      },
      {
        type: 'error',
        beforeProjectTurn: true,
        teammateId: ids.riley,
        message: 'Could not check whether project chats are paused. Retry when connected.',
      },
    )
    const res = await request('/threads/' + id + '/retry', 'POST', {})
    assert.equal(res.status, 200, await res.clone().text())
    const retry = sent.find((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
    assert.deepEqual(retry?.unstarted, { kind: 'answer', questionId: 'q', answer })
  })
  test('a retry queued for the wrong member expires before delivery on reconnect', async () => {
    const { id } = await chat()
    const { keepCommand, asOfNow } = await import('../src/runner-commands.js')
    const retry = {
      type: 'thread.retry' as const,
      commandId: randomUUID(),
      thread: prompts(id)[0]!.thread,
      memberId: 'other-' + suffix,
    }
    await keepCommand({ id: ids.computer, ...scope }, retry)
    assert.equal(await asOfNow(ids.computer, retry), null)
    const command = await db.runnerCommand.findFirstOrThrow({ where: { id: retry.commandId } })
    assert.equal(command.status, 'expired')
  })

  test('another member cannot retry a cloud project chat via bulk usage recovery', async () => {
    const { id } = await chat()
    await emit(id, {
      type: 'account.switched',
      fromAccountId: ids.account,
      toAccountId: null,
      reason: 'usage_limit',
      resetsAt: new Date(Date.now() + 3600000).toISOString(),
    })
    await until(
      async () =>
        !!(await db.ticket.count({
          where: { sessionId: id, status: 'open', type: 'usage_limit' },
        })),
      'usage ticket',
    )
    const { auth } = await import('../src/auth.js')
    const { accounts } = await import('../src/routes/accounts.js')
    const api = new Hono().route('/api/accounts', accounts)
    const get = auth.api.getSession
    const user = 'u2-' + suffix
    await prisma.user.create({ data: { id: user, email: user + '@test.local', name: 'Bob' } })
    await prisma.member.create({
      data: { id: 'm2-' + suffix, userId: user, organizationId: ids.org, role: 'member' },
    })
    await db.computer.update({
      where: { id: ids.computer },
      data: { kind: 'cloud', memberId: null },
    })
    try {
      ;(auth.api as any).getSession = sessionStub(() => ({
        user: { id: user },
        session: {
          id: 's2-' + suffix,
          activeOrganizationId: ids.org,
          activeWorkspaceId: ids.workspace,
        },
      }))
      const { runStaggeredUsageResume } = await import('../src/usage-resume.js')
      const delayed = await runStaggeredUsageResume(
        JSON.stringify({ ...scope, memberId: 'm2-' + suffix, sessionId: id, watchAccountIds: [] }),
        { retry: async () => assert.fail('stale job retried a personal lead') },
      )
      assert.equal(delayed, 'skipped')
      const single = await request('/threads/' + id + '/retry', 'POST', {})
      assert.equal(single.status, 403, await single.clone().text())
      const res = await api.request('/api/accounts/resume-paused', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'claude_code' }),
      })
      assert.equal(res.status, 200, await res.clone().text())
      assert.equal(
        sent.some(
          (m) =>
            m.type === 'thread.retry' && m.thread.sessionId === id && m.memberId === 'm2-' + suffix,
        ),
        false,
        await res.text(),
      )
    } finally {
      ;(auth.api as any).getSession = get
      await db.computer.update({
        where: { id: ids.computer },
        data: { kind: 'member_machine', memberId: ids.member },
      })
      await prisma.member.deleteMany({ where: { userId: user } })
      await prisma.user.delete({ where: { id: user } })
    }
  })
  test('a follow-up being dispatched prevents take_back even with a fresh version', async () => {
    const { id } = await chat()
    const worker = await start(id)
    await report(worker.threadId, 'Finished draft.')
    await until(async () => !!(await row(worker.threadId)).reportDeliveredAt, 'worker settled')
    const { messageThread } = await import('../src/started-threads.js')
    const busy = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const delayed = db.$extends({
      query: {
        session: {
          async findFirst({ args, query }) {
            const result = await query(args)
            if (
              args.where?.id === worker.threadId &&
              args.select?.report &&
              args.select?.reportDeliveredAt &&
              !args.where?.parentId
            ) {
              busy.resolve()
              await release.promise
            }
            return result
          },
        },
      },
    })
    const sentNow = inWorkspaceHub(ids.workspace, async () =>
      messageThread(
        delayed as never,
        scope,
        await row(id),
        { id: ids.riley, name: 'Riley' },
        { threadId: worker.threadId, text: 'Please finish the draft.' },
      ),
    )
    await Promise.race([busy.promise, sentNow.then(() => assert.fail('never reached dispatch'))])
    let take
    try {
      const current = (await call(id, { name: 'project_tasks', taskId: worker.taskId })).task
      assert.equal(current.state, 'delegated')
      take = await call(id, {
        name: 'update_project_task',
        taskId: current.id,
        version: current.version,
        action: 'take_back',
      })
    } finally {
      release.resolve()
    }
    const posted = await sentNow
    assert.ok(
      take.error || 'error' in posted,
      JSON.stringify({ state: take.task?.state, posted, sent: prompts(worker.threadId).length }),
    )
    if (!take.error) assert.equal(prompts(worker.threadId).length, 1)
  })

  async function followUp(chatId: string, threadId: string) {
    const { messageThread } = await import('../src/started-threads.js')
    const result = await inWorkspaceHub(ids.workspace, async () =>
      messageThread(
        db,
        scope,
        await row(chatId),
        { id: ids.riley, name: 'Riley' },
        { threadId, text: 'Please finish the draft.' },
      ),
    )
    assert.ok('ok' in result, JSON.stringify(result))
  }
  async function takeBack(chatId: string, taskId: string) {
    const current = (await call(chatId, { name: 'project_tasks', taskId })).task
    assert.equal(current.state, 'delegated')
    return call(chatId, {
      name: 'update_project_task',
      taskId,
      version: current.version,
      action: 'take_back',
    })
  }
  async function ackedFollowUp(threadId: string) {
    await until(() => prompts(threadId).length === 2, 'follow-up')
    const follow = prompts(threadId)[1]!
    await until(
      async () =>
        !!(await db.runnerCommand.count({ where: { id: follow.commandId, status: 'acked' } })),
      'follow-up acknowledged',
    )
    return follow
  }
  test('a read past a sequence gap cannot release a worker whose status is still idle', async () => {
    const { id } = await chat()
    const { threadId, taskId } = await start(id)
    await report(threadId, 'First draft.')
    await until(async () => !!(await row(threadId)).reportDeliveredAt, 'worker settled')
    await followUp(id, threadId)
    const follow = await ackedFollowUp(threadId)
    assert.match((await takeBack(id, taskId)).error, /busy/)
    const before = (await row(threadId)).lastSeq
    const event = {
      type: 'message.user',
      memberId: null,
      text: follow.text,
      messageId: follow.messageId,
      at: new Date().toISOString(),
    }
    send({ type: 'events', events: [{ sessionId: threadId, seq: before + 2, event }] })
    await until(
      async () =>
        !!(await db.sessionEvent.count({ where: { sessionId: threadId, seq: before + 2 } })),
      'stored read',
    )
    assert.equal((await row(threadId)).lastSeq, before)
    const result = await takeBack(id, taskId)
    send({
      type: 'events',
      events: [
        {
          sessionId: threadId,
          seq: before + 1,
          event: { type: 'raw', source: 'runner', value: 'delayed', at: new Date().toISOString() },
        },
      ],
    })
    await until(async () => (await row(threadId)).lastSeq === before + 2, 'gap closed')
    assert.equal((await row(threadId)).status, 'running')
    assert.ok(
      result.error,
      JSON.stringify({ task: result.task?.state, worker: (await row(threadId)).status }),
    )
  })
  test('denying a capped follow-up cannot end the worker’s current turn', async () => {
    const { id } = await chat()
    const { threadId, taskId } = await start(id)
    await until(() => prompts(threadId).length === 1, 'first worker prompt')
    const original = prompts(threadId)[0]!
    await emit(
      threadId,
      {
        type: 'message.user',
        text: original.text,
        memberId: null,
        messageId: original.messageId,
      },
      { type: 'turn.started', teammateId: ids.cody, accountId: ids.account },
    )
    await db.teammate.updateMany({
      where: { id: ids.cody },
      data: { caps: { computerHoursPerDay: 0 } },
    })
    try {
      await followUp(id, threadId)
    } finally {
      await db.teammate.updateMany({
        where: { id: ids.cody },
        data: { caps: {} },
      })
    }
    const cap = await db.ticket.findFirstOrThrow({
      where: { sessionId: threadId, type: 'cap', status: 'open' },
    })
    assert.equal((await row(threadId)).status, 'running')
    assert.match((await takeBack(id, taskId)).error, /busy/)
    const { tickets } = await import('../src/routes/tickets.js')
    const res = await new Hono()
      .route('/api/tickets', tickets)
      .request('/api/tickets/' + cap.id + '/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved: false }),
      })
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal((await row(threadId)).status, 'running')
    assert.match((await takeBack(id, taskId)).error, /busy/)
    await ends(threadId)
    await until(async () => !!(await row(threadId)).reportDeliveredAt, 'worker finished')
    assert.equal((await takeBack(id, taskId)).task.state, 'active')
  })
  test('refusing another admin’s answer preserves personal app access', async () => {
    const { id } = await chat()
    await ends(
      id,
      { waiting: true },
      ...['color', 'shape'].map((questionId) => ({
        type: 'question.asked',
        teammateId: ids.riley,
        questionId,
        questions: [{ id: questionId, question: questionId + '?', allowFreeForm: true }],
      })),
    )
    const answer = { action: 'declined' } as const
    const response = await request('/threads/' + id + '/answers', 'POST', {
      questionId: 'color',
      answer,
    })
    assert.equal(response.status, 200, await response.clone().text())
    const cmd = sent.findLast((m) => m.type === 'thread.answer' && m.thread.sessionId === id)!
    await emit(
      id,
      {
        type: 'question.answered',
        questionId: 'color',
        teammateId: ids.riley,
        memberId: ids.member,
        projectInputId: cmd.commandId,
        answer,
      },
      {
        type: 'error',
        beforeProjectTurn: true,
        teammateId: ids.riley,
        message: 'Admission failed',
      },
    )
    const { shownAccounts } = await import('../src/thread-spec.js')
    const visible = async () =>
      (await shownAccounts(db, await row(id))).shown({
        reach: 'mine',
        createdByMemberId: ids.member,
      })
    assert.equal(await visible(), true)
    const userId = 'admin-' + suffix
    const memberId = 'admin-member-' + suffix
    await prisma.user.create({ data: { id: userId, email: userId + '@test.local', name: 'Admin' } })
    await prisma.member.create({
      data: { id: memberId, userId, organizationId: ids.org, role: 'admin' },
    })
    try {
      const ticket = await db.ticket.findFirstOrThrow({
        where: { sessionId: id, type: 'question', status: 'open' },
      })
      const { answerQuestion } = await import('../src/decide.js')
      await assert.rejects(
        answerQuestion({ ...scope, memberId, userId, role: 'admin' }, ticket.id, {
          action: 'answered',
          answers: { shape: { optionIds: [], freeform: 'circle' } },
        }),
        { status: 403 },
      )
      assert.equal((await db.ticket.findFirstOrThrow({ where: { id: ticket.id } })).status, 'open')
      assert.equal(await visible(), true)
      const approval = await db.ticket.create({
        data: {
          sessionId: id,
          type: 'approval',
          title: 'Allow the next action',
          payload: { source: 'harness', approvalId: randomUUID(), teammateId: ids.riley },
        } as never,
      })
      const { resolveTicket } = await import('../src/decide.js')
      await assert.rejects(
        resolveTicket({ ...scope, memberId, userId, role: 'admin' }, approval.id, {
          approved: true,
        }),
        { status: 403 },
      )
      assert.equal(await visible(), true)
      assert.equal(
        (await db.ticket.findFirstOrThrow({ where: { id: approval.id } })).status,
        'open',
      )
    } finally {
      await prisma.member.delete({ where: { id: memberId } })
      await prisma.user.delete({ where: { id: userId } })
    }
  })
  test('approval of a capped follow-up keeps the worker busy until the read event', async () => {
    const { id } = await chat()
    const { threadId, taskId } = await start(id)
    await emit(threadId, { type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
    await db.teammate.updateMany({
      where: { id: ids.cody },
      data: { caps: { computerHoursPerDay: 0 } },
    })
    try {
      await followUp(id, threadId)
    } finally {
      await db.teammate.updateMany({ where: { id: ids.cody }, data: { caps: {} } })
    }
    const cap = await db.ticket.findFirstOrThrow({
      where: { sessionId: threadId, type: 'cap', status: 'open' },
    })
    await ends(threadId)
    await until(async () => !!(await row(threadId)).reportDeliveredAt, 'first turn reported')
    assert.equal((await row(threadId)).status, 'idle')
    assert.match((await takeBack(id, taskId)).error, /busy/)
    const { tickets } = await import('../src/routes/tickets.js')
    const res = await new Hono()
      .route('/api/tickets', tickets)
      .request('/api/tickets/' + cap.id + '/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      })
    assert.equal(res.status, 200, await res.clone().text())
    const follow = await ackedFollowUp(threadId)
    const result = await takeBack(id, taskId)
    assert.ok(
      result.error,
      JSON.stringify({
        task: result.task?.state,
        assigned: !!follow.projectTask,
        messageId: follow.messageId,
      }),
    )
  })
  test('a contiguous read stored just before status advances still blocks take_back', async () => {
    const { id } = await chat()
    const { threadId, taskId } = await start(id)
    await emit(threadId, { type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
    await followUp(id, threadId)
    const follow = await ackedFollowUp(threadId)
    await emit(threadId, {
      type: 'message.queued',
      text: follow.text,
      memberId: null,
      messageId: follow.messageId,
      waitingFor: 'turn',
    })
    await ends(threadId)
    await until(async () => !!(await row(threadId)).reportDeliveredAt, 'worker settled')
    assert.match((await takeBack(id, taskId)).error, /busy/)
    const { withPrismaClient } = await import('../src/db.js')
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const delayed = prisma.$extends({
      query: {
        session: {
          async update({ args, query }) {
            if (args.where.id === threadId && args.data.status === 'running') {
              reached.resolve()
              await release.promise
            }
            return query(args)
          },
        },
      },
    })
    const heard = withPrismaClient(delayed as never, () =>
      emit(threadId, {
        type: 'message.user',
        memberId: null,
        text: follow.text,
        messageId: follow.messageId,
      }),
    )
    let result
    try {
      await Promise.race([reached.promise, heard.then(() => assert.fail('never held status'))])
      result = await takeBack(id, taskId)
    } finally {
      release.resolve()
      await heard
    }
    assert.equal((await row(threadId)).status, 'running')
    assert.ok(
      result.error,
      JSON.stringify({ task: result.task?.state, worker: (await row(threadId)).status }),
    )
  })
  test('a refused attempt to resume a chat cannot change library access', async () => {
    const { id } = await chat()
    await ends(id, { waiting: true })
    await emit(
      id,
      {
        type: 'question.answered',
        questionId: 'color',
        teammateId: ids.riley,
        memberId: ids.member,
        projectInputId: randomUUID(),
        answer: { action: 'declined' },
      },
      {
        type: 'error',
        beforeProjectTurn: true,
        teammateId: ids.riley,
        message: 'Admission failed',
      },
    )
    const userId = 'admin-' + suffix
    const memberId = 'admin-member-' + suffix
    await prisma.user.create({ data: { id: userId, email: userId + '@test.local', name: 'Admin' } })
    await prisma.member.create({
      data: { id: memberId, userId, organizationId: ids.org, role: 'admin' },
    })
    const before = await db.teammate.update({
      where: { id: ids.riley },
      data: { libraryAccess: 'read' },
    })
    try {
      const ticket = await db.ticket.create({
        data: {
          sessionId: id,
          type: 'request',
          title: 'Library access',
          payload: {
            source: 'harness',
            requestId: randomUUID(),
            teammateId: ids.riley,
            asks: [
              { id: 'grant', type: 'access', kind: 'library', library: { scope: 'read_write' } },
            ],
          },
        } as never,
      })
      const { answerTicket } = await import('../src/decide.js')
      const answer = {
        action: 'answered',
        replies: { grant: { type: 'access', granted: true, libraryScope: 'library' } },
      } as const
      await assert.rejects(
        answerTicket({ ...scope, memberId, userId, role: 'admin' }, ticket.id, answer),
        { status: 403 },
      )
      assert.equal(
        (await db.teammate.findFirstOrThrow({ where: { id: ids.riley } })).libraryAccess,
        before.libraryAccess,
      )
      assert.equal((await db.ticket.findFirstOrThrow({ where: { id: ticket.id } })).status, 'open')
      const from = sent.length
      await answerTicket(
        { ...scope, memberId: ids.member, userId: ids.user, role: 'owner' },
        ticket.id,
        answer,
      )
      assert.deepEqual(
        sent
          .slice(from)
          .filter((m) => m.thread?.sessionId === id)
          .map((m) => m.type),
        ['thread.retry', 'thread.ticket'],
      )
      assert.equal(
        (await db.teammate.findFirstOrThrow({ where: { id: ids.riley } })).libraryAccess,
        'read_write',
      )
    } finally {
      await db.teammate.update({ where: { id: ids.riley }, data: { libraryAccess: 'read_write' } })
      await prisma.member.delete({ where: { id: memberId } })
      await prisma.user.delete({ where: { id: userId } })
    }
  })

  test('a denied retry of a turn that started with a decision can be retried again', async () => {
    const { id } = await chat()
    await ends(id, { waiting: true })
    const projectInputId = randomUUID()
    await emit(
      id,
      {
        type: 'question.answered',
        questionId: 'color',
        teammateId: ids.riley,
        memberId: ids.member,
        projectInputId,
        answer: { action: 'declined' },
      },
      { type: 'turn.started', teammateId: ids.riley, accountId: ids.account, projectInputId },
      { type: 'error', teammateId: ids.riley, message: 'Turn failed' },
    )
    const retry = async () => {
      const res = await request('/threads/' + id + '/retry', 'POST', {})
      assert.equal(res.status, 200, await res.clone().text())
      const command = sent.findLast((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
      assert.ok(command)
      assert.equal(command.unstarted, undefined)
      assert.equal(command.projectInputs, undefined)
    }
    await retry()
    await emit(id, {
      type: 'error',
      beforeProjectTurn: true,
      teammateId: ids.riley,
      message: 'Admission failed',
    })
    await retry()
  })

  for (const archived of [false, true])
    test(
      archived
        ? 'an archived buffered turn can be closed but cannot run'
        : 'a buffered handoff supersedes the last running responder',
      async (t) => {
        const { id } = await chat()
        const { joinThread } = await import('../src/work.js')
        await joinThread(db, id, [ids.cody])
        if (archived) {
          await ends(id, {})
          await db.session.update({ where: { id }, data: { archivedAt: new Date() } })
        }
        const state = await row(id)
        assert.equal(state.status, archived ? 'idle' : 'running')
        const at = new Date().toISOString()
        const { mkdtemp, rm } = await import('node:fs/promises')
        const { tmpdir } = await import('node:os')
        const home = await mkdtemp(tmpdir() + '/brigade-handoff-')
        t.after(() => rm(home, { recursive: true, force: true }))
        const { Outbox } = await import('../../runner/src/outbox.js')
        const outbox = new Outbox(home)
        outbox.arrive(id, at, state.lastSeq)
        if (!archived) outbox.push(id, { at, type: 'turn.completed', finishReason: 'stop' })
        outbox.push(id, { at, type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
        const before = sent.length
        close()
        await connectRunner(PROTOCOL_VERSION, outbox.replayThrough())
        const welcome = sent.slice(before).find((m) => m.type === 'welcome')!
        assert.deepEqual(
          welcome.runningThreads.filter((s: string) => s === id),
          [id],
        )
        assert.deepEqual(
          welcome.resume.filter((s: any) => s.sessionId === id).map((s: any) => s.teammate.id),
          archived ? [] : [ids.cody],
        )
        outbox.push(id, {
          at,
          type: 'turn.completed',
          finishReason: archived ? 'interrupted' : 'stop',
        })
        send({ type: 'events', events: outbox.unacknowledged() })
        await until(
          async () => (await row(id)).lastSeq === outbox.unacknowledged().at(-1)!.seq,
          'buffered turn applied',
        )
      },
    )

  for (const paused of [false, true])
    test(
      'a restarted chat drains unread messages after retrying a ' +
        (paused ? 'usage pause' : 'failed turn'),
      async () => {
        const { id } = await chat()
        const queue = ['first', 'second'].map((messageId) => ({
          type: 'message.queued',
          waitingFor: 'turn',
          messageId,
          text: messageId,
          memberId: ids.member,
        }))
        await emit(
          id,
          ...queue,
          paused
            ? {
                type: 'account.switched',
                fromAccountId: ids.account,
                toAccountId: null,
                reason: 'usage_limit',
                resetsAt: new Date(Date.now() + 3600000).toISOString(),
              }
            : { type: 'error', teammateId: ids.riley, message: 'Turn failed' },
        )
        assert.equal((await row(id)).status, paused ? 'paused' : 'failed')
        const from = sent.length
        const retries = () =>
          sent.slice(from).filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
        close()
        await connectRunner()
        const welcome = sent.slice(from).find((m) => m.type === 'welcome')!
        assert.ok(!welcome.requeue.some((m: any) => m.thread.sessionId === id))
        assert.deepEqual(retries(), [])
        if (paused)
          await db.account.update({ where: { id: ids.account }, data: { exhaustedUntil: null } })
        const res = await request('/threads/' + id + '/retry', 'POST', {})
        assert.equal(res.status, 200, await res.clone().text())
        assert.equal(retries().length, 1)
        assert.equal(retries()[0]!.projectInputs, undefined)
        await emit(id, { type: 'turn.started', teammateId: ids.riley, accountId: ids.account })
        assert.equal(retries().length, 1)
        await ends(id, { waiting: paused })
        const { lastSeq } = await row(id)
        await until(
          () =>
            sent
              .slice(from)
              .some((m) => m.type === 'ack' && m.sessionId === id && m.seq === lastSeq),
          'completion acknowledged',
        )
        assert.equal(retries().length, 2)
        assert.deepEqual(
          retries()[1]!.projectInputs.map((p: any) => p.input.messageId),
          ['first', 'second'],
        )
        await ends(id, {}, ...queue.map((m) => ({ ...m, type: 'message.user' })))
      },
    )

  for (const change of [
    'none',
    'switch',
    'pause',
    'switch after error',
    'switch after acknowledged error',
  ])
    test('an offline start before a queued message, account change: ' + change, async (t) => {
      const active = change !== 'pause'
      const { id } = await chat()
      await ends(id, {})
      const { mkdtemp, rm } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const home = await mkdtemp(tmpdir() + '/brigade-replay-')
      t.after(() => rm(home, { recursive: true, force: true }))
      const { Outbox } = await import('../../runner/src/outbox.js')
      const outbox = new Outbox(home)
      const at = new Date().toISOString()
      const { lastSeq } = await row(id)
      outbox.arrive(id, at, lastSeq)
      outbox.push(id, {
        type: 'turn.started',
        at,
        teammateId: ids.riley,
        accountId: change === 'none' ? ids.account : 'previous',
      })
      if (change.endsWith('error')) {
        const error = outbox.push(id, {
          type: 'error',
          at,
          teammateId: ids.riley,
          message: 'Request failed',
        })
        if (change === 'switch after acknowledged error') {
          send({ type: 'events', events: outbox.unacknowledged() })
          await until(
            () => sent.some((m) => m.type === 'ack' && m.sessionId === id && m.seq === error.seq),
            'error acknowledged',
          )
          outbox.ack(id, error.seq)
          assert.equal((await row(id)).status, 'failed')
        }
      }
      if (change !== 'none')
        outbox.push(id, {
          type: 'account.switched',
          ...(change.endsWith('error') ? { teammateId: ids.riley } : {}),
          at,
          fromAccountId: 'previous',
          toAccountId: active ? ids.account : null,
          reason: 'usage_limit',
          resetsAt: null,
        })
      const last = outbox.push(id, {
        type: 'message.queued',
        at,
        memberId: ids.member,
        messageId: 'pending',
        text: 'afterwards',
        waitingFor: 'turn',
      })
      const restored = new Outbox(home)
      const before = sent.length
      close()
      await connectRunner(PROTOCOL_VERSION, restored.replayThrough())
      const welcome = sent.slice(before).find((m) => m.type === 'welcome')!
      assert.equal(welcome.runningThreads.includes(id), active)
      assert.equal(
        welcome.resume.some((s: any) => s.sessionId === id && s.teammate.id === ids.riley),
        active,
      )
      send({ type: 'events', events: restored.unacknowledged() })
      await until(
        () =>
          sent
            .slice(before)
            .some((m) => m.type === 'ack' && m.sessionId === id && m.seq === last.seq),
        'start and queue replayed',
      )
      assert.equal((await row(id)).status, active ? 'running' : 'paused')
      const retries = () =>
        sent.slice(before).filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
      assert.deepEqual(retries(), [])
      // If the server had already received the start, the runner also
      // uses this event to decide whether to resume the lost turn.
      const { turnEnded } = await import('../../runner/src/outbox.js')
      assert.equal(turnEnded(restored.lastUnacknowledged(id)!), !active)
      if (!active) return
      const completion = restored.push(id, { at, type: 'turn.completed', finishReason: 'stop' })
      assert.deepEqual(restored.replayThrough(), [{ sessionId: id, seq: completion.seq }])
      send({ type: 'events', events: [completion] })
      await until(() => retries().length > 0, 'remaining message')
      assert.deepEqual(
        retries()[0]!.projectInputs.map((p: any) => p.input.messageId),
        ['pending'],
      )
      await ends(
        id,
        {},
        { type: 'message.user', memberId: ids.member, messageId: 'pending', text: 'afterwards' },
      )
    })

  for (const split of [false, true])
    test(
      'an idle chat recovers the last queued prompt after replay in ' +
        (split ? 'two batches' : 'one batch'),
      async () => {
        const { id } = await chat()
        await ends(id, {})
        const state = await row(id)
        assert.equal(state.status, 'idle')
        const turn = (messageId: string) => [
          { type: 'turn.started', teammateId: ids.riley, accountId: ids.account },
          {
            type: 'message.queued',
            memberId: ids.member,
            messageId,
            text: messageId,
            waitingFor: 'turn',
          },
          { type: 'turn.completed', finishReason: 'stop' },
        ]
        const batches = split
          ? [
              turn('old'),
              [
                { type: 'message.user', memberId: ids.member, messageId: 'old', text: 'old' },
                ...turn('next'),
              ],
            ]
          : [turn('next')]
        const before = sent.length
        const restored = () =>
          sent.slice(before).filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
        close()
        let seq = state.lastSeq
        await connectRunner(PROTOCOL_VERSION, [{ sessionId: id, seq: seq + batches.flat().length }])
        for (const batch of batches) {
          assert.deepEqual(restored(), [])
          seq += batch.length
          await emit(id, ...batch)
          await until(
            () =>
              sent
                .slice(before)
                .some((m) => m.type === 'ack' && m.sessionId === id && m.seq === seq),
            'replay acknowledged',
          )
        }
        assert.equal(restored().length, 1)
        assert.deepEqual(
          restored()[0]!.projectInputs.map((p: any) => p.input.messageId),
          ['next'],
        )
        await ends(
          id,
          {},
          { type: 'message.user', memberId: ids.member, messageId: 'next', text: 'next' },
        )
      },
    )

  test('an unread message keeps its first place and latest text until read or cancelled', async (t) => {
    const { id } = await chat()
    const queued = (messageId: string, text: string) => ({
      type: 'message.queued',
      memberId: ids.member,
      messageId,
      text,
      waitingFor: 'turn',
    })
    await ends(
      id,
      {},
      queued('first', 'Draft'),
      queued('removed', 'Never'),
      {
        type: 'question.answered',
        projectInputId: randomUUID(),
        teammateId: ids.riley,
        questionId: 'color',
        memberId: ids.member,
        answer: { action: 'declined' },
      },
      queued('last', 'Continue'),
    )
    const hold = async (paused: boolean) =>
      assert.equal((await request('/projects/chat/hold', 'PUT', { paused })).status, 200)
    await hold(true)
    const before = sent.length
    close()
    const movedSeq = (await row(id)).lastSeq
    await db.session.update({
      where: { id },
      data: { movedAt: new Date(), movedFrom: 'Old computer', movedSeq },
    })
    await connectRunner()
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const home = await mkdtemp(tmpdir() + '/brigade-replaced-')
    t.after(() => rm(home, { recursive: true, force: true }))
    const { Threads } = await import('../../runner/src/threads.js')
    const { arrivalOf, Outbox } = await import('../../runner/src/outbox.js')
    const { ApiToRunner } = await import('@brigade/contracts')
    const outbox = new Outbox(home)
    const fresh = new Threads({
      emit: (sessionId: string, event: any) => outbox.push(sessionId, event),
    } as never)
    const change = async (messageId: string, text?: string) => {
      const from = sent.length
      const response = await request(
        '/threads/' + id + '/messages/' + messageId,
        'POST',
        text ? { action: 'edit', text } : { action: 'cancel' },
      )
      assert.equal(response.status, 200, await response.clone().text())
      const command = ApiToRunner.parse(
        sent.slice(from).find((m) => m.type === 'thread.queued' && m.sessionId === id),
      )
      assert.equal(command.type, 'thread.queued')
      const arrival = arrivalOf(command)
      assert.equal(arrival?.moved?.seq, movedSeq)
      if (arrival?.moved && outbox.arrive(id, arrival.moved.at, arrival.moved.seq))
        outbox.push(id, {
          type: 'raw',
          at: new Date().toISOString(),
          source: 'runner',
          value: 'Moved.',
        })
      fresh.handle(command, (sessionId) => outbox.unacknowledgedFor(sessionId))
      const events = outbox.unacknowledged()
      const last = events.at(-1)!
      assert.equal(last.event.type, text ? 'message.queued' : 'message.cancelled')
      assert.equal(events[0]!.seq, (await row(id)).lastSeq + 1)
      send({ type: 'events', events })
      await until(
        () =>
          sent
            .slice(from)
            .some((m) => m.type === 'ack' && m.sessionId === id && m.seq === last.seq),
        'replacement events accepted',
      )
      outbox.ack(id, last.seq)
    }
    await change('first', 'Edited')
    await change('removed')
    assert.ok(
      !sent.slice(before).some((m) => m.type === 'thread.retry' && m.thread.sessionId === id),
    )
    await hold(false)
    const retry = sent
      .slice(before)
      .find((m) => m.type === 'thread.retry' && m.thread.sessionId === id)!
    const inputs = (m: any) => m.projectInputs.map((p: any) => p.input.text ?? p.input.questionId)
    assert.deepEqual(inputs(retry), ['Edited', 'color', 'Continue'])
    // The runner's acknowledgement can be lost. Re-sending that same
    // command must account for intervening edits, reads and cancellation.
    const { asOfNow } = await import('../src/runner-commands.js')
    await change('last', 'Do this instead')
    await change('first')
    // An in-flight copy can reach the runner after the cancellation is acknowledged.
    const cancelled = ApiToRunner.parse({ ...retry, projectInputs: [retry.projectInputs[0]] })
    assert.equal(cancelled.type, 'thread.retry')
    fresh.handle(cancelled)
    assert.deepEqual(outbox.unacknowledged(), [])
    assert.deepEqual(inputs(await asOfNow(ids.computer, retry as never)), [
      'color',
      'Do this instead',
    ])
    await emit(id, {
      type: 'message.user',
      memberId: ids.member,
      messageId: 'last',
      text: 'Do this instead',
    })
    assert.deepEqual(inputs(await asOfNow(ids.computer, retry as never)), ['color'])
    await ends(
      id,
      {},
      {
        type: 'turn.started',
        teammateId: ids.riley,
        accountId: ids.account,
        projectInputId: retry.projectInputs[1].id,
      },
    )
  })

  // The API and the runner can stop at different points in [turn end, answer].
  // Exercise every possible prefix stored by the API and acknowledged on disk.
  const restarts = new Map<
    string,
    { end: 'completed' | 'paused' | 'failed'; stored: number; acked: number }
  >()
  for (const end of ['completed', 'paused', 'failed'] as const)
    for (let stored = 0; stored <= 2; stored++)
      for (let acked = 0; acked <= stored; acked++)
        restarts.set('buffered-' + end + '-' + stored + '-' + acked, { end, stored, acked })

  for (const [mode, title] of Object.entries({
    ...Object.fromEntries(
      [...restarts].map(([key, { end, stored, acked }]) => [
        key,
        `A buffered answer after a ${end} turn (stored ${stored}, acknowledged ${acked})`,
      ]),
    ),
    cutQuestion: 'Reconnect resumes a cut-off turn before its acknowledged question answer',
    cutTicket: 'Reconnect resumes a cut-off turn before its acknowledged ticket answer',
    buffered: 'Reconnect restores a buffered answer before its first turn starts',
    later: 'A new answer after a restart delivers the earlier blocked answer first',
    pair: 'Retry delivers two blocked messages exactly once in their own turns',
    grouped: 'Retry keeps joined messages together on a runner without the log',
    local: 'Retry reads the whole group once from the original runner log',
    same: 'Retry keeps both accepted answers when paused during the first preflight',
    restart: 'Retry keeps both accepted answers across restarts and a second pause',
    deferred: 'Retry restores an answer released by approval but paused before delivery',
    leading: 'Retry delivers a blocked message before the answer that followed it',
    mixed: 'Retry also delivers a message blocked behind a decision',
    write: 'A new member message resumes blocked decisions before the new prompt',
    interleaved: 'Retry keeps a queued message ahead of a later answer',
    manual: 'Retry can recover an idle chat interrupted between answers',
    continue: 'A new prompt follows the remaining answer in an idle chat',
    waiting: 'Reconnect restores an interrupted retry when the first turn asks another question',
    split: 'Reconnect waits for the last completion when multiple turns arrive in separate batches',
    late: 'Reconnect restores an interrupted retry when the first completion arrives after welcome',
    ahead: 'Reconnect delivers the second decision before the prompt that resumed the batch',
    whole: 'Reconnect recovers after the complete first turn arrives from the outbox',
    wholeAhead: 'Reconnect restores a queued prompt and the next answer from a fully delayed turn',
    waitingHold:
      'Reconnect keeps a waiting chat intact during a hold, then delivers the remaining answer',
    aheadHold: 'Reconnect keeps a queued prompt behind the remaining answer through a hold',
    shutdown: 'Reconnect delivers the second answer after shutdown between retry turns',
    held: 'Reconnect waits for workspace release before restoring an interrupted retry',
  }))
    test(title, async () => {
      const cutOff = mode === 'cutQuestion' || mode === 'cutTicket'
      const restartAt = restarts.get(mode)
      const buffered = mode === 'buffered' || !!restartAt
      const restart = mode === 'restart'
      const interleaved = mode === 'interleaved'
      const split = mode === 'split'
      const whole = mode === 'whole' || mode === 'wholeAhead'
      const ahead = mode === 'ahead' || mode === 'aheadHold' || mode === 'wholeAhead'
      const hold = mode === 'held' || mode === 'waitingHold' || mode === 'aheadHold'
      const asksAgain = mode === 'waiting' || mode === 'waitingHold'
      const shutdown =
        ahead ||
        hold ||
        asksAgain ||
        split ||
        ['shutdown', 'whole', 'manual', 'continue', 'late'].includes(mode)
      const delayed: Event[] = []
      let stopping: Promise<void> | undefined
      const deferred = mode === 'deferred'
      const later = mode === 'later'
      const pair = mode === 'pair'
      const leading = mode === 'leading' || pair
      const local = mode === 'local'
      const grouped = mode === 'grouped' || local
      const mixed = mode === 'mixed' || grouped
      const write = mode === 'write' || ahead
      const { id } = await chat()
      const { mkdir, mkdtemp, rm } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const home = await mkdtemp(tmpdir() + '/brigade-answers-')
      await mkdir(home + '/state')
      const previous = process.env.BRIGADE_HOME
      process.env.BRIGADE_HOME = home
      const { Threads } = await import('../../runner/src/threads.js')
      const { handleScheduleCall } = await import('../src/schedules.js')
      const started = Promise.withResolvers<void>(),
        gate = Promise.withResolvers<void>()
      const output: Event[] = [],
        received: string[] = [],
        seats: any[] = []
      const runners: any[] = []
      let denySecond = restart || deferred
      const held: any[] = []
      const freshText = 'Continue with the answers above.'
      const more = 'Then summarize the decision.'
      const texts: string[] = []
      const makeRunner = () => {
        const runner: any = new Threads({
          concurrency: 4,
          callSchedule: async (sessionId: string, teammateId: string, call: any) => {
            started.resolve()
            await gate.promise
            if (shutdown && !stopping && received.length === (split ? 2 : 1)) {
              stopping = runner.stop()
              return { allowed: true }
            }
            if (denySecond && received.length === 1) return { allowed: false }
            let result
            await handleScheduleCall(
              { computerId: ids.computer, ...scope },
              {
                type: 'schedule.call',
                callId: randomUUID(),
                sessionId,
                teammateId,
                operation: call.operation,
              },
              (m) => {
                if (m.type === 'connector.result' && m.ok) result = m.output
              },
            )
            return result
          },
          emit: (_: string, e: Event) => output.push(e),
          folders: {
            arrive: async () => {},
            ready: async () => {},
            takeNote: async () => '',
            touch: () => {},
          },
          previews: { threadBusy: async () => {} },
          attachments: { deliver: async () => [] },
          context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
        } as never)
        if (!pair && !local && !ahead) {
          runner.note = async () => 1
          runner.catchUp = async () => (write ? freshText : '')
        }
        runner.memoryNews = () => ''
        runner.harness = (_: unknown, spec: any) => {
          const seat = {
            harness: {
              cutOff: async () => cutOff && !received.length,
              holdsAnswer: () => deferred && !received.length,
              keepsAnswer: async (answer: any) => {
                if (!deferred || received.length) return false
                held.push(structuredClone(answer))
                return true
              },
              answersToGive: async () => held.splice(0),
              awaitsApproval: async () => true,
              decidesNothing: () => false,
              stopDrain: async () => {},
              active: false,
              holdsMessages: async () => false,
              awaitingPerson: async () => false,
              run: async (input: any) => {
                if (input.kind === 'prompt') texts.push(input.text)
                received.push(spec.teammate.id + '/' + (input.questionId ?? input.kind))
                const waiting = asksAgain && received.length === 1
                if (waiting)
                  output.push({
                    type: 'question.asked',
                    teammateId: ids.riley,
                    questionId: 'size',
                    questions: [{ id: 'size', question: 'Which size?', allowFreeForm: true }],
                  })
                const events = mode === 'late' && received.length === 1 ? delayed : output
                events.push({ type: 'turn.completed', finishReason: 'stop', waiting })
                return { status: waiting ? 'waiting' : 'idle' }
              },
            },
            folder: { key: id, workDir: home },
            turn: [],
            told: new Set(),
            waiting: false,
          }
          seats.push(seat)
          return seat
        }
        runners.push(runner)
        return runner
      }
      const runner = makeRunner()
      const qs = deferred || mixed || leading || buffered ? ['color'] : ['color', 'shape']
      if (split) qs.push('size')
      const responders = [ids.riley, restart ? ids.cody : ids.riley, ids.riley]
      const { joinThread } = await import('../src/work.js')
      if (restart) await joinThread(db, id, [ids.cody])
      try {
        if (cutOff) {
          // A person can answer before the turn that asked has finished.
          // All events are acknowledged, so the fresh outbox has no start.
          const ticket = mode === 'cutTicket'
          const projectInputId = randomUUID()
          await emit(
            id,
            ticket
              ? {
                  type: 'ticket.opened',
                  teammateId: ids.riley,
                  requestId: 'review',
                  title: 'Review',
                  asks: [{ id: 'check', type: 'action', title: 'Review the page' }],
                }
              : {
                  type: 'question.asked',
                  teammateId: ids.riley,
                  questionId: 'color',
                  questions: [{ id: 'color', question: 'Which color?', allowFreeForm: true }],
                },
            {
              ...(ticket
                ? { type: 'ticket.answered', requestId: 'review' }
                : { type: 'question.answered', questionId: 'color' }),
              projectInputId,
              teammateId: ids.riley,
              memberId: ids.member,
              answer: { action: 'declined' },
            },
          )
          close()
          const from = sent.length
          await connectRunner()
          const welcome = sent.slice(from).find((m) => m.type === 'welcome')!
          assert.ok(!welcome.runningThreads.includes(id))
          runner.resumeLost(
            welcome.resume.filter((s: any) => s.sessionId === id),
            welcome.runningThreads,
            () => undefined,
          )
          const retry = sent
            .slice(from)
            .find((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
          assert.deepEqual(
            retry?.projectInputs.map((p: any) => p.id),
            [projectInputId],
          )
          runner.handle(retry)
          gate.resolve()
          await runner.threads.get(id).queue
          assert.deepEqual(received, [
            ids.riley + '/resume',
            ids.riley + (ticket ? '/ticket' : '/color'),
          ])
          await emit(id, ...output)
          const { pendingProjectInputs } = await import('../src/recovery.js')
          assert.deepEqual(await pendingProjectInputs(db, await row(id)), [])
          return
        }
        await ends(
          id,
          { waiting: true },
          ...qs.map((questionId, index) => ({
            type: 'question.asked',
            teammateId: responders[index],
            questionId,
            questions: [{ id: questionId, question: questionId + '?', allowFreeForm: true }],
          })),
        )
        if (restartAt)
          await emit(id, { type: 'turn.started', teammateId: ids.riley, accountId: ids.account })
        const sendMessage = (text = freshText) =>
          runner.handle({
            ...prompts(id)[0],
            text,
            commandId: randomUUID(),
            messageId: randomUUID(),
          })
        if (leading) {
          sendMessage()
          await started.promise
        }
        const giveAnswer = async (target: any, questionId: string) => {
          const from = sent.length
          const res = await request('/threads/' + id + '/answers', 'POST', {
            questionId,
            answer: {
              action: 'answered',
              answers: {
                [questionId]: {
                  optionIds: [],
                  freeform: questionId === 'color' ? 'red' : 'circle',
                },
              },
            },
          })
          assert.equal(res.status, 200, await res.clone().text())
          for (const m of sent.slice(from)) {
            if (
              (m.type === 'thread.retry' || m.type === 'thread.answer') &&
              m.thread.sessionId === id
            )
              target.handle(m)
          }
          await started.promise
        }
        const initial = later ? qs.slice(0, 1) : qs
        for (const questionId of initial) {
          await giveAnswer(runner, questionId)
          if (interleaved && questionId === 'color') sendMessage()
        }
        assert.equal(
          await db.ticket.count({
            where: { sessionId: id, type: 'question', status: 'resolved' },
          }),
          initial.length,
        )
        if (buffered) {
          const stopped = runner.stop()
          gate.resolve()
          await stopped
          assert.deepEqual(received, [])
          assert.deepEqual(
            output.map((e) => e.type),
            ['question.answered'],
          )
          const { Outbox } = await import('../../runner/src/outbox.js')
          const outbox = new Outbox(home)
          outbox.arrive(id, new Date().toISOString(), (await row(id)).lastSeq)
          const at = new Date().toISOString()
          if (restartAt?.end === 'paused')
            outbox.push(id, {
              type: 'account.switched',
              at,
              fromAccountId: ids.account,
              toAccountId: null,
              reason: 'usage_limit',
              resetsAt: null,
            })
          else if (restartAt?.end === 'completed')
            outbox.push(id, { type: 'turn.completed', at, finishReason: 'stop', waiting: true })
          else if (restartAt?.end === 'failed')
            outbox.push(id, { type: 'error', at, teammateId: ids.riley, message: 'Turn failed' })
          outbox.push(id, output.shift() as never)
          const transmit = async (batch: ReturnType<typeof outbox.unacknowledged>) => {
            if (!batch.length) return
            const before = sent.length
            send({ type: 'events', events: batch })
            await until(
              () =>
                sent
                  .slice(before)
                  .some(
                    (m) => m.type === 'ack' && m.sessionId === id && m.seq === batch.at(-1)!.seq,
                  ),
              'events stored',
            )
          }
          if (restartAt) {
            const events = outbox.unacknowledged()
            await transmit(events.slice(0, restartAt.stored))
            if (restartAt.acked) outbox.ack(id, events[restartAt.acked - 1]!.seq)
          }
          const fresh = makeRunner()
          const from = sent.length
          close()
          const restored = new Outbox(home)
          await connectRunner(PROTOCOL_VERSION, restored.replayThrough())
          const welcome = sent.slice(from).find((m) => m.type === 'welcome')!
          fresh.resumeLost(
            welcome.resume.filter((s: any) => s.sessionId === id),
            welcome.runningThreads,
            () => restored.lastUnacknowledged(id),
          )
          await fresh.threads.get(id)?.queue
          assert.deepEqual(received, [])
          assert.deepEqual(output, [])
          await transmit(restored.unacknowledged())
          let after = from
          if (restartAt?.end === 'paused') {
            assert.equal(
              await db.ticket.count({
                where: { sessionId: id, type: 'usage_limit', status: 'open' },
              }),
              1,
            )
            assert.equal((await row(id)).status, 'paused')
            assert.ok(
              !sent.slice(from).some((m) => m.type === 'thread.retry' && m.thread.sessionId === id),
            )
            await db.account.update({ where: { id: ids.account }, data: { exhaustedUntil: null } })
            const res = await request('/threads/' + id + '/retry', 'POST', {})
            assert.equal(res.status, 200, await res.clone().text())
            after = sent.length
            await ends(
              id,
              {},
              { type: 'turn.started', teammateId: ids.riley, accountId: ids.account },
            )
            await until(
              () =>
                sent
                  .slice(after)
                  .some((m) => m.type === 'thread.retry' && m.thread.sessionId === id),
              'answer after usage returns',
            )
          }
          const retries = sent
            .slice(after)
            .filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
          assert.equal(retries.length, 1)
          fresh.handle(retries[0])
          fresh.handle(retries[0])
          await fresh.threads.get(id).queue
          assert.deepEqual(received, [ids.riley + '/color'])
          await emit(id, ...output)
          const { pendingProjectInputs } = await import('../src/recovery.js')
          assert.deepEqual(await pendingProjectInputs(db, await row(id)), [])
          return
        }
        if (pair) sendMessage(more)
        if (mixed) sendMessage()
        if (grouped) sendMessage(more)
        if (deferred) {
          gate.resolve()
          await runner.threads.get(id).queue
          assert.equal(held.length, 1)
          runner.handle({
            type: 'thread.approval',
            commandId: randomUUID(),
            thread: prompts(id)[0]!.thread,
            memberId: ids.member,
            approvalId: 'allow',
            approved: true,
          })
          await runner.threads.get(id).queue
          await runner.threads.get(id).queue
          assert.deepEqual(received, [ids.riley + '/approval'])
          denySecond = false
          await emit(id, ...output.splice(0))
        } else {
          await emit(id, ...output.splice(0))
          assert.equal((await request('/projects/chat/hold', 'PUT', { paused: true })).status, 200)
          runner.handle(sent.find((m) => m.type === 'thread.interrupt' && m.sessionId === id))
          gate.resolve()
          await runner.threads.get(id).queue
          await emit(id, ...output.splice(0))
          assert.equal((await row(id)).status, 'failed')
          assert.equal((await request('/projects/chat/hold', 'PUT', { paused: false })).status, 200)
        }
        assert.equal((await row(id)).status, 'failed')
        if (later) {
          const second = makeRunner()
          await giveAnswer(second, 'shape')
          await second.threads.get(id).queue
          assert.deepEqual(received, [ids.riley + '/color', ids.riley + '/shape'])
          return
        }
        const retry = async (target: any) => {
          const before = sent.length
          const res = write
            ? await request('/threads/' + id + '/messages', 'POST', { text: freshText })
            : await request('/threads/' + id + '/retry', 'POST', {})
          assert.equal(res.status, 200, await res.clone().text())
          const commands = sent
            .slice(before)
            .filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
          assert.equal(commands.length, 1)
          const { ApiToRunner } = await import('@brigade/contracts')
          const command = ApiToRunner.parse(commands[0])
          target.handle(command)
          target.handle(command) // an overlapping retry must not run the same decision twice
          if (write) {
            const prompt = prompts(id).at(-1)!
            assert.ok(sent.indexOf(prompt) > sent.indexOf(commands[0]!))
            target.handle(prompt)
          }
          await target.threads.get(id).queue
          assert.equal(
            output.some((e) => e.type === 'question.answered'),
            false,
          )
          if (whole) delayed.push(...output.splice(0))
          if (split)
            delayed.push(...output.splice(output.findIndex((e) => e.type === 'turn.completed')))
          if (output.length) await emit(id, ...output.splice(0))
          if (mode === 'continue' || mode === 'manual') {
            // This runner has the whole batch. A completion on the same
            // connection must not dispatch the next answer a second time.
            const { lastSeq } = await row(id)
            await until(
              () =>
                sent
                  .slice(before)
                  .some((m) => m.type === 'ack' && m.sessionId === id && m.seq === lastSeq),
              'first turn acknowledged',
            )
            assert.equal(
              sent
                .slice(before)
                .filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id).length,
              1,
            )
          }
          return command
        }
        const firstRetry = await retry(
          restart || write || deferred || mode === 'grouped' ? makeRunner() : runner,
        )
        if (restart) {
          assert.deepEqual(received, [ids.riley + '/color'])
          assert.equal((await row(id)).status, 'failed')
          denySecond = false
          await retry(makeRunner())
        }
        if (shutdown) {
          assert.ok(stopping)
          await stopping
          assert.deepEqual(
            received,
            split ? [ids.riley + '/color', ids.riley + '/shape'] : [ids.riley + '/color'],
          )
          assert.equal(
            (await row(id)).status,
            whole
              ? 'failed'
              : asksAgain
                ? 'waiting'
                : mode === 'late' || split
                  ? 'running'
                  : 'idle',
          )
          await until(
            async () =>
              !(await prisma.runnerCommand.count({ where: { sessionId: id, status: 'pending' } })),
            'acknowledged',
          )
          const fresh = makeRunner()
          if (hold)
            assert.equal(
              (await request('/projects/chat/hold', 'PUT', { paused: true })).status,
              200,
            )
          const before = sent.length
          const restored = () =>
            sent.slice(before).filter((m) => m.type === 'thread.retry' && m.thread.sessionId === id)
          if (mode === 'manual' || mode === 'continue') {
            const response =
              mode === 'manual'
                ? await request('/threads/' + id + '/retry', 'POST', {})
                : await request('/threads/' + id + '/messages', 'POST', { text: freshText })
            assert.equal(response.status, 200, await response.clone().text())
          } else {
            close()
            await connectRunner(PROJECT_CHAT_PROTOCOL - 1)
            assert.deepEqual(restored(), [])
            close()
            await connectRunner(
              PROTOCOL_VERSION,
              delayed.length
                ? [{ sessionId: id, seq: (await row(id)).lastSeq + delayed.length }]
                : [],
            )
            if (split) {
              await emit(
                id,
                ...delayed.splice(0, delayed.findIndex((e) => e.type === 'turn.started') + 1),
              )
              assert.equal((await row(id)).status, 'running')
              assert.deepEqual(restored(), [])
            }
            if (delayed.length) {
              await emit(id, ...delayed)
              await until(() => restored().length > 0, 'remaining answer after late completion')
            }
            // Restore in the same order as the runner's welcome handler.
            const welcome = sent.slice(before).findLast((m) => m.type === 'welcome')!
            fresh.resumeLost(
              (welcome.resume ?? []).filter((s: any) => s.sessionId === id),
              welcome.runningThreads,
              () => delayed.at(-1),
            )
            fresh.requeueLost(
              (welcome.requeue ?? []).filter((m: any) => m.thread.sessionId === id),
              () => delayed,
            )
            fresh.resumeRetries(
              (welcome.retries ?? []).filter((m: any) => m.thread.sessionId === id),
              () => delayed,
            )
            if (hold) {
              if (fresh.threads.get(id)) await fresh.threads.get(id).queue
              if (output.length) await emit(id, ...output.splice(0))
              assert.equal((await row(id)).status, asksAgain ? 'waiting' : 'idle')
              assert.deepEqual(restored(), [])
              assert.equal(
                (await request('/projects/chat/hold', 'PUT', { paused: false })).status,
                200,
              )
            }
          }
          assert.equal(restored().length, 1)
          assert.deepEqual(
            restored()[0]!.projectInputs.map((p: any) => p.input.questionId ?? p.input.kind),
            ahead ? [qs.at(-1), 'queued'] : [qs.at(-1)],
          )
          const { ApiToRunner } = await import('@brigade/contracts')
          const replay = ApiToRunner.parse(restored()[0])
          fresh.handle(replay)
          fresh.handle(replay)
          if (mode === 'continue') {
            const follow = prompts(id).at(-1)!
            assert.ok(sent.indexOf(follow) > sent.indexOf(restored()[0]!))
            fresh.handle(follow)
          }
          await fresh.threads.get(id).queue
          await emit(id, ...output.splice(0))
          if (ahead) {
            // A cancellation or read still in the runner outbox also
            // suppresses the message before its receipt reaches the API.
            const cold = makeRunner()
            const queued = restored()[0]!.projectInputs.at(-1).input
            cold.handle(replay, () => [{ type: 'message.cancelled', messageId: queued.messageId }])
            await cold.threads.get(id).queue
            assert.deepEqual(output, [])
          }
        }
        const expected = qs.map((q, i) => responders[i] + '/' + q)
        if (interleaved) expected.splice(1, 0, ids.riley + '/prompt')
        if (deferred) expected.unshift(ids.riley + '/approval')
        if (leading) expected.unshift(ids.riley + '/prompt')
        if (mixed || write || pair || mode === 'continue') expected.push(ids.riley + '/prompt')
        assert.deepEqual(received, expected)
        if (leading || mixed || write) assert.ok(texts[0]?.includes(freshText))
        if (local) assert.ok(texts[0]?.includes(more))
        if (grouped && !local) assert.ok(texts[0]?.includes(freshText + '\n\n' + more))
        if (pair) {
          assert.equal(texts[0]?.includes(more), false)
          assert.ok(texts[1]?.includes(more))
        }
        const { pendingProjectInputs } = await import('../src/recovery.js')
        assert.deepEqual(await pendingProjectInputs(db, await row(id)), [])
        // An old command arriving again on a replacement computer must
        // not replay either input, even without the old in-memory set.
        const replacement = makeRunner()
        replacement.handle(firstRetry)
        await replacement.threads.get(id).queue
        assert.deepEqual(received, expected)
        assert.deepEqual(output, [])
      } finally {
        gate.resolve()
        if (previous === undefined) delete process.env.BRIGADE_HOME
        else process.env.BRIGADE_HOME = previous
        for (const r of runners) clearTimeout(r.threads.get(id)?.quietTimer)
        for (const seat of seats) clearTimeout(seat.parkTimer)
        await rm(home, { recursive: true, force: true })
      }
    })
  test('a capped follow-up cannot dispatch across a successful take_back during approval', async () => {
    const { id } = await chat()
    const { threadId, taskId } = await start(id)
    await emit(threadId, { type: 'turn.started', teammateId: ids.cody, accountId: ids.account })
    await db.teammate.updateMany({
      where: { id: ids.cody },
      data: { caps: { computerHoursPerDay: 0 } },
    })
    try {
      await followUp(id, threadId)
    } finally {
      await db.teammate.updateMany({ where: { id: ids.cody }, data: { caps: {} } })
    }
    const cap = await db.ticket.findFirstOrThrow({
      where: { sessionId: threadId, type: 'cap', status: 'open' },
    })
    await ends(threadId)
    await until(async () => !!(await row(threadId)).reportDeliveredAt, 'first turn reported')
    assert.match((await takeBack(id, taskId)).error, /busy/)
    const { withPrismaClient } = await import('../src/db.js')
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const delayed = prisma.$extends({
      query: {
        ticket: {
          async updateMany({ args, query }) {
            const updated = await query(args)
            if (args.where?.id === cap.id && args.data.status === 'approved') {
              reached.resolve()
              await release.promise
            }
            return updated
          },
        },
      },
    })
    const { tickets } = await import('../src/routes/tickets.js')
    const api = new Hono().route('/api/tickets', tickets)
    const approval = withPrismaClient(delayed as never, async () =>
      api.request('/api/tickets/' + cap.id + '/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      }),
    )
    let taking
    try {
      await Promise.race([reached.promise, approval.then(() => assert.fail('never held decision'))])
      // A separate transaction must still see the open ticket until the
      // command commits. Taking the lock here must wait for that commit.
      assert.equal((await db.ticket.findFirstOrThrow({ where: { id: cap.id } })).status, 'open')
      taking = takeBack(id, taskId)
    } finally {
      release.resolve()
    }
    const res = await approval
    assert.equal(res.status, 200, await res.clone().text())
    assert.ok((await taking).error)
    assert.equal((await ackedFollowUp(threadId)).projectTask.id, taskId)
    assert.equal((await db.ticket.findFirstOrThrow({ where: { id: cap.id } })).status, 'approved')
  })

  // ---- A lead that goes on by itself ----
  const task = async (id: string, goal: string, extra: object = {}) =>
    (await call(id, { name: 'create_project_task', goal, expected: 'Verified', ...extra })).task
  const change = (id: string, t: { id: string; version: number }, extra: object) =>
    call(id, { name: 'update_project_task', taskId: t.id, version: t.version, ...extra })
  const current = async (id: string, taskId: string) =>
    (await call(id, { name: 'project_tasks', taskId })).task
  const pull = async (sessionId: string, number: number, state = 'open') =>
    db.pullRequest.create({
      data: {
        repository: 'acme/web',
        number,
        title: `Part ${number}`,
        headRef: `part-${number}`,
        baseRef: 'main',
        state,
        sessionId,
      },
    } as never)
  const merges = (id: string) =>
    prisma.wakeup.findMany({
      where: { sessionId: id, sourceId: { startsWith: 'merged:' } },
      orderBy: { createdAt: 'asc' },
    })
  const openTickets = (id: string) =>
    prisma.ticket.findMany({ where: { sessionId: id, status: 'open' } })
  /** As if all that happened in the chat so far happened this many hours before. */
  async function age(id: string, hours: number) {
    const by = `${hours} hours`
    await prisma.$executeRaw`UPDATE "Session" SET "updatedAt"="updatedAt" - ${by}::interval WHERE id=${id} OR "rootId"=${id}`
    await prisma.$executeRaw`UPDATE "ProjectChatTask" SET "updatedAt"="updatedAt" - ${by}::interval WHERE "chatId"=${id}`
    // Events are append-only, but for a replica.
    await prisma.$transaction([
      prisma.$executeRaw`SET LOCAL session_replication_role = replica`,
      prisma.$executeRaw`UPDATE "SessionEvent" SET at=at - ${by}::interval WHERE "sessionId"=${id}`,
    ])
    await prisma.$executeRaw`UPDATE "Wakeup" SET "firedAt"="firedAt" - ${by}::interval, "createdAt"="createdAt" - ${by}::interval WHERE "sessionId"=${id}`
  }

  test('each merge under a chat reaches its lead, whatever is still open, close ones together', async () => {
    const { wakeOnMerge } = await import('../src/thread-done.js')
    const { id } = await chat()
    const worker = await start(id)
    const mine = await pull(id, 1)
    const first = await pull(worker.threadId, 2)
    const second = await pull(worker.threadId, 3)
    await pull(worker.threadId, 4)
    await ends(id)
    const merged = (p: object, by?: object) =>
      inWorkspaceHub(ids.workspace, async () => wakeOnMerge(scope, p as never, by as never))
    assert.ok(await merged(first))
    assert.ok(await merged(second))
    assert.ok(await merged(mine))
    // Heard twice (the webhook, then Brigade's own merge): once.
    assert.equal(await merged(first), null)
    const waiting = await merges(id)
    assert.equal(waiting.length, 3)
    assert.equal(new Set(waiting.map((w) => w.wakeAt.getTime())).size, 1, 'one window for all')
    assert.equal(prompts(id).length, 1, 'not before the others had time to come')
    await prisma.wakeup.updateMany({ where: { sessionId: id }, data: { wakeAt: new Date() } })
    await inWorkspaceHub(ids.workspace, async () => wakeups.fireDueWakeups(ids.workspace))
    await until(() => prompts(id).length === 2, 'one prompt for the merges')
    const text = prompts(id).at(-1)!.text as string
    for (const n of [1, 2, 3])
      assert.match(text, new RegExp(`Pull request #${n} in acme/web was merged`))
    assert.ok(text.includes(worker.threadId))
    // The lead merges one itself while at work: it knows.
    await reads(id)
    const own = await pull(worker.threadId, 5)
    assert.equal(await merged(own, { type: 'teammate', id: ids.riley }), null)
    assert.ok(await merged(own, { type: 'member', id: ids.member }))
    // News already due takes the merges along, before their own time.
    await prisma.wakeup.create({
      data: {
        ...scope,
        sessionId: id,
        teammateId: ids.riley,
        kind: 'report',
        note: 'Other news.',
        wakeAt: new Date(),
      },
    })
    await ends(id)
    await until(() => prompts(id).length === 3, 'the next prompt')
    for (const part of [/Other news\./, /#5 in acme\/web was merged/])
      assert.match(prompts(id).at(-1)!.text, part)
    // The fake socket receives the command before flushInbox records the batch.
    // Check the durable result too. A second tick must not redeliver it.
    await until(async () => (await waitingFor(id)) === 0, 'the merged wake-ups to be recorded')
    assert.equal(await waitingFor(id), 0)
    const delivered = await merges(id)
    assert.equal(delivered.length, 4)
    assert.ok(delivered.every((w) => w.status === 'fired' && w.firedAt))
    await inWorkspaceHub(ids.workspace, async () => wakeups.fireDueWakeups(ids.workspace))
    assert.equal(prompts(id).length, 3)
    await reads(id)
    await ends(id)
  })

  test('a task that waits for the person is a ticket until they answer in the chat', async () => {
    const { id } = await chat()
    const { tickets } = await import('../src/routes/tickets.js')
    const api = new Hono().route('/api/tickets', tickets)
    const mails = await task(id, 'Send the launch emails')
    const both = await change(id, mails, {
      action: 'pause',
      ask: 'Approve?',
      waitFor: 'x',
      until: new Date(Date.now() + 1e6).toISOString(),
    })
    assert.match(both.error, /either/)
    const paused = (await change(id, mails, { action: 'pause', ask: 'Approve the four texts' }))
      .task
    assert.equal(paused.state, 'paused')
    let [ticket] = await openTickets(id)
    assert.equal(ticket!.title, 'Riley asks: Approve the four texts')
    const work = await json(await request(`/threads/${id}/chat/work`))
    assert.equal(work.find((r: any) => r.task?.id === mails.id).state, 'needs_you')
    const asks = await json(await request(`/threads/${id}/asks`))
    assert.deepEqual(
      asks.map((a: any) => [a.id, a.mayAnswer]),
      [[ticket!.id, true]],
    )
    assert.match(await chats.rosterOf(db, id), /waits for the person: “Approve the four texts”/)
    // Notes changed meanwhile: the same ticket stays.
    const noted = (await change(id, paused, { priority: 'high' })).task
    assert.equal((await openTickets(id))[0]!.id, ticket!.id)
    // Asked otherwise: the old question closes.
    const old = ticket!.id
    await change(id, noted, { action: 'pause', ask: 'Approve the five texts' })
    ;[ticket] = await openTickets(id)
    assert.equal((await openTickets(id)).length, 1)
    assert.match(ticket!.title, /five/)
    await ends(id)

    const { holdTask } = await import('../src/project-tasks.js')
    // Written under the old question: refused, and the new one stays as it was.
    for (const ticketId of [old, undefined]) {
      const stale = await request(`/threads/${id}/messages`, 'POST', {
        text: 'Yes.',
        projectTask: { id: mails.id, ticketId },
        messageId: `stale-${ticketId}`,
      })
      assert.equal(stale.status, 409)
      assert.match(await stale.text(), /This question changed/)
    }
    await inWorkspaceHub(ids.workspace, () =>
      assert.rejects(
        holdTask(
          db,
          scope as never,
          { id, startedByMemberId: ids.member, teammateId: ids.riley },
          mails.id,
          old,
        ),
        /This question changed/,
      ),
    )
    assert.equal((await openTickets(id))[0]!.id, ticket!.id)
    assert.equal((await current(id, mails.id)).work.wait.ask, 'Approve the five texts')

    // The message cannot be kept: neither is the answer (a restart at any point does the same).
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION refuse_answer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         IF NEW.message->>'messageId' = 'answer-0' THEN RAISE EXCEPTION 'interrupted'; END IF;
         RETURN NEW; END $$`,
    )
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER refuse_answer BEFORE INSERT ON "RunnerCommand" FOR EACH ROW EXECUTE FUNCTION refuse_answer()',
    )
    try {
      const cut = await request(`/threads/${id}/messages`, 'POST', {
        text: 'All good.',
        projectTask: { id: mails.id, ticketId: ticket!.id },
        messageId: 'answer-0',
      })
      assert.equal(cut.status, 500)
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER refuse_answer ON "RunnerCommand"')
      await prisma.$executeRawUnsafe('DROP FUNCTION refuse_answer()')
    }
    assert.equal((await openTickets(id))[0]!.id, ticket!.id)
    assert.equal((await current(id, mails.id)).state, 'paused')

    // The computer is off: the question is still theirs to answer, in the same ticket.
    close()
    const offline = await request(`/threads/${id}/messages`, 'POST', {
      text: 'All good.',
      projectTask: { id: mails.id, ticketId: ticket!.id },
      messageId: 'answer-1',
    })
    assert.equal(offline.status, 409)
    assert.equal((await openTickets(id))[0]!.id, ticket!.id)
    await connectRunner()
    assert.equal(
      (await prisma.projectChatTask.findUniqueOrThrow({ where: { id: mails.id } })).state,
      'paused',
    )

    const sentBefore = prompts(id).length
    const long = 'All good. ' + 'x'.repeat(600) + ' Only after legal review.'
    const answer = () =>
      request(`/threads/${id}/messages`, 'POST', {
        text: long,
        projectTask: { id: mails.id, ticketId: ticket!.id },
        messageId: 'answer-2',
      })
    // Sent twice at once: it goes once.
    for (const res of await Promise.all([answer(), answer()]))
      assert.equal(res.status, 200, await res.clone().text())
    assert.deepEqual(await openTickets(id), [])
    await until(() => prompts(id).length === sentBefore + 1, 'their words')
    assert.equal(prompts(id).at(-1)!.memberId, ids.member)
    assert.match(prompts(id).at(-1)!.thread.chat.roster, /queued · Send the launch emails/)
    await reads(id)
    const ready = await current(id, mails.id)
    assert.equal(ready.state, 'queued')
    assert.equal(ready.work.wait, undefined)
    assert.match(
      ready.work.decisions.at(-1),
      /five texts”, the person answered: All good\..*Only after legal review\.$/,
    )
    assert.equal(await waitingFor(id), 0, 'their message is the news: no other turn')

    // Set aside from Today: on hold, and the lead may not take it up again alone.
    await change(id, ready, { action: 'pause', ask: 'Which sender?' })
    ;[ticket] = await openTickets(id)
    const aside = await api.request(`/api/tickets/${ticket!.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approved: false }),
    })
    assert.equal(aside.status, 200, await aside.clone().text())
    assert.deepEqual(await openTickets(id), [])
    const held = await current(id, mails.id)
    assert.equal(held.work.wait.kind, 'hold')
    assert.match((await change(id, held, { action: 'resume' })).error, /The person paused/)
    const latest = async () => (await call(id, { name: 'project_requests' })).requests[0].id
    // A request from before the hold releases nothing, nor changes what it waits for.
    const before = await latest()
    for (const op of [{ action: 'resume' }, { action: 'pause', ask: 'Which sender now?' }])
      assert.match(
        (await change(id, held, { ...op, requestIds: [before] })).error,
        /The person paused/,
      )
    assert.deepEqual(await openTickets(id), [])
    await ends(id)
    const count = prompts(id).length
    const again = await request(`/threads/${id}/messages`, 'POST', { text: 'Send them now.' })
    assert.equal(again.status, 200)
    await until(() => prompts(id).length === count + 1, 'their new word')
    await reads(id)
    assert.notEqual(await latest(), before)
    assert.equal(
      (await change(id, held, { action: 'resume', requestIds: [await latest()] })).task.state,
      'queued',
    )
    await ends(id)
  })

  test('what a cap held keeps its time, and its ticket until the computer has it', async () => {
    const { id } = await chat()
    const { tickets } = await import('../src/routes/tickets.js')
    const api = new Hono().route('/api/tickets', tickets)
    const resolve = (ticketId: string, approved: boolean) =>
      api.request(`/api/tickets/${ticketId}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved }),
      })
    const capped = async (body: object) => {
      await db.teammate.updateMany({
        where: { id: ids.riley },
        data: { caps: { computerHoursPerDay: 0 } },
      })
      try {
        const res = await request(`/threads/${id}/messages`, 'POST', body)
        assert.equal(res.status, 200, await res.clone().text())
        assert.equal((await json(res)).paused, true)
      } finally {
        await db.teammate.updateMany({ where: { id: ids.riley }, data: { caps: {} } })
      }
      return db.ticket.findFirstOrThrow({
        where: { sessionId: id, type: 'cap', status: 'open' },
      })
    }
    const question = () =>
      db.ticket.findFirstOrThrow({ where: { sessionId: id, type: 'question', status: 'open' } })
    const mails = await task(id, 'Send the mails')
    const paused = (await change(id, mails, { action: 'pause', ask: 'Send?' })).task
    await ends(id)

    // Sent before Not now, without an id, and allowed after it: it releases nothing.
    let cap = await capped({ text: 'Go ahead.' })
    assert.equal((await resolve((await question()).id, false)).status, 200)
    let count = prompts(id).length
    assert.equal((await resolve(cap.id, true)).status, 200)
    await until(() => prompts(id).length === count + 1, 'the message allowed')
    await reads(id)
    const latest = async () => (await call(id, { name: 'project_requests' })).requests[0]
    const early = await latest()
    assert.equal(early.text, 'Go ahead.')
    const held = await current(id, paused.id)
    assert.equal(held.work.wait.kind, 'hold')
    assert.match(
      (await change(id, held, { action: 'resume', requestIds: [early.id] })).error,
      /The person paused/,
    )
    await ends(id)
    // One sent after it does, without an id too.
    count = prompts(id).length
    assert.equal(
      (await request(`/threads/${id}/messages`, 'POST', { text: 'Now, yes.' })).status,
      200,
    )
    await until(() => prompts(id).length === count + 1, 'their new word')
    await reads(id)
    const fresh = await latest()
    assert.equal(fresh.text, 'Now, yes.')
    const resumed = await change(id, held, { action: 'resume', requestIds: [fresh.id] })
    assert.equal(resumed.task.state, 'queued')

    // An answer a cap holds: allowed with the computer away, the ticket stays to be allowed again.
    await change(id, resumed.task, { action: 'pause', ask: 'To whom?' })
    await ends(id)
    cap = await capped({
      text: 'Everyone.',
      projectTask: { id: mails.id, ticketId: (await question()).id },
      messageId: 'capped-1',
    })
    assert.match((await current(id, mails.id)).work.decisions.at(-1), /To whom.*Everyone/)
    count = prompts(id).length
    close()
    assert.equal((await resolve(cap.id, true)).status, 409)
    assert.equal((await db.ticket.findFirstOrThrow({ where: { id: cap.id } })).status, 'open')
    await connectRunner()
    assert.equal((await resolve(cap.id, true)).status, 200)
    assert.equal((await db.ticket.findFirstOrThrow({ where: { id: cap.id } })).status, 'approved')
    await until(() => prompts(id).length === count + 1, 'the answer')
    assert.match(prompts(id).at(-1)!.text, /Everyone/)
    await reads(id)
    await ends(id)
  })

  test('a request sent before a hold stays older than it, whatever delays it', async () => {
    const { id } = await chat()
    const { tickets } = await import('../src/routes/tickets.js')
    const api = new Hono().route('/api/tickets', tickets)
    const aside = async (taskId: string) => {
      const ticket = await db.ticket.findFirstOrThrow({
        where: {
          sessionId: id,
          status: 'open',
          payload: { path: ['projectTask', 'id'], equals: taskId },
        },
      })
      const res = await api.request(`/api/tickets/${ticket.id}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved: false }),
      })
      assert.equal(res.status, 200, await res.clone().text())
    }
    const refused = async (taskId: string, text: string) => {
      const [asked] = (await call(id, { name: 'project_requests' })).requests
      assert.equal(asked.text, text)
      const held = await current(id, taskId)
      assert.equal(held.work.wait.kind, 'hold')
      assert.match(
        (await change(id, held, { action: 'resume', requestIds: [asked.id] })).error,
        /The person paused/,
      )
      return held
    }

    // Still being taken in by the API: its file is slow to attach.
    const slow = await task(id, 'Slow send')
    const moved = await task(id, 'Moved send')
    await change(id, slow, { action: 'pause', ask: 'Go?' })
    await change(id, moved, { action: 'pause', ask: 'Go there?' })
    await ends(id)
    let count = prompts(id).length
    const file = await db.attachment.create({
      data: {
        name: 'notes.txt',
        contentType: 'text/plain',
        size: 4,
        source: 'upload',
        status: 'ready',
        uploadedByMemberId: ids.member,
      },
    } as never)
    const sending = await prisma.$transaction(
      async (tx) => {
        const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`
          SELECT pg_backend_pid() AS pid FROM "Attachment" WHERE id=${file.id} FOR UPDATE`
        const res = request(`/threads/${id}/messages`, 'POST', {
          text: 'Go ahead.',
          messageId: 'slow-1',
          attachmentIds: [file.id],
        })
        await until(async () => {
          const [{ count }] = await prisma.$queryRaw<[{ count: number }]>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE ${pid} = ANY(pg_blocking_pids(pid))`
          return count > 0
        }, 'the message to wait')
        await aside(slow.id)
        return { res }
      },
      { timeout: 15_000 },
    )
    assert.equal((await sending.res).status, 200)
    await until(() => prompts(id).length === count + 1, 'the slow message')
    await reads(id)
    const held = await refused(slow.id, 'Go ahead.')

    // Sent with the chat to another computer, while its turn goes on here.
    const other = await db.computer.create({
      data: { kind: 'member_machine', memberId: ids.member, name: 'Desk', status: 'running' },
    } as never)
    const runner = await db.runner.create({
      data: { computerId: other.id, tokenHash: `hash-desk-${suffix}` },
    } as never)
    await db.account.create({
      data: {
        memberId: ids.member,
        computerId: other.id,
        provider: 'claude_code',
        label: 'Claude there',
        status: 'ready',
      },
    } as never)
    const res = await request(`/threads/${id}/messages`, 'POST', {
      text: 'Go on there.',
      moveTo: other.id,
    })
    assert.equal(res.status, 200, await res.clone().text())
    await aside(moved.id)
    count = prompts(id).length
    close()
    await until(async () => (await row(id)).computerId === other.id, 'the move')
    await connectRunner(undefined, [], { id: runner.id, computerId: other.id })
    try {
      await until(() => prompts(id).length === count + 1, 'the message there')
      await reads(id)
      await refused(moved.id, 'Go on there.')
      await ends(id)
      count = prompts(id).length
      await request(`/threads/${id}/messages`, 'POST', { text: 'Both, now.' })
      await until(() => prompts(id).length === count + 1, 'their new word')
      await reads(id)
      const [asked] = (await call(id, { name: 'project_requests' })).requests
      assert.equal(
        (await change(id, held, { action: 'resume', requestIds: [asked.id] })).task.state,
        'queued',
      )
      await ends(id)
    } finally {
      close()
      await connectRunner()
    }
  })

  test('a goal started and declined at once is one or the other', async () => {
    const { id } = await chat()
    const goals: string[] = []
    for (const goal of ['One', 'Two', 'Three'])
      goals.push(
        (await call(id, { name: 'suggest_project_goal', goal, expected: 'x', why: 'y' })).suggested,
      )
    await ends(id)
    for (const goal of goals) {
      const count = prompts(id).length
      // Both wait on the tasks' lock before either is let go: neither writes without it.
      const both = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'tree:' + id}, 0))`
          const sent = [
            request(`/threads/${id}/messages`, 'POST', {
              text: 'Start it.',
              projectTask: { id: goal },
              messageId: `race-${goal}`,
            }),
            request(`/threads/${id}/chat/tasks/${goal}`, 'POST', { version: 1, action: 'decline' }),
          ]
          await until(async () => {
            const [{ count }] = await prisma.$queryRaw<[{ count: number }]>`
              SELECT count(*)::int AS count FROM pg_locks,
                (SELECT hashtextextended(${'tree:' + id}, 0) AS key) k
              WHERE locktype='advisory' AND NOT granted AND objsubid=1
              AND ((classid::bigint << 32) | objid::bigint) = k.key`
            return count === 2
          }, 'both to wait')
          return { sent }
        },
        { timeout: 15_000 },
      )
      const [start, decline] = await Promise.all(both.sent)
      assert.deepEqual([start!.status, decline!.status].sort(), [200, 409])
      const row = await prisma.projectChatTask.findUniqueOrThrow({ where: { id: goal } })
      const started = start!.status === 200
      assert.equal(row.state, started ? 'queued' : 'dismissed')
      if (started) {
        await until(() => prompts(id).length === count + 1, 'the start')
        await reads(id)
        await ends(id)
      } else assert.equal(prompts(id).length, count)
    }
  })

  test('a task that waits for a date wakes its lead then, and not once it went on', async () => {
    const { id } = await chat()
    const index = await task(id, 'Check the index')
    for (const [extra, error] of [
      [{ waitFor: 'Google' }, /until/],
      [{ waitFor: 'Google', until: new Date(Date.now() - 1000).toISOString() }, /past/],
      [{ waitFor: 'Google', until: new Date(Date.now() + 200 * 864e5).toISOString() }, /90 days/],
    ] as const)
      assert.match((await change(id, index, { action: 'pause', ...extra })).error, error)
    assert.match((await change(id, index, { waitFor: 'Google' })).error, /Use pause/)
    const until1 = new Date(Date.now() + 3600e3).toISOString()
    const paused = (
      await change(id, index, { action: 'pause', waitFor: 'Google indexes it', until: until1 })
    ).task
    assert.equal((await json(await request(`/threads/${id}/chat/work`)))[0].state, 'scheduled')
    assert.deepEqual(await openTickets(id), [])
    await ends(id)
    // Not a stopped thread on the Board: it waits for its date.
    const { board } = await import('../src/board.js')
    const seen = await board(db, { ...scope, memberId: ids.member, role: 'owner' } as never)
    const card = seen.cards.find((c) => c.key === `thread:${id}`)
    assert.deepEqual([card?.column, card?.reason, card?.wakeAt], ['in_progress', 'wakeup', until1])
    assert.equal(prompts(id).length, 1)
    await prisma.wakeup.updateMany({
      where: { sessionId: id, status: 'pending' },
      data: { wakeAt: new Date() },
    })
    await inWorkspaceHub(ids.workspace, async () => wakeups.fireDueWakeups(ids.workspace))
    await until(() => prompts(id).length === 2, 'the date')
    assert.match(
      prompts(id).at(-1)!.text,
      /“Check the index”.*waited until now for “Google indexes it”/,
    )
    await reads(id)
    const again = (await change(id, paused, { action: 'pause', waitFor: 'Google', until: until1 }))
      .task
    assert.equal(await waitingFor(id), 1)
    await change(id, again, { action: 'resume' })
    assert.equal(
      await prisma.wakeup.count({
        where: { sessionId: id, status: 'pending', sourceId: { startsWith: 'task-wait:' } },
      }),
      0,
    )
    await change(id, await current(id, index.id), { action: 'pause' })
    assert.match(await chats.rosterOf(db, id), /paused with no reason/)
    await ends(id)
    const idle = await board(db, { ...scope, memberId: ids.member, role: 'owner' } as never)
    assert.ok(
      ![...idle.stopped, ...idle.cards].some((c) => c.key === `thread:${id}`),
      'a chat never stops',
    )
  })

  test('a suggested goal is no task until the person starts it, and a declined one stays gone', async () => {
    const { id } = await chat()
    const suggest = (goal: string) =>
      call(id, {
        name: 'suggest_project_goal',
        goal,
        expected: 'Links work',
        why: '12 links are broken.',
      })
    const links = (await suggest('Recover the backlinks')).suggested as string
    assert.match((await suggest('recover  the Backlinks')).error, /already/)
    const blog = (await suggest('Write a blog post')).suggested as string
    assert.ok((await suggest('Add a changelog')).suggested)
    assert.match((await suggest('One too many')).error, /3 suggested goals/)
    assert.equal((await call(id, { name: 'project_tasks' })).total, 0)
    assert.match(
      (await change(id, { id: links, version: 1 }, { action: 'activate' })).error,
      /Choose a task/,
    )
    assert.match(await chats.rosterOf(db, id), /Goals you suggested.*“Recover the backlinks”/)
    assert.equal(await waitingFor(id), 0)
    const rows = await json(await request(`/threads/${id}/chat/work`))
    assert.deepEqual(
      rows.map((r: any) => r.state),
      ['suggested', 'suggested', 'suggested'],
    )
    const decline = () =>
      request(`/threads/${id}/chat/tasks/${blog}`, 'POST', { version: 1, action: 'decline' })
    assert.equal((await decline()).status, 200)
    assert.equal((await decline()).status, 409)
    assert.match((await suggest('Write a blog post')).error, /declined/)
    // However many they declined since, an open one still shows.
    await prisma.projectChatTask.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        ...scope,
        chatId: id,
        state: 'dismissed',
        work: {
          chatId: id,
          requestIds: [],
          goal: `Old ${i}`,
          expected: 'x',
          decisions: [],
          dependsOn: [],
        },
      })),
    })
    assert.match(await chats.rosterOf(db, id), /Goals you suggested.*“Recover the backlinks”/)
    await ends(id)
    const res = await request(`/threads/${id}/messages`, 'POST', {
      text: 'Start the goal you suggested.',
      projectTask: { id: links },
      messageId: 'start-1',
    })
    assert.equal(res.status, 200, await res.clone().text())
    await until(() => prompts(id).length === 2, 'the start')
    await reads(id)
    const started = await current(id, links)
    assert.equal(started.state, 'queued')
    const { id: asked } = (await call(id, { name: 'project_requests' })).requests[0]
    const linked = (await change(id, started, { requestIds: [asked] })).task
    const worker = await start(id, { taskId: links, taskVersion: linked.version })
    assert.ok(worker.threadId, JSON.stringify(worker))
    await ends(id)
  })

  test('open work nobody is on wakes its lead, less and less often, and not while it waits', async () => {
    const { checkProjects, dueChecks } = await import('../src/project-checks.js')
    const check = () => inWorkspaceHub(ids.workspace, async () => checkProjects(ids.workspace))
    const checks = (id: string) =>
      prisma.wakeup.count({ where: { sessionId: id, sourceId: { startsWith: 'task-check:' } } })
    const { id } = await chat()
    const worker = await start(id)
    const asks = await task(id, 'Pick a name')
    await change(id, asks, { action: 'pause', ask: 'Which name?' })
    await ends(id)
    await age(id, 30)
    // Its thread is at work, and the rest waits for the person: nothing to wake it for.
    await emit(worker.threadId, {
      type: 'turn.started',
      teammateId: ids.cody,
      accountId: ids.account,
    })
    await age(id, 30)
    await check()
    assert.equal(await checks(id), 0)

    // Reported and read, but never verified: left over.
    await report(worker.threadId, 'Written.')
    await until(() => prompts(id).length === 2, 'its report')
    await reads(id)
    await ends(id, { quiet: true })
    await age(id, 3)
    assert.ok(!(await dueChecks()).includes(ids.workspace), 'too early')
    await age(id, 2)
    assert.ok((await dueChecks()).includes(ids.workspace))
    await Promise.all([check(), check()])
    assert.equal(await checks(id), 1, 'two runs, one check')
    await until(() => prompts(id).length === 3, 'the check')
    const text = prompts(id).at(-1)!.text as string
    assert.match(text, /for 5 hours[\s\S]*“Write the page”.*not verified/)
    assert.doesNotMatch(text, /Pick a name/)
    await reads(id)
    await ends(id, { quiet: true })

    // Nothing changed: twice as long before the next.
    const fired = await prisma.wakeup.findFirstOrThrow({
      where: { sessionId: id, sourceId: { startsWith: 'task-check:' } },
    })
    const ageChecks = async (hours: number) => {
      const by = `${hours} hours`
      await prisma.$executeRaw`UPDATE "Session" SET "updatedAt"="updatedAt" - ${by}::interval WHERE id=${id}`
      await prisma.$executeRaw`UPDATE "Wakeup" SET "createdAt"="createdAt" - ${by}::interval WHERE id=${fired.id}`
    }
    await ageChecks(6)
    await check()
    assert.equal(await checks(id), 1)
    await ageChecks(3)
    await check()
    assert.equal(await checks(id), 2)
    await until(() => prompts(id).length === 4, 'the second check')
    await reads(id)

    // Stopped by the person, it is left alone.
    await change(id, await current(id, worker.taskId), { priority: 'low' })
    await request(`/threads/${id}/interrupt`, 'POST', {})
    await ends(id, { finishReason: 'interrupted' })
    await age(id, 48)
    await check()
    assert.equal(await checks(id), 2)
  })
})
