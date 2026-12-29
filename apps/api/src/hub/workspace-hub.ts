// One workspace's hub (docs/workspace-hubs-plan.md): the sockets of its runners and dashboards,
// and everything that waits on them. Nothing in it is shared with another workspace's hub, so
// each can live in a Durable Object of its own (src/hub-object.ts), or all of them in the API's
// one process (memory-host.ts). Its methods are reached through hubs.get(workspaceId)
// (operations.ts), or by its sockets' messages (runner-messages.ts, browser-messages.ts).
import { randomUUID } from 'node:crypto'
import {
  HEARTBEAT_PROTOCOL,
  OUTBOX_PROTOCOL,
  SETTLE_PROTOCOL,
  SIDE_CHAT_PROTOCOL,
  PROJECT_CHAT_PROTOCOL,
  type ApiToBrowser,
  type ApiToRunner,
  type RunnerToApi,
  THREAD_RUN_PROTOCOL,
  OPENROUTER_PROTOCOL,
  INCLUDED_AI_PROTOCOL,
  PI_ENDPOINT_PROTOCOL,
} from '@brigade/contracts'
import { trackSignInFailed, trackSignInStarted } from '../analytics.js'
import { inlineCatalogs, takesCatalogs } from '../catalogs.js'
import { wake } from '../cloud.js'
import { prisma } from '../db.js'
import { forRunnerProtocol } from '../runner-effort.js'
import { beingDeleted } from '../deletion-fence.js'
import { endLogin, LOGIN_AWAY_MS, loginById, loginsOnComputer } from '../logins.js'
import { lapsedMembers } from '../member-fence.js'
import { movesOn } from '../move.js'
import { noteFailure } from '../ops/failures.js'
import {
  asOfNow,
  blockedPiCommand,
  rejectPiCommand,
  commandMessage,
  isDurable,
  keepCommand,
  keptBefore,
  noteSent,
  orderedThread,
  pendingCommands,
  RESEND_MS,
  unclaim,
  type DurableCommand,
} from '../runner-commands.js'
import { runnerBundle } from '../routes/runner-install.js'
import { packCommand, takesParts, unpackCommand } from '../spec-parts.js'
import { inHub } from './context.js'
import type { BrowserConn, HubHost, RunnerConn } from './host.js'
import type { RunnerAway } from '../runner-away.js'

/** Longest an update's restart may take: past it, the computer is offline after all. */
const RESTART_MS = 2 * 60_000
/**
 * Commands without a commandId (a sign-in, a terminal) wait this long for a runner that is
 * starting or restarting. They are a person's, live: past it, they are dropped.
 */
const QUEUE_TTL_MS = 10 * 60_000
/** Kept with the hub when it may hibernate only up to this size: larger ones stay in memory. */
const QUEUE_SAVED_MAX = 512 * 1024
/** A runner that says nothing for this long is gone: it says something every 30 s. */
export const SILENT_MS = 90_000
/** How often a hub checks its runners are still there, and offers them updates. */
export const TICK_MS = 30_000
/** One presence message holds this long: past it, a phone that suspended the app is not looking. */
const PRESENCE_MS = 75_000
/** Debounced broadcasts wait this long for the burst to settle. */
const SETTLE_MS = 300
/** A computer whose runner connects this many times within a minute is in a reconnect storm. */
export const STORM_CONNECTS = 10
/**
 * How many of the commands that go in order a connection remembers it was sent (sentOn), the
 * latest: more than wait for its computer (PENDING_PER_COMPUTER). One forgotten is at most sent
 * again, and the runner takes a command once.
 */
export const SENT_REMEMBERED = 500

/** Runner answers settled by request id (askRunner). */
const ANSWERS = new Set<RunnerToApi['type']>([
  'thread.file.result',
  'thread.file.written',
  'thread.source.result',
  'thread.code.result',
  'desktop.clipboard.result',
  'preview.logs.result',
  'preview.start.result',
  'project.describe.result',
  'computer.backup.result',
  'device.list.result',
  'device.open.result',
  'device.close.result',
  'device.screenshot.result',
  'device.webrtc.answer',
])

export type RunnerAnswer = Extract<RunnerToApi, { requestId: string }>

/** A request to a runner, waiting for its answer by request id (askRunner). */
type Asking = { computerId: string; settle: (answer: RunnerAnswer | { error: string }) => void }

type Restart = { until: number; protocolVersion: number }
type Queued = { message: ApiToRunner; at: number }

/** A computer's connection as dashboards and other code see it (status, lists). */
export type ComputerPresence = {
  online: boolean
  restarting: boolean
  protocolVersion?: number
  bundle?: string
  startedAt?: string
}

/** Lists a dashboard refetches when told (notifyList). */
export type ListType =
  | 'tickets.updated'
  | 'pulls.updated'
  | 'mail.updated'
  | 'teammates.updated'
  | 'connections.updated'
  | 'lists.updated'
  // Dashboards alone: what the library shows of its files changed, not their bytes (a public
  // link turned on or off), so runners have nothing to sync.
  | 'library.updated'

export class WorkspaceHub {
  /** Runners that said hello, by computer: each computer's one connection. */
  readonly runners = new Map<string, RunnerConn>()
  /** Runners connected that have not said hello yet. */
  readonly arriving = new Set<RunnerConn>()
  readonly browsers = new Set<BrowserConn>()

  /** Computers whose runner restarts into an update: their commands wait for the next one. */
  private readonly restarting: Map<string, Restart>
  /** Commands without a commandId waiting for a runner, by computer. */
  private readonly queued: Map<string, Queued[]>
  /** Threads whose runner says their events wait unacknowledged, with since when. */
  private readonly eventsWaiting: Map<string, { computerId: string; since: string }>
  /** When each member last had a dashboard in view, for a while after they leave it. */
  private readonly lastLooked: Map<string, number>
  /** When each cloud computer was last in use: its idle stop counts from it (src/cloud.ts). */
  private readonly lastActive: Map<string, number>
  /** Requests waiting on a runner's answer, by request id. */
  private readonly asking = new Map<string, Asking>()
  /** Debounced broadcasts due. */
  private readonly debounced = new Set<string>()
  /** When each computer's runner last connected, within the last minute: reconnect storms. */
  private readonly connects = new Map<string, number[]>()
  /** State other modules keep for this hub (local()). */
  private readonly locals = new Map<string, unknown>()
  /**
   * The last of each thread's commands that go in order (orderedThread: the person's word, Chief's
   * answers), being kept or sent: the next waits for it.
   */
  private readonly inOrder = new Map<string, Promise<void>>()
  /** The latest commands that go in order each connection was sent (sendOrdered), by commandId. */
  private readonly sentOn = new WeakMap<RunnerConn, Set<string>>()

  constructor(
    readonly workspaceId: string,
    readonly host: HubHost,
  ) {
    this.restarting = new Map(host.load<[string, Restart][]>('restarting') ?? [])
    this.queued = new Map(host.load<[string, Queued[]][]>('queued') ?? [])
    this.eventsWaiting = new Map(
      host.load<[string, { computerId: string; since: string }][]>('events-waiting') ?? [],
    )
    this.lastLooked = new Map(host.load<[string, number][]>('last-looked') ?? [])
    this.lastActive = new Map(host.load<[string, number][]>('last-active') ?? [])
  }

  /**
   * State a module keeps for this hub, made on first use: the requests and sign-ins waiting on
   * its runners. In memory: a hub that hibernates starts it afresh (durable() outlives it).
   */
  local<T>(key: string, make: () => T): T {
    if (!this.locals.has(key)) this.locals.set(key, make())
    return this.locals.get(key) as T
  }

  /**
   * A map a module keeps for this hub that outlives its memory: saved with the hub on each
   * change (a sign-in under way, a call waiting on a person).
   */
  durable<V>(key: string): DurableMap<V> {
    return this.local(`durable:${key}`, () => new DurableMap<V>(this.host, key))
  }

  // -------------------------------------------------------------------------
  // Runners
  // -------------------------------------------------------------------------

  isRestarting(computerId: string) {
    return (this.restarting.get(computerId)?.until ?? 0) > Date.now()
  }

  isOnline(computerId: string) {
    return this.runners.has(computerId) || this.isRestarting(computerId)
  }

  /**
   * Since when the computer's runner has been connected without a break (Date.now()), or null
   * when it is not: one restarting into an update is connected as of now. A laptop that sleeps
   * drops its connection and makes a new one as it wakes, even briefly (src/ops/checks.ts).
   */
  connectedSince(computerId: string, now = Date.now()): number | null {
    const conn = this.runners.get(computerId)
    if (conn) return conn.connectedAt
    return this.isRestarting(computerId) ? now : null
  }

  /**
   * Since when a computer's runner has been away, kept with the hub: it outlives the hub's
   * hibernation and the Api object's restarts. Kept in the Api object's memory before, it was
   * forgotten at each restart, which ended the computer's alert and started its count again (on
   * Nov 7, an alert open from 23:14 ended at 01:13 with the runner still away). Noted from the
   * first time it is asked while away; forgotten once the runner is back (null then).
   */
  runnerAway(computerId: string, now = Date.now()): RunnerAway | null {
    const away = this.durable<RunnerAway>('runner-away')
    if (this.isOnline(computerId)) {
      away.delete(computerId)
      return null
    }
    const found = away.get(computerId)
    if (found) return found
    const noted = { since: now, restarts: 0 }
    away.set(computerId, noted)
    return noted
  }

  /**
   * Brigade stopped the computer with its last snapshot and started it again for its runner
   * (src/cloud.ts's recoverAway): boat is asked to recover the new machine afresh, if need be.
   */
  noteAwayRestart(computerId: string, now = Date.now()) {
    const away = this.durable<RunnerAway>('runner-away')
    const found = away.get(computerId) ?? { since: now, restarts: 0 }
    away.set(computerId, { since: found.since, restarts: found.restarts + 1 })
  }

  /** What boat answered when asked to recover the computer for its runner (recoverAway). */
  noteAwayRecover(
    computerId: string,
    answer: NonNullable<RunnerAway['recover']>,
    now = Date.now(),
  ) {
    const away = this.durable<RunnerAway>('runner-away')
    const found = away.get(computerId) ?? { since: now, restarts: 0 }
    away.set(computerId, { ...found, recover: answer, recoverAskedAt: now })
  }

  /**
   * A command boat was asked to run on the computer (startRunnerService), sent at `sentAt`, never
   * reached it: since when, kept until one does (noteAwayReached) or it is restarted.
   */
  noteAwayUnreached(computerId: string, sentAt: number) {
    const away = this.durable<RunnerAway>('runner-away')
    const found = away.get(computerId) ?? { since: sentAt, restarts: 0 }
    if (found.unreachedSince !== undefined) return
    away.set(computerId, { ...found, unreachedSince: sentAt })
  }

  /** A command boat was asked to run on the computer reached it, whatever it answered. */
  noteAwayReached(computerId: string) {
    const away = this.durable<RunnerAway>('runner-away')
    const found = away.get(computerId)
    if (found?.unreachedSince === undefined) return
    const { unreachedSince: _, ...rest } = found
    away.set(computerId, rest)
  }

  /** Past its automatic replacements (AUTO_REPLACE_LIMIT): said once in the log. */
  noteAwayGaveUp(
    computerId: string,
    gaveUpFor: NonNullable<RunnerAway['gaveUpFor']> = 'replacements',
  ) {
    const away = this.durable<RunnerAway>('runner-away')
    const found = away.get(computerId) ?? { since: Date.now(), restarts: 0 }
    away.set(computerId, { ...found, gaveUp: true, gaveUpAt: Date.now(), gaveUpFor })
  }

  /** Its runner said hello, or the computer was stopped on purpose (idle, its plan, a member). */
  forgetAway(computerId: string) {
    this.durable<RunnerAway>('runner-away').delete(computerId)
  }

  /** The protocol version of a computer's connected runner; undefined while it is offline. */
  runnerProtocol(computerId: string) {
    return (
      this.runners.get(computerId)?.protocolVersion ??
      (this.isRestarting(computerId) ? this.restarting.get(computerId)?.protocolVersion : undefined)
    )
  }

  /** How each computer of the workspace is connected, for lists and statuses. */
  presence(computerIds: string[]): Record<string, ComputerPresence> {
    return Object.fromEntries(
      computerIds.map((id) => {
        const conn = this.runners.get(id)
        const protocolVersion = this.runnerProtocol(id)
        return [
          id,
          {
            online: this.isOnline(id),
            restarting: this.isRestarting(id),
            ...(protocolVersion !== undefined ? { protocolVersion } : {}),
            ...(conn?.bundle ? { bundle: conn.bundle } : {}),
            ...(conn?.startedAt ? { startedAt: conn.startedAt } : {}),
          },
        ]
      }),
    )
  }

  /** Whether this is the computer's connection now, and not restarting: a call waiting on it can still hear. */
  isCurrent(computerId: string, connectionId: string) {
    return this.runners.get(computerId)?.id === connectionId && !this.isRestarting(computerId)
  }

  send(
    conn: { socket: { send(text: string): void }; protocolVersion?: number },
    message: ApiToRunner | ApiToBrowser,
  ) {
    // To a runner: its specs at an effort it knows, however long ago they were built.
    const out =
      'protocolVersion' in conn
        ? forRunnerProtocol(message as ApiToRunner, conn.protocolVersion)
        : message
    conn.socket.send(JSON.stringify(out))
  }

  /**
   * Send a command to a computer's runner. False when it is offline, or older than `minProtocol`
   * (checked on the very connection it would go to). Background work (touch: false) does not keep
   * a cloud computer from its idle stop.
   */
  sendToRunner(
    computerId: string,
    message: ApiToRunner,
    options: { touch?: boolean; minProtocol?: number } = {},
  ) {
    const conn = this.runners.get(computerId)
    // A runner restarting into an update takes nothing more: the next one gets it (dispatch).
    if (!conn || this.isRestarting(computerId)) return false
    if (options.minProtocol !== undefined && (conn.protocolVersion ?? 0) < options.minProtocol)
      return false
    if (options.touch !== false) this.touch(computerId)
    this.send(conn, message)
    return true
  }

  /** Mark a cloud computer as in use, which postpones its idle stop (src/cloud.ts). */
  touch(computerId: string, now = Date.now()) {
    const saved = this.lastActive.get(computerId) ?? 0
    this.lastActive.set(computerId, now)
    // Kept with a hub that may hibernate, at most every half minute: its idle stop counts from it.
    if (this.host.hibernates && now - saved > 30_000)
      this.host.save('last-active', [...this.lastActive])
  }

  /** When a cloud computer was last in use, as far as this hub knows. */
  lastActiveAt(computerId: string) {
    return this.lastActive.get(computerId)
  }

  /** Answer a runner on the connection a call came from, while it is still the computer's. */
  replyOn(computerId: string, connectionId: string, message: ApiToRunner) {
    const conn = this.runners.get(computerId)
    if (conn?.id !== connectionId) return false
    this.send(conn, message)
    return true
  }

  /**
   * Forget a computer's runner connection: its computer stopped (src/cloud.ts's stopComputer),
   * or the runner went silent (tick). Such a connection dies without closing: kept, it looked
   * online, so commands went into it and were lost, and the computer was never started again.
   */
  /**
   * A deletion of the workspace failed: runners welcomed while it ran carry on nothing yet. Each
   * is sent away, and its next hello resumes its turns and queues its messages again.
   */
  releaseHeldBack() {
    for (const [computerId, conn] of this.runners) if (conn.heldBack) this.dropRunner(computerId)
  }

  /**
   * A runner's connection made again from its socket after the hub hibernated (hub-object.ts):
   * the computer's again, unless a newer one is, or the hub had forgotten it. That one's socket
   * is closing: its messages are turned away (onRunnerMessage), and it connects anew.
   */
  adoptRunner(conn: RunnerConn) {
    if (conn.forgotten) return
    if (conn.protocolVersion === undefined) {
      this.arriving.add(conn)
      return
    }
    const other = this.runners.get(conn.computerId)
    if (!other || other.connectedAt < conn.connectedAt) this.runners.set(conn.computerId, conn)
  }

  dropRunner(computerId: string) {
    const conn = this.runners.get(computerId)
    if (!conn) return
    this.runners.delete(computerId)
    // Kept with its socket: a hub that hibernates and wakes does not take it back.
    conn.forgotten = true
    this.host.persist(conn)
    conn.socket.close(1001, 'computer stopped')
    // Its close comes after it is forgotten, so onRunnerClose does not do this: kept, its
    // threads would alert as waiting for as long as the computer stays off, and its dashboards'
    // device input would go into streams nobody relays.
    this.closeDeviceStreams(computerId)
    const waited = this.forgetEventsWaiting(computerId)
    if (waited.length) void this.broadcastEventsWaiting(waited).catch(console.error)
    this.broadcastComputer(computerId)
    this.watchLoginsAway(computerId)
  }

  /**
   * The computer's runner went away: its sign-ins under way, if any, are given up unless it comes
   * back within LOGIN_AWAY_MS (giveUpLoginsAway; its hello cancels this).
   */
  watchLoginsAway(computerId: string) {
    if (!loginsOnComputer(computerId).some(() => true)) return
    this.host.schedule(`logins:${computerId}`, LOGIN_AWAY_MS)
  }

  /** A runner restarts into an update: until the next connects, it stays online and its commands wait. */
  noteRestarting(computerId: string, protocolVersion: number) {
    this.restarting.set(computerId, { until: Date.now() + RESTART_MS, protocolVersion })
    this.saveRestarting()
    this.host.schedule(`restart:${computerId}`, RESTART_MS)
    this.broadcastComputer(computerId)
  }

  /** The next runner connected: the restart is over. */
  restarted(computerId: string) {
    if (!this.restarting.delete(computerId)) return
    this.saveRestarting()
    this.host.cancel(`restart:${computerId}`)
  }

  private saveRestarting() {
    this.host.save('restarting', this.restarting.size ? [...this.restarting] : undefined)
  }

  /** An update's restart that took too long: the computer is offline, as if its runner had stopped. */
  private async restartTimedOut(computerId: string) {
    this.restarting.delete(computerId)
    this.saveRestarting()
    if (this.runners.has(computerId)) return
    // A cloud computer's, for operators: a laptop may well sleep through its restart.
    const computer = await prisma.computer
      .findUnique({ where: { id: computerId }, select: { kind: true } })
      .catch(() => null)
    if (computer?.kind === 'cloud')
      noteFailure('runner-restart', `runner of ${computerId} not back after its update`, {
        workspaceId: this.workspaceId,
      })
    this.broadcastComputer(computerId)
    this.watchLoginsAway(computerId)
    // A thread waiting to leave it leaves without its folders.
    await movesOn(computerId).catch(console.error)
  }

  /** A runner's socket opened: counted, to tell a reconnect storm (docs/monitoring.md). */
  noteConnect(computerId: string, now = Date.now()) {
    const recent = (this.connects.get(computerId) ?? []).filter((at) => now - at < 60_000)
    recent.push(now)
    this.connects.set(computerId, recent)
    if (recent.length === STORM_CONNECTS) {
      console.warn(`runner of ${computerId}: ${recent.length} connections within a minute`)
      noteFailure(
        'runner-reconnects',
        `runner of ${computerId} connected ${recent.length} times in a minute`,
        {
          workspaceId: this.workspaceId,
        },
      )
    }
  }

  // -------------------------------------------------------------------------
  // Requests to runners
  // -------------------------------------------------------------------------

  /**
   * Ask a computer's runner and wait for its answer by request id (`message.requestId`), or an
   * error: offline, or no answer in time. Never wakes a stopped computer.
   */
  askRunner(
    computerId: string,
    message: Extract<ApiToRunner, { requestId: string }>,
    timeoutMs: number,
    options: { touch?: boolean; offline?: string } = {},
  ): Promise<RunnerAnswer | { error: string }> {
    return new Promise((resolve) => {
      const { requestId } = message
      const timer = setTimeout(() => settle({ error: 'The computer did not answer' }), timeoutMs)
      const settle = (answer: RunnerAnswer | { error: string }) => {
        clearTimeout(timer)
        this.asking.delete(requestId)
        resolve(answer)
      }
      this.asking.set(requestId, { computerId, settle })
      if (!this.sendToRunner(computerId, message, options))
        settle({ error: options.offline ?? 'The computer is offline' })
    })
  }

  /** A runner's answer: settles what asked, when that computer was asked. True if it was an answer. */
  answered(computerId: string, message: RunnerToApi) {
    if (!ANSWERS.has(message.type) || !('requestId' in message)) return false
    const asking = this.asking.get(message.requestId)
    if (asking?.computerId === computerId) asking.settle(message as RunnerAnswer)
    return true
  }

  /** Requests waiting on a computer whose runner went: they fail now rather than at their timeout. */
  private failAsking(computerId: string, error: string) {
    for (const asking of [...this.asking.values()])
      if (asking.computerId === computerId) asking.settle({ error })
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /**
   * Send now, or for a cloud computer that is stopped or starting, start it and send once its
   * runner connects; the same, without starting it, while its runner restarts into an update. A
   * member's machine that is offline returns 'offline'. A command with a commandId is kept until
   * its runner acknowledges it, and sent again when it reconnects (src/runner-commands.ts):
   * queued, it survives a restart of the API or of this hub. One that is not kept goes only while
   * `wanted` still holds once it is packed (a terminal whose dashboard left meanwhile): otherwise
   * it is neither sent nor queued, and 'queued' is returned.
   */
  async dispatch(
    computer: { id: string; kind: string; organizationId?: string; workspaceId?: string },
    message: ApiToRunner,
    wanted?: () => boolean,
  ): Promise<'sent' | 'queued' | 'offline'> {
    const updating = this.isRestarting(computer.id)
    const conn = this.runners.get(computer.id)
    if (!conn && computer.kind !== 'cloud' && !updating) return 'offline'
    // Its specs' large parts by hash (src/spec-parts.ts): a kept command stays small, and goes so
    // to a runner that fetches them (sendKept sends an older one the whole). One not kept is packed
    // only for the runner connected now, and sent whole should another have connected meanwhile.
    const whole = message
    if (isDurable(message) || (conn && takesParts(conn.protocolVersion ?? 0)))
      message = await packCommand(this.workspaceId, message)
    if (isDurable(message)) {
      const kept = message
      // The person's word and Chief's answers: kept and sent in the order the thread reads them.
      const thread = orderedThread(kept)
      const go = async () => {
        // Kept already (a stable id tried again after a restart): it goes, or went, from that row.
        // Moot (an answer of Chief's the person's word overtook): it never goes.
        if ((await keepCommand({ ...computer, workspaceId: this.workspaceId }, kept)) !== 'kept')
          return 'queued' as const
        const now = this.runners.get(computer.id)
        if (!now || this.isRestarting(computer.id)) return null
        if (thread) await this.sendOrdered(computer.id, now, thread, kept)
        else await this.sendKept(computer.id, now, kept)
        return 'sent' as const
      }
      const done = thread ? await this.inThreadOrder(thread, go) : await go()
      if (done) return done
    } else if (wanted && !wanted()) {
      return 'queued'
    } else if (
      this.sendToRunner(computer.id, this.runners.get(computer.id) === conn ? message : whole)
    ) {
      return 'sent'
    } else {
      const list = this.queued.get(computer.id) ?? []
      list.push({ message: whole, at: Date.now() })
      this.queued.set(computer.id, list)
      this.saveQueued()
    }
    // Not waited for: it asks the provider first, at times for seconds, and the answer here is
    // the same.
    if (!updating) wake(computer.id)
    return 'queued'
  }

  private saveQueued() {
    if (!this.host.hibernates) return
    const entries = [...this.queued].filter(([, list]) => list.length)
    const json = JSON.stringify(entries)
    // A message too large to keep stays in memory: the hub is awake while its computer starts.
    if (json.length > QUEUE_SAVED_MAX) {
      console.warn(
        `hub ${this.workspaceId}: queued commands too large to keep (${json.length} chars)`,
      )
      return
    }
    this.host.save('queued', entries.length ? entries : undefined)
  }

  /**
   * Run `fn` once the thread's commands that go in order before it are kept and sent: one at a
   * time, in the order they came (dispatch, flushQueue, resendCommands).
   */
  private async inThreadOrder<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.inOrder.get(sessionId)
    let release!: () => void
    const mine = new Promise<void>((resolve) => (release = resolve))
    const last = before ? before.then(() => mine) : mine
    this.inOrder.set(sessionId, last)
    try {
      if (before) await before
      return await fn()
    } finally {
      release()
      if (this.inOrder.get(sessionId) === last) this.inOrder.delete(sessionId)
    }
  }

  /** sendKept, after its thread's commands that go in order before it (inThreadOrder). */
  private sendInOrder(computerId: string, conn: RunnerConn, kept: DurableCommand) {
    const thread = orderedThread(kept)
    return thread
      ? this.inThreadOrder(thread, () => this.sendOrdered(computerId, conn, thread, kept))
      : this.sendKept(computerId, conn, kept)
  }

  /**
   * Send a command that goes in order (orderedThread) after its thread's older ones still waiting
   * for the runner that this connection has not had (keptBefore): a runner that came back gets an
   * answer of Chief's sent before it went before the person's word sent since, whichever of the
   * replay (flushQueue, resendCommands) and the new command comes first. The runner takes a
   * command once, however often it is sent.
   */
  private async sendOrdered(
    computerId: string,
    conn: RunnerConn,
    sessionId: string,
    kept: DurableCommand,
  ) {
    for (const id of await keptBefore(computerId, sessionId, kept.commandId)) {
      if (this.sentOn.get(conn)?.has(id)) continue
      const older = await commandMessage(id)
      if (older && orderedThread(older)) await this.sendKept(computerId, conn, older)
    }
    await this.sendKept(computerId, conn, kept)
  }

  /** Send a kept command on this connection, unless an older runner took it already. */
  async sendKept(computerId: string, conn: RunnerConn, kept: DurableCommand) {
    const protocol = conn.protocolVersion ?? 0
    // A turn kept before its workspace's deletion began: held, pending, until the deletion is
    // done (and the command with it) or has failed.
    if (kept.type === 'thread.prompt' && (await beingDeleted(this.workspaceId))) return
    if (blockedPiCommand(kept)) return rejectPiCommand(computerId, kept.commandId)
    // A runner too old to take it: it stays pending for one that is updated (MOOT_AFTER_MS).
    if (kept.type === 'thread.settle' && protocol < SETTLE_PROTOCOL) return
    // A side chat's (ThreadSpec.side), queued while its computer was away, for a runner too old
    // to run it in its parent's folder from its conversation: it would start afresh elsewhere.
    // It stays pending for one that is updated, as a settle does.
    if (
      protocol < PROJECT_CHAT_PROTOCOL &&
      (('thread' in kept && kept.thread.chat) ||
        (kept.type === 'thread.queued' && kept.projectQueued))
    )
      return
    if (sidesFor(kept) && protocol < SIDE_CHAT_PROTOCOL) return
    // Not where its thread is now: not sent.
    if (!(await asOfNow(computerId, kept))) return
    // Claimed, as it is now (runner-commands.ts).
    const claimed = await noteSent(kept.commandId, protocol)
    if (!claimed) return
    // Check the actual claimed payload as well: it may have changed since we read the queue.
    if (blockedPiCommand(claimed))
      return rejectPiCommand(computerId, kept.commandId, protocol < OUTBOX_PROTOCOL)
    // Built before its thread last arrived here: brought up to date.
    const message = await asOfNow(computerId, claimed)
    if (!message) return
    // A turn on the thread's own model, for a runner too old to make its agent anew for it
    // (THREAD_RUN_PROTOCOL): it stays pending for the updated one, as an older one would keep a
    // warm session on the teammate's own model.
    if (
      message.type === 'thread.prompt' &&
      protocol < THREAD_RUN_PROTOCOL &&
      [message.thread, ...message.then].some((spec) => spec.model)
    ) {
      await unclaim(message.commandId)
      return
    }
    // A turn on an OpenRouter account or an endpoint, queued while the computer was away, for a
    // runner too old to read it (OPENROUTER_PROTOCOL, PI_ENDPOINT_PROTOCOL): it stays pending for the
    // updated one.
    if (
      'thread' in message &&
      [message.thread, ...('then' in message && message.then ? message.then : [])].some((spec) =>
        [spec.account, ...spec.fallbacks].some(
          (a) =>
            (a.provider === 'openrouter' && protocol < OPENROUTER_PROTOCOL) ||
            // AI included's account, which an older runner would look for a key of.
            (a.included === true && protocol < INCLUDED_AI_PROTOCOL) ||
            (a.provider === 'endpoint' && protocol < PI_ENDPOINT_PROTOCOL),
        ),
      )
    ) {
      await unclaim(message.commandId)
      return
    }
    // Kept with its specs' large parts by hash: whole for a runner that cannot fetch them. One that
    // cannot be made whole (a part gone) stays pending, not sent: a ticket says so after a day.
    let whole: ApiToRunner = message
    if (!takesParts(protocol) || !takesCatalogs(protocol))
      try {
        whole = await unpackCommand(this.workspaceId, message)
        // Its Apps' operations too, which a runner before CATALOG_PROTOCOL does not fetch.
        if (!takesCatalogs(protocol)) whole = await inlineCatalogs(this.workspaceId, whole)
      } catch (error) {
        console.error(`command ${message.commandId} not sent: ${String(error)}`)
        noteFailure('spec-parts', `command ${message.commandId} not sent: ${String(error)}`)
        await unclaim(message.commandId)
        return
      }
    if (this.runners.get(computerId) !== conn) return
    this.touch(computerId)
    this.send(conn, whole)
    // Recovery can send a batch during hello, before flushQueue runs
    // and before this connection can process its acknowledgement.
    if (orderedThread(kept) || (kept.type === 'thread.retry' && kept.projectInputs?.length)) {
      const sent = this.sentOn.get(conn) ?? new Set<string>()
      this.sentOn.set(conn, sent.add(kept.commandId))
      // The oldest goes: a connection that lasts days would otherwise keep every one.
      if (sent.size > SENT_REMEMBERED) sent.delete(sent.values().next().value!)
    }
  }

  /** Sign-ins queued for this computer whose start command is still waiting to go (flushQueue). */
  queuedLoginIds(computerId: string, now = Date.now()) {
    const list = this.queued.get(computerId) ?? []
    return list
      .filter((q) => now - q.at < QUEUE_TTL_MS && q.message.type === 'account.login.start')
      .map((q) => (q.message as Extract<ApiToRunner, { type: 'account.login.start' }>).loginId)
  }

  /** A runner said hello: what waited for it goes, the kept commands first, in order. */
  async flushQueue(computerId: string, conn: RunnerConn) {
    for (const command of await pendingCommands(computerId)) {
      if (this.runners.get(computerId) !== conn) return
      // Sent on this connection already, before a command of its thread kept since (sendOrdered).
      if (this.sentOn.get(conn)?.has(command.id)) continue
      const message = await commandMessage(command.id)
      if (message) await this.sendInOrder(computerId, conn, message)
    }
    const list = this.queued.get(computerId) ?? []
    this.queued.delete(computerId)
    this.saveQueued()
    // Queued whole (dispatch packs only for the runner connected then).
    for (const { message, at } of list) {
      const login =
        message.type === 'account.login.start'
          ? inHub(this, () => loginById(message.loginId))
          : undefined
      if (Date.now() - at >= QUEUE_TTL_MS) {
        // Kept across hello's loginsLost check just before expiry: settle it explicitly so the
        // account does not stay stuck in signing_in while the runner is online.
        if (login) {
          inHub(this, () => endLogin(login.loginId))
          await prisma.account
            .updateMany({
              where: { id: login.accountId, status: 'signing_in' },
              data: { status: 'needs_sign_in' },
            })
            .catch((error: unknown) =>
              console.error(`expiring queued sign-in ${login.accountId} failed`, error),
            )
          trackSignInFailed(login, 'offline')
          this.sendToMember(login.memberId, {
            type: 'account.login',
            accountId: login.accountId,
            state: 'failed',
            error: 'The computer did not come online in time. Sign in again.',
          })
        }
        continue
      }
      if (message.type === 'account.login.start' && !login) continue
      if (this.sendToRunner(computerId, message) && login) trackSignInStarted(login)
    }
  }

  /**
   * Each minute, for each of this workspace's computers with commands waiting: commands its
   * connected runner has not acknowledged a while after they were sent (the connection died
   * before anyone noticed) go again; a cloud computer that is not up is started again (a start
   * a restart cut off). Commands not through in a day are given up by the job (giveUp).
   */
  async resendCommands(waiting: { computerId: string; since: number }[], now = Date.now()) {
    for (const { computerId, since } of waiting) {
      const conn = this.runners.get(computerId)
      if (this.isRestarting(computerId)) continue
      if (conn) {
        for (const command of await pendingCommands(computerId, now)) {
          const due =
            !command.sentAt ||
            ((conn.protocolVersion ?? 0) >= OUTBOX_PROTOCOL &&
              now - command.sentAt.getTime() > RESEND_MS)
          if (!due) continue
          const message = await commandMessage(command.id)
          if (message) await this.sendInOrder(computerId, conn, message)
        }
      } else if (now - since > 60_000) {
        const computer = await prisma.computer.findUnique({
          where: { id: computerId },
          select: { kind: true, status: true },
        })
        if (computer?.kind === 'cloud' && computer.status !== 'destroyed') wake(computerId)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Dashboards
  // -------------------------------------------------------------------------

  /** Send to the workspace's dashboards, or to those following a thread. */
  broadcast(message: ApiToBrowser, sessionId?: string) {
    for (const b of this.browsers) {
      if (sessionId && !b.sessions.has(sessionId)) continue
      this.send(b, message)
    }
  }

  /** Whether a computer is there now, for dashboards: its threads say so without fetching anything. */
  computerUpdated(computerId: string, status?: string): ApiToBrowser {
    return {
      type: 'computer.updated',
      computerId,
      online: this.isOnline(computerId),
      restarting: this.isRestarting(computerId),
      ...(status ? { status } : {}),
    }
  }

  /** Tell dashboards a computer's status or connection changed. */
  broadcastComputer(computerId: string, status?: string) {
    this.broadcast(this.computerUpdated(computerId, status))
  }

  /** Send to every open dashboard of one member, e.g. sign-in progress for their account. */
  sendToMember(memberId: string, message: ApiToBrowser) {
    for (const b of this.browsers) if (b.scope.memberId === memberId) this.send(b, message)
  }

  /**
   * Tell the workspace's connected runners the library or memory changed, so they fetch it
   * again, and its dashboards, so open documents can show they changed. Changes in quick
   * succession go as one.
   */
  notifyLibraryChanged() {
    this.debounce('library')
  }

  /**
   * Tell dashboards a list changed (tickets, pull requests, mail, teammates, Apps), so lists and
   * sidebar badges refetch. Coalesced: a burst of writes is one message, sent once they settle.
   */
  notifyList(type: ListType) {
    this.debounce(`list:${type}`)
  }

  private debounce(key: string) {
    if (this.debounced.has(key)) return
    this.debounced.add(key)
    this.host.schedule(`debounce:${key}`, SETTLE_MS)
  }

  private flushDebounced(key: string) {
    this.debounced.delete(key)
    if (key === 'library') {
      for (const conn of this.runners.values())
        if ((conn.protocolVersion ?? 0) >= 4) this.send(conn, { type: 'library.changed' })
      this.broadcast({ type: 'library.updated' })
    } else if (key.startsWith('list:')) {
      this.broadcast({ type: key.slice('list:'.length) as ListType })
    }
  }

  /**
   * Whether a member is looking at a dashboard of this workspace, or was in the last
   * `withinMs`: what would notify them is already in front of them.
   */
  isLooking(memberId: string, withinMs: number) {
    const now = Date.now()
    for (const b of this.browsers)
      if (b.scope.memberId === memberId && b.visibleUntil > now) return true
    return now - (this.lastLooked.get(memberId) ?? 0) < withinMs
  }

  /** A presence message: in view for a while, or left it. */
  notePresence(conn: BrowserConn, visible: boolean) {
    if (visible) conn.visibleUntil = Date.now() + PRESENCE_MS
    else this.leftView(conn)
    this.host.persist(conn)
  }

  leftView(conn: BrowserConn) {
    const now = Date.now()
    if (conn.visibleUntil > now) {
      this.lastLooked.set(conn.scope.memberId, now)
      for (const [id, at] of this.lastLooked)
        if (now - at > 24 * 60 * 60_000) this.lastLooked.delete(id)
      this.host.save('last-looked', [...this.lastLooked])
    }
    conn.visibleUntil = 0
  }

  // -------------------------------------------------------------------------
  // Threads whose events wait
  // -------------------------------------------------------------------------

  /** Since when a thread's events have not reached Brigade, or null. */
  eventsWaitingSince(sessionId: string) {
    return this.eventsWaiting.get(sessionId)?.since ?? null
  }

  /** The runner's threads whose events wait, as it says now; returns the ids whose state changed. */
  setEventsWaiting(computerId: string, own: Map<string, string>, listed: Set<string>) {
    const changed: string[] = []
    for (const [id, w] of [...this.eventsWaiting])
      if (w.computerId === computerId && !listed.has(id)) {
        this.eventsWaiting.delete(id)
        changed.push(id)
      }
    for (const [id, since] of own) {
      this.eventsWaiting.set(id, { computerId, since })
      changed.push(id)
    }
    this.saveEventsWaiting()
    return changed
  }

  /** Threads whose events waited on a computer whose runner went: they wait on it now, as it shows. */
  forgetEventsWaiting(computerId: string) {
    const gone = [...this.eventsWaiting]
      .filter(([, w]) => w.computerId === computerId)
      .map(([id]) => id)
    for (const id of gone) this.eventsWaiting.delete(id)
    if (gone.length) this.saveEventsWaiting()
    return gone
  }

  /** Every thread whose events wait, with its computer and since when: the ops checks look. */
  threadsWaiting() {
    return [...this.eventsWaiting].map(([sessionId, w]) => ({ sessionId, ...w }))
  }

  waitingOn(computerId: string) {
    return new Map(
      [...this.eventsWaiting]
        .filter(([, w]) => w.computerId === computerId)
        .map(([id, w]) => [id, w.since]),
    )
  }

  private saveEventsWaiting() {
    this.host.save('events-waiting', this.eventsWaiting.size ? [...this.eventsWaiting] : undefined)
    this.host.reportWaiting?.(this.threadsWaiting())
  }

  /** Tell dashboards whether these threads' events wait now. */
  async broadcastEventsWaiting(ids: string[]) {
    if (!ids.length) return
    const sessions = await prisma.session.findMany({
      where: { id: { in: ids }, workspaceId: this.workspaceId },
      select: { id: true, status: true },
    })
    for (const s of sessions)
      this.broadcast({
        type: 'thread.updated',
        sessionId: s.id,
        status: s.status,
        eventsWaitingSince: this.eventsWaitingSince(s.id),
      })
  }

  // -------------------------------------------------------------------------
  // Terminals
  // -------------------------------------------------------------------------

  /** The dashboard a takeover terminal is relayed to. */
  terminalOf(terminalId: string) {
    for (const b of this.browsers) {
      const terminal = b.terminals.find((t) => t.terminalId === terminalId)
      if (terminal) return { conn: b, terminal }
    }
    return undefined
  }

  /** How many terminals a member has open in a thread, on all their dashboards. */
  terminalsOf(memberId: string, sessionId: string) {
    let open = 0
    for (const b of this.browsers)
      if (b.scope.memberId === memberId)
        open += b.terminals.filter((t) => t.sessionId === sessionId).length
    return open
  }

  addTerminal(
    conn: BrowserConn,
    terminal: { terminalId: string; computerId: string; sessionId: string },
  ) {
    conn.terminals = [
      ...conn.terminals.filter((t) => t.terminalId !== terminal.terminalId),
      terminal,
    ]
    this.host.persist(conn)
  }

  removeTerminal(conn: BrowserConn, terminalId: string) {
    const terminal = conn.terminals.find((t) => t.terminalId === terminalId)
    conn.terminals = conn.terminals.filter((t) => t.terminalId !== terminalId)
    this.host.persist(conn)
    if (terminal) this.dropQueuedTerminal(terminal.computerId, terminalId)
  }

  /**
   * A terminal gone before its computer took it (asleep, waking): its open, queued meanwhile,
   * never goes, so no shell starts with no tab left to close it.
   */
  private dropQueuedTerminal(computerId: string, terminalId: string) {
    const list = this.queued.get(computerId)
    if (!list) return
    const kept = list.filter(
      ({ message }) => !(message.type === 'terminal.open' && message.terminalId === terminalId),
    )
    if (kept.length === list.length) return
    if (kept.length) this.queued.set(computerId, kept)
    else this.queued.delete(computerId)
    this.saveQueued()
  }

  // -------------------------------------------------------------------------
  // Device input streams (docs/devices.md)
  // -------------------------------------------------------------------------

  /** The dashboard a device simulator input stream is relayed to. */
  deviceStreamOf(streamId: string) {
    for (const b of this.browsers) {
      const stream = (b.deviceStreams ?? []).find((s) => s.streamId === streamId)
      if (stream) return { conn: b, stream }
    }
    return undefined
  }

  addDeviceStream(
    conn: BrowserConn,
    stream: { streamId: string; computerId: string; sessionId: string },
  ) {
    conn.deviceStreams = [
      ...(conn.deviceStreams ?? []).filter((s) => s.streamId !== stream.streamId),
      stream,
    ]
    this.host.persist(conn)
  }

  removeDeviceStream(conn: BrowserConn, streamId: string) {
    conn.deviceStreams = (conn.deviceStreams ?? []).filter((s) => s.streamId !== streamId)
    this.host.persist(conn)
  }

  private static readonly MAX_DEVICE_PEERS_PER_SOCKET = 16

  /** The dashboard whose socket last heartbeated a device simulator WebRTC peer. */
  devicePeerOf(peerSessionId: string) {
    for (const b of this.browsers) {
      const peer = (b.devicePeers ?? []).find((p) => p.peerSessionId === peerSessionId)
      if (peer) return { conn: b, peer }
    }
    return undefined
  }

  noteDevicePeer(conn: BrowserConn, peer: { peerSessionId: string; computerId: string }) {
    const existing = conn.devicePeers ?? []
    if (
      existing.some(
        (p) => p.peerSessionId === peer.peerSessionId && p.computerId === peer.computerId,
      )
    ) {
      return
    }
    for (const b of this.browsers) {
      if (b === conn || !(b.devicePeers ?? []).some((p) => p.peerSessionId === peer.peerSessionId))
        continue
      b.devicePeers = (b.devicePeers ?? []).filter((p) => p.peerSessionId !== peer.peerSessionId)
      this.host.persist(b)
    }
    const next = [...existing.filter((p) => p.peerSessionId !== peer.peerSessionId), peer]
    conn.devicePeers = next.slice(-WorkspaceHub.MAX_DEVICE_PEERS_PER_SOCKET)
    this.host.persist(conn)
  }

  removeDevicePeer(conn: BrowserConn, peerSessionId: string) {
    const existing = conn.devicePeers ?? []
    if (!existing.some((p) => p.peerSessionId === peerSessionId)) return
    conn.devicePeers = existing.filter((p) => p.peerSessionId !== peerSessionId)
    this.host.persist(conn)
  }

  // -------------------------------------------------------------------------
  // Connections opening and closing
  // -------------------------------------------------------------------------

  /** A runner's connection said hello: it is the computer's now, any other one is replaced. */
  takeOver(conn: RunnerConn) {
    const before = this.runners.get(conn.computerId)
    if (before && before !== conn) before.socket.close(4001, 'replaced by a newer connection')
    this.arriving.delete(conn)
    this.runners.set(conn.computerId, conn)
    this.restarted(conn.computerId)
    // Its runner is back: a later absence starts its count and its restarts afresh (runnerAway).
    this.forgetAway(conn.computerId)
    this.host.persist(conn)
    // Streams relayed before this connection died with the one before it: a runner closes its
    // device hub sockets when its connection drops (DeviceManager.connectionLost), or restarts.
    // One that reconnects before its old socket's close reaches the hub (that close is then
    // ignored, runnerClosed) would leave them open here, with their dashboards never told.
    if (before !== conn) this.closeDeviceStreams(conn.computerId, { tellRunner: true })
    this.scheduleTick()
  }

  /**
   * A runner's connection closed. Returns true when it was the computer's, and the computer is
   * offline now (not restarting into an update): the caller tells what waited on it.
   */
  runnerClosed(conn: RunnerConn) {
    for (const timer of conn.retries.values()) clearTimeout(timer)
    this.arriving.delete(conn)
    if (this.runners.get(conn.computerId) !== conn) return false
    this.runners.delete(conn.computerId)
    // Restarting into an update: the next runner takes over in a moment (restarting).
    if (this.isRestarting(conn.computerId)) return false
    this.failAsking(conn.computerId, 'The computer went offline')
    this.closeDeviceStreams(conn.computerId)
    return true
  }

  /**
   * The computer's runner is gone (runnerClosed, forgotten by dropRunner, or replaced by a new
   * connection, takeOver): the device input streams relayed to it are forgotten and their dashboards told, so they open new ones once it
   * is back rather than send into a stream nobody relays.
   */
  private closeDeviceStreams(computerId: string, options: { tellRunner?: boolean } = {}) {
    for (const b of this.browsers) {
      const affected = (b.deviceStreams ?? []).filter((s) => s.computerId === computerId)
      if (affected.length === 0) continue
      b.deviceStreams = (b.deviceStreams ?? []).filter((s) => s.computerId !== computerId)
      this.host.persist(b)
      for (const s of affected) {
        // A runner from before connectionLost kept its socket to the device hub: let go of it.
        if (options.tellRunner)
          this.sendToRunner(
            computerId,
            { type: 'device.input.close', streamId: s.streamId },
            { touch: false },
          )
        this.send(b, {
          type: 'device.input.closed',
          streamId: s.streamId,
          reason: 'The computer went offline',
        })
      }
    }
  }

  browserOpened(conn: BrowserConn) {
    this.browsers.add(conn)
    this.scheduleTick()
  }

  /**
   * A member was removed or their role changed (src/member-remove.ts, src/routes/members.ts):
   * their dashboards' sockets, and the terminals relayed to them, close. A dashboard connects
   * again with its new role, or not at all once they are out.
   */
  dropMember(memberId: string) {
    for (const conn of [...this.browsers]) {
      if (conn.scope.memberId !== memberId) continue
      this.browserClosed(conn)
      conn.socket.close(4003, 'membership changed')
    }
  }

  /**
   * Dashboards whose member was removed or changed role close, should dropMember not have reached
   * the hub: checked on each tick, and before a dashboard opens a thread or a terminal.
   */
  async dropLapsed(conns: Iterable<BrowserConn> = this.browsers) {
    const lapsed = await lapsedMembers([...conns].map((c) => c.scope))
    for (const memberId of lapsed) this.dropMember(memberId)
    return lapsed
  }

  /** A dashboard's connection closed: its terminals close on their runners. */
  browserClosed(conn: BrowserConn) {
    this.browsers.delete(conn)
    this.leftView(conn)
    for (const t of conn.terminals) {
      this.dropQueuedTerminal(t.computerId, t.terminalId)
      this.sendToRunner(t.computerId, { type: 'terminal.close', terminalId: t.terminalId })
    }
    conn.terminals = []
    for (const s of conn.deviceStreams ?? [])
      this.sendToRunner(s.computerId, { type: 'device.input.close', streamId: s.streamId })
    conn.deviceStreams = []
    conn.devicePeers = []
  }

  // -------------------------------------------------------------------------
  // Time
  // -------------------------------------------------------------------------

  /** A timer of this hub's is due (host.schedule). */
  async onTimer(key: string) {
    if (key.startsWith('restart:')) return this.restartTimedOut(key.slice('restart:'.length))
    if (key.startsWith('debounce:')) return this.flushDebounced(key.slice('debounce:'.length))
    if (key === 'tick') {
      await this.tick()
      this.scheduleTick()
      return
    }
    // Sign-ins whose computer stayed away (watchLoginsAway).
    if (key.startsWith('logins:')) {
      const { giveUpLoginsAway } = await import('./runner-messages.js')
      // logins:<computer>, or logins:<computer>:<login> for one tried again (giveUpLoginsAway).
      const [computerId, loginId] = key.slice('logins:'.length).split(':')
      return giveUpLoginsAway(this, computerId!, loginId)
    }
    // A thread's release that its runner never answered (src/move.ts).
    if (key.startsWith('move:')) {
      const { releaseTimedOut } = await import('../move.js')
      return releaseTimedOut(this, key.slice('move:'.length))
    }
  }

  /**
   * The next tick, while there is something to watch. A hub that hibernates wakes for it only as
   * often as a runner may stay silent: a dashboard needs no ping from it.
   */
  private scheduleTick() {
    if (this.runners.size || this.arriving.size || (!this.host.hibernates && this.browsers.size))
      this.host.schedule('tick', this.host.hibernates ? SILENT_MS : TICK_MS)
  }

  /**
   * Every half minute while sockets are open: runners that stopped saying anything, whose
   * connection died without closing (a cloud computer stopped or crashed, a laptop asleep), are
   * forgotten (until then the computer looked online, and commands sent to it were lost);
   * runners installed from another bundle than the one served are told once; dashboards hear
   * something, before their socket looks idle, unless they keep it alive themselves.
   */
  async tick(now = Date.now()) {
    // A deletion cut short (a restart) lowers no fence: once its lease is over, runners it held
    // back are sent away too.
    if ([...this.runners.values()].some((c) => c.heldBack))
      if (!(await beingDeleted(this.workspaceId).catch(() => true))) this.releaseHeldBack()
    await this.dropLapsed().catch((error: unknown) => console.error('dropLapsed', error))
    for (const conn of [...this.runners.values()]) {
      if ((conn.protocolVersion ?? 0) < HEARTBEAT_PROTOCOL) continue
      const heard = Math.max(conn.heardAt, this.host.heardAt?.(conn.socket) ?? 0)
      if (now - heard < SILENT_MS) continue
      console.warn(
        `runner of ${conn.computerId} silent for ${Math.round((now - heard) / 1000)} s: forgotten`,
      )
      // A cloud computer's, for operators: a member's laptop that sleeps goes silent too.
      const computer = await prisma.computer
        .findUnique({ where: { id: conn.computerId }, select: { kind: true } })
        .catch(() => null)
      if (computer?.kind === 'cloud')
        noteFailure('runner-silent', `runner of ${conn.computerId} silent`, {
          workspaceId: this.workspaceId,
        })
      if (this.runners.get(conn.computerId) === conn) this.dropRunner(conn.computerId)
    }
    const bundle = await runnerBundle().catch(() => null)
    if (bundle)
      for (const conn of this.runners.values()) {
        if ((conn.protocolVersion ?? 0) < 3 || !conn.bundle || conn.bundle === bundle) continue
        if (conn.offered === bundle) continue
        conn.offered = bundle
        this.host.persist(conn)
        this.send(conn, { type: 'update.available', bundle })
      }
    if (!this.host.hibernates) for (const conn of this.browsers) this.send(conn, { type: 'ping' })
    // Again while runners are connected: the checks forget a report that is not renewed.
    if (this.eventsWaiting.size) this.host.reportWaiting?.(this.threadsWaiting())
  }

  /** Every socket closes: the workspace's hub moved, and they connect again to where it is now. */
  closeAll(code: number, reason: string) {
    for (const conn of [...this.runners.values(), ...this.arriving, ...this.browsers])
      conn.socket.close(code, reason)
  }

  /** What this hub holds now, for the minute's log (docs/workspace-hubs-plan.md, Phase 0). */
  sizes() {
    let queued = 0
    for (const list of this.queued.values()) queued += list.length
    let terminals = 0
    for (const b of this.browsers) terminals += b.terminals.length
    return {
      runners: this.runners.size + this.arriving.size,
      browsers: this.browsers.size,
      queued,
      asking: this.asking.size,
      restarting: this.restarting.size,
      eventsWaiting: this.eventsWaiting.size,
      terminals,
    }
  }

  /** Nothing open or waiting: a process may let the hub go. */
  idle() {
    const s = this.sizes()
    if (!Object.values(s).every((n) => n === 0) || this.debounced.size) return false
    // What other modules keep: empty maps and sets are nothing.
    for (const value of this.locals.values()) {
      if (value instanceof Map || value instanceof Set || value instanceof DurableMap) {
        if (value.size) return false
      } else if (value && typeof value === 'object') {
        for (const inner of Object.values(value))
          if ((inner instanceof Map || inner instanceof Set) && inner.size) return false
      } else return false
    }
    return true
  }
}

/** A map kept with the hub (WorkspaceHub.durable): each change is saved. */
export class DurableMap<V> {
  private readonly map: Map<string, V>

  constructor(
    private readonly host: HubHost,
    private readonly key: string,
  ) {
    this.map = new Map(host.load<[string, V][]>(key) ?? [])
  }

  get(id: string) {
    return this.map.get(id)
  }

  has(id: string) {
    return this.map.has(id)
  }

  set(id: string, value: V) {
    this.map.set(id, value)
    this.save()
  }

  delete(id: string) {
    const had = this.map.delete(id)
    if (had) this.save()
    return had
  }

  values() {
    return [...this.map.values()]
  }

  entries() {
    return [...this.map.entries()]
  }

  get size() {
    return this.map.size
  }

  /** Saved after a change to a value in place. */
  save() {
    this.host.save(this.key, this.map.size ? [...this.map] : undefined)
  }
}

/** A connection's id. */
export const connectionId = () => randomUUID()

/** A command for a side chat (ThreadSpec.side): its thread's spec, or a later responder's, says so. */
export const sidesFor = (message: DurableCommand) =>
  'thread' in message &&
  [message.thread, ...('then' in message && message.then ? message.then : [])].some(
    (spec) => !!spec.side,
  )
