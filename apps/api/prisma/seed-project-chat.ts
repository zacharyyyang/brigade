// The sample workspace's project chat (docs/project-chat.md): Ada's, for the Fall launch, led by
// Riley: four threads (one reported, one asks her something, one at work, one queued), news it
// had nothing to say of, and what it told her. Added to the Acme sample once, also to a sample
// seeded before project chats existed (seed.ts runs it on each preview start).
import { randomBytes } from 'node:crypto'
import { inboxLine, inboxNote, TURN_WAITING_SOURCE, type ChildReport } from '@brigade/contracts'
import { prisma, type Prisma } from '../src/db.js'

type Draft = { type: string; [key: string]: unknown }

const minutes = (n: number) => new Date(Date.now() - n * 60_000)
const id = () => randomBytes(8).toString('hex')

export async function seedProjectChat() {
  const organization = await prisma.organization.findFirst({
    where: { slug: 'acme' },
    select: { id: true },
  })
  if (!organization) return
  const workspace = await prisma.workspace.findFirst({
    where: { organizationId: organization.id },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (!workspace) return
  const inWorkspace = { organizationId: organization.id, workspaceId: workspace.id }
  const existing = await prisma.session.findFirst({
    where: { ...inWorkspace, chatOfProjectId: { not: null }, title: 'Fall launch chat' },
    select: { id: true },
  })
  if (existing) return seedTasks(inWorkspace, existing.id)
  if (await prisma.session.count({ where: { ...inWorkspace, chatOfProjectId: { not: null } } }))
    return
  const [riley, maya, sam, ada, computer, launch] = await Promise.all([
    prisma.teammate.findFirst({ where: { ...inWorkspace, name: 'Riley' } }),
    prisma.teammate.findFirst({ where: { ...inWorkspace, name: 'Maya' } }),
    prisma.teammate.findFirst({ where: { ...inWorkspace, name: 'Sam' } }),
    prisma.member.findFirst({
      where: { organizationId: organization.id, role: 'owner' },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.computer.findFirst({ where: inWorkspace, orderBy: { createdAt: 'asc' } }),
    prisma.project.findFirst({ where: { ...inWorkspace, name: { contains: 'launch' } } }),
  ])
  if (!riley || !maya || !sam || !ada || !computer || !launch) return
  const account = await prisma.account.findFirst({
    where: { ...inWorkspace, memberId: ada.id, provider: 'claude_code' },
  })
  if (!account) return

  const thread = async (data: {
    title: string
    teammateId: string
    status: 'idle' | 'running' | 'waiting' | 'starting'
    startedAt: Date
    /** Between two events, in seconds. */
    pace?: number
    events: Draft[]
    chatWork?: Prisma.InputJsonValue
    chatOfProjectId?: string
    parentId?: string
    report?: Prisma.InputJsonValue
  }) => {
    const { events, startedAt, pace = 40, parentId, ...rest } = data
    const at = (i: number) => new Date(startedAt.getTime() + i * pace * 1000)
    const session = await prisma.session.create({
      data: {
        ...inWorkspace,
        ...rest,
        // As start_child makes one under a chat (src/children.ts).
        ...(parentId
          ? {
              parentId,
              rootId: parentId,
              origin: 'child' as const,
              parentTeammateId: riley.id,
              wakeEach: true,
              ...(data.report ? { reportDeliveredAt: at(events.length) } : {}),
            }
          : {}),
        startedByMemberId: ada.id,
        computerId: computer.id,
        accountId: account.id,
        projectId: launch.id,
        lastSeq: events.length,
        createdAt: startedAt,
        updatedAt: at(events.length),
      },
    })
    await prisma.threadTeammate.create({
      data: {
        ...inWorkspace,
        sessionId: session.id,
        teammateId: data.teammateId,
        joinedAt: startedAt,
        lastTurnAt: at(events.length),
      },
    })
    await writeEvents(session.id, events, at)
    return session
  }
  const writeEvents = (sessionId: string, events: Draft[], at: (i: number) => Date) =>
    prisma.sessionEvent.createMany({
      data: events.map((event, i) => ({
        ...inWorkspace,
        sessionId,
        seq: i + 1,
        type: event.type,
        data: { ...event, at: at(i).toISOString() } as Prisma.InputJsonValue,
        at: at(i),
      })),
    })

  const started = (teammateId: string): Draft => ({
    type: 'turn.started',
    teammateId,
    accountId: account.id,
    turnId: id(),
  })
  const said = (teammateId: string, text: string, extra = {}): Draft => ({
    type: 'message.done',
    id: id(),
    text,
    teammateId,
    ...extra,
  })
  const ended = (teammateId: string, extra = {}): Draft => ({
    type: 'turn.completed',
    finishReason: 'stop',
    teammateId,
    ...extra,
  })
  const tool = (teammateId: string, name: string, input: unknown, output: unknown): Draft[] => {
    const toolCallId = `call_${id()}`
    const toolName = `mcp__harness-tools__${name}`
    return [
      { type: 'tool.started', toolCallId, toolName, input, teammateId },
      { type: 'tool.finished', toolCallId, toolName, output, isError: false, teammateId },
    ]
  }

  const chat = await thread({
    title: `${launch.name} chat`,
    teammateId: riley.id,
    status: 'idle',
    startedAt: minutes(95),
    chatOfProjectId: launch.id,
    events: [],
  })

  const links = await thread({
    title: 'Check the launch links',
    chatWork: {
      chatId: chat.id,
      requestIds: [1],
      goal: 'Check the launch links',
      expected: 'A list of any broken links on the landing page',
      dependsOn: [],
      decisions: [],
    },
    teammateId: riley.id,
    status: 'starting',
    startedAt: minutes(1),
    parentId: chat.id,
    events: [
      { type: 'raw', source: TURN_WAITING_SOURCE, value: { teammateId: riley.id, running: 4 } },
    ],
  })

  const page: ChildReport = {
    status: 'report',
    summary:
      'The Teams page is built: hero, the three roles, pricing per seat and an FAQ. It loads in 1.2 s on a phone, and every link was opened.',
    at: minutes(24).toISOString(),
  }
  const pageDraft: ChildReport = {
    status: 'report',
    summary: 'A first version of the page is up, without the pricing block, which needs numbers.',
    at: minutes(70).toISOString(),
  }
  const landing = await thread({
    title: 'Landing page for Acme Teams',
    chatWork: {
      chatId: chat.id,
      requestIds: [1],
      goal: 'Launch Acme Teams',
      expected: 'A mobile landing page with roles, prices and FAQ',
      dependsOn: [],
      decisions: ['Show both monthly and annual prices per seat.'],
      result: page.summary,
    },
    teammateId: riley.id,
    status: 'idle',
    startedAt: minutes(92),
    pace: 900,
    parentId: chat.id,
    report: page as unknown as Prisma.InputJsonValue,
    events: [
      {
        type: 'message.user',
        text: 'Build the landing page for Acme Teams: hero, the three roles, pricing per seat, an FAQ.',
        memberId: null,
      },
      started(riley.id),
      said(riley.id, page.summary),
      ended(riley.id),
    ],
  })

  const questionId = `q_${id()}`
  const questions = [
    {
      id: 'audience',
      header: 'Audience',
      question:
        'Should the newsletter go to every customer, or only to those on a plan with more than one seat?',
      options: [
        { id: 'all', label: 'Every customer', description: '4,120 people' },
        { id: 'seats', label: 'More than one seat', description: '1,380 people' },
      ],
    },
  ]
  const newsletter = await thread({
    title: 'Launch newsletter',
    chatWork: {
      chatId: chat.id,
      requestIds: [1],
      goal: 'Announce Acme Teams',
      expected: 'A newsletter ready for approval',
      dependsOn: [],
      decisions: [],
    },
    teammateId: maya.id,
    status: 'waiting',
    startedAt: minutes(91),
    pace: 900,
    parentId: chat.id,
    events: [
      {
        type: 'message.user',
        text: 'Write the newsletter that announces Acme Teams, and get it ready to send.',
        memberId: null,
      },
      started(maya.id),
      { type: 'question.asked', questionId, questions, teammateId: maya.id },
    ],
  })
  await prisma.ticket.create({
    data: {
      ...inWorkspace,
      sessionId: newsletter.id,
      type: 'question',
      title: `Maya asks: ${questions[0]!.question}`,
      payload: { source: 'harness', teammateId: maya.id, questionId, questions },
      createdAt: minutes(60),
    },
  })

  const deck = await thread({
    title: 'Sales deck',
    chatWork: {
      chatId: chat.id,
      requestIds: [1],
      goal: 'Equip the sales team',
      expected: 'A ten-slide deck',
      dependsOn: [landing.id],
      decisions: ['Use the same prices as the landing page.'],
    },
    teammateId: sam.id,
    status: 'running',
    startedAt: minutes(9),
    pace: 60,
    parentId: chat.id,
    events: [
      {
        type: 'message.user',
        text: 'Make the sales deck for Acme Teams: ten slides, with the prices of the landing page.',
        memberId: null,
      },
      started(sam.id),
    ],
  })

  const start = (t: { id: string; title: string }, teammate: string) =>
    tool(
      riley.id,
      'start_child',
      { title: t.title, teammate },
      { threadId: t.id, status: 'started' },
    )
  const line = (report: ChildReport) =>
    inboxLine({ id: landing.id, title: landing.title, teammate: 'Riley', report })
  const news = (notes: string[]): Draft => ({
    type: 'message.user',
    text: inboxNote(notes),
    memberId: null,
  })
  const events: Draft[] = [
    {
      type: 'message.user',
      text: 'Acme Teams launches in three weeks. Get the landing page, the newsletter and the sales deck ready. Prices are $12 per seat, $9 billed yearly.',
      memberId: ada.id,
    },
    started(riley.id),
    ...start(landing, 'Riley'),
    ...start(newsletter, 'Maya'),
    said(
      riley.id,
      'Under way: the landing page is with a thread of mine, and Maya writes the newsletter. Sam makes the deck once the page is final, so that both show the same prices.',
    ),
    ended(riley.id),
    // Nothing for Ada: sent back, then a follow-up that needed no word.
    news([line(pageDraft)]),
    started(riley.id),
    ...tool(riley.id, 'read_child', { child: landing.id }, { summary: pageDraft.summary }),
    ...tool(
      riley.id,
      'message_thread',
      { thread: landing.id, message: 'The prices are $12 per seat, $9 billed yearly.' },
      { sent: true },
    ),
    ...tool(
      riley.id,
      'end_turn',
      { reason: 'The page lacked its prices, which you had given: sent back.' },
      { ended: true },
    ),
    ended(riley.id, { quiet: true }),
    // Worth a word.
    news([line(page)]),
    started(riley.id),
    ...tool(riley.id, 'read_child', { child: landing.id }, { summary: page.summary }),
    ...start(deck, 'Sam'),
    ...start(links, 'Riley'),
    ...tool(riley.id, 'message_user', { text: 'The landing page is ready.' }, { sent: true }),
    said(
      riley.id,
      'The landing page is ready: roles, prices per seat and an FAQ, 1.2 s to load on a phone. Sam is making the deck from it now.\n\nMaya needs one answer from you before the newsletter can go: who gets it.',
      { said: true },
    ),
    ended(riley.id),
  ]
  // Each turn when its news came, its steps seconds apart.
  const turnStarts = [95, 69, 23]
  const times: Date[] = []
  let turn = -1
  let step = 0
  for (const event of events) {
    if (event.type === 'message.user') {
      turn++
      step = 0
    }
    times.push(new Date(minutes(turnStarts[turn]!).getTime() + step++ * 4_000))
  }
  const at = (i: number) => times[i]!
  await writeEvents(chat.id, events, at)
  await prisma.session.update({
    where: { id: chat.id },
    data: { lastSeq: events.length, updatedAt: at(events.length - 1) },
  })
  await seedTasks(inWorkspace, chat.id)
}

async function seedTasks(scope: { organizationId: string; workspaceId: string }, chatId: string) {
  const workers = await prisma.session.findMany({
    where: { ...scope, parentId: chatId },
    select: { id: true, title: true, chatWork: true },
  })
  const deck = workers.find((t) => t.title === 'Sales deck')
  if (!deck) return
  const since = new Date().toISOString()
  const emailsAsk = 'Approve the four launch emails: they are in the thread “Launch newsletter”'
  await prisma.projectChatTask.createMany({
    skipDuplicates: true,
    data: [
      ...workers
        .filter((t) => t.chatWork)
        .map((t) => ({
          ...scope,
          chatId,
          id: t.id,
          threadId: t.id,
          work: t.chatWork as Prisma.InputJsonValue,
          state: (t.chatWork as { result?: string }).result ? 'done' : 'delegated',
        })),
      {
        ...scope,
        chatId,
        id: chatId + '-faq',
        state: 'queued',
        priority: 'high',
        work: {
          chatId,
          requestIds: [1],
          goal: 'Proofread the FAQ',
          expected: 'Final wording for the launch page',
          dependsOn: [],
          decisions: [],
        },
      },
      {
        ...scope,
        chatId,
        id: chatId + '-brief',
        state: 'paused',
        priority: 'normal',
        work: {
          chatId,
          requestIds: [1],
          goal: 'Write the launch recap',
          expected: 'A short update for the team',
          dependsOn: [],
          decisions: ['Keep the recap to three bullet points.'],
          checkpoint: 'Checked the page on mobile. No announcement sent.',
          next: 'Summarize the launch in three points.',
          wait: { kind: 'hold', since },
        },
      },
      {
        ...scope,
        chatId,
        id: chatId + '-emails',
        state: 'paused',
        work: {
          chatId,
          requestIds: [1],
          goal: 'Send the launch emails',
          expected: 'Four emails sent to the beta customers',
          dependsOn: [],
          decisions: [],
          wait: { kind: 'person', ask: emailsAsk, since },
        },
      },
      {
        ...scope,
        chatId,
        id: chatId + '-index',
        state: 'paused',
        priority: 'low',
        work: {
          chatId,
          requestIds: [1],
          goal: 'Check the launch page in Google',
          expected: 'The page is indexed under the launch keywords',
          dependsOn: [],
          decisions: [],
          wait: {
            kind: 'event',
            for: 'Google indexes the launch page',
            until: new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString(),
            since,
          },
        },
      },
      ...[
        {
          id: '-goal-compare',
          goal: 'Publish a page comparing the plans',
          expected: 'A page that helps a visitor choose between Acme Solo and Acme Teams',
          why: 'Three beta customers asked which plan fits them, and the launch page does not say.',
        },
        {
          id: '-goal-tour',
          goal: 'Record a one-minute product tour',
          expected: 'A video on the launch page',
          why: 'The launch page explains the roles in text only.',
        },
      ].map(({ id, ...goal }) => ({
        ...scope,
        chatId,
        id: chatId + id,
        state: 'suggested',
        work: { chatId, requestIds: [], dependsOn: [], decisions: [], ...goal },
      })),
      {
        ...scope,
        chatId,
        id: chatId + '-check',
        state: 'queued',
        priority: 'high',
        work: {
          chatId,
          requestIds: [1],
          goal: 'Verify prices across the launch',
          expected: 'Every price matches the published page',
          dependsOn: [deck.id],
          decisions: [],
          next: 'Compare the deck with the landing page.',
        },
      },
    ],
  })
  // The question of a paused task is a ticket of the chat, as src/project-tasks.ts opens it.
  const chat = await prisma.session.findUniqueOrThrow({
    where: { id: chatId },
    select: { teammateId: true, startedByMemberId: true, teammate: { select: { name: true } } },
  })
  const emails = { id: chatId + '-emails', goal: 'Send the launch emails' }
  const asked = { sessionId: chatId, payload: { path: ['projectTask', 'id'], equals: emails.id } }
  if (!(await prisma.ticket.count({ where: asked })))
    await prisma.ticket.create({
      data: {
        ...scope,
        sessionId: chatId,
        type: 'question',
        title: `${chat.teammate.name} asks: ${emailsAsk}`,
        payload: {
          projectTask: emails,
          teammateId: chat.teammateId,
          memberId: chat.startedByMemberId,
        },
      },
    })
}
