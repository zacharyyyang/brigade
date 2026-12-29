// A runner's messages, as its workspace's hub takes them (src/hub/workspace-hub.ts): one at a
// time per connection, in the order sent. Runs in the hub, wherever that is: the API's process,
// or the workspace's Durable Object (docs/workspace-hubs-plan.md).
import {
  BACKUP_PROTOCOL,
  DIRECT_UPLOAD_PROTOCOL,
  MIN_PROTOCOL_VERSION,
  RESUME_PROTOCOL,
  RETRY_RECOVER_WINDOW_MS,
  RETRY_RESUME_PROTOCOL,
  SIDE_CHAT_PROTOCOL,
  PROJECT_CHAT_PROTOCOL,
  TURN_MEMORY_SOURCE,
  TURN_PREPARING_SOURCE,
  TURN_WAITING_SOURCE,
  RunnerToApi,
  type AgentEvent,
  type ApiToRunner,
  type SequencedEvent,
} from '@brigade/contracts'
import { trackAccountConnected, trackSignInFailed, trackTurns } from '../analytics.js'
import { handlePreviewCall, handlePreviewExpose, notePreviewEvents } from '../app-previews.js'
import { audit } from '../audit.js'
import { alignChief } from '../chief-harness.js'
import { noteChildEvents, noteFollowedEvents } from '../children.js'
import { noteChiefAnswered } from '../chief-answers.js'
import { notePassEvents } from '../chief-pass.js'
import { ensureSetup, giveHomesBackOnceRestored, stopWithoutPlan } from '../cloud.js'
import { onRestored, restoreFor } from '../cloud-replace.js'
import { handleConnectorCall } from '../connector-calls.js'
import { handleCredentialRequest } from '../credentials.js'
import { Prisma, prisma, scoped } from '../db.js'
import { beingDeleted } from '../deletion-fence.js'
import { noteAbuse } from '../computer-abuse.js'
import { noteDisk } from '../computer-disk.js'
import { keepFilesApart } from '../event-files.js'
import { choicesAfter } from '../choices-waiting.js'
import { countEvents } from '../event-volume.js'
import { maskSecretsIn } from '../secrets.js'
import { dropDeadWaiters, type Live } from '../held-calls.js'
import type { Session } from '../generated/prisma/client.js'
import type { SessionStatus } from '../generated/prisma/enums.js'
import { bringBackFromLater } from '../later.js'
import { reopenThread } from '../thread-done.js'
import { handleLibraryCall, handleMemoryTidy, handleMemoryUpdate } from '../library-calls.js'
import {
  endLogin,
  LOGIN_AWAY_RETRY_MS,
  loginById,
  loginsLost,
  loginsOnComputer,
  updateLogin,
  type PendingLogin,
} from '../logins.js'
import { noteMailLeft, noteThreadFailed } from '../mail/outcomes.js'
import { noteGoalTurnEnded, noteMeasured } from '../goals.js'
import { scheduleParentDecision } from '../parent-decision.js'
import { fireNow } from '../wakeups.js'
import { movesOn, onReleased } from '../move.js'
import { noteChatEvents, noteQuietTurns } from '../project-chat.js'
import { catchUpMissed } from '../offline-runs.js'
import { noteFailure } from '../ops/failures.js'
import { noteDryRunEvents } from '../playbook-dry-runs.js'
import { handlePreviewMachine } from '../preview-machines.js'
import { messagesToRequeue, retriesToResume, turnsToResume } from '../recovery.js'
import { runnerBundle } from '../routes/runner-install.js'
import { handleScheduleCall } from '../schedules.js'
import { noteAiConnected } from '../trial.js'
import { packCommand, takesParts } from '../spec-parts.js'
import { readableEvents, storableForms, storableJson } from '../storable-json.js'
import { handleTaskCall } from '../legacy-tasks.js'
import { noteLoggedResponses, noteTokenUsage, noteUsageRun } from '../usage.js'
import {
  canRecoverProjectInputs,
  handoffThread,
  recoverProjectInputs,
  titleThread,
} from '../work.js'
import type { RunnerConn } from './host.js'
import {
  failureCounted,
  NOTE_RETRY_MS,
  noteEvents,
  noteTurnsEnded,
  pauseCounted,
  queuedMessagesOn,
  statusAfter,
  syncMachineLogins,
  withTeammateIds,
} from './thread-events.js'
import type { WorkspaceHub } from './workspace-hub.js'

/** How stale the heard time kept with a runner's socket may be: well under SILENT_MS. */
export const HEARD_KEEP_MS = 15_000

/** The runner a connection is, as the modules it calls name it. */
const runnerOf = (conn: RunnerConn) => ({
  id: conn.runnerId,
  computerId: conn.computerId,
  organizationId: conn.organizationId,
  workspaceId: conn.workspaceId,
})

/** A runner's message: heard now, taken once those before it are. */
export function onRunnerMessage(hub: WorkspaceHub, conn: RunnerConn, raw: string) {
  // A connection its hub forgot (a Mac that slept past SILENT_MS) talks on, awake, before it
  // hears the close: its acks would be lost, and its stale events.waiting would alert for
  // threads whose events were all stored. Closed again: it connects anew and says it all there.
  if (conn.forgotten) {
    conn.socket.close(1001, 'forgotten while silent')
    return conn.queue
  }
  conn.heardAt = Date.now()
  if (conn.heardAt - (conn.heardKept ?? 0) >= HEARD_KEEP_MS) {
    conn.heardKept = conn.heardAt
    hub.host.persist(conn)
  }
  conn.queue = conn.queue
    .then(() => handle(hub, conn, raw))
    .catch((error) => console.error('runner message failed', error))
  return conn.queue
}

/** A runner's connection closed: what waited on it is told, unless another took over. */
export function onRunnerClose(hub: WorkspaceHub, conn: RunnerConn) {
  if (!hub.runnerClosed(conn)) return
  const { computerId } = conn
  // Calls held for a person stop waiting on this connection: their result goes to the thread.
  dropDeadWaiters()
  // Its threads' events wait on it now, as its computer shows: it says again once back.
  const waited = hub.forgetEventsWaiting(computerId)
  if (waited.length) void hub.broadcastEventsWaiting(waited).catch(console.error)
  hub.broadcastComputer(computerId)
  // A thread waiting to leave it leaves without its folders.
  void movesOn(computerId).catch(console.error)
  // A sign-in under way there waits for it to come back, for a while (giveUpLoginsAway).
  hub.watchLoginsAway(computerId)
}

/**
 * The runner of a computer that had sign-ins under way stayed away (LOGIN_AWAY_MS): they are
 * given up, their accounts need a sign-in again, and their pages say why. Never left signing in
 * for as long as the computer stays off.
 */
/** A sign-in's link and code, to tell the same one said again. */
const promptKey = (message: { url: string; userCode?: string }) =>
  `${message.url} ${message.userCode ?? ''}`

export async function giveUpLoginsAway(hub: WorkspaceHub, computerId: string, loginId?: string) {
  const logins = [...loginsOnComputer(computerId)].filter((l) => !loginId || l.loginId === loginId)
  for (const { loginId: id } of logins) {
    // Back meanwhile: its hello said which go on. Checked again after each write.
    if (hub.runners.has(computerId)) return
    // Ended meanwhile, or its outcome is being written (noteLogin), which ends it.
    const login = loginById(id)
    if (!login || login.finishing) continue
    // Its row first: one not written keeps its sign-in, and that sign-in alone is tried again
    // soon (its own timer: a newer sign-in on the computer keeps its full wait), rather than say
    // "signing in" for good with nothing left to end it.
    try {
      await prisma.account.updateMany({
        where: { id: login.accountId, status: 'signing_in' },
        data: { status: 'needs_sign_in' },
      })
    } catch (error) {
      console.error(`giving up the sign-in of ${login.accountId} failed`, error)
      hub.host.schedule(`logins:${computerId}:${login.loginId}`, LOGIN_AWAY_RETRY_MS)
      continue
    }
    endLogin(login.loginId)
    trackSignInFailed(login, 'offline')
    hub.sendToMember(login.memberId, {
      type: 'account.login',
      accountId: login.accountId,
      state: 'failed',
      error: 'The computer went offline during sign-in. Sign in again once it is back online.',
    })
  }
}

async function handle(hub: WorkspaceHub, conn: RunnerConn, raw: string) {
  const runner = runnerOf(conn)
  const send = (message: ApiToRunner) => hub.send(conn, message)
  const json = JSON.parse(raw) as { callId?: unknown }
  const parsed = RunnerToApi.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    console.warn('bad runner message', issue)
    const events = conn.protocolVersion !== undefined && readableEvents(json)
    if (events) return storeAll(hub, conn, events)
    // A call the runner waits on is answered, or the teammate's tool would wait forever.
    if (typeof json?.callId === 'string')
      send({
        type: 'connector.result',
        callId: json.callId,
        ok: false,
        error: `Brigade could not read this call (${issue?.path.join('.') || 'message'}: ${issue?.message}). Try again differently.`,
      })
    return
  }
  const message = parsed.data

  if (message.type === 'hello') return hello(hub, conn, message)
  if (message.type === 'machine.logins') return machineLoginsFound(hub, conn, message.logins)
  if (conn.protocolVersion === undefined) return // must say hello first
  // Heard, which is all they say (onRunnerMessage).
  if (message.type === 'heartbeat' || message.type === 'keepalive') return
  if (message.type === 'runner.restarting') {
    // Its threads say their computer is restarting, rather than look at work.
    return hub.noteRestarting(runner.computerId, conn.protocolVersion)
  }

  if (message.type === 'events.waiting') return noteEventsWaiting(hub, conn, message.threads)
  if (message.type === 'account.identity') return noteIdentity(hub, conn, message)

  if (message.type === 'command.ack') {
    const { ackCommands } = await import('../runner-commands.js')
    return ackCommands(runner.computerId, message.commandIds)
  }

  // An answer to a request waiting on it (askRunner): file reads, previews, backups…
  if (hub.answered(runner.computerId, message)) return

  if (message.type === 'computer.restored')
    return onRestored(runner, message).catch((error) =>
      console.error(`restore report from ${runner.computerId} failed`, error),
    )

  if (message.type === 'abuse')
    return noteAbuse(runner, message).catch((error) =>
      console.error(`abuse report from ${runner.computerId} failed`, error),
    )

  if (message.type === 'disk')
    return noteDisk(runner, message).catch((error) =>
      console.error(`disk report from ${runner.computerId} failed`, error),
    )

  if (message.type === 'events') return storeAll(hub, conn, message.events)

  // A goal's command measurement, run on the computer (src/goals.ts).
  if (message.type === 'goal.measured')
    return noteMeasured(runner, message).catch((error) =>
      console.error(`goal measurement from ${runner.computerId} failed`, error),
    )

  if (
    message.type === 'account.login.progress' ||
    message.type === 'account.login.prompt' ||
    message.type === 'account.login.done'
  )
    return noteLogin(hub, conn, message)

  // A call held for a person hears its result on this connection while it is still the computer's.
  const live: Live = { computerId: runner.computerId, connectionId: conn.id }
  const failed = (callId: string) => (error: unknown) =>
    send({
      type: 'connector.result',
      callId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })

  if (message.type === 'credential.request') {
    // May wait for a person, like a connector call.
    void handleCredentialRequest(runner, message, send, { live }).catch(failed(message.callId))
    return
  }

  if (message.type === 'task.call') {
    void handleTaskCall(runner, message, send).catch(failed(message.callId))
    return
  }

  if (message.type === 'schedule.call') {
    void handleScheduleCall(runner, message, send, { live }).catch(failed(message.callId))
    return
  }

  if (message.type === 'library.call') {
    void handleLibraryCall(runner, message, send).catch(failed(message.callId))
    return
  }

  if (message.type === 'memory.update') {
    void handleMemoryUpdate(runner, message).catch((error) =>
      console.warn(`runner ${runner.id}: memory update failed: ${String(error)}`),
    )
    return
  }

  if (message.type === 'memory.tidy') {
    void handleMemoryTidy(runner, message).catch((error) =>
      console.warn(`runner ${runner.id}: memory tidy failed: ${String(error)}`),
    )
    return
  }

  if (message.type === 'thread.title') {
    void titleThread(runner, message).catch((error) =>
      console.warn(`runner ${runner.id}: thread title failed: ${String(error)}`),
    )
    return
  }

  if (message.type === 'usage.responses') {
    // Answered once kept: the runner then moves past them in its logs, else reads them again.
    void noteLoggedResponses(runner, message.responses).then(
      () => send({ type: 'connector.result', callId: message.callId, ok: true }),
      (error: unknown) => {
        console.warn(`runner ${runner.id}: usage of a turn's responses not kept: ${String(error)}`)
        send({
          type: 'connector.result',
          callId: message.callId,
          ok: false,
          error: 'Usage not kept; it is sent again later',
        })
      },
    )
    return
  }

  if (message.type === 'usage.run') {
    void noteUsageRun(runner, message).catch((error) =>
      console.warn(
        `runner ${runner.id}: usage of a ${message.kind} run not kept: ${String(error)}`,
      ),
    )
    return
  }

  if (message.type === 'thread.handoff') {
    // Sent when the teammate's turn ends; caps and the chain limit are checked there.
    void handoffThread(runner, message).catch((error) =>
      console.warn(`runner ${runner.id}: handoff failed: ${String(error)}`),
    )
    return
  }

  if (message.type === 'connector.call') {
    // Long-running (it may wait for a person): do not block the runner's other messages.
    void handleConnectorCall(runner, message, send, { live }).catch(failed(message.callId))
    return
  }

  if (message.type === 'preview.call') {
    void handlePreviewCall(runner, message, send).catch(failed(message.callId))
    return
  }

  if (message.type === 'preview.expose') {
    void handlePreviewExpose(runner, message, send).catch(failed(message.callId))
    return
  }

  if (message.type === 'preview.machine') {
    // A command running on the thread's machine keeps the runner's computer up, as a running
    // thread does: the runner follows it there and brings its files back.
    if (message.action === 'touch' && message.busy) hub.touch(runner.computerId)
    void handlePreviewMachine(runner, message, send).catch(failed(message.callId))
    return
  }

  if (message.type === 'thread.release.result') return onReleased(runner, message)

  if (message.type === 'terminal.output' || message.type === 'terminal.exit') {
    const relay = hub.terminalOf(message.terminalId)
    if (!relay || relay.terminal.computerId !== runner.computerId) return
    if (message.type === 'terminal.exit') hub.removeTerminal(relay.conn, message.terminalId)
    hub.send(relay.conn, message)
    return
  }

  if (message.type === 'device.screen' || message.type === 'device.input.closed') {
    const relay = hub.deviceStreamOf(message.streamId)
    if (!relay || relay.stream.computerId !== runner.computerId) return
    if (message.type === 'device.input.closed') hub.removeDeviceStream(relay.conn, message.streamId)
    hub.send(relay.conn, message)
    return
  }

  if (message.type === 'device.peer.expired') {
    const relay = hub.devicePeerOf(message.peerSessionId)
    if (!relay || relay.peer.computerId !== runner.computerId) return
    hub.removeDevicePeer(relay.conn, message.peerSessionId)
    hub.send(relay.conn, message)
    return
  }

  if (message.type === 'command.failed')
    console.warn(`runner ${runner.id}: command ${message.commandId} failed: ${message.error}`)
}

/** A runner said hello: it is its computer's connection now, and is told what to carry on. */
async function hello(
  hub: WorkspaceHub,
  conn: RunnerConn,
  message: Extract<RunnerToApi, { type: 'hello' }>,
) {
  const runner = runnerOf(conn)
  const send = (m: ApiToRunner) => hub.send(conn, m)
  const bundle = (await runnerBundle()) ?? undefined
  if (message.protocolVersion < MIN_PROTOCOL_VERSION) {
    send({
      type: 'update.required',
      minProtocolVersion: MIN_PROTOCOL_VERSION,
      ...(bundle ? { bundle } : {}),
    })
    conn.socket.close(4000, 'update required')
    return
  }
  conn.protocolVersion = message.protocolVersion
  if (message.startedAt) conn.startedAt = message.startedAt
  if (message.bundle) conn.bundle = message.bundle
  if (bundle) conn.offered = bundle
  // Back from an update: what waited for it is sent below (flushQueue).
  hub.takeOver(conn)
  // Back before its sign-ins were given up (watchLoginsAway): its hello says below which go on.
  // Only while it is the computer's connection, and before anything awaited: one that closes
  // during this hello schedules the timer again (onRunnerClose), which nothing here cancels.
  if (hub.runners.get(runner.computerId) === conn) hub.host.cancel(`logins:${runner.computerId}`)
  await prisma.runner.update({
    where: { id: runner.id },
    data: {
      // The installed bundle tells builds apart; the package version does not change.
      version: message.bundle
        ? `${message.version}+${message.bundle.slice(0, 12)}`
        : message.version,
      protocolVersion: message.protocolVersion,
      platform: message.platform,
      lastSeenAt: new Date(),
    },
  })
  const computer = await prisma.computer.update({
    where: { id: runner.computerId },
    data: {
      status: 'running',
      // Runners linked before machine IDs say theirs here, so a later link finds this computer.
      ...(message.machineId ? { machineId: message.machineId } : {}),
    },
  })
  // Its workspace's plan ended meanwhile (src/billing.ts): stopped, not given work.
  if (await stopWithoutPlan(computer).catch(() => false)) return
  // Previews its previous process ran are gone (app-previews.ts): lists that mark them
  // (the sidebar's threads, pull requests) fetch again.
  if (message.startedAt) hub.notifyList('pulls.updated')
  // A cloud computer set up by an older bootstrap gets the current root setup.
  // Then, once a resumed one's disk is all there, its teammates' homes are theirs again,
  // with the setup's helper.
  if (computer.kind === 'cloud')
    void ensureSetup(computer, message.setup)
      .catch((error) => console.error(`setup on ${computer.id} failed`, error))
      .then(() => giveHomesBackOnceRestored(computer))
      .catch((error) => console.error(`giving homes back on ${computer.id} failed`, error))
  if (computer.kind === 'member_machine' && computer.memberId && message.machineLogins) {
    await syncMachineLogins(
      computer,
      computer.memberId,
      message.machineLogins,
      message.signIns ? new Set(message.signIns) : undefined,
    )
    // A login found here may be the workspace owner's only one: their Chief runs on it.
    if (await alignChief(computer.workspaceId, computer.memberId))
      hub.notifyList('teammates.updated')
  }
  // A runner that reconnects has lost any sign-in it was not still running (a restart, or one
  // too old to say). Those this hub never knew (it restarted meanwhile) end too: an account is
  // never left signing in. Sign-ins queued while waking are kept for flushQueue below.
  const known = new Set(loginsOnComputer(runner.computerId).map((l) => l.accountId))
  await prisma.account.updateMany({
    where: {
      computerId: runner.computerId,
      status: 'signing_in',
      ...(known.size ? { id: { notIn: [...known] } } : {}),
    },
    data: { status: 'needs_sign_in' },
  })
  const keptSignIns = [...(message.signIns ?? []), ...hub.queuedLoginIds(runner.computerId)]
  for (const login of loginsLost(runner.computerId, keptSignIns)) {
    endLogin(login.loginId)
    await prisma.account.updateMany({
      where: { id: login.accountId, status: 'signing_in' },
      data: { status: 'needs_sign_in' },
    })
    trackSignInFailed(login, 'restarted')
    hub.sendToMember(login.memberId, {
      type: 'account.login',
      accountId: login.accountId,
      state: 'failed',
      error: 'The computer restarted during sign-in. Sign in again.',
    })
  }
  // Turns and queued messages a restart may have cut off: the runner continues those it
  // lost (an older one closes and cancels them). Waiting threads too: a turn waiting on
  // a connector call's approval was still running there.
  // Its workspace is being deleted (src/deletion-fence.ts): nothing goes on, and nothing is
  // dropped either. Told of no thread, the runner neither resumes, requeues, cancels nor
  // closes one; its queued messages stay as they are, for a hello once the deletion failed.
  const fenced = await beingDeleted(runner.workspaceId)
  if (fenced !== Boolean(conn.heldBack)) {
    conn.heldBack = fenced
    hub.host.persist(conn)
  }
  // The runner must understand the lead's tools and admission check.
  // Keep chat turns and queued work for a compatible connection.
  const oldForChats = message.protocolVersion < PROJECT_CHAT_PROTOCOL
  const compatible = oldForChats ? { chatOfProjectId: null } : {}
  const recoverable = await prisma.session.findMany({
    where: {
      ...compatible,
      computerId: runner.computerId,
      OR: [
        { status: { in: ['running', 'waiting'] } },
        // A decision may arrive before the turn that asked finishes.
        // Let the runner check for a cut-off turn before taking the
        // answer, without closing an already finished turn as interrupted.
        {
          chatOfProjectId: { not: null },
          status: 'starting',
          lastSeq: { gt: 0 },
          archivedAt: null,
        },
        { chatOfProjectId: { not: null }, archivedAt: null, status: { in: ['failed', 'paused'] } },
      ],
    },
    select: { id: true, status: true, side: true, chatOfProjectId: true },
  })
  const inProgress = recoverable.filter(
    (s) => s.status === 'running' || s.status === 'waiting' || s.status === 'starting',
  )
  conn.replayThrough =
    message.replayThrough && new Map(message.replayThrough.map((e) => [e.sessionId, e.seq]))
  // Even with an empty outbox the runner may have lost the messages
  // behind an active, failed or usage-paused turn. Only active turns
  // go in welcome. The others drain their backlog once Retry finishes.
  for (const chat of recoverable)
    if (chat.chatOfProjectId && chat.status !== 'waiting' && !conn.replayThrough?.has(chat.id))
      conn.replayThrough?.set(chat.id, 0)
  const runningThreads = new Set(inProgress.filter((s) => s.status === 'running').map((s) => s.id))
  // The crash may also have cut a turn off before its start reached us.
  // Resume it with its own responder, subject to the same scope and holds.
  const interrupted = new Map<string, string>()
  const starts = new Map(
    message.replayThrough?.flatMap((e) =>
      e.started && e.started.seq <= e.seq ? [[e.sessionId, e.started] as const] : [],
    ),
  )
  if (!fenced && !oldForChats && starts.size) {
    const chats = await prisma.session.findMany({
      where: {
        id: { in: [...starts.keys()] },
        computerId: runner.computerId,
        chatOfProjectId: { not: null },
      },
      select: { id: true, lastSeq: true },
    })
    for (const chat of chats) {
      const start = starts.get(chat.id)!
      if (start.seq <= chat.lastSeq) continue
      // A newer start also supersedes a different responder still
      // shown as running. If it cannot resume, closeLost closes it.
      interrupted.set(chat.id, start.teammateId)
      runningThreads.add(chat.id)
    }
  }
  // A runner too old for side chats (ThreadSpec.side) resumes none and is handed none of their
  // queued messages: it would run one in a folder of its own, without its thread's conversation.
  // A turn it had is still closed as interrupted (runningThreads), which runs nothing; queued
  // messages wait for a runner that runs them, as their kept commands do (WorkspaceHub.sendKept).
  const oldForSides = message.protocolVersion < SIDE_CHAT_PROTOCOL
  const unsupported =
    oldForSides || oldForChats
      ? new Set(
          (
            await prisma.session.findMany({
              where: {
                computerId: runner.computerId,
                OR: [
                  ...(oldForSides ? [{ side: true }] : []),
                  ...(oldForChats ? [{ chatOfProjectId: { not: null } }] : []),
                ],
              },
              select: { id: true },
            })
          ).map((s) => s.id),
        )
      : undefined
  const queuedMessages = (await queuedMessagesOn(runner.computerId)).filter(
    (q) => !unsupported?.has(q.sessionId),
  )
  const resumes = message.protocolVersion >= RESUME_PROTOCOL
  const retryCandidates =
    !fenced && message.protocolVersion >= RETRY_RESUME_PROTOCOL
      ? await prisma.session.findMany({
          where: {
            ...compatible,
            computerId: runner.computerId,
            status: 'failed',
            archivedAt: null,
            controlledByMemberId: null,
            move: { equals: Prisma.DbNull },
            updatedAt: { gte: new Date(Date.now() - RETRY_RECOVER_WINDOW_MS) },
          },
          select: { id: true, side: true },
        })
      : []
  const requeue = resumes && !fenced ? await messagesToRequeue(runner, queuedMessages) : undefined
  const retries =
    retryCandidates.length > 0
      ? await retriesToResume(
          runner,
          retryCandidates.filter((s) => !(oldForSides && s.side)).map((s) => s.id),
          new Set([...interrupted.keys(), ...(requeue ?? []).map((p) => p.thread.sessionId)]),
        )
      : undefined
  // The new VM of a replacement puts back what the old one had, before anything runs.
  const restore =
    computer.kind === 'cloud' && message.protocolVersion >= BACKUP_PROTOCOL
      ? await restoreFor(runner.computerId)
      : undefined
  // A runner installed from another bundle updates itself once it is idle.
  const welcome: ApiToRunner = {
    type: 'welcome',
    runnerId: runner.id,
    computerId: runner.computerId,
    // Its workspace: the runner connects to its hub with it from now on.
    workspaceId: runner.workspaceId,
    ...(bundle ? { bundle } : {}),
    runningThreads: fenced ? [] : [...runningThreads],
    queuedMessages: fenced
      ? []
      : queuedMessages.map(({ sessionId, messageId }) => ({ sessionId, messageId })),
    ...(resumes && !fenced
      ? {
          resume: await turnsToResume(
            runner,
            [
              ...inProgress
                .filter((s) => !(oldForSides && s.side) && !interrupted.has(s.id))
                .map((s) => s.id),
              ...interrupted.keys(),
            ],
            interrupted,
          ),
          requeue,
        }
      : {}),
    ...(retries?.length ? { retries } : {}),
    ...(restore ? { restore } : {}),
  }
  // Its specs' large parts by hash, for a runner that fetches them.
  send(
    takesParts(message.protocolVersion)
      ? await packCommand(runner.workspaceId, welcome).catch((error: unknown) => {
          // Whole, then: larger, but the runner still gets its welcome.
          console.error(`welcome of ${runner.computerId} not packed: ${String(error)}`)
          return welcome
        })
      : welcome,
  )
  if (message.bundle && bundle && message.bundle !== bundle)
    console.log(
      `runner ${runner.id}: bundle ${message.bundle.slice(0, 12)} → ${bundle.slice(0, 12)}`,
    )
  hub.touch(runner.computerId)
  if (!fenced && !oldForChats && hub.runners.get(runner.computerId) === conn)
    await recoverProjectInputs(
      scoped(runner),
      { computerId: runner.computerId },
      conn.replayThrough,
    ).catch(console.error)
  await hub.flushQueue(runner.computerId, conn)
  // Running now, as written above: a status a dashboard kept (stopped, error) is over.
  hub.broadcastComputer(runner.computerId, computer.status)
  // Threads that moved here while it was offline get their message now; not while its
  // workspace is being deleted, as that message starts a turn: on its next hello.
  if (!fenced) void movesOn(runner.computerId).catch(console.error)
  // Routines that did not run while it was off run once each now (offline-runs.ts).
  if (!fenced)
    void catchUpMissed(
      { organizationId: runner.organizationId, workspaceId: runner.workspaceId },
      runner.computerId,
    ).catch(console.error)
}

/** A sign-in the runner runs said where it stands: its member hears it. */
/** Exported for its tests. */
export async function noteLogin(
  hub: WorkspaceHub,
  conn: RunnerConn,
  message: Extract<
    RunnerToApi,
    { type: 'account.login.progress' | 'account.login.prompt' | 'account.login.done' }
  >,
) {
  const login = loginById(message.loginId)
  if (!login || login.computerId !== conn.computerId) return
  // Its CLI installs first: said only while nothing came of it yet, so a late one never hides
  // the sign-in's link or outcome.
  if (message.type === 'account.login.progress') {
    if (login.finishing || login.last.state !== 'starting') return
    const last = {
      type: 'account.login' as const,
      accountId: login.accountId,
      state: message.step,
    }
    updateLogin(login.loginId, { last })
    hub.sendToMember(login.memberId, last)
    return
  }
  if (message.type === 'account.login.prompt') {
    // The link the member answered with a code, said again on the connection the code went on:
    // a replay on its way before the code came (sign-in-relay.ts), which would show over the code
    // being checked. On a newer connection, the runner never got the code (it stops saying the
    // link once it does): the link and its code box show again.
    if (
      login.last.state === 'verifying' &&
      login.prompted === promptKey(message) &&
      login.codeOn === conn.id
    )
      return
    const last = {
      type: 'account.login' as const,
      accountId: login.accountId,
      state: 'open_url' as const,
      url: message.url,
      flow: message.flow,
      ...(message.userCode ? { userCode: message.userCode } : {}),
    }
    updateLogin(login.loginId, { last, prompted: promptKey(message) })
    hub.sendToMember(login.memberId, last)
    return
  }
  // Ended once its row says how (below): until then it stays, marked, so a retry that comes
  // meanwhile finds it rather than starting another (logins.ts startLogin).
  if (login.finishing) return
  updateLogin(login.loginId, { finishing: true })
  let landed: boolean
  let current: boolean
  try {
    landed = await finishLogin(hub, conn, login, message)
  } finally {
    current = endLogin(login.loginId)
  }
  // Removed meanwhile: it did not sign in, whatever its computer said.
  const error = landed ? message.error : 'This account was removed.'
  // Its computer said it failed: why, in the logs alone (its words may say whose it is), and
  // the step it reached in analytics. One removed meanwhile counted as removed (cancelLogin).
  if (landed && !message.ok) {
    console.warn(
      `sign-in of ${login.account.provider} on ${login.computerId} failed at ${login.last.state}: ${maskSecretsIn(message.error ?? 'no error given').slice(0, 300)}`,
    )
    trackSignInFailed(login, 'error')
  }
  // A retry can already be showing its new code while the old failure's audit finishes.
  if (!current) return
  hub.sendToMember(login.memberId, {
    type: 'account.login',
    accountId: login.accountId,
    state: landed && message.ok ? 'done' : 'failed',
    ...(error ? { error } : {}),
  })
}

/**
 * A sign-in's outcome on its account: its row, its tickets, its audit line, Chief. Written only
 * to a row still there and not being removed: one whose removal began (Change address claims it
 * under its row's lock, which this write waits for) takes none of it. Whether it landed.
 */
export async function finishLogin(
  hub: Pick<WorkspaceHub, 'workspaceId' | 'notifyList'>,
  conn: Pick<RunnerConn, 'organizationId' | 'workspaceId'>,
  login: PendingLogin,
  message: Extract<RunnerToApi, { type: 'account.login.done' }>,
) {
  let becameReady = false
  let count: number
  if (message.ok) {
    const data = {
      status: 'ready' as const,
      exhaustedUntil: null,
      // A token cannot tell whose it is: the member may have said.
      email: message.email ?? login.email ?? null,
      plan: message.plan ?? null,
      vendorOrg: message.org ?? null,
      // An endpoint's models, as its /models listed them with this key.
      ...(message.models && login.baseUrl
        ? { endpoint: { baseUrl: login.baseUrl, models: message.models } }
        : {}),
    }
    // Atomic status transition: if syncMachineLogins already marked this row ready before a
    // replayed account.login.done arrived, keep writing identity/audit without counting
    // ai_account_connected a second time.
    const transitioned = await prisma.account.updateMany({
      where: { id: login.accountId, removingAt: null, status: { not: 'ready' } },
      data,
    })
    becameReady = transitioned.count > 0
    count =
      transitioned.count ||
      (
        await prisma.account.updateMany({
          where: { id: login.accountId, removingAt: null },
          data,
        })
      ).count
  } else {
    ;({ count } = await prisma.account.updateMany({
      where: { id: login.accountId, removingAt: null },
      data: { status: 'needs_sign_in' },
    }))
    // Retries can replace this exact attempt from now on, even if its audit write is slow.
    if (count) updateLogin(login.loginId, { failureSaved: true })
  }
  if (!count) return false
  if (becameReady) {
    trackAccountConnected(login, 'sign_in')
    // The free trial's clock starts with the first AI account connected (src/trial.ts).
    void noteAiConnected(hub.workspaceId).catch((error: unknown) =>
      console.error(`trial: starting ${hub.workspaceId}'s clock failed`, error),
    )
  }
  if (message.ok) {
    const resolved = await prisma.ticket.updateManyAndReturn({
      where: {
        type: 'sign_in',
        status: 'open',
        workspaceId: hub.workspaceId,
        payload: { path: ['accountId'], equals: login.accountId },
      },
      data: { status: 'resolved', resolvedByMemberId: login.memberId, resolvedAt: new Date() },
      select: { workspaceId: true },
    })
    if (resolved.length) hub.notifyList('tickets.updated')
  }
  await audit({
    organizationId: conn.organizationId,
    workspaceId: conn.workspaceId,
    actor: { type: 'member', id: login.memberId },
    action: message.ok ? 'account.signed_in' : 'account.sign_in_failed',
    target: { type: 'account', id: login.accountId },
    // What the vendor's CLI said, redacted by the runner: the person saw it, support can too.
    ...(!message.ok && message.error ? { data: { error: message.error.slice(0, 300) } } : {}),
  })
  // The workspace owner's only login: their Chief runs on it.
  if (message.ok && (await alignChief(conn.workspaceId, login.memberId)))
    hub.notifyList('teammates.updated')
  return true
}

/**
 * A delta's text as stored. A secret can come over several deltas ("ghp_", then the rest),
 * which no one of them shows: the runner masks them as it streams them, each with the text
 * before it, and marks them masked. A delta not marked so (an older runner's, or one it wrote
 * before it was updated and sends only now) is stored without its text, which the API cannot
 * mask safely on its own: its reply shows once its message.done comes.
 */
function withoutDeltaText(event: AgentEvent): AgentEvent {
  if (event.type !== 'message.delta' || event.masked === true) return event
  return { ...event, text: '' }
}

/** A runner that uploads files itself still sent one inline: said once per connection. */
function noteInlineFiles(conn: RunnerConn) {
  if (conn.warnedInline || (conn.protocolVersion ?? 0) < DIRECT_UPLOAD_PROTOCOL) return
  conn.warnedInline = true
  console.warn(
    `runner ${conn.runnerId} (protocol ${conn.protocolVersion}) sent a file inline in its events`,
  )
}

/** About how much JSON of a thread's events is stored at once. */
const STORE_CHARS = 1024 * 1024

/** Events in the runs they are stored in, in order. One larger than STORE_CHARS goes alone. */
export function storeRuns(events: SequencedEvent[], max = STORE_CHARS) {
  const runs: SequencedEvent[][] = []
  let chars = 0
  for (const event of events) {
    const size = JSON.stringify(event).length
    const run = runs.at(-1)
    if (run && chars + size <= max) {
      run.push(event)
      chars += size
    } else {
      runs.push([event])
      chars = size
    }
  }
  return runs
}

async function storeAll(hub: WorkspaceHub, conn: RunnerConn, events: SequencedEvent[]) {
  // One thread's events failing to store must not hold back the others' in the batch.
  for (const [sessionId, ofThread] of Map.groupBy(events, (e) => e.sessionId))
    try {
      // Storing copies events several times over. A replay's large ones all at once took the hub
      // past its memory before any was acknowledged, so the next connection replayed the same
      // ones, and it was reset again, for as long as they waited. Each run is acknowledged
      // before the next is taken: a hub reset halfway goes on from there.
      for (const run of storeRuns(ofThread)) await storeEvents(hub, conn, sessionId, run)
    } catch (error) {
      console.error(`runner ${conn.runnerId}: could not store events of thread ${sessionId}`, error)
    }
}

async function storeEvents(
  hub: WorkspaceHub,
  conn: RunnerConn,
  sessionId: string,
  events: SequencedEvent[],
) {
  hub.touch(conn.computerId)
  // A runner may only write events for threads on its own computer.
  const session = await prisma.session.findFirst({
    where: { id: sessionId, computerId: conn.computerId },
  })
  if (!session) {
    console.warn(`runner ${conn.runnerId} sent events for a thread it does not run`)
    // Acknowledged all the same, never stored: or it sends them again every half minute.
    const last = Math.max(...events.map((e) => e.seq))
    return hub.send(conn, { type: 'ack', sessionId, seq: last })
  }
  // Kept cold already (cold-events.ts): sent again long after an ack was lost, they would be
  // stored a second time, the bucket holding them.
  const fresh = events.filter((e) => e.seq > session.coldSeq)
  if (fresh.length) await insertEvents(conn, session, await withTeammateIds(session, fresh))
  // An event before these is still missing: nothing to move over, and no use reading again, at
  // each run of a replay, all that waits behind it.
  const next = session.lastSeq + 1
  if (
    fresh.length &&
    fresh.every((e) => e.seq > next) &&
    !(await prisma.sessionEvent.count({ where: { sessionId, seq: next } }))
  )
    return hub.send(conn, { type: 'ack', sessionId, seq: session.lastSeq })
  await advance(hub, conn, session)
}

/**
 * Store a thread's events. One the database refuses is stored in a lesser form
 * (storableForms), never left out: lastSeq only moves over a contiguous run, so
 * every event after it would wait on it, and the thread with them.
 */
async function insertEvents(
  conn: RunnerConn,
  session: { id: string; organizationId: string; workspaceId: string },
  events: SequencedEvent[],
) {
  const rows = (seq: number, event: AgentEvent) => ({
    organizationId: session.organizationId,
    workspaceId: session.workspaceId,
    sessionId: session.id,
    seq,
    type: event.type,
    data: event as unknown as Prisma.InputJsonValue,
    at: new Date(event.at),
  })
  // Images and PDFs go to the bucket, not the database (event-files.ts). Runners from
  // DIRECT_UPLOAD_PROTOCOL on put them there first and send only their names. Then secrets
  // are masked (secrets.ts): a stored event goes whole to every browser that opens the thread.
  // After the files, which are not text, and which their names replaced.
  const kept = await Promise.all(
    events.map(async ({ seq, event }) => {
      const storable = storableJson(withoutDeltaText(event))
      const apart = await keepFilesApart(session, session.id, storable)
      if (apart !== storable) noteInlineFiles(conn)
      return { seq, event: maskSecretsIn(apart) }
    }),
  )
  const all = kept.map((e) => rows(e.seq, e.event))
  const refused = await prisma.sessionEvent.createMany({ data: all, skipDuplicates: true }).then(
    () => undefined,
    (error: unknown) => error,
  )
  if (!refused) return
  // One at a time, to find which: a database that is down refuses them all, and the error goes on.
  for (const { seq, event } of kept) {
    const forms = storableForms(event)
    for (const [i, form] of forms.entries()) {
      const error = await prisma.sessionEvent
        .createMany({ data: [rows(seq, form)], skipDuplicates: true })
        .then(
          () => undefined,
          (error: unknown) => error,
        )
      if (!error) break
      if (i === forms.length - 1) throw error
      console.error(
        `thread ${session.id}: event ${seq} (${event.type}) refused, storing it ${i ? 'as missing' : 'cut short'}`,
        error,
      )
    }
  }
}

/**
 * Move lastSeq over the contiguous run of stored events, once what they open or
 * close (tickets, accounts) is done: should that fail, or the API stop halfway,
 * it is done again from the stored events, so a ticket the thread waits on is
 * never lost. Tried again here as well, for a runner that sends nothing more.
 */
async function advance(hub: WorkspaceHub, conn: RunnerConn, session: Session) {
  const stored = await prisma.sessionEvent.findMany({
    where: { sessionId: session.id, seq: { gt: session.lastSeq } },
    orderBy: { seq: 'asc' },
    select: { seq: true, data: true },
  })
  let lastSeq = session.lastSeq
  const fresh: SequencedEvent[] = []
  for (const row of stored) {
    if (row.seq !== lastSeq + 1) break
    lastSeq = row.seq
    fresh.push({
      sessionId: session.id,
      seq: row.seq,
      event: row.data as unknown as SequencedEvent['event'],
    })
  }
  if (lastSeq !== session.lastSeq) {
    if (!(await noteEvents(session, fresh))) return advanceLater(hub, conn, session.id)
    // A person's message reaching the teammate reopens its done thread (src/thread-done.ts), as
    // the message route does on sending it: one queued while the thread was being declared done
    // is not left unanswered behind it. Before the checkpoint moves, so that a failure is tried
    // again with these events rather than lost once they are acknowledged. Not a wake-up's nor a
    // child's report, which carry no member.
    if (fresh.some(fromPerson))
      try {
        await reopenThread(session, session.id)
      } catch (error) {
        console.warn(`thread ${session.id}: not reopened yet: ${String(error)}`)
        return advanceLater(hub, conn, session.id)
      }
    const status = fresh.reduce<SessionStatus>((current, { event }) => {
      // A project decision is recorded before admission. Live and replayed
      // receipts must leave the same state: the runner may restart after
      // this write but before saving its ack. Only turn.started consumes it.
      if (
        session.chatOfProjectId &&
        (event.type === 'question.answered' ||
          event.type === 'ticket.answered' ||
          event.type === 'approval.resolved') &&
        event.projectInputId
      ) {
        if (current === 'paused' || current === 'running') return current
        // A held answer still waits for approval. Otherwise the person
        // has already answered and the turn may be queued for a slot.
        return 'waiting' in event && event.waiting ? 'waiting' : 'starting'
      }
      if (
        session.chatOfProjectId &&
        current === 'starting' &&
        event.type === 'raw' &&
        event.source === 'project.approval.redundant'
      )
        return 'waiting'
      return statusAfter(current, event)
    }, session.status)
    // The choices card it now ends on (src/choices-waiting.ts), from the one it noted: only
    // when that one is true up to here. Else it is looked up in its events when next asked.
    const choices =
      session.choicesThrough === session.lastSeq
        ? { choicesSeq: choicesAfter(session.choicesSeq, fresh), choicesThrough: lastSeq }
        : {}
    // A project chat's quiet turn is no news to its people: before their lists read it again.
    await noteQuietTurns(session, fresh).catch((error: unknown) =>
      console.warn(`thread ${session.id}: quiet turn not marked read: ${String(error)}`),
    )
    const checkpoint = { where: { id: session.id }, data: { lastSeq, status, ...choices } }
    const ended = fresh.findLast(({ event }) => event.type === 'turn.completed')
    // Commit the decision check with the contiguous events checkpoint. The normal
    // minute tick can deliver it if the API disconnects before the immediate fire.
    if (
      session.origin === 'member' &&
      !session.parentId &&
      !session.chatOfProjectId &&
      status === 'idle' &&
      ended?.event.type === 'turn.completed' &&
      ended.event.finishReason === 'stop' &&
      !ended.event.waiting &&
      !ended.event.toolErrors
    ) {
      const check = await prisma.$transaction(async (tx) => {
        await tx.session.update(checkpoint)
        return scheduleParentDecision(tx, session.id, ended.seq)
      })
      if (check)
        void fireNow(check).catch((error) => console.error('Parent decision wake-up failed', error))
    } else {
      await prisma.session.update(checkpoint)
    }
    // What they weigh, by workspace and day and by thread (src/event-volume.ts). Not awaited,
    // nor tried again: counting never holds a thread back.
    void countEvents(session, session.lastSeq, lastSeq).catch((error) =>
      console.warn(`thread ${session.id}: events not counted: ${String(error)}`),
    )
    // Counted for operators' alert only once the runner no longer tries it again on its own
    // (failureCounted): a rate-limited turn whose later try succeeds is not a failure. Its last
    // try may come with its error in one batch, from a thread still failed from the try before.
    if (
      status === 'failed' &&
      (session.status !== 'failed' || fresh.some((e) => e.event.type === 'error'))
    ) {
      const counted = failureCounted(fresh.map((e) => e.event))
      if (counted) noteFailure('turn', counted, { workspaceId: session.workspaceId })
    }
    // Or paused once a rate limit's tries ran out (pauseCounted): counted once too. Counting
    // never holds the thread back.
    if (status === 'paused') {
      const paused = await pauseCounted(session.id, fresh).catch((error: unknown) => {
        console.warn(`thread ${session.id}: pause not counted: ${String(error)}`)
        return null
      })
      if (paused) noteFailure('turn', paused, { workspaceId: session.workspaceId })
    }
    // Failed, or back from it: its mail moves between In progress and To do. Not awaited.
    if ((status === 'failed') !== (session.status === 'failed'))
      void noteThreadFailed(session).catch(console.error)
    hub.broadcast({ type: 'events', events: fresh }, session.id)
    // The project work panel also follows the computer queue. Entering it and
    // actually starting a turn can both leave the thread's status unchanged.
    const queueChanged =
      (session.chatOfProjectId || session.parentId) &&
      fresh.some(
        ({ event }) =>
          event.type === 'turn.started' ||
          event.type === 'message.cancelled' ||
          event.type === 'turn.completed' ||
          (event.type === 'raw' &&
            [TURN_WAITING_SOURCE, TURN_MEMORY_SOURCE, TURN_PREPARING_SOURCE].includes(
              event.source,
            )),
      )
    if (
      status !== session.status ||
      queueChanged ||
      fresh.some((e) => e.event.type === 'preview.changed')
    )
      hub.broadcast({
        type: 'thread.updated',
        sessionId: session.id,
        status,
        ...(session.parentId && { rootId: session.rootId ?? session.parentId }),
      })
    // A preview that stopped for good: its public address stops working.
    notePreviewEvents(session.id, fresh)
    // A move waiting on the turn goes once it ends.
    if (status !== session.status && session.move)
      void movesOn(conn.computerId, session.id).catch(console.error)
    // A side chat's turn ended: its thread's move waits for it too (src/move.ts, step).
    if (status !== session.status && session.side && session.parentId)
      void movesOn(conn.computerId, session.parentId).catch(console.error)
    // Not awaited: a merge under way may call GitHub and prompt the author.
    void noteTurnsEnded(session, fresh).catch(console.error)
    // A goal under way (src/goals.ts): its turn's end is measured, and the loop moves on. Not awaited.
    void noteGoalTurnEnded(session, fresh).catch((error: unknown) =>
      console.warn(`thread ${session.id}: goal: ${String(error)}`),
    )
    // A turn that ended with the thread idle may have left mail without a reply or a word on it:
    // it is asked once what it did with it (src/mail/outcomes.ts). Not awaited.
    void noteMailLeft(
      session,
      status === 'idle' && fresh.some((e) => e.event.type === 'turn.completed'),
    ).catch(console.error)
    // Chief's answers in the person's name (src/chief-answers.ts): a person's message answers the
    // questions before it. And a turn of Chief's daily pass that ended (src/chief-pass.ts). Not awaited.
    void noteChiefAnswered(session, fresh)
      .then(() =>
        session.chiefPassId
          ? notePassEvents(
              { organizationId: session.organizationId, workspaceId: session.workspaceId },
              { id: session.id, chiefPassId: session.chiefPassId },
              fresh,
            )
          : undefined,
      )
      .catch((error: unknown) => console.warn(`thread ${session.id}: chief: ${String(error)}`))
    // Product analytics (src/analytics.ts): the turns these events end. Not awaited.
    trackTurns(session, fresh)
    // Not awaited, nor tried again: the tokens a turn spent never hold its thread back.
    void noteTokenUsage(session, fresh).catch((error) =>
      console.warn(`thread ${session.id}: token usage not kept: ${String(error)}`),
    )
    // A message in a thread put away for later brings it back (src/later.ts): a member's,
    // a wake-up's or a child's report, each a new turn. Not the end of a turn already under
    // way when it was put away. A child's do not, a schedule's quiet runs among them.
    if (!session.parentId && fresh.some((e) => e.event.type === 'message.user'))
      void bringBackFromLater(session, session.id).catch(console.error)
    // A child's report goes to its parent once its turn ends. A side chat reports to nobody.
    if (session.parentId) {
      if (!session.side) void noteChildEvents(session, fresh).catch(console.error)
    }
    // A thread at the top others follow (follow_thread): the end of its turn tells them.
    else void noteFollowedEvents(session, fresh).catch(console.error)
    // Until the runner's last buffered event has been applied, even a
    // completed turn can be followed by more receipts. With an empty
    // outbox (0) or a hibernated connection, wait for a completion.
    const through = conn.replayThrough?.get(session.id)
    const ready = through
      ? lastSeq >= through
      : (!conn.replayThrough || through === 0) &&
        fresh.some((e) => e.event.type === 'turn.completed')
    if (
      session.chatOfProjectId &&
      (conn.protocolVersion ?? 0) >= PROJECT_CHAT_PROTOCOL &&
      !conn.heldBack &&
      canRecoverProjectInputs(status) &&
      ready &&
      hub.runners.get(conn.computerId) === conn
    ) {
      try {
        await recoverProjectInputs(scoped(session), { id: session.id, computerId: conn.computerId })
        conn.replayThrough?.delete(session.id)
      } catch (error) {
        console.error(`chat ${session.id}: retry recovery after reconnect failed`, error)
      }
    }
    // A project chat's turn ended: what came for it meanwhile goes now. Not awaited.
    void noteChatEvents(session, fresh).catch(console.error)
    // A dry run's event is done once its turn ends: the next one starts.
    if (session.playbookRunId) void noteDryRunEvents(session, fresh).catch(console.error)
  }
  hub.send(conn, { type: 'ack', sessionId: session.id, seq: lastSeq })
}

/** A person's message, queued or reaching the teammate: wake-ups and reports carry no member. */
const fromPerson = (e: SequencedEvent) =>
  (e.event.type === 'message.user' || e.event.type === 'message.queued') && !!e.event.memberId

/** The thread's events once more, after a while: what they open or close failed to be done. */
function advanceLater(hub: WorkspaceHub, conn: RunnerConn, sessionId: string) {
  if (conn.retries.has(sessionId)) return
  const timer = setTimeout(() => {
    conn.retries.delete(sessionId)
    conn.queue = conn.queue
      .then(async () => {
        const session = await prisma.session.findFirst({
          where: { id: sessionId, computerId: conn.computerId },
        })
        if (session) await advance(hub, conn, session)
      })
      .catch((error) => console.error(`thread ${sessionId}: could not try its events again`, error))
  }, NOTE_RETRY_MS)
  timer.unref?.()
  conn.retries.set(sessionId, timer)
}

/**
 * The runner's threads whose events have waited for minutes, as it says: their pages
 * say so instead of showing them at work, and the API logs it. A thread it no longer
 * lists got through.
 */
async function noteEventsWaiting(
  hub: WorkspaceHub,
  conn: RunnerConn,
  threads: { sessionId: string; since: string }[],
) {
  const listed = new Map(threads.map((t) => [t.sessionId, t.since]))
  const before = hub.waitingOn(conn.computerId)
  const fresh = [...listed].filter(([id, since]) => before.get(id) !== since)
  // Only its own threads: a thread that moved away is not this runner's to report.
  const own = fresh.length
    ? await prisma.session.findMany({
        where: { id: { in: fresh.map(([id]) => id) }, computerId: conn.computerId },
        select: { id: true },
      })
    : []
  const mine = new Map(fresh.filter(([id]) => own.some((s) => s.id === id)))
  for (const [id, since] of mine)
    console.error(`runner ${conn.runnerId}: thread ${id}'s events unacknowledged since ${since}`)
  // Those it still lists unchanged stay; those it no longer lists got through.
  const still = new Set([...listed.keys()].filter((id) => before.has(id) || mine.has(id)))
  const changed = hub.setEventsWaiting(conn.computerId, mine, still)
  await hub.broadcastEventsWaiting(changed)
}

/**
 * Who an account on this computer is signed in as, as its CLI said after a turn: only an account
 * of this computer, and only what it said (a Claude token says nothing, the member's email stays).
 */
async function noteIdentity(
  hub: WorkspaceHub,
  conn: RunnerConn,
  message: Extract<RunnerToApi, { type: 'account.identity' }>,
) {
  const data = {
    ...(message.email ? { email: message.email } : {}),
    ...(message.plan ? { plan: message.plan } : {}),
    ...(message.org ? { vendorOrg: message.org } : {}),
  }
  if (!Object.keys(data).length) return
  await prisma.account.updateMany({
    where: { id: message.accountId, workspaceId: hub.workspaceId, computerId: conn.computerId },
    data,
  })
}

/** A member's machine read its logins again after hello (machine.logins): as hello's. Onboarding
 * and the accounts page read them again by themselves. */
async function machineLoginsFound(
  hub: WorkspaceHub,
  conn: RunnerConn,
  logins: Extract<RunnerToApi, { type: 'machine.logins' }>['logins'],
) {
  const computer = await prisma.computer.findUnique({ where: { id: conn.computerId } })
  if (computer?.kind !== 'member_machine' || !computer.memberId) return
  await syncMachineLogins(computer, computer.memberId, logins)
  if (await alignChief(computer.workspaceId, computer.memberId)) hub.notifyList('teammates.updated')
}
