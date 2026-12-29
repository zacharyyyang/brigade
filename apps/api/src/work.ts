// Starting a teammate's next turn. Members' messages, triggers and approved
// caps all come through here, so caps are checked in one place.
import { randomUUID } from 'node:crypto'
import {
  type AgentEvent,
  type ChatWork,
  type Effort,
  loginName,
  loginOf,
  type StoredHarness,
  mentionedIds,
  type ReplyTo,
  RETRY_PROTOCOL,
  type ThreadAttachmentRef,
  type ThreadPrompt,
  USAGE_LIMIT_RESUMED,
  messageCommand,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import { attachToThread, detach } from './attachments.js'
import { audit } from './audit.js'
import { parentChanged } from './children.js'
import { capLabel, turnCapReached } from './caps.js'
import type { HarnessRun, RunnerToApi } from '@brigade/contracts'
import { Prisma, scoped, type Scope, type ScopedDb } from './db.js'
import { claimFollowUp, settleTask } from './project-dispatch.js'
import {
  pendingProjectBatches,
  pendingProjectInputs,
  responders,
  unstartedInput,
} from './recovery.js'
import { chatHeld, checkChat } from './project-chat-hold.js'
import { refuseWhileDeleting } from './deletion-fence.js'
import { describeError, hubs, threadUpdated } from './hub.js'
import { commandExpired, isKept } from './runner-commands.js'
import { goalCommandRefusal } from './goals.js'
import { deleteThread } from './thread-delete.js'
import { sideChatRefusal } from './side-chats.js'
import { usableAccounts } from './routes/accounts.js'
import {
  askedBy,
  currentTeammate,
  loadThread,
  noAccount,
  noteAsker,
  specFor,
  teammateIn,
  type LoadedThread,
} from './thread-spec.js'

type Thread = LoadedThread

/** A message for the thread, and the teammates that answer it in order (default: the current one). */
type Prompt = {
  text: string
  memberId: string | null
  teammateIds?: string[]
  handoff?: boolean
  /** The files that came with it, already in the thread. */
  attachments?: ThreadAttachmentRef[]
  /** The sender's id for it, shown while it is queued (see SendMessage). */
  messageId?: string
  /** When the API got it from the person: set there only, and kept through a cap or a move. */
  sentAt?: string
  /** Give it to the teammate's running turn instead of queuing it. */
  steer?: boolean
  /** The earlier message it replies to. */
  replyTo?: ReplyTo
  /**
   * Written by a teammate for a member's request elsewhere (message_thread, a task comment):
   * that member asks it too (Session.askedByMemberId). A person's own message: memberId does.
   */
  onBehalfOf?: string | null
}

const MAX_TEAMMATES_PER_MESSAGE = 5

/**
 * The teammates a message mentions, in order: they answer it. Unknown or
 * archived ones are an error, so a typo never goes to someone else instead.
 */
export async function mentionedTeammates(db: ScopedDb, text: string): Promise<string[]> {
  const mentioned = [...new Set(mentionedIds(text, 'teammate'))]
  if (mentioned.length === 0) return []
  if (mentioned.length > MAX_TEAMMATES_PER_MESSAGE)
    throw new HTTPException(400, {
      message: `Mention at most ${MAX_TEAMMATES_PER_MESSAGE} teammates in one message`,
    })
  const found = await db.teammate.count({ where: { id: { in: mentioned }, archivedAt: null } })
  if (found !== mentioned.length)
    throw new HTTPException(404, { message: 'A mentioned teammate was not found or is archived' })
  return mentioned
}

/** Bring teammates into a thread. Those already in it stay as they are. */
export async function joinThread(db: ScopedDb, sessionId: string, teammateIds: string[]) {
  await db.threadTeammate.createMany({
    data: teammateIds.map((teammateId) => ({ sessionId, teammateId })) as never,
    skipDuplicates: true,
  })
}

/**
 * Send a prompt to the thread's computer, unless a daily cap is reached: then
 * the thread pauses and a cap ticket holds the prompt until an admin decides.
 */
export async function promptThread(
  db: ScopedDb,
  scope: Scope,
  thread: Thread,
  prompt: Prompt,
  options: {
    projectTask?: ThreadPrompt['projectTask']
    /** What a member's message settles in their project's chat, in the step that keeps it. */
    taskAnswer?: ThreadPrompt['taskAnswer']
    /** The cap ticket this message of a project's chat waited in, closed once it is kept. */
    capApproval?: ThreadPrompt['capApproval']
    isNew?: boolean
    skipCaps?: boolean
    /** A new thread's title from its first message: the runner suggests a better one. */
    nameThread?: string
    /** The message a move takes along (src/move.ts), sent once the thread is on its new computer. */
    moving?: boolean
    /**
     * A stable id for the prompt (a wake-up's, a trigger delivery's): tried again after a restart,
     * it is kept once and reaches the runner once (src/runner-commands.ts).
     */
    commandId?: string
  } = {},
): Promise<'sent' | 'queued' | 'offline' | 'paused'> {
  // Every turn starts here: none in a workspace being deleted, whose computer and Apps are going.
  await refuseWhileDeleting(scope.workspaceId)
  if (thread.chatOfProjectId) await checkChat(thread)
  // What tells when they sent a request (askedSince) is found by its message's id.
  if (thread.chatOfProjectId && prompt.memberId && !prompt.messageId)
    prompt = { ...prompt, messageId: randomUUID() }
  // Whose requests it works on: Brigade's own notes (a wake-up, a report) change nothing.
  const asker = prompt.memberId ?? prompt.onBehalfOf
  if (asker) await noteAsker(db, thread.id, asker)
  // Moving, the thread is on neither computer for good: what is sent now could be lost on
  // the old one, or reach the new one before its runner can take the thread in.
  if (thread.move && !options.moving)
    throw new HTTPException(409, {
      message: 'This thread is moving to another computer. Send this once it is there.',
    })
  // A side chat whose thread moved away, or on a runner too old for one (src/side-chats.ts).
  const sideRefused = await sideChatRefusal(thread as Parameters<typeof sideChatRefusal>[0])
  if (sideRefused) throw new HTTPException(409, { message: sideRefused })
  // A prompt with a stable id tried again (after a restart): it went already, or a cap holds it.
  if (options.commandId) {
    if (await isKept(options.commandId)) return 'queued'
    if (
      !options.skipCaps &&
      (await db.ticket.count({
        where: {
          sessionId: thread.id,
          type: 'cap',
          payload: { path: ['pending', 'commandId'], equals: options.commandId },
        },
      }))
    )
      return 'paused'
  }
  // `/goal` (docs/goals.md): an older runner would hand its harness the leading `/goal`, which
  // Claude Code and Codex take for their own command, outside Brigade's loop.
  if (prompt.memberId && messageCommand(prompt.text)?.command === 'goal') {
    const refused = await goalCommandRefusal(scope, thread.computer.id)
    if (refused) throw new HTTPException(409, { message: refused })
  }
  const { taskAnswer } = options
  const settling = taskAnswer && { ...taskAnswer, text: prompt.text }
  const settled = async () => {
    if (!taskAnswer) return
    await parentChanged(scope, thread.id).catch(() => undefined)
    void hubs.get(scope.workspaceId).notifyList('tickets.updated')
  }
  const ids = prompt.teammateIds?.length ? prompt.teammateIds : [currentTeammate(thread).id]
  const responders = ids.map((id) => teammateIn(thread, id))
  const hub = hubs.get(scope.workspaceId)
  if (prompt.attachments?.length) {
    const protocol = await hub.runnerProtocol(thread.computer.id)
    if (protocol !== undefined && protocol < 7)
      throw new HTTPException(409, {
        message: "This computer's runner is too old for attached files. Update it.",
      })
  }
  if (responders.length > 1 || responders[0]!.id !== thread.teammateId) {
    const protocol = await hub.runnerProtocol(thread.computer.id)
    if (protocol !== undefined && protocol < 2)
      throw new HTTPException(409, {
        message: "This computer's runner is too old for threads with several teammates. Update it.",
      })
  }
  for (const teammate of options.skipCaps ? [] : responders) {
    const reached = await turnCapReached(db, teammate, {
      id: thread.id,
      isNew: (options.isNew ?? false) && teammate.id === thread.teammateId,
    })
    if (reached) {
      const ticket = await db.$transaction(async (tx) => {
        // A capped follow-up reserves the assignment through the open
        // ticket. The worker's current turn still owns its own status.
        if (options.projectTask) await claimFollowUp(tx, thread.id, options.projectTask)
        else await tx.session.updateMany({ where: { id: thread.id }, data: { status: 'paused' } })
        if (settling && prompt.memberId) await settleTask(tx, thread.id, prompt.memberId, settling)
        return tx.ticket.create({
          data: {
            sessionId: thread.id,
            type: 'cap',
            title: `${teammate.name} reached its cap of ${reached.limit} ${capLabel[reached.cap]}`,
            payload: {
              ...reached,
              teammateId: teammate.id,
              pending: {
                ...prompt,
                ...(options.projectTask ? { projectTask: options.projectTask } : {}),
                teammateIds: ids,
                // Sent with its id once allowed, so it still reaches the thread once.
                ...(options.commandId ? { commandId: options.commandId } : {}),
              },
            },
          } as never,
        })
      })
      await audit({
        ...scope,
        actor: { type: 'system', id: 'brigade' },
        action: 'cap.reached',
        target: { type: 'thread', id: thread.id },
        data: { ...reached, ticketId: ticket.id },
      })
      await settled()
      if (options.projectTask) void hubs.get(scope.workspaceId).notifyList('tickets.updated')
      else void hubs.get(scope.workspaceId).broadcast(threadUpdated(thread.id, 'paused'))
      return 'paused'
    }
  }
  const specs = await Promise.all(
    responders.map((teammate) => specFor(db, thread, { teammate, settling })),
  )
  // The last to answer is the one a later message without a mention goes to.
  const now = Date.now()
  await Promise.all(
    responders.map((teammate, i) =>
      db.threadTeammate.updateMany({
        where: { sessionId: thread.id, teammateId: teammate.id },
        data: { lastTurnAt: new Date(now + i) },
      }),
    ),
  )
  const [first, ...then] = specs
  const commandId = options.commandId ?? randomUUID()
  if (thread.chatOfProjectId && (prompt.memberId || canRecoverProjectInputs(thread.status)))
    await resumeProjectInputs(db, thread, prompt.memberId ?? thread.startedByMemberId, commandId)
  let sent: Awaited<ReturnType<typeof promptThread>>
  try {
    sent = await hubs.get(thread.computer.workspaceId).dispatch(thread.computer, {
      type: 'thread.prompt',
      commandId,
      thread: first!,
      ...(options.projectTask ? { projectTask: options.projectTask } : {}),
      ...(taskAnswer ? { taskAnswer } : {}),
      ...(options.capApproval ? { capApproval: options.capApproval } : {}),
      ...(prompt.sentAt ? { sentAt: prompt.sentAt } : {}),
      text: prompt.text,
      memberId: prompt.memberId,
      then,
      ...(prompt.handoff ? { handoff: true } : {}),
      attachments: prompt.attachments ?? [],
      ...(prompt.messageId ? { messageId: prompt.messageId } : {}),
      ...(prompt.steer ? { steer: true } : {}),
      ...(prompt.replyTo ? { replyTo: prompt.replyTo } : {}),
      ...(options.nameThread ? { nameThread: options.nameThread } : {}),
    })
  } catch (error) {
    // Kept before it failed (a hub object reset as it sent it, say): it goes when the runner
    // connects again, as a queued one does, so the message is not refused while it gets through.
    if (error instanceof HTTPException || !(await isKept(commandId).catch(() => false))) throw error
    console.warn(
      `thread ${thread.id}: prompt ${commandId} kept, sending it failed: ${describeError(error)}`,
    )
    await settled()
    return 'queued'
  }
  if (sent !== 'offline') await settled()
  // A side chat whose thread began moving while this was on its way: not sent (asOfNow).
  if ((thread as { side?: boolean }).side && (await commandExpired(commandId))) {
    const refused = await sideChatRefusal(thread as Parameters<typeof sideChatRefusal>[0])
    throw new HTTPException(409, {
      message:
        refused ??
        'This side chat’s thread moved to another computer. Open a new side chat beside it there.',
    })
  }
  return sent
}

// A project decision can be accepted before admission (starting),
// or held for another approval (waiting). Both still need a receipt
// from the turn that actually takes them.
const recoverableStatuses: Thread['status'][] = ['idle', 'waiting', 'starting']
export const canRecoverProjectInputs = (status: Thread['status']) =>
  recoverableStatuses.includes(status)

// The runner acknowledges a batch before its turns run. Check delivery
// receipts when a connection returns or a hold ends.
export async function recoverProjectInputs(
  db: ScopedDb,
  target: { computerId?: string; id?: string },
  replayThrough?: Map<string, number>,
) {
  const chats = await db.session.findMany({
    where: {
      ...target,
      chatOfProjectId: { not: null },
      chatPause: null,
      status: { in: recoverableStatuses },
      archivedAt: null,
      controlledByMemberId: null,
      move: { equals: Prisma.DbNull },
      workspace: { projectChatsPaused: false },
      runnerCommands: { none: { type: 'thread.retry', status: 'pending' } },
    },
    select: { id: true, lastSeq: true },
  })
  const ready = chats.filter(({ id, lastSeq }) => {
    if ((replayThrough?.get(id) ?? 0) > lastSeq) return false
    replayThrough?.delete(id)
    return true
  })
  for (const [id, inputs] of await pendingProjectBatches(db, ready)) {
    try {
      const thread = await loadThread(db, id)
      if (
        !thread.chatOfProjectId ||
        thread.chatPause ||
        !canRecoverProjectInputs(thread.status) ||
        thread.controlledByMemberId ||
        thread.archivedAt ||
        thread.move ||
        (target.computerId && thread.computerId !== target.computerId) ||
        (await chatHeld(thread.workspaceId, thread.startedByMemberId))
      )
        continue
      await queueProjectInputs(
        db,
        thread,
        thread.startedByMemberId,
        randomUUID(),
        undefined,
        inputs,
      )
    } catch (error) {
      // One unavailable computer or missing responder must not prevent
      // other threads from reconnecting. Unreceived inputs stay pending.
      console.warn(`chat ${id}: could not recover pending inputs: ${describeError(error)}`)
    }
  }
}

// A message, answer or approval must not overtake an interrupted batch.
export async function resumeProjectInputs(
  db: ScopedDb,
  thread: Thread,
  memberId: string,
  commandId: string = randomUUID(),
) {
  if (
    thread.chatOfProjectId &&
    thread.lastSeq &&
    (thread.status === 'failed' || canRecoverProjectInputs(thread.status))
  )
    await queueProjectInputs(db, thread, memberId, 'pending-' + commandId)
}

async function queueProjectInputs(
  db: ScopedDb,
  thread: Thread,
  memberId: string,
  commandId: string,
  retryError?: string,
  recovered?: Awaited<ReturnType<typeof pendingProjectInputs>>,
) {
  const inputs = recovered ?? (await pendingProjectInputs(db, thread))
  if (inputs.length) {
    if (memberId !== thread.startedByMemberId)
      throw new HTTPException(403, { message: 'Only the owner can resume pending project work.' })
    // A retry can move to a new computer. Resolve every original responder
    // before dispatching anything, and preserve the order of the answers.
    const specs = new Map<string, Awaited<ReturnType<typeof specFor>>>()
    const projectInputs = inputs.map((item) => {
      if (!('queued' in item)) return item
      const { messageId, text, memberId, attachments, replyTo } = item.queued
      const [first, ...then] = responders(thread, text).map((t) => t.id)
      return {
        id: 'queued-' + messageId,
        teammateId: first!,
        input: {
          kind: 'queued' as const,
          messageId,
          text,
          memberId,
          replyTo,
          then,
          attachmentIds: attachments?.map((a) => a.id) ?? [],
        },
      }
    })
    for (const teammateId of projectInputs.flatMap(({ teammateId, input }) =>
      input.kind === 'queued' ? [teammateId, ...input.then] : [teammateId],
    )) {
      if (specs.has(teammateId)) continue
      const original = teammateIn(thread, teammateId)
      if (original.id !== teammateId)
        throw new HTTPException(409, {
          message: 'A teammate who asked for a decision is no longer in this thread.',
        })
      specs.set(teammateId, await specFor(db, thread, { teammate: original }))
    }
    // One durable command: a disconnect, cap or retry cannot cut the list in two.
    const [first, ...then] = specs.values()
    const sent = await hubs.get(thread.computer.workspaceId).dispatch(thread.computer, {
      type: 'thread.retry',
      commandId,
      projectInputs,
      thread: first!,
      ...(then.length ? { then } : {}),
      error: retryError,
      memberId,
    })
    if (sent === 'offline')
      throw new HTTPException(409, {
        message: 'That computer is offline. Start its runner and try again.',
      })
    return true
  }
  return false
}

/**
 * Try a thread's failed or usage-limit-paused turn again (POST /threads/:id/retry, a person;
 * bulk resume after usage returns; or Chief's daily pass in a person's name, src/chief-pass.ts,
 * whose commandId keeps it only while their pass is on): its latest turn event must be an error,
 * or a usage-limit pause (`account.switched` with no target) while the thread is paused. Throws
 * a 409 when there is nothing to try again, or the computer cannot.
 */
export async function retryThread(
  db: ScopedDb,
  scope: Scope,
  thread: Thread,
  memberId: string,
  commandId: string = randomUUID(),
) {
  if (thread.chatOfProjectId) {
    if (thread.startedByMemberId !== memberId)
      throw new HTTPException(403, { message: 'Only the owner can retry this project chat.' })
    await checkChat(thread)
  }
  // A side chat whose thread moved away tries nothing again on the old computer.
  const sideRefused = await sideChatRefusal(thread as Parameters<typeof sideChatRefusal>[0])
  if (sideRefused) throw new HTTPException(409, { message: sideRefused })
  const protocol = await hubs.get(thread.workspaceId).runnerProtocol(thread.computer.id)
  if (protocol !== undefined && protocol < RETRY_PROTOCOL)
    throw new HTTPException(409, {
      message: "This computer's Brigade is too old to try a turn again. Send a message instead.",
    })
  if (
    thread.chatOfProjectId &&
    canRecoverProjectInputs(thread.status) &&
    (await queueProjectInputs(db, thread, memberId, commandId))
  )
    return
  // The thread's latest turn event: an error, or a usage-limit pause, with the turn it ended before it.
  const [last, started] = await Promise.all([
    db.sessionEvent.findFirst({
      where: {
        sessionId: thread.id,
        ...(thread.chatOfProjectId ? { seq: { lte: thread.lastSeq } } : {}),
        type: {
          in: ['turn.started', 'turn.completed', 'error', 'message.user', 'account.switched'],
        },
      },
      orderBy: { seq: 'desc' },
      select: { data: true },
    }),
    db.sessionEvent.findFirst({
      where: { sessionId: thread.id, type: 'turn.started' },
      orderBy: { seq: 'desc' },
      select: { data: true },
    }),
  ])
  const lastEvent = last?.data as AgentEvent | undefined
  const usagePaused =
    thread.status === 'paused' &&
    lastEvent?.type === 'account.switched' &&
    !lastEvent.toAccountId &&
    lastEvent.reason === 'usage_limit'
  const retryError = usagePaused
    ? USAGE_LIMIT_RESUMED
    : lastEvent?.type === 'error'
      ? lastEvent.message.slice(0, 10_000)
      : null
  if (!retryError)
    throw new HTTPException(409, {
      message: 'There is nothing to try again: no turn failed or paused on a usage limit.',
    })
  // A manual retry can land on a new runner. Reconstruct only an input
  // that failed admission, never one the harness has already started.
  let unstarted
  const admissionError =
    thread.chatOfProjectId && lastEvent?.type === 'error' && lastEvent.beforeProjectTurn
      ? lastEvent
      : undefined
  if (admissionError) {
    if (await queueProjectInputs(db, thread, memberId, commandId, retryError)) return
    const input = await db.sessionEvent.findFirst({
      where: {
        sessionId: thread.id,
        seq: { lte: thread.lastSeq },
        type: {
          in: [
            'turn.started',
            'turn.completed',
            'control.changed',
            'message.user',
            'question.answered',
            'ticket.answered',
            'approval.resolved',
          ],
        },
      },
      orderBy: { seq: 'desc' },
      select: { data: true },
    })
    const boundary = input?.data as AgentEvent | undefined
    // A turn that did start may have failed later. Retry that turn normally
    // without re-sending the answer that originally started it.
    if (
      boundary &&
      boundary.type !== 'turn.started' &&
      'projectInputId' in boundary &&
      boundary.projectInputId
    )
      throw new HTTPException(409, { message: 'The teammate already received this decision.' })
    unstarted = unstartedInput(boundary, 'beforeProjectTurn')
  }
  const turn = started?.data as AgentEvent | undefined
  // A denied responder has no turn.started yet. The last started turn
  // may belong to a different harness and folder.
  const teammate = teammateIn(
    thread,
    admissionError?.teammateId ?? (turn?.type === 'turn.started' ? turn.teammateId : undefined),
  )
  const sent = await hubs.get(thread.computer.workspaceId).dispatch(thread.computer, {
    type: 'thread.retry',
    commandId,
    thread: await specFor(db, thread, { teammate }),
    error: retryError,
    ...(unstarted ? { unstarted } : {}),
    memberId,
  })
  if (sent === 'offline')
    throw new HTTPException(409, {
      message: 'That computer is offline. Start its runner and try again.',
    })
  // A side chat whose thread began moving while this was on its way: not sent (asOfNow).
  if ((thread as { side?: boolean }).side && (await commandExpired(commandId)))
    throw new HTTPException(409, {
      message:
        (await sideChatRefusal(thread as Parameters<typeof sideChatRefusal>[0])) ??
        'This side chat’s thread moved to another computer. Open a new side chat beside it there.',
    })
  if (usagePaused) {
    const resolved = await db.ticket.updateMany({
      where: { sessionId: thread.id, status: 'open', type: 'usage_limit' },
      data: { status: 'resolved', resolvedByMemberId: memberId, resolvedAt: new Date() },
    })
    if (resolved.count > 0) void hubs.get(thread.workspaceId).notifyList('tickets.updated')
  }
}

/** The member in control hands the thread back: the teammate continues, told their note and what changed. */
export async function handBack(
  db: ScopedDb,
  scope: Scope & { memberId: string },
  thread: Thread,
  note: string,
) {
  await db.session.updateMany({ where: { id: thread.id }, data: { controlledByMemberId: null } })
  const sent = await hubs.get(thread.computer.workspaceId).dispatch(thread.computer, {
    type: 'thread.handback',
    commandId: randomUUID(),
    thread: await specFor(db, thread, { requireUsage: false }),
    memberId: scope.memberId,
    note,
  })
  if (sent === 'offline')
    throw new HTTPException(409, {
      message: 'That computer is offline. Start its runner and try again.',
    })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'takeover.ended',
    target: { type: 'thread', id: thread.id },
  })
}

/**
 * A runner's title for a new thread. Kept only while the thread still has the
 * title it was suggested for: a person who renamed it meanwhile keeps theirs.
 */
export async function titleThread(
  runner: { computerId: string; organizationId: string; workspaceId: string },
  message: Extract<RunnerToApi, { type: 'thread.title' }>,
) {
  const db = scoped({ organizationId: runner.organizationId, workspaceId: runner.workspaceId })
  // A runner may only name threads on its own computer.
  const session = await db.session.findFirst({
    where: { id: message.sessionId, computerId: runner.computerId },
    select: { id: true, status: true, updatedAt: true },
  })
  if (!session) return
  // Not activity: the thread keeps its place in the list.
  const { count } = await db.session.updateMany({
    where: { id: session.id, title: message.from },
    data: { title: message.title, updatedAt: session.updatedAt },
  })
  if (count > 0)
    void hubs.get(runner.workspaceId).broadcast(threadUpdated(session.id, session.status))
}

/** Teammates answering one another stop after this many turns without a member's message. */
const MAX_TURNS_WITHOUT_MEMBER = 50

/**
 * A teammate's reply mentioned others in the thread: they answer next, as if a
 * member had asked them, within the caps and the chain limit.
 */
export async function handoffThread(
  runner: { computerId: string; organizationId: string; workspaceId: string },
  message: Extract<RunnerToApi, { type: 'thread.handoff' }>,
) {
  const scope: Scope = { organizationId: runner.organizationId, workspaceId: runner.workspaceId }
  const db = scoped(scope)
  // A runner may only hand on threads on its own computer.
  const session = await db.session.findFirst({
    where: { id: message.sessionId, computerId: runner.computerId },
  })
  if (!session || session.status === 'paused' || session.status === 'failed') return
  let thread = await loadThread(db, session.id)
  const inThread = new Set(thread.teammates.map((t) => t.teammateId))
  const from = thread.teammates.find((t) => t.teammateId === message.fromTeammateId)
  if (!from) return
  // The chief routes work: a teammate it mentions joins the thread to answer. Not in a playbook's
  // run: what started it is untrusted, and only a person brings another teammate in. Nor in its
  // daily pass for a person (src/chief-pass.ts), nor a decision thread of #724's: it only reads there.
  if (
    from.teammate.kind === 'chief' &&
    !session.playbookRunId &&
    !session.chiefDecisionId &&
    !session.chiefPassId
  ) {
    const joining = await db.teammate.findMany({
      where: {
        id: { in: message.teammateIds.filter((id) => !inThread.has(id)) },
        archivedAt: null,
      },
      select: { id: true },
    })
    if (joining.length > 0) {
      await joinThread(
        db,
        session.id,
        joining.map((t) => t.id),
      )
      thread = await loadThread(db, session.id)
      for (const t of joining) inThread.add(t.id)
    }
  }
  const ids = [...new Set(message.teammateIds)].filter(
    (id) => id !== message.fromTeammateId && inThread.has(id),
  )
  if (ids.length === 0) return
  const lastMember = await db.sessionEvent.findFirst({
    where: { sessionId: session.id, type: 'message.user' },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  })
  const turns = await db.sessionEvent.count({
    where: { sessionId: session.id, type: 'turn.started', seq: { gt: lastMember?.seq ?? 0 } },
  })
  if (turns >= MAX_TURNS_WITHOUT_MEMBER)
    return console.log(`thread ${session.id}: handoff stopped after ${turns} turns`)
  await audit({
    ...scope,
    actor: { type: 'teammate', id: message.fromTeammateId },
    action: 'thread.handed_off',
    target: { type: 'thread', id: session.id },
    data: { to: ids },
  })
  await promptThread(db, scope, thread, {
    text: '',
    memberId: null,
    teammateIds: ids,
    handoff: true,
  })
}

/** A check made with a thread's creation, under a lock (startThread's `guard`). */
export type StartGuard = {
  /** Bind the new worker to its task before either becomes visible. */
  undoAssignment?: (id: string) => Promise<boolean>
  assign?: (tx: import('./project-tasks.js').TaskTx, id: string) => Promise<string | null>
  lock: string
  /** Why it may not be made, or null; read through the transaction's client. */
  check: (tx: Pick<ScopedDb, 'session'>) => Promise<string | null>
}

type SessionRow = Awaited<ReturnType<ScopedDb['session']['findFirstOrThrow']>>

/**
 * session.create; with a guard, under its lock with its check, in one transaction: the check's
 * count and the row it adds commit together, on one connection, before the lock goes.
 */
async function createSession(
  db: ScopedDb,
  guard: StartGuard | undefined,
  args: { data: never },
): Promise<SessionRow> {
  if (!guard) return db.session.create(args)
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${guard.lock}, 0))`
    const why = await guard.check(tx)
    if (why) throw new HTTPException(409, { message: why })
    const thread = await tx.session.create(args)
    const error = await guard.assign?.(tx, thread.id)
    if (error) throw new HTTPException(409, { message: error })
    return thread
  })
}

/** The thread a child is started from: it takes who may see and write in it from there. */
type ParentThread = {
  id: string
  private: boolean
  othersMayPrompt: boolean
  /** A playbook run's thread: its children are part of the run. */
  playbookRunId?: string | null
  /** The thread at the top of its tree, when it is a sub-thread (Session.rootId). */
  rootId?: string | null
  /** It is a sub-thread itself: its own parent. */
  parentId?: string | null
}

/**
 * A child's columns (src/children.ts): out of the sidebar, shown in its parent, with its access,
 * in its parent's tree (rootId: the thread at the top; an older sub-thread has none, and its
 * parent is the top).
 */
const childOf = (
  parent: ParentThread,
  child: { teammateId: string; awaited: boolean; awaitUntil?: Date; wakeEach?: boolean },
) => ({
  parentId: parent.id,
  rootId: parent.rootId ?? parent.parentId ?? parent.id,
  parentTeammateId: child.teammateId,
  awaited: child.awaited,
  ...(child.awaitUntil ? { awaitUntil: child.awaitUntil } : {}),
  ...(child.wakeEach ? { wakeEach: true } : {}),
  private: parent.private,
  othersMayPrompt: parent.othersMayPrompt,
  ...(parent.playbookRunId ? { playbookRunId: parent.playbookRunId } : {}),
})

/**
 * Where a member's new thread runs when nothing else says (a list's lines handed over, a thread a
 * teammate starts for another on a computer that cannot run it): the workspace computer, else one
 * of their own machines that is online; the first where they have an account with usage left for
 * the teammate's harness and model (usableAccounts: its login's, or AI included's).
 */
export async function computerFor(
  db: ScopedDb,
  memberId: string,
  run: { harness: StoredHarness; model: string | null },
) {
  const { harness, model } = run
  const machines = await db.computer.findMany({
    where: { kind: 'member_machine', memberId },
    orderBy: { updatedAt: 'desc' },
  })
  const presence = machines.length
    ? await hubs.get(machines[0]!.workspaceId).presence(machines.map((c) => c.id))
    : {}
  const candidates = [
    ...(await db.computer.findMany({
      where: { kind: 'cloud', status: { in: ['running', 'stopped', 'starting'] } },
    })),
    ...machines.filter((c) => presence[c.id]?.online),
  ]
  // One with usage left first; else one whose accounts are out of usage, which a
  // new turn tries again (the plan may have been upgraded since).
  let fallback: (typeof candidates)[number] | undefined
  for (const computer of candidates) {
    const accounts = await usableAccounts(db, {
      memberId,
      computerId: computer.id,
      harness,
      model,
    })
    if (accounts.some((a) => !a.exhaustedUntil || a.exhaustedUntil <= new Date())) return computer
    if (accounts.length) fallback ??= computer
  }
  if (fallback) return fallback
  const name = loginName(loginOf(harness, model))
  throw new HTTPException(409, {
    message: candidates.length
      ? `No ${name} account you can use is ready on the computers it could run on. Add or sign in to one under Accounts.`
      : 'No computer is online to run it. Start your runner, or set up the cloud computer.',
  })
}

/**
 * A new thread with a fresh context, on the starting member's accounts. For a
 * trigger, the member who set it up; for a schedule, its owner; for a child,
 * its parent's starter. Throws when they have no usable account.
 */
export async function startThread(
  db: ScopedDb,
  scope: Scope,
  input: {
    teammate: { id: string; name: string; harness: StoredHarness; model: string | null }
    computer: { id: string }
    memberId: string
    accountId?: string | null
    title: string
    text: string
    /** Started by no one typing: an event, or a schedule's time. */
    origin?:
      | { kind: 'trigger'; triggerId: string; conversationKey?: string }
      /** With a parent: the run reports to that thread, as its child. */
      | {
          kind: 'schedule'
          scheduleId: string
          parent?: ParentThread
          parentTeammateId?: string
        }
      /** A teammate started it from its parent (start_child), which may wait for its report. */
      | {
          kind: 'child'
          parent: ParentThread
          byTeammateId: string
          awaited: boolean
          awaitUntil?: Date
          /** Each of its reports wakes its parent (start_child's wake `each`). */
          wakeEach?: boolean
          /** In a playbook's run: the teammate setting it works as, whose Apps alone it has. */
          playbookTeammate?: string | null
        }
    /**
     * A teammate started it for the member (start_thread): the first message is the teammate's,
     * not the member's, though the thread runs on the member's accounts.
     */
    byTeammateId?: string
    /** The thread that teammate started it from (start_thread), which may still write in it. */
    startedFromId?: string
    /** Uploaded by the member (or, for a trigger, taken from the event), given with the first message. */
    attachmentIds?: string[]
    /** The files came from a connection (a member's email to an agent), not the member's uploads. */
    connectorFiles?: boolean
    /** The list items it works on (docs/lists.md), linked before its first turn so the teammate knows. */
    listItemIds?: string[]
    /** The project it works in; its context comes with the first turn. */
    projectId?: string | null
    /** The mission it belongs to (docs/missions.md): one started from a mission's thread. */
    initiativeId?: string | null
    /** How hard its teammates think; none: the harness's default. */
    effort?: Effort | null
    /** The harness and model its teammate runs on in it (threadRun); none: the teammate's own. */
    run?: HarnessRun | null
    /** Shared browser profile active for this thread; none inherits the teammate's default. */
    browserProfileId?: string | null
    /** Explicitly forces the teammate's private browser, overriding its default shared profile. */
    browserPrivate?: boolean
    /** The playbook run it is the root thread of: out of the sidebar until a person takes part. */
    playbookRunId?: string
    /**
     * Started by a mailbox's rule or handed over from the Inbox: out of the sidebar until a
     * person takes part or it needs one (Session.quiet).
     */
    quiet?: boolean
    /** Its first prompt's stable id (promptThread's commandId). */
    commandId?: string
    /**
     * Whose request a teammate started it for (Session.askedByMemberId). Unset: the member
     * typing it, a child's parent's asker, or no one for an event's or a schedule's.
     */
    askedByMemberId?: string | null
    /**
     * The thread's id, chosen beforehand (a trigger's delivery keeps it with its claim): started
     * again after a restart cut it off, the thread it made then is taken up rather than a second.
     */
    id?: string
    /**
     * With `id`: the browser chose it, so a thread that has it already is never taken up as a
     * trigger's is (else a member could write in a thread not theirs by its id): making it fails.
     */
    fresh?: boolean
    /**
     * A member's own start (POST /threads), whose message goes back to them should it not start:
     * a thread made here that did not start is deleted rather than left failed.
     */
    dropUnstarted?: boolean
    /**
     * Chief's thread going through what waits on a person (src/chief-pass.ts): its pass. Its brief
     * is Brigade's, quoting what teammates wrote: not the person's word, and it summons nobody.
     */
    chiefPassId?: string
    /**
     * Handed on by a thread whose work goes on Chief's word (Session.chiefWordSeq): this one's
     * does too, from its start, and its App writes ask a person.
     */
    chiefWord?: boolean
    /**
     * Its row is made only if `check` finds nothing against it, under the advisory lock `lock`,
     * in one short transaction: a sub-thread under its tree's cap (src/children.ts). Refused, it
     * throws a 409 with what `check` said, and nothing is made.
     */
    guard?: StartGuard
    /** The original request and outcome expected of a delegated thread. */
    chatWork?: ChatWork
    /** The member's chat of this project (src/project-chat.ts), one per member and project. */
    chatOfProjectId?: string
  },
) {
  // Nor a new thread, before its row is made (members, triggers, schedules, teammates, children).
  await refuseWhileDeleting(scope.workspaceId)
  // Teammates the first message mentions answer after the starting one. A trigger's event is
  // untrusted, and a pass's brief quotes what others wrote: they summon nobody.
  const teammateIds = [
    input.teammate.id,
    ...(input.origin || input.chiefPassId ? [] : await mentionedTeammates(db, input.text)).filter(
      (id) => id !== input.teammate.id,
    ),
  ]
  // What its teammate runs on in it: the harness and model picked for it, else its own.
  const runs = input.run ?? input.teammate
  const [account] = await usableAccounts(db, {
    memberId: input.memberId,
    computerId: input.computer.id,
    harness: runs.harness,
    preferredId: input.accountId ?? null,
    model: runs.model,
  })
  if (!account) throw noAccount(loginOf(runs.harness, runs.model))
  const made =
    input.id && !input.fresh ? await db.session.findFirst({ where: { id: input.id } }) : null
  const created =
    made ??
    (await createSession(db, input.guard, {
      data: {
        ...(input.id ? { id: input.id } : {}),
        teammateId: input.teammate.id,
        startedByMemberId: input.memberId,
        askedByMemberId:
          input.askedByMemberId !== undefined
            ? input.askedByMemberId
            : input.origin?.kind === 'child'
              ? await askedBy(db, input.origin.parent.id)
              : input.origin || input.byTeammateId
                ? null
                : input.memberId,
        computerId: input.computer.id,
        accountId: account.id,
        title: input.title.slice(0, 120),
        ...(input.startedFromId ? { startedFromId: input.startedFromId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.chatWork ? { chatWork: input.chatWork } : {}),
        ...(input.chatOfProjectId ? { chatOfProjectId: input.chatOfProjectId } : {}),
        ...(input.initiativeId ? { initiativeId: input.initiativeId } : {}),
        // A new thread thinks at Max unless told otherwise: null is Default, chosen on purpose.
        effort: input.effort === undefined ? 'max' : input.effort,
        ...(input.run ? { harness: input.run.harness, model: input.run.model } : {}),
        ...(input.browserPrivate
          ? { browserProfileId: null, browserPrivate: true }
          : input.browserProfileId
            ? { browserProfileId: input.browserProfileId, browserPrivate: false }
            : {}),
        ...(input.playbookRunId ? { playbookRunId: input.playbookRunId } : {}),
        ...(input.quiet ? { quiet: true } : {}),
        ...(input.chiefPassId ? { chiefPassId: input.chiefPassId } : {}),
        ...(input.chiefWord ? { chiefWordSeq: 0 } : {}),
        ...(input.origin?.kind === 'trigger'
          ? {
              origin: 'trigger',
              triggerId: input.origin.triggerId,
              conversationKey: input.origin.conversationKey ?? null,
            }
          : input.origin?.kind === 'schedule'
            ? {
                origin: 'schedule',
                scheduleId: input.origin.scheduleId,
                ...(input.origin.parent
                  ? childOf(input.origin.parent, {
                      teammateId: input.origin.parentTeammateId ?? input.teammate.id,
                      awaited: false,
                    })
                  : {}),
              }
            : input.origin?.kind === 'child'
              ? {
                  origin: 'child',
                  ...childOf(input.origin.parent, {
                    teammateId: input.origin.byTeammateId,
                    awaited: input.origin.awaited,
                    ...(input.origin.awaitUntil ? { awaitUntil: input.origin.awaitUntil } : {}),
                    ...(input.origin.wakeEach ? { wakeEach: true } : {}),
                  }),
                  ...(input.origin.playbookTeammate
                    ? { playbookTeammate: input.origin.playbookTeammate }
                    : {}),
                }
              : {}),
      } as never,
    }))
  /**
   * With `dropUnstarted`, a thread made here that did not start goes, rather than stay failed
   * in the sidebar and what waits on the member: its message is given back to them. Not one
   * whose prompt was kept for its computer, which may still run it. True once it has gone.
   */
  const dropUnstarted = async () => {
    if (!made && input.guard?.undoAssignment) {
      const dropped = await input.guard.undoAssignment(created.id)
      if (dropped) void hubs.get(scope.workspaceId).broadcast(threadUpdated(created.id, 'deleted'))
      return dropped
    }
    if (!input.dropUnstarted || made) return false
    try {
      if (await db.runnerCommand.count({ where: { sessionId: created.id } })) return false
      // Its files were never its own: the member's still, to send again.
      await db.threadAttachment.deleteMany({ where: { sessionId: created.id } })
      // Not at work (deleteThread refuses a thread starting): it never was.
      await db.session.updateMany({ where: { id: created.id }, data: { status: 'failed' } })
      await deleteThread(db, scope, { type: 'member', id: input.memberId }, created.id)
      void hubs.get(scope.workspaceId).broadcast(threadUpdated(created.id, 'deleted'))
      return true
    } catch (error) {
      // Left failed, as it was before: the member can delete it.
      console.warn(`thread ${created.id}: did not start, nor go: ${describeError(error)}`)
      return false
    }
  }
  try {
    // Each step below is a trip to the database: what does not wait on another goes with it,
    // and each has settled before a failure is acted on (the thread may go: dropUnstarted).
    const [joined, linked, attached] = await Promise.allSettled([
      joinThread(db, created.id, teammateIds),
      input.listItemIds?.length
        ? db.listItemThread.createMany({
            data: input.listItemIds.map((itemId) => ({ itemId, sessionId: created.id })) as never,
            skipDuplicates: true,
          })
        : null,
      attachToThread(
        db,
        scope,
        created.id,
        input.attachmentIds ?? [],
        input.origin || input.connectorFiles ? null : { memberId: input.memberId },
      ).catch(async (error: unknown) => {
        await db.session.updateMany({ where: { id: created.id }, data: { status: 'failed' } })
        throw error
      }),
    ])
    for (const step of [joined, linked]) if (step.status === 'rejected') throw step.reason
    if (attached.status === 'rejected') throw attached.reason
    const { refs: attachments, created: links } = attached.value
    const started = made
      ? Promise.resolve()
      : audit({
          ...scope,
          actor: !input.origin
            ? input.byTeammateId
              ? { type: 'teammate', id: input.byTeammateId }
              : input.chiefPassId
                ? { type: 'system', id: `chief-pass:${input.chiefPassId}` }
                : { type: 'member', id: input.memberId }
            : input.origin.kind === 'trigger'
              ? { type: 'system', id: `trigger:${input.origin.triggerId}` }
              : input.origin.kind === 'schedule'
                ? { type: 'system', id: `schedule:${input.origin.scheduleId}` }
                : { type: 'teammate', id: input.origin.byTeammateId },
          action: 'thread.started',
          target: { type: 'thread', id: created.id },
          track: {
            origin:
              input.origin?.kind ??
              (input.chiefPassId
                ? 'chief_pass'
                : input.quiet
                  ? 'email'
                  : input.byTeammateId
                    ? 'teammate'
                    : 'member'),
            harness: runs.harness,
          },
          data: {
            teammateId: input.teammate.id,
            computerId: input.computer.id,
            accountId: account.id,
            ...(input.origin?.kind === 'trigger' ? { triggerId: input.origin.triggerId } : {}),
            ...(input.origin?.kind === 'schedule' ? { scheduleId: input.origin.scheduleId } : {}),
            ...(input.origin && 'parent' in input.origin && input.origin.parent
              ? { parentId: input.origin.parent.id }
              : {}),
          },
        })
    const [, thread] = await Promise.all([started, loadThread(db, created.id)])
    const outcome = await promptThread(
      db,
      scope,
      thread,
      {
        text: input.text,
        memberId: input.origin || input.byTeammateId || input.chiefPassId ? null : input.memberId,
        teammateIds,
        attachments,
      },
      // A member's thread gets a better title than its first line; an event's or a schedule's keeps its own.
      {
        isNew: true,
        ...(input.origin || input.chiefPassId || input.chatOfProjectId
          ? {}
          : { nameThread: created.title }),
        ...(input.commandId ? { commandId: input.commandId } : {}),
      },
    ).catch(async (error: unknown) => {
      // E.g. a mentioned teammate's harness has no account: the thread never ran. Its files leave
      // it, as a message's do (promptWithAttachments): they can be sent again.
      await Promise.all([
        db.session.updateMany({ where: { id: thread.id }, data: { status: 'failed' } }),
        detach(db, links),
      ])
      throw error
    })
    if (outcome === 'offline') {
      await Promise.all([
        db.session.updateMany({ where: { id: thread.id }, data: { status: 'failed' } }),
        detach(db, links),
      ])
      if (await dropUnstarted()) return { thread, outcome }
    }
    // Every dashboard lists it now, rather than once its runner first reports (seconds later, a
    // session to start): the sidebar, its parent's sub-threads. As it is now: its runner may
    // have reported already.
    const now = await db.session.findFirst({ where: { id: thread.id }, select: { status: true } })
    if (now) void hubs.get(scope.workspaceId).broadcast(threadUpdated(thread.id, now.status))
    return { thread, outcome }
  } catch (error) {
    // A lost hub reply may still leave a worker running. Only compensate
    // an assignment on an explicit refusal, never on an ambiguous timeout.
    if (!input.guard?.undoAssignment || error instanceof HTTPException) await dropUnstarted()
    throw error
  }
}

/**
 * A message with files: they join the thread, then the prompt goes. When it
 * cannot reach the computer, the files leave the thread again so they can be sent once more.
 */
export async function promptWithAttachments(
  db: ScopedDb,
  scope: Scope,
  thread: Thread,
  prompt: Omit<Prompt, 'attachments'> & { attachmentIds: string[] },
  check: { memberId: string } | null,
  options: { commandId?: string; taskAnswer?: ThreadPrompt['taskAnswer'] } = {},
) {
  const { attachmentIds, ...rest } = prompt
  const { refs, created } = await attachToThread(db, scope, thread.id, attachmentIds, check)
  // The thread's spec lists every file in it, these included.
  try {
    const outcome = await promptThread(db, scope, thread, { ...rest, attachments: refs }, options)
    if (outcome === 'offline') await detach(db, created)
    return outcome
  } catch (error) {
    await detach(db, created)
    throw error
  }
}
