// Bulk resume of threads paused for a usage limit (quota reached).
//
// When a member upgrades their plan, buys credits, adds another account, or their quota resets,
// one action clears `exhaustedUntil` on the subscription's logins and resumes every eligible paused
// thread of that provider:
// - The most recently active thread runs immediately as a probe.
// - Remaining threads follow in a staggered wave via the `usage-resume` job (works on Node and
//   Cloudflare Workers via the JOBS queue).
// - Circuit breaker: before each staggered thread is dispatched, we check whether every watched
//   account of that provider has been marked exhausted again (e.g. the probe hit the limit because
//   the upgrade hasn't propagated yet). If so, the wave stops and remaining threads stay paused
//   with their `usage_limit` tickets intact.
// - Offline member machines are skipped without failing the batch and counted in `offline`.
import {
  TeammateHarness,
  loginOf,
  parseEndpointModel,
  type HarnessId,
  type ResumeUsagePausedResult,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import { isShared, mayManage, mayWrite, memberMayWrite, usableBy } from './account-sharing.js'
import { audit } from './audit.js'
import { prisma, scoped, type ScopedDb } from './db.js'
import { hubs } from './hub.js'
import { enqueue } from './platform/node.js'
import type { WorkspaceScope } from './scope.js'
import { subscriptionIds } from './subscriptions.js'
import { loadThread } from './thread-spec.js'
import { retryThread } from './work.js'

/** Seconds after the probe before the second thread starts, giving harness start + first call time to report a quota rejection. */
export const PROBE_WAIT_S = 15
/** Seconds between subsequent threads in the wave, avoiding memory spikes and burst rate limits. */
export const STAGGER_STEP_S = 3
/** Maximum delay for a single queued resume in a large wave. */
const MAX_STAGGER_S = 180

const PROVIDERS = new Set<string>(['claude_code', 'codex', 'antigravity', 'openrouter', 'endpoint'])

const asProvider = (value: unknown): HarnessId | undefined =>
  typeof value === 'string' && PROVIDERS.has(value) ? (value as HarnessId) : undefined

/** Which login provider a paused thread (and its usage_limit ticket) runs on. */
export function pausedThreadProvider(
  ticketPayload: unknown,
  session: { teammate: { harness: string; model: string | null } },
): HarnessId {
  const fromPayload = asProvider((ticketPayload as { provider?: unknown } | null)?.provider)
  if (fromPayload) return fromPayload
  const harness = TeammateHarness.safeParse(session.teammate.harness)
  return harness.success ? loginOf(harness.data, session.teammate.model) : 'claude_code'
}

/** Whether a member may clear `exhaustedUntil` on this account (its owner, or an admin on cloud). */
function mayResetUsage(
  account: { memberId: string; computer: { kind: string } },
  scope: WorkspaceScope,
) {
  return (
    mayManage(account, scope, 'update') ||
    (isShared(account.computer) && (scope.role === 'owner' || scope.role === 'admin'))
  )
}

/** Whether a paused thread belongs to `provider` (and `endpointAccountId` when provider is endpoint). */
function matchesProvider(
  thread: {
    teammate: { harness: string; model: string | null }
    tickets: { payload: unknown }[]
  },
  provider: HarnessId,
  endpointAccountId?: string,
) {
  const threadProvider = pausedThreadProvider(thread.tickets[0]?.payload, thread)
  if (threadProvider !== provider) return false
  if (provider === 'endpoint' && endpointAccountId) {
    const parsed = parseEndpointModel(thread.teammate.model)
    return parsed?.accountId === endpointAccountId
  }
  return true
}

/**
 * How many paused threads this member can resume for each account they see in `GET /accounts`.
 * Matches by provider (and endpoint account id for endpoints), using the same eligibility rules
 * as `resumeUsagePaused`.
 */
export async function pausedCountsByAccount(
  db: ScopedDb,
  scope: WorkspaceScope,
  accounts: { id: string; provider: string }[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (accounts.length === 0) return counts
  const paused = await db.session.findMany({
    where: {
      status: 'paused',
      chatPause: null,
      archivedAt: null,
      controlledByMemberId: null,
      tickets: { some: { type: 'usage_limit', status: 'open' } },
    },
    select: {
      id: true,
      startedByMemberId: true,
      chatOfProjectId: true,
      othersMayPrompt: true,
      computer: { select: { kind: true } },
      teammate: { select: { harness: true, model: true } },
      tickets: {
        where: { type: 'usage_limit', status: 'open' },
        select: { payload: true },
        take: 1,
      },
    },
  })
  const promptable = paused.filter((t) => mayWrite(t, scope))
  if (promptable.length === 0) return counts
  for (const account of accounts) {
    const provider = asProvider(account.provider)
    if (!provider) continue
    const endpointId = provider === 'endpoint' ? account.id : undefined
    const count = promptable.filter((t) => matchesProvider(t, provider, endpointId)).length
    if (count > 0) counts.set(account.id, count)
  }
  return counts
}

/**
 * Clear out-of-usage marks on an account's subscription (or all manageable accounts of a provider)
 * and resume every eligible paused thread waiting on its usage limit.
 */
export async function resumeUsagePaused(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: { accountId?: string; provider?: HarnessId },
  deps: {
    schedule?: (key: string, delaySeconds: number) => Promise<void>
    retry?: typeof retryThread
    isOnline?: (computerId: string) => Promise<boolean>
  } = {},
): Promise<ResumeUsagePausedResult> {
  const allAccounts = await db.account.findMany({
    where: usableBy(scope.memberId),
    include: { computer: { select: { id: true, kind: true } } },
    orderBy: [{ createdAt: 'asc' }],
  })
  const subs = subscriptionIds(allAccounts)

  let provider: HarnessId
  let endpointAccountId: string | undefined
  let accountsToClear: typeof allAccounts = []

  if (input.accountId) {
    const target = allAccounts.find((a) => a.id === input.accountId)
    if (!target) throw new HTTPException(404, { message: 'Account not found' })
    const resolved = asProvider(target.provider)
    if (!resolved) throw new HTTPException(400, { message: 'Unsupported account provider' })
    provider = resolved
    if (provider === 'endpoint') endpointAccountId = target.id
    const subId = subs.get(target.id) ?? target.id
    accountsToClear = allAccounts.filter(
      (a) => (a.id === target.id || (subs.get(a.id) ?? a.id) === subId) && mayResetUsage(a, scope),
    )
  } else {
    provider = input.provider!
    accountsToClear = allAccounts.filter((a) => a.provider === provider && mayResetUsage(a, scope))
  }

  let clearedAccounts = 0
  if (accountsToClear.length > 0) {
    const now = new Date()
    const clearIds = accountsToClear
      .filter((a) => a.exhaustedUntil && a.exhaustedUntil > now)
      .map((a) => a.id)
    if (clearIds.length > 0) {
      const updated = await prisma.account.updateMany({
        where: { id: { in: clearIds }, workspaceId: scope.workspaceId },
        data: { exhaustedUntil: null },
      })
      clearedAccounts = updated.count
    }
  }

  // Accounts of this provider that are usable & not exhausted right now: if ALL of them become
  // exhausted again before a staggered thread runs, the probe hit the limit and the wave stops.
  const nowAfterClear = new Date()
  const clearedSet = new Set(accountsToClear.map((a) => a.id))
  const watchAccountIds = allAccounts
    .filter(
      (a) =>
        a.provider === provider &&
        (!endpointAccountId || a.id === endpointAccountId) &&
        a.status !== 'needs_sign_in' &&
        (clearedSet.has(a.id) || !a.exhaustedUntil || a.exhaustedUntil <= nowAfterClear),
    )
    .map((a) => a.id)

  const candidates = await db.session.findMany({
    where: {
      status: 'paused',
      chatPause: null,
      archivedAt: null,
      controlledByMemberId: null,
      tickets: { some: { type: 'usage_limit', status: 'open' } },
    },
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true,
      startedByMemberId: true,
      chatOfProjectId: true,
      othersMayPrompt: true,
      computer: { select: { id: true, kind: true } },
      teammate: { select: { harness: true, model: true } },
      tickets: {
        where: { type: 'usage_limit', status: 'open' },
        select: { payload: true },
        take: 1,
      },
    },
  })

  const eligible = candidates.filter(
    (t) => mayWrite(t, scope) && matchesProvider(t, provider, endpointAccountId),
  )

  const hub = hubs.get(scope.workspaceId)
  const checkOnline = deps.isOnline ?? ((computerId: string) => hub.isOnline(computerId))
  const doRetry = deps.retry ?? retryThread
  const schedule =
    deps.schedule ??
    ((key: string, delaySeconds: number) => enqueue({ job: 'usage-resume', key }, delaySeconds))

  const onlineCache = new Map<string, boolean>()
  const onlineThreads: typeof eligible = []
  let offline = 0
  for (const t of eligible) {
    if (t.computer.kind === 'cloud') {
      onlineThreads.push(t)
      continue
    }
    let up = onlineCache.get(t.computer.id)
    if (up === undefined) {
      up = await checkOnline(t.computer.id)
      onlineCache.set(t.computer.id, up)
    }
    if (up) onlineThreads.push(t)
    else offline++
  }

  let resumed = 0
  let scheduled = 0
  const remaining: typeof onlineThreads = []

  // Run the most recently active thread synchronously as a probe first.
  for (let i = 0; i < onlineThreads.length; i++) {
    const candidate = onlineThreads[i]!
    if (resumed === 0) {
      try {
        const loaded = await loadThread(db, candidate.id)
        if (loaded.chatOfProjectId && loaded.chatPause) continue
        await doRetry(db, scope, loaded, scope.memberId)
        resumed++
      } catch (error) {
        if (error instanceof HTTPException && error.status === 409) {
          if (/offline/i.test(error.message)) offline++
          continue
        }
        throw error
      }
    } else {
      remaining.push(candidate)
    }
  }

  for (let i = 0; i < remaining.length; i++) {
    const thread = remaining[i]!
    const delaySeconds = Math.min(MAX_STAGGER_S, PROBE_WAIT_S + i * STAGGER_STEP_S)
    const key: StaggeredKey = {
      sessionId: thread.id,
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
      memberId: scope.memberId,
      watchAccountIds,
    }
    await schedule(JSON.stringify(key), delaySeconds)
    scheduled++
  }

  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'account.usage_resumed',
    target: input.accountId
      ? { type: 'account', id: input.accountId }
      : { type: 'provider', id: provider },
    data: { provider, clearedAccounts, resumed, scheduled, offline },
  })
  if (resumed > 0) void hub.notifyList('tickets.updated')

  return { clearedAccounts, resumed, scheduled, offline, total: resumed + scheduled }
}

type StaggeredKey = {
  sessionId: string
  workspaceId: string
  organizationId: string
  memberId: string
  watchAccountIds: string[]
}

/**
 * Run one staggered thread resume from the `usage-resume` job. Stops without dispatching if every
 * watched account has already hit a usage limit again (circuit breaker) or if the thread is no
 * longer paused on a usage limit.
 */
export async function runStaggeredUsageResume(
  rawKey: string,
  deps: { retry?: typeof retryThread } = {},
): Promise<'resumed' | 'circuit_open' | 'skipped' | 'offline'> {
  let key: StaggeredKey
  try {
    key = JSON.parse(rawKey) as StaggeredKey
  } catch {
    return 'skipped'
  }
  if (!key?.sessionId || !key.workspaceId || !key.organizationId || !key.memberId) return 'skipped'

  // Circuit breaker: if all watched accounts are exhausted again, the probe failed on quota.
  if (key.watchAccountIds.length > 0) {
    const accounts = await prisma.account.findMany({
      where: { id: { in: key.watchAccountIds }, workspaceId: key.workspaceId },
      select: { exhaustedUntil: true },
    })
    const now = new Date()
    if (
      accounts.length > 0 &&
      accounts.every((a) => a.exhaustedUntil !== null && a.exhaustedUntil > now)
    ) {
      return 'circuit_open'
    }
  }

  const scope = { organizationId: key.organizationId, workspaceId: key.workspaceId }
  const db = scoped(scope)
  const session = await db.session.findFirst({
    where: {
      id: key.sessionId,
      status: 'paused',
      chatPause: null,
      archivedAt: null,
      controlledByMemberId: null,
      tickets: { some: { type: 'usage_limit', status: 'open' } },
    },
    select: { id: true },
  })
  if (!session) return 'skipped'

  const doRetry = deps.retry ?? retryThread
  try {
    const loaded = await loadThread(db, key.sessionId)
    if (
      loaded.chatOfProjectId &&
      (loaded.chatPause ||
        loaded.startedByMemberId !== key.memberId ||
        !(await memberMayWrite(loaded, key.memberId)))
    )
      return 'skipped'
    await doRetry(db, scope, loaded, key.memberId)
    return 'resumed'
  } catch (error) {
    if (error instanceof HTTPException && error.status === 409) {
      return /offline/i.test(error.message) ? 'offline' : 'skipped'
    }
    throw error
  }
}
