// Sign-ins in progress, kept by the hub of the workspace whose computer runs them (src/hub/):
// its runner says how one goes on its socket. The one-time code passes through and is never
// stored, logged or written to an event. Each function runs in that hub (hubs.get).
import { randomUUID } from 'node:crypto'
import type { AccountRef, ApiToBrowser } from '@brigade/contracts'
import { currentHub } from './hub/context.js'

export type PendingLogin = {
  loginId: string
  accountId: string
  memberId: string
  computerId: string
  account: AccountRef
  /** The account's email as the member gave it, kept if the sign-in succeeds. */
  email?: string
  /** An OpenAI-compatible endpoint's address, for its runner to check the key against. */
  baseUrl?: string
  /** The last progress message, so a dashboard that opens later can catch up. */
  last: Extract<ApiToBrowser, { type: 'account.login' }>
  /**
   * Its runner said it ended: kept until the account's row says so (noteLogin), so that no
   * moment shows neither an attempt nor its outcome (startLogin's keepLive).
   */
  finishing?: boolean
  /** This particular attempt wrote a failure. An old turn can also mark the row signed out. */
  failureSaved?: boolean
  /** The link (and code) its runner last said, to tell the same one said again (noteLogin). */
  prompted?: string
  /**
   * The runner connection the member's code went on: that link said again on the same one was
   * on its way before the code came, and on another the code may never have arrived (noteLogin).
   */
  codeOn?: string
  /** When it began (ms), for how long it ran before it failed (ai_sign_in_failed). */
  startedAt?: number
}

/** Claim a retry only while the account still needs it. A seam for tests. */
export const loginRows = {
  claim: async (
    input: Pick<PendingLogin, 'accountId' | 'memberId' | 'computerId'>,
    pending: boolean,
  ) => {
    const { prisma } = await import('./db.js')
    const { count } = await prisma.account.updateMany({
      where: {
        id: input.accountId,
        workspaceId: currentHub().workspaceId,
        memberId: input.memberId,
        computerId: input.computerId,
        removingAt: null,
        // A pending attempt owns its row until it writes the outcome. Only a failure
        // already written can be retried while its audit entry is still being saved.
        status: pending ? 'needs_sign_in' : { in: ['needs_sign_in', 'signing_in'] },
      },
      data: { status: 'signing_in' },
    })
    return count > 0
  },
}

/** The running hub's sign-ins, by id: kept with it, a sign-in outlives its hibernation. */
const logins = () => currentHub().durable<PendingLogin>('logins')

export function beginLogin(input: Omit<PendingLogin, 'loginId' | 'last'>): PendingLogin {
  for (const login of logins().values())
    if (login.accountId === input.accountId) logins().delete(login.loginId)
  const login: PendingLogin = {
    ...input,
    loginId: randomUUID(),
    last: { type: 'account.login', accountId: input.accountId, state: 'starting' },
    startedAt: Date.now(),
  }
  logins().set(login.loginId, login)
  return login
}

export const loginById = (loginId: string) => logins().get(loginId)
export const loginForAccount = (accountId: string) =>
  logins()
    .values()
    .find((l) => l.accountId === accountId)
export const endLogin = (loginId: string) => logins().delete(loginId)

/** Change a sign-in under way: its email, its last progress. */
export function updateLogin(
  loginId: string,
  patch: Partial<
    Pick<PendingLogin, 'email' | 'last' | 'finishing' | 'failureSaved' | 'prompted' | 'codeOn'>
  >,
) {
  const login = logins().get(loginId)
  if (login) logins().set(loginId, { ...login, ...patch })
}

/** Sign-ins a computer was running when its runner went away. */
export function loginsOnComputer(computerId: string) {
  return logins()
    .values()
    .filter((l) => l.computerId === computerId)
}

/**
 * How long a sign-in waits for its computer to come back once its runner went away (a laptop
 * closed, Brigade quit). Past the runner's own time limit for a sign-in (15 minutes), nothing can
 * come of it: it is given up, rather than say "signing in" for as long as the computer stays off.
 */
export const LOGIN_AWAY_MS = 20 * 60_000
/** Giving one up again, after its row could not be written. */
export const LOGIN_AWAY_RETRY_MS = 60_000

/**
 * A runner connected again: the sign-ins on its computer it no longer runs. One that says which
 * it still runs (hello's signIns) keeps those: its connection dropped, not its process, and their
 * link or code is still good. An older runner says nothing: all of them are lost, as after a
 * restart.
 */
export function loginsLost(computerId: string, running?: string[]) {
  const kept = new Set(running ?? [])
  return [...loginsOnComputer(computerId)].filter((l) => !kept.has(l.loginId))
}

/**
 * In the hub: start the vendor's sign-in on the computer, and tell the member's dashboards.
 * 'offline' when a member's machine is not connected. With `keepLive`, an attempt already under
 * way for the account stands and is returned: a repeated request never replaces the attempt
 * whose link the member may have opened. Checked and begun with no await between, so two at once
 * make one.
 */
export async function startLogin(
  input: Omit<PendingLogin, 'loginId' | 'last'>,
  computer: { id: string; kind: string },
  options: { keepLive?: boolean } = {},
) {
  const hub = currentHub()
  // Only one retry checks and changes this account's row at a time. A second check must
  // see the first attempt even if its runner failed before the second write reached the DB.
  // The wait ends before dispatch, so other tabs can follow a slow install or cloud start.
  const claims = hub.local('login-claims', () => new Map<string, Promise<boolean>>())
  while (claims.has(input.accountId)) await claims.get(input.accountId)
  if (options.keepLive) {
    const previous = loginForAccount(input.accountId)
    // A turn using the old credentials can report "signed out" while the new ones are
    // being saved. Never restart a finishing attempt based on the row's status alone.
    if (previous?.finishing && !previous.failureSaved) return previous.last
    const claim = loginRows.claim(input, !!previous)
    claims.set(input.accountId, claim)
    let claimed: boolean
    try {
      claimed = await claim
    } finally {
      claims.delete(input.accountId)
    }
    // Keep an active code. Only replace the finishing attempt whose failure we claimed.
    const live = loginForAccount(input.accountId)
    if (!claimed) return live?.last ?? ('ready' as const)
    if (live && (!live.failureSaved || live.loginId !== previous?.loginId)) return live.last
  }
  const login = beginLogin(input)
  const sent = await hub.dispatch(computer, {
    type: 'account.login.start',
    loginId: login.loginId,
    account: input.account,
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
  })
  if (sent === 'offline') {
    endLogin(login.loginId)
    return 'offline' as const
  }
  // A fast runner may already have sent its link or finished. The dashboard keeps the
  // latest socket message over its polled list, so a late "starting" would hide the code.
  const current = loginById(login.loginId)
  if (current?.last.state === 'starting' && !current.finishing)
    hub.sendToMember(input.memberId, current.last)
  // A queued cloud start is tracked once flushQueue actually sends it to the runner.
  if (sent === 'sent')
    void import('./analytics.js').then((a) => a.trackSignInStarted(login)).catch(() => undefined)
  return current?.last ?? login.last
}

/** In the hub: where each account's sign-in stands, for its list. */
export function loginStates(accountIds: string[]) {
  return Object.fromEntries(accountIds.map((id) => [id, loginForAccount(id)?.last ?? null]))
}

/**
 * In the hub: the code the member read on the vendor's page, relayed to the computer; never
 * stored or logged. With it, optionally, the account's email, which a Claude token cannot tell.
 */
export function submitLoginCode(
  accountId: string,
  memberId: string,
  code: string,
  email?: string,
): 'not-waiting' | 'offline' | 'ok' {
  const hub = currentHub()
  const login = loginForAccount(accountId)
  if (!login || login.memberId !== memberId) return 'not-waiting'
  if (email) updateLogin(login.loginId, { email })
  if (
    !hub.sendToRunner(login.computerId, {
      type: 'account.login.code',
      loginId: login.loginId,
      code,
    })
  )
    return 'offline'
  const last = { type: 'account.login' as const, accountId, state: 'verifying' as const }
  updateLogin(login.loginId, { last, codeOn: hub.runners?.get(login.computerId)?.id })
  hub.sendToMember(memberId, last)
  return 'ok'
}

/** In the hub: the account's sign-in under way, if any, is cancelled on its computer. */
export function cancelLogin(accountId: string) {
  const login = loginForAccount(accountId)
  if (!login) return
  currentHub().sendToRunner(login.computerId, {
    type: 'account.login.cancel',
    loginId: login.loginId,
  })
  endLogin(login.loginId)
  // Its account removed while it ran: the person gave up on it (ai_sign_in_failed).
  void import('./analytics.js')
    .then((a) => a.trackSignInFailed(login, 'removed'))
    .catch(() => undefined)
}
