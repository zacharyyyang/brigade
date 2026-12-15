// What code outside a workspace's hub may ask of it (docs/workspace-hubs-plan.md): each
// operation runs in the hub, wherever it is, with its arguments and result copied across (they
// cross to another Durable Object once hubs are objects of their own). hubs.get(workspaceId)
// gives them as async methods (src/hub.ts).
import type { AccountRef, ApiToBrowser, ApiToRunner } from '@brigade/contracts'
import type { Computer } from '../generated/prisma/client.js'
import type { Scope } from '../db.js'
import type { ListType, WorkspaceHub } from './workspace-hub.js'

// Modules whose functions run in the hub are loaded when an operation first needs them, so that
// importing the hub's interface loads none of the API.
const cloud = () => import('../cloud.js')
const replace = () => import('../cloud-replace.js')
const held = () => import('../held-calls.js')
const logins = () => import('../logins.js')
const move = () => import('../move.js')
const mail = () => import('../mail/inbound.js')
const dryRuns = () => import('../playbook-dry-runs.js')

type Actor = { type: 'member' | 'system'; id: string }

export const operations = {
  // Its computers' connections.
  isOnline: (hub: WorkspaceHub, computerId: string) => hub.isOnline(computerId),
  connectedSince: (hub: WorkspaceHub, computerId: string) => hub.connectedSince(computerId),
  isRestarting: (hub: WorkspaceHub, computerId: string) => hub.isRestarting(computerId),
  runnerAway: (hub: WorkspaceHub, computerId: string) => hub.runnerAway(computerId),
  runnerProtocol: (hub: WorkspaceHub, computerId: string) => hub.runnerProtocol(computerId),
  presence: (hub: WorkspaceHub, computerIds: string[]) => hub.presence(computerIds),

  // Its dashboards.
  isLooking: (hub: WorkspaceHub, memberId: string, withinMs: number) =>
    hub.isLooking(memberId, withinMs),
  threadsWaiting: (hub: WorkspaceHub) => hub.threadsWaiting(),
  dropMember: (hub: WorkspaceHub, memberId: string) => hub.dropMember(memberId),
  eventsWaitingSince: (hub: WorkspaceHub, sessionIds: string[]) =>
    Object.fromEntries(sessionIds.map((id) => [id, hub.eventsWaitingSince(id)])),

  // Sending to runners.
  sendToRunner: (
    hub: WorkspaceHub,
    computerId: string,
    message: ApiToRunner,
    options?: { touch?: boolean; minProtocol?: number },
  ) => hub.sendToRunner(computerId, message, options),
  dispatch: (
    hub: WorkspaceHub,
    computer: { id: string; kind: string; organizationId?: string; workspaceId?: string },
    message: ApiToRunner,
  ) => hub.dispatch(computer, message),
  askRunner: (
    hub: WorkspaceHub,
    computerId: string,
    message: Extract<ApiToRunner, { requestId: string }>,
    timeoutMs: number,
    options?: { touch?: boolean; offline?: string },
  ) => hub.askRunner(computerId, message, timeoutMs, options),
  dropRunner: (hub: WorkspaceHub, computerId: string) => hub.dropRunner(computerId),
  releaseHeldBack: (hub: WorkspaceHub) => hub.releaseHeldBack(),
  resendCommands: (hub: WorkspaceHub, waiting: { computerId: string; since: number }[]) =>
    hub.resendCommands(waiting),

  // Telling dashboards (and runners, for the library). Never fail their caller (notify).
  broadcast: (hub: WorkspaceHub, message: ApiToBrowser, sessionId?: string) =>
    hub.broadcast(message, sessionId),
  broadcastComputer: (hub: WorkspaceHub, computerId: string, status?: string) =>
    hub.broadcastComputer(computerId, status),
  sendToMember: (hub: WorkspaceHub, memberId: string, message: ApiToBrowser) =>
    hub.sendToMember(memberId, message),
  notifyLibraryChanged: (hub: WorkspaceHub) => hub.notifyLibraryChanged(),
  notifyList: (hub: WorkspaceHub, type: ListType) => hub.notifyList(type),

  // Its cloud computers (src/cloud.ts, src/cloud-replace.ts).
  touch: (hub: WorkspaceHub, computerId: string) => hub.touch(computerId),
  ensureRunning: async (_hub: WorkspaceHub, computerId: string) =>
    (await cloud()).ensureRunning(computerId),
  provisionComputer: async (
    _hub: WorkspaceHub,
    computer: { id: string; organizationId: string; workspaceId: string; kind: string },
    created: boolean,
  ) => (await cloud()).provisionComputer(computer, created),
  isProvisioning: async (_hub: WorkspaceHub, computerId: string) =>
    (await cloud()).isProvisioning(computerId),
  stopComputer: async (
    _hub: WorkspaceHub,
    computer: { id: string; organizationId: string; workspaceId: string; providerRef: unknown },
    actor: Actor,
  ) => (await cloud()).stopComputer(computer, actor),
  shutDown: async (_hub: WorkspaceHub, computer: Computer) => (await cloud()).shutDown(computer),
  enforcePlan: async (_hub: WorkspaceHub, computer: Computer) =>
    (await cloud()).enforcePlan(computer),
  checkIdle: async (_hub: WorkspaceHub, computer: Computer) => (await cloud()).checkIdle(computer),
  backupComputer: async (_hub: WorkspaceHub, computerId: string, timeoutMs?: number) =>
    (await replace()).backupComputer(computerId, timeoutMs),
  driveReplacement: async (_hub: WorkspaceHub, id: string) => (await replace()).drive(id),

  // Sign-ins (src/logins.ts).
  startLogin: async (
    _hub: WorkspaceHub,
    input: { accountId: string; memberId: string; computerId: string; account: AccountRef },
    computer: { id: string; kind: string },
    options?: { keepLive?: boolean },
  ) => (await logins()).startLogin(input, computer, options),
  loginStates: async (_hub: WorkspaceHub, accountIds: string[]) =>
    (await logins()).loginStates(accountIds),
  submitLoginCode: async (
    _hub: WorkspaceHub,
    accountId: string,
    memberId: string,
    code: string,
    email?: string,
  ) => (await logins()).submitLoginCode(accountId, memberId, code, email),
  cancelLogin: async (_hub: WorkspaceHub, accountId: string) =>
    (await logins()).cancelLogin(accountId),

  // Calls held for a person (src/held-calls.ts).
  runHeld: async (_hub: WorkspaceHub, id: string) => (await held()).runHeld(id),

  // Mail a thread's email_wait awaits (src/mail/inbound.ts).
  takeAwaitedMail: async (_hub: WorkspaceHub, sessionId: string, messageId: string) =>
    (await mail()).takeAwaitedMail(sessionId, messageId),

  // Calendar changes teammates' calls made (src/connectors/google-calendar.ts).
  ownCalendarChanges: async (_hub: WorkspaceHub, keys: string[]) =>
    (await import('../connectors/google-calendar.js')).ownChanges(keys),

  // Dry runs of playbooks, moved on as their threads' turns end (src/playbook-dry-runs.ts).
  advanceDryRun: async (_hub: WorkspaceHub, scope: Scope, dryRunId: string) =>
    (await dryRuns()).advanceDryRun(scope, dryRunId),

  // Threads moving between computers (src/move.ts).
  advanceMove: async (
    _hub: WorkspaceHub,
    scope: Scope,
    sessionId: string,
    released?: { ok: boolean; error?: string },
  ) => (await move()).advanceMove(scope, sessionId, released),

  // The process's jobs.
  tick: (hub: WorkspaceHub) => hub.tick(),
  sizes: (hub: WorkspaceHub) => hub.sizes(),
}

export type Operations = typeof operations
export type OperationName = keyof Operations

/** Operations that only tell: a failure is logged, never thrown at their caller. */
export const NOTIFY = new Set<OperationName>([
  'broadcast',
  'broadcastComputer',
  'sendToMember',
  'notifyLibraryChanged',
  'notifyList',
  'touch',
])

type Rest<F> = F extends (hub: WorkspaceHub, ...args: infer A) => unknown ? A : never

/** A workspace's hub, as code outside it reaches it: each operation, async. */
export type Hub = {
  [K in OperationName]: (
    ...args: Rest<Operations[K]>
  ) => Promise<Awaited<ReturnType<Operations[K]>>>
}

/** Run an operation in the hub (the caller has set the hub as running: inHub). */
export function runOperation(hub: WorkspaceHub, name: OperationName, args: unknown[]) {
  const operation = operations[name] as (hub: WorkspaceHub, ...args: unknown[]) => unknown
  if (typeof operation !== 'function') throw new Error(`No hub operation ${String(name)}`)
  return operation(hub, ...args)
}
