import {
  ANTIGRAVITY_PROTOCOL,
  OPENROUTER_PROTOCOL,
  ENDPOINT_CLOUD_PROTOCOL,
  ENDPOINT_PROTOCOL,
  MACHINE_SIGN_IN_PROTOCOL,
  AddAccount,
  includedRuns,
  runningAccounts,
  loginOf,
  parseEndpointModel,
  ResumeUsagePaused,
  SubmitLoginCode,
  UpdateAccount,
  loginName,
  type AccountRef,
  type HarnessId,
  type StoredHarness,
  piOpen,
} from '@brigade/contracts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { isShared, mayManage, usableBy } from '../account-sharing.js'
import { audit } from '../audit.js'
import { featuresOfMember, requireFeature } from '../features.js'
import { prisma, type ScopedDb } from '../db.js'
import { hubs } from '../hub.js'
import { subscriptionIds } from '../subscriptions.js'
import { pausedCountsByAccount, resumeUsagePaused } from '../usage-resume.js'
import {
  parseBody,
  requireUser,
  requireWorkspace,
  type AppEnv,
  type WorkspaceScope,
} from '../scope.js'

/** An account row: its provider is a login's CLI, never another harness (Harness has those too). */
type AccountRow = {
  id: string
  provider: string
  source: 'machine' | 'brigade'
  endpoint?: unknown
  removingAt?: Date | null
  /** AI included's account (src/included-ai.ts): run through the API's proxy, no key of its own. */
  included?: boolean
}

/** An endpoint account's address and models (Account.endpoint), as the API wrote them. */
export const endpointOfRow = (row: { endpoint?: unknown }) => {
  const value = row.endpoint as { baseUrl?: unknown; models?: unknown } | null | undefined
  return typeof value?.baseUrl === 'string'
    ? {
        baseUrl: value.baseUrl,
        models: Array.isArray(value.models)
          ? value.models.filter((m): m is string => typeof m === 'string')
          : [],
      }
    : undefined
}
export const accountRef = (a: AccountRow): AccountRef => ({
  id: a.id,
  provider: loginOfRow(a.provider),
  source: a.source,
  ...(a.included ? { included: true } : {}),
})

/**
 * AI included's account comes and goes with its plan (src/included-ai.ts): nobody signs it in or
 * removes it, and it has no key to give.
 */
const refuseIncluded = (account: { included?: boolean }) => {
  if (account.included)
    throw new HTTPException(409, {
      message:
        'This account comes with the AI included plan: it needs no sign-in, and goes when the plan ends.',
    })
}

/** An account row's login: claude_code for any other value, as before Antigravity. */
const loginOfRow = (provider: string): HarnessId =>
  provider === 'codex' ||
  provider === 'antigravity' ||
  provider === 'openrouter' ||
  provider === 'endpoint'
    ? provider
    : 'claude_code'

const providerName = (provider: string) => loginName(loginOfRow(provider))

/**
 * The accounts a member's work may run on for a harness and model on a computer
 * (src/account-sharing.ts: their own, and the workspace's shared ones), best first: the preferred
 * one, then their own, then the default, then the rest. Accounts that ran out of usage come last
 * (the preferred one, then soonest reset first): a plan upgraded or a limit lifted early only shows
 * when the provider is asked again, so a new message tries them rather than waiting.
 *
 * Their login's (loginOf), and AI included's account where it runs the model (includedRuns): on
 * Pi's included OpenRouter models beside the OpenRouter keys, and on Claude Code's and Codex's own
 * included model only where the member has no account of that login there, so that a person's own
 * Claude or ChatGPT plan comes first and the two are never one turn's fallbacks of each other.
 */
export async function usableAccounts(
  db: ScopedDb,
  input: {
    memberId: string
    computerId: string
    /** What the turns run on: the harness, and the model (null: its Default, runModel). */
    harness: StoredHarness
    /**
     * The model it runs: an endpoint's runs on its own account only (`endpoint/<account>/…`), never
     * another endpoint, which may not have it; AI included's runs only its own models.
     */
    model?: string | null
    preferredId?: string | null
  },
) {
  const now = new Date()
  const model = input.model ?? null
  const login = loginOf(input.harness, model)
  const endpoint = login === 'endpoint' ? parseEndpointModel(model) : undefined
  // An endpoint's model names its account: none for one that names none.
  if (login === 'endpoint' && !endpoint) return []
  const rows = runningAccounts(
    await db.account.findMany({
      where: {
        ...usableBy(input.memberId),
        computerId: input.computerId,
        status: { in: ['ready', 'unverified'] },
        ...(endpoint ? { id: endpoint.accountId } : {}),
        ...(includedRuns(input.harness, model)
          ? { OR: [{ provider: login }, { included: true }] }
          : { provider: login }),
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    }),
    input.harness,
    model,
  )
  const exhausted = (r: (typeof rows)[number]) =>
    r.exhaustedUntil && r.exhaustedUntil > now ? 1 : 0
  // Stable: the default, then the oldest, within each group.
  return rows.sort(
    (a, b) =>
      exhausted(a) - exhausted(b) ||
      Number(b.id === input.preferredId) - Number(a.id === input.preferredId) ||
      Number(b.memberId === input.memberId) - Number(a.memberId === input.memberId) ||
      (exhausted(a) ? a.exhaustedUntil!.getTime() - b.exhaustedUntil!.getTime() : 0),
  )
}

/** An account the member may see, and may act on as `action` says (src/account-sharing.ts). */
async function loadManaged(
  db: ScopedDb,
  scope: WorkspaceScope,
  id: string,
  action: 'sign-in' | 'update' | 'remove',
) {
  const account = await db.account.findFirst({
    where: { id, ...usableBy(scope.memberId) },
    include: { computer: true },
  })
  if (!account) throw new HTTPException(404, { message: 'Account not found' })
  if (!mayManage(account, scope, action))
    throw new HTTPException(403, {
      message:
        action === 'remove'
          ? 'Only the member who added it, an owner or an admin can remove it'
          : 'Only the member who added it can change it',
    })
  return account
}

/**
 * An OpenRouter account or an endpoint is signed in, signed in again and removed only by a runner
 * that keeps its key (OPENROUTER_PROTOCOL, ENDPOINT_PROTOCOL): an older one would drop the message,
 * and a removal would forget the account while its key stays on the computer.
 */
async function requireKeyRunner(
  scope: WorkspaceScope,
  computerId: string,
  provider: string,
  action: 'add' | 'sign in' | 'remove',
) {
  if (provider !== 'openrouter' && provider !== 'endpoint') return
  const protocol = await hubs
    .get(scope.workspaceId)
    .runnerProtocol(computerId)
    .catch(() => undefined)
  const needs = provider === 'endpoint' ? ENDPOINT_PROTOCOL : OPENROUTER_PROTOCOL
  if (protocol !== undefined && protocol < needs)
    throw new HTTPException(409, {
      message: `This computer's Brigade is too old to ${action} ${provider === 'endpoint' ? 'an OpenAI-compatible endpoint' : 'an OpenRouter account'}. It updates by itself after a quiet while; try again then.`,
    })
}

/** An endpoint on a cloud computer, only with a runner that runs one there (ENDPOINT_CLOUD_PROTOCOL). */
async function requireCloudEndpointRunner(scope: WorkspaceScope, computerId: string) {
  const protocol = await hubs
    .get(scope.workspaceId)
    .runnerProtocol(computerId)
    .catch(() => undefined)
  if (protocol !== undefined && protocol < ENDPOINT_CLOUD_PROTOCOL)
    throw new HTTPException(409, {
      message:
        "The cloud computer's Brigade is too old to run an OpenAI-compatible endpoint. It updates by itself after a quiet while; try again then.",
    })
}

/** Its removal began (Change address): it only goes on, and Remove finishes one cut short. */
const beingRemoved = () =>
  new HTTPException(409, { message: 'This account is being removed: remove it again.' })

/** Run the vendor's sign-in on the account's computer, in its workspace's hub (src/logins.ts). */
async function startLogin(
  scope: WorkspaceScope,
  account: AccountRow & { computerId: string },
  computer: { id: string; kind: string },
  options?: { keepLive?: boolean },
) {
  if (account.removingAt) throw beingRemoved()
  const started = await hubs.get(scope.workspaceId).startLogin(
    {
      accountId: account.id,
      memberId: scope.memberId,
      computerId: account.computerId,
      account: accountRef(account),
      ...(endpointOfRow(account) ? { baseUrl: endpointOfRow(account)!.baseUrl } : {}),
    },
    computer,
    options,
  )
  if (started === 'offline') throw new HTTPException(409, { message: 'That computer is offline' })
}

export const accounts = new Hono<AppEnv>()
  .use(requireUser, requireWorkspace)

  /**
   * The harness accounts the signed-in member may run on: their own, and the workspace's shared
   * ones (src/account-sharing.ts), each saying whether it is theirs and who added it.
   */
  .get('/', async (c) => {
    const { scope } = c.var
    const rows = await c.var.db.account.findMany({
      where: usableBy(scope.memberId),
      include: {
        computer: { select: { id: true, name: true, kind: true } },
        member: { select: { user: { select: { name: true } } } },
      },
      orderBy: [{ provider: 'asc' }, { createdAt: 'asc' }],
    })
    const [logins, pausedCounts] = await Promise.all([
      rows.length ? hubs.get(scope.workspaceId).loginStates(rows.map((a) => a.id)) : undefined,
      pausedCountsByAccount(c.var.db, scope, rows),
    ])
    const subscriptions = subscriptionIds(rows)
    return c.json(
      rows.map(({ member, vendorOrg: _, ...a }) => ({
        ...a,
        // Its logins on other computers share it: the usage menu shows it once.
        subscription: subscriptions.get(a.id) ?? a.id,
        mine: a.memberId === scope.memberId,
        shared: isShared(a.computer),
        addedBy: member.user.name,
        // A login under way shows only to whoever is signing in.
        login: a.memberId === scope.memberId ? (logins?.[a.id] ?? null) : null,
        pausedThreads: pausedCounts.get(a.id) ?? 0,
      })),
    )
  })

  /** Clear out-of-usage marks on an account/provider and resume every paused thread in a wave. */
  .post('/resume-paused', async (c) => {
    const { scope, db } = c.var
    const input = await parseBody(c.req.raw, ResumeUsagePaused)
    return c.json(await resumeUsagePaused(db, scope, input))
  })

  /** Add an account by running the vendor's own sign-in on the computer. */
  .post('/', async (c) => {
    const { scope, db } = c.var
    const input = await parseBody(c.req.raw, AddAccount)
    const computer = await db.computer.findFirst({ where: { id: input.computerId } })
    if (!computer || (computer.kind === 'member_machine' && computer.memberId !== scope.memberId)) {
      throw new HTTPException(404, { message: 'Computer not found' })
    }
    if (
      computer.kind === 'member_machine' &&
      !(await hubs.get(scope.workspaceId).isOnline(computer.id))
    ) {
      throw new HTTPException(409, { message: 'That computer is offline' })
    }
    // Google accounts for Antigravity: behind its feature, on a runner that signs them in.
    if (input.provider === 'antigravity') {
      requireFeature(
        await featuresOfMember(scope.memberId, scope.workspaceId),
        'antigravity_harness',
      )
      const protocol = await hubs
        .get(scope.workspaceId)
        .runnerProtocol(computer.id)
        .catch(() => undefined)
      if (protocol !== undefined && protocol < ANTIGRAVITY_PROTOCOL)
        throw new HTTPException(409, {
          message:
            "This computer's Brigade is too old to sign in to Antigravity. It updates by itself after a quiet while; try again then.",
        })
    }
    // OpenRouter keys and OpenAI-compatible endpoints, which only Pi runs on: behind its feature,
    // on a runner that keeps them. An endpoint by its address, which no other account has.
    if ((input.provider === 'endpoint') !== !!input.baseUrl)
      throw new HTTPException(400, {
        message:
          input.provider === 'endpoint'
            ? 'An OpenAI-compatible endpoint needs its address'
            : 'Only an OpenAI-compatible endpoint has an address',
      })
    if (input.provider === 'openrouter' || input.provider === 'endpoint') {
      if (!piOpen(await featuresOfMember(scope.memberId, scope.workspaceId)))
        throw new HTTPException(404, { message: 'Not found' })
      await requireKeyRunner(scope, computer.id, input.provider, 'add')
    }
    // On a cloud computer, only a runner that calls it through its relay (ENDPOINT_CLOUD_PROTOCOL,
    // docs/harnesses.md): an older one refuses it there.
    if (input.provider === 'endpoint' && computer.kind === 'cloud')
      await requireCloudEndpointRunner(scope, computer.id)
    // Onboarding's retry, under a lock on the member, computer and provider: a sign-in of theirs
    // that never got through (failed, or left signing in) is signed in again rather than joined
    // by another row, whatever their dashboard had loaded, and two clicks at once make one row and
    // one attempt (keepLive: one under way stands). Settings' Add, or a named account, adds one.
    const where = {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      memberId: scope.memberId,
      provider: input.provider,
    }
    const { account, created, settled } = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`account-add:${scope.memberId}:${computer.id}:${input.provider}`}, 0))`
      const unfinished =
        !input.retry || input.label || input.baseUrl
          ? null
          : await tx.account.findFirst({
              where: {
                ...where,
                computerId: computer.id,
                source: 'brigade',
                status: { in: ['needs_sign_in', 'signing_in'] },
              },
              orderBy: { createdAt: 'desc' },
            })
      if (unfinished) {
        // Only while it is still unfinished: one whose attempt succeeded meanwhile (its row
        // written ready outside this lock) stays ready, and no sign-in starts again.
        const { count } = await tx.account.updateMany({
          where: { id: unfinished.id, status: { in: ['needs_sign_in', 'signing_in'] } },
          data: { status: 'signing_in' },
        })
        return {
          account: await tx.account.findUniqueOrThrow({ where: { id: unfinished.id } }),
          created: false,
          settled: count === 0,
        }
      }
      const count = await tx.account.count({ where })
      const hasDefault = await tx.account.count({ where: { ...where, isDefault: true } })
      return {
        account: await tx.account.create({
          data: {
            ...where,
            computerId: computer.id,
            source: 'brigade',
            label:
              input.label ||
              (input.baseUrl
                ? new URL(input.baseUrl).host
                : `${providerName(input.provider)} account ${count + 1}`),
            status: 'signing_in',
            isDefault: hasDefault === 0,
            // Its models come with its sign-in (src/hub/runner-messages.ts finishLogin).
            ...(input.baseUrl ? { endpoint: { baseUrl: input.baseUrl, models: [] } } : {}),
          },
        }),
        created: true,
        settled: false,
      }
    })
    if (created)
      await audit({
        ...scope,
        actor: { type: 'member', id: scope.memberId },
        action: 'account.added',
        target: { type: 'account', id: account.id },
        data: { provider: account.provider, computerId: computer.id },
      })
    if (!settled) await startLogin(scope, account, computer, { keepLive: input.retry === true })
    return c.json({ id: account.id }, created ? 201 : 200)
  })

  /** Sign an account in again, e.g. after its login expired. */
  .post('/:id/sign-in', async (c) => {
    const { scope, db } = c.var
    const account = await loadManaged(db, scope, c.req.param('id'), 'sign-in')
    refuseIncluded(account)
    if (account.source === 'machine') {
      // Only a member's computer's own Claude login, with a runner that signs it in (its CLI, as
      // `claude auth login` in a terminal would); any other is signed in on the machine itself.
      if (account.provider !== 'claude_code' || account.computer.kind === 'cloud')
        throw new HTTPException(409, {
          message: `Sign in to ${providerName(account.provider)} on ${account.computer.name} itself`,
        })
      const protocol = await hubs
        .get(scope.workspaceId)
        .runnerProtocol(account.computerId)
        .catch(() => undefined)
      if (protocol !== undefined && protocol < MACHINE_SIGN_IN_PROTOCOL)
        throw new HTTPException(409, {
          message: `${account.computer.name}'s Brigade is too old to sign Claude in from here. Run \`claude auth login\` in a terminal on it, or try again once it updates.`,
        })
    }
    if (account.removingAt) throw beingRemoved()
    await requireKeyRunner(scope, account.computerId, account.provider, 'sign in')
    if (account.provider === 'endpoint' && account.computer.kind === 'cloud')
      await requireCloudEndpointRunner(scope, account.computerId)
    // A member's computer offline: refused before anything is written, so the account stays as
    // it was (a status written then rolled back would race another request's, and could mark a
    // working login signed out). One that goes offline between this and the dispatch is left
    // signing in, as before: its runner's next hello ends it (src/hub/runner-messages.ts), and a
    // machine login signed in meanwhile is ready again (syncMachineLogins). A cloud computer is
    // never refused here: a stopped one is woken by the dispatch, which queues the sign-in.
    if (
      account.computer.kind !== 'cloud' &&
      !(await hubs.get(scope.workspaceId).isOnline(account.computerId))
    )
      throw new HTTPException(409, { message: 'That computer is offline' })
    await db.account.updateMany({ where: { id: account.id }, data: { status: 'signing_in' } })
    await startLogin(scope, account, account.computer)
    return c.json({ ok: true })
  })

  /**
   * The code shown on the vendor's page. Relayed to the computer; never stored or logged.
   * With it, optionally, the account's email, which a Claude token cannot tell.
   */
  .post('/:id/code', async (c) => {
    const { scope, db } = c.var
    const account = await loadManaged(db, scope, c.req.param('id'), 'sign-in')
    const { code, email } = await parseBody(c.req.raw, SubmitLoginCode)
    const result = await hubs
      .get(scope.workspaceId)
      .submitLoginCode(account.id, scope.memberId, code, email)
    if (result === 'not-waiting')
      throw new HTTPException(409, { message: 'This account is not waiting for a code' })
    if (result === 'offline') throw new HTTPException(409, { message: 'That computer is offline' })
    return c.json({ ok: true })
  })

  .patch('/:id', async (c) => {
    const { scope, db } = c.var
    const account = await loadManaged(db, scope, c.req.param('id'), 'update')
    const input = await parseBody(c.req.raw, UpdateAccount)
    if (input.isDefault) {
      // Under the lock a login found on their computer takes to become their default
      // (hub/thread-events.ts preferWorkingDefault): one of the two, never both halves.
      const where = {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        memberId: scope.memberId,
        provider: account.provider,
      }
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`default:${scope.memberId}:${account.provider}`}, 0))`
        await tx.account.updateMany({ where, data: { isDefault: false } })
        await tx.account.updateMany({ where: { ...where, id: account.id }, data: input })
      })
    } else await db.account.updateMany({ where: { id: account.id }, data: input })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'account.updated',
      target: { type: 'account', id: account.id },
      data: input,
    })
    return c.json({ ok: true })
  })

  /** Sign the account out on its computer and forget it. */
  .delete('/:id', async (c) => {
    const { scope, db } = c.var
    const account = await loadManaged(db, scope, c.req.param('id'), 'remove')
    refuseIncluded(account)
    const hub = hubs.get(scope.workspaceId)
    await requireKeyRunner(scope, account.computerId, account.provider, 'remove')
    await hub.cancelLogin(account.id)
    // `?unused=1` (the dashboard's Change address): removed only while it never worked, so one
    // that signed in meanwhile (in another tab, say) is kept rather than removed from under the
    // threads that picked it since. Claimed under its row's lock, which a sign-in's outcome waits
    // for: one that landed first is seen here, and once claimed none lands (finishLogin writes
    // only to a row not being removed), however long telling its computer takes.
    const unused = c.req.query('unused') === '1'
    if (unused) {
      const claimed = await prisma.$transaction(async (tx) => {
        const [now] = await tx.$queryRaw<{ status: string; endpoint: unknown }[]>`
          SELECT status, endpoint FROM "Account"
          WHERE id = ${account.id} AND "workspaceId" = ${scope.workspaceId}
          FOR UPDATE`
        if (!now) return false
        if (now.status === 'ready' || (endpointOfRow(now)?.models.length ?? 0) > 0)
          throw new HTTPException(409, {
            message: 'This endpoint signed in meanwhile and is in use: it was kept.',
          })
        await tx.account.update({ where: { id: account.id }, data: { removingAt: new Date() } })
        return true
      })
      if (!claimed) return c.body(null, 204)
    }
    if (account.source === 'brigade') {
      // An OpenRouter key only to a runner that keeps them, checked on the connection it goes to:
      // one that connected since the check above would drop it, and its key would stay.
      const keys = account.provider === 'openrouter' || account.provider === 'endpoint'
      if (
        !(await hub.sendToRunner(
          account.computerId,
          { type: 'account.remove', account: accountRef(account) },
          keys
            ? {
                minProtocol:
                  account.provider === 'endpoint' ? ENDPOINT_PROTOCOL : OPENROUTER_PROTOCOL,
              }
            : {},
        ))
      ) {
        // Not sent this time, but an earlier try may have been (and its runner erased the key): the
        // claim stays, never lifted, so no sign-in lands on it, and only its removal goes on.
        throw new HTTPException(409, {
          message: keys
            ? 'That computer is offline, or its Brigade is too old to remove this key. Start it, or try again once it has updated, to remove the key stored there.'
            : 'That computer is offline. Start it to remove the login stored there.',
        })
      }
    }
    await db.account.deleteMany({ where: { id: account.id } })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'account.removed',
      target: { type: 'account', id: account.id },
    })
    return c.body(null, 204)
  })
