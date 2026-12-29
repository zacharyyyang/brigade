// A dashboard's messages, as its workspace's hub takes them (src/hub/workspace-hub.ts): it
// follows threads (their events replayed, then live), says when it is in view, and relays
// terminals to the runner that runs their shell.
import {
  BrowserToApi,
  DEVICE_PROTOCOL,
  TERMINAL_PROTOCOL,
  TERMINALS_PER_THREAD,
} from '@brigade/contracts'
import { audit } from '../audit.js'
import { sequenced, threadEvents } from '../cold-events.js'
import { prisma, scoped } from '../db.js'
import { featuresOfMember } from '../features.js'
import { historyContext, pageStart } from '../thread-history.js'
import { terminalRefusal } from '../terminal-access.js'
import { specFor } from '../thread-spec.js'
import type { BrowserConn } from './host.js'
import type { WorkspaceHub } from './workspace-hub.js'

export type BrowserMessageDeps = {
  hasDevicesFeature?: (memberId: string, workspaceId: string) => Promise<boolean>
  dropLapsed?: (hub: WorkspaceHub, conn: BrowserConn) => Promise<boolean>
}

export async function onBrowserMessage(
  hub: WorkspaceHub,
  conn: BrowserConn,
  raw: string,
  deps: BrowserMessageDeps = {},
) {
  // Closed by the hub (dropMember): what still arrives on it is not heard.
  if (!hub.browsers.has(conn)) return
  const send = (message: Parameters<WorkspaceHub['send']>[1]) => hub.send(conn, message)
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return send({ type: 'error', message: 'bad message' })
  }
  const parsed = BrowserToApi.safeParse(json)
  if (!parsed.success) return send({ type: 'error', message: 'bad message' })
  const message = parsed.data
  const { scope } = conn
  if (message.type === 'keepalive') return
  if (message.type === 'unsubscribe') {
    conn.sessions.delete(message.sessionId)
    hub.host.persist(conn)
    return
  }
  if (message.type === 'presence') return hub.notePresence(conn, message.visible)
  if (
    message.type === 'terminal.input' ||
    message.type === 'terminal.close' ||
    message.type === 'terminal.resize'
  ) {
    const terminal = conn.terminals.find((t) => t.terminalId === message.terminalId)
    if (!terminal) return
    if (message.type === 'terminal.close') hub.removeTerminal(conn, message.terminalId)
    // An older runner has no resize: it keeps the size the terminal opened with.
    if (
      message.type === 'terminal.resize' &&
      (hub.runnerProtocol(terminal.computerId) ?? 0) < TERMINAL_PROTOCOL
    )
      return
    hub.sendToRunner(terminal.computerId, message)
    return
  }
  if (message.type === 'device.input.send' || message.type === 'device.input.close') {
    const stream = (conn.deviceStreams ?? []).find((s) => s.streamId === message.streamId)
    if (!stream) return
    if (message.type === 'device.input.close') hub.removeDeviceStream(conn, message.streamId)
    hub.sendToRunner(stream.computerId, message)
    return
  }
  if (message.type === 'device.peer.heartbeat') {
    const lapsed = deps.dropLapsed
      ? await deps.dropLapsed(hub, conn)
      : (await hub.dropLapsed([conn])).size > 0
    if (lapsed) return
    const allowed = deps.hasDevicesFeature
      ? await deps.hasDevicesFeature(scope.memberId, scope.workspaceId)
      : (await featuresOfMember(scope.memberId, scope.workspaceId)).has('devices')
    if (!allowed) {
      closeSocketDeviceStreams(hub, conn, 'Device simulators are not enabled for this workspace')
      hub.removeDevicePeer(conn, message.peerSessionId)
      send({
        type: 'device.peer.expired',
        peerSessionId: message.peerSessionId,
        reason: 'Device simulators are not enabled for this workspace',
      })
      return
    }
    const stream = (conn.deviceStreams ?? []).find((s) => s.sessionId === message.sessionId)
    if (stream) {
      hub.noteDevicePeer(conn, {
        peerSessionId: message.peerSessionId,
        computerId: stream.computerId,
      })
      hub.sendToRunner(stream.computerId, {
        type: 'device.peer.heartbeat',
        peerSessionId: message.peerSessionId,
      })
      return
    }
    return relayDeviceHeartbeat(hub, conn, message)
  }
  // What opens a thread, a terminal or a device input stream checks membership first.
  if ((await hub.dropLapsed([conn])).size) return
  if (message.type === 'terminal.open') return openTerminal(hub, conn, message)
  if (message.type === 'device.input.open') return openDeviceInput(hub, conn, message)

  const session = await prisma.session.findFirst({
    where: {
      id: message.sessionId,
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
    },
  })
  if (!session) return send({ type: 'error', message: 'thread not found' })
  conn.sessions.add(session.id)
  hub.host.persist(conn)
  // Replay from storage; live events may interleave, and the client dedupes by seq.
  let afterSeq = message.afterSeq
  // Opened afresh: only the latest page, and what the whole thread needs from before it.
  if (message.tail && afterSeq === 0) {
    const firstSeq = await pageStart(session.id, session.lastSeq + 1)
    const context = await historyContext(session.id, firstSeq)
    send({ type: 'history', sessionId: session.id, firstSeq, context, lastSeq: session.lastSeq })
    afterSeq = firstSeq - 1
  }
  // Those kept cold from the bucket (src/cold-events.ts), a batch at a time: never held whole.
  for await (const rows of threadEvents(session.id, afterSeq + 1, session.lastSeq + 1))
    send({ type: 'events', events: rows.map(sequenced) })
  // And its status now, and its computer's: a dashboard that was away (a phone asleep) missed their changes.
  const now = await prisma.session.findUnique({
    where: { id: session.id },
    select: { status: true, computer: { select: { id: true, status: true } } },
  })
  if (now)
    send({
      type: 'thread.updated',
      sessionId: session.id,
      status: now.status,
      computer: {
        id: now.computer.id,
        online: hub.isOnline(now.computer.id),
        restarting: hub.isRestarting(now.computer.id),
        status: now.computer.status,
      },
    })
}

/**
 * A terminal on the thread's computer, relayed between it and this dashboard: on the cloud
 * computer for a member who may take control, with control or without (the teammate keeps
 * working); on a member's own computer for its owner only (src/terminal-access.ts).
 */
async function openTerminal(
  hub: WorkspaceHub,
  conn: BrowserConn,
  message: Extract<BrowserToApi, { type: 'terminal.open' }>,
) {
  const { scope } = conn
  const db = scoped(scope)
  const thread = await db.session.findFirst({
    where: { id: message.sessionId },
    include: {
      teammate: true,
      computer: { include: { runner: { select: { platform: true, protocolVersion: true } } } },
      teammates: { include: { teammate: true }, orderBy: { joinedAt: 'asc' } },
      parent: { select: { id: true, title: true, parentId: true } },
      startedBy: { select: { suggestions: true, autoMerge: true, role: true } },
    },
  })
  const fail = (text: string) => {
    hub.removeTerminal(conn, message.terminalId)
    hub.send(conn, {
      type: 'terminal.output',
      terminalId: message.terminalId,
      data: `\r\n${text}\r\n`,
    })
    hub.send(conn, { type: 'terminal.exit', terminalId: message.terminalId, code: null })
  }
  if (!thread) return fail('Thread not found')
  const refused = terminalRefusal(scope, thread, {
    platform: thread.computer.runner?.platform,
    protocolVersion:
      hub.runnerProtocol(thread.computerId) ?? thread.computer.runner?.protocolVersion,
  })
  if (refused) return fail(refused)
  if (hub.terminalOf(message.terminalId)) return
  // The dashboard left while the thread was read: nothing to relay to, nothing opens.
  if (!hub.browsers.has(conn)) return
  if (hub.terminalsOf(scope.memberId, thread.id) >= TERMINALS_PER_THREAD)
    return fail(
      `You have ${TERMINALS_PER_THREAD} terminals open in this thread already. Close one to open another.`,
    )
  hub.addTerminal(conn, {
    terminalId: message.terminalId,
    computerId: thread.computerId,
    sessionId: thread.id,
  })
  const [spec, user] = await Promise.all([
    specFor(db, thread, { requireUsage: false }).catch(() => null),
    prisma.user.findUnique({ where: { id: scope.userId }, select: { name: true } }),
  ])
  if (!spec) return fail('This thread has no account on this computer')
  // Closed, or its dashboard gone, while its spec was made: it never goes to the computer.
  const relayed = () =>
    hub.browsers.has(conn) && conn.terminals.some((t) => t.terminalId === message.terminalId)
  if (!relayed()) return hub.removeTerminal(conn, message.terminalId)
  // Checked again once packed, as it is sent or queued: the dashboard may leave meanwhile, and
  // then nothing would close the shell it opens.
  const sent = await hub.dispatch(
    thread.computer,
    {
      type: 'terminal.open',
      terminalId: message.terminalId,
      thread: spec,
      memberId: scope.memberId,
      ...(user?.name ? { memberName: user.name.slice(0, 200) } : {}),
      cols: message.cols,
      rows: message.rows,
    },
    relayed,
  )
  if (!relayed()) return
  // A member's own computer that is not connected: said at once, not left loading.
  if (sent === 'offline')
    return fail('The computer is offline. Open Brigade on it, then try again.')
  // In control, as before: part of the takeover. Without it, a terminal of its own.
  const inControl =
    thread.computer.kind === 'cloud' && thread.controlledByMemberId === scope.memberId
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: inControl ? 'takeover.terminal_opened' : 'thread.terminal_opened',
    target: { type: 'thread', id: thread.id },
    ...(inControl ? {} : { data: { computer: thread.computer.kind } }),
  })
}

/** A device simulator input bridge on the member's local computer (docs/devices.md). */
async function openDeviceInput(
  hub: WorkspaceHub,
  conn: BrowserConn,
  message: Extract<BrowserToApi, { type: 'device.input.open' }>,
) {
  const { scope } = conn
  const fail = (reason: string) => {
    hub.removeDeviceStream(conn, message.streamId)
    hub.send(conn, {
      type: 'device.input.closed',
      streamId: message.streamId,
      reason,
    })
  }
  const features = await featuresOfMember(scope.memberId, scope.workspaceId)
  if (!features.has('devices')) return fail('Device simulators are not enabled for this workspace')
  const db = scoped(scope)
  const thread = await db.session.findFirst({
    where: { id: message.sessionId },
    include: { computer: true },
  })
  if (!thread) return fail('Thread not found')
  if (thread.computer.kind !== 'member_machine')
    return fail('Device simulators are only available on your local computer in Phase 1')
  if (thread.computer.memberId !== scope.memberId)
    return fail('Only the owner of this computer can control its device simulators')
  if (!hub.isOnline(thread.computerId)) return fail('The computer is offline')
  const protocol = hub.runnerProtocol(thread.computerId)
  if (protocol !== undefined && protocol < DEVICE_PROTOCOL)
    return fail("This computer's Brigade runner is too old for device simulators; update it first")
  if (hub.deviceStreamOf(message.streamId)) return
  hub.addDeviceStream(conn, {
    streamId: message.streamId,
    computerId: thread.computerId,
    sessionId: thread.id,
  })
  const sent = hub.sendToRunner(thread.computerId, {
    type: 'device.input.open',
    streamId: message.streamId,
    sessionId: thread.id,
    deviceId: message.deviceId,
    platform: message.platform,
  })
  if (!sent) return fail('The computer is offline')
}

function closeSocketDeviceStreams(hub: WorkspaceHub, conn: BrowserConn, reason: string) {
  const streams = conn.deviceStreams ?? []
  if (streams.length === 0) return
  conn.deviceStreams = []
  hub.host.persist(conn)
  for (const s of streams) {
    hub.sendToRunner(s.computerId, { type: 'device.input.close', streamId: s.streamId })
    hub.send(conn, { type: 'device.input.closed', streamId: s.streamId, reason })
  }
}

/** Relays a WebRTC viewer presence heartbeat when no input stream is currently attached on this socket. */
async function relayDeviceHeartbeat(
  hub: WorkspaceHub,
  conn: BrowserConn,
  message: Extract<BrowserToApi, { type: 'device.peer.heartbeat' }>,
) {
  const { scope } = conn
  const db = scoped(scope)
  const thread = await db.session.findFirst({
    where: { id: message.sessionId },
    include: { computer: true },
  })
  if (!thread || thread.computer.kind !== 'member_machine') return
  if (thread.computer.memberId !== scope.memberId) return
  hub.noteDevicePeer(conn, {
    peerSessionId: message.peerSessionId,
    computerId: thread.computerId,
  })
  hub.sendToRunner(thread.computerId, {
    type: 'device.peer.heartbeat',
    peerSessionId: message.peerSessionId,
  })
}
