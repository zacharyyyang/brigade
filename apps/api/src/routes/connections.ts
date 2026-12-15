import { randomBytes, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { unavailable } from '../subscriptions/index.js'
import { HTTPException } from 'hono/http-exception'
import { audit } from '../audit.js'
import { env } from '../config.js'
import { appCatalog, connectors, mcpToolName, toolCatalog } from '../connectors/index.js'
import {
  ConnectGitHub,
  ConnectGoogle,
  ConnectMcp,
  ConnectMcpKey,
  ConnectMcpServer,
  InspectMcp,
  ConnectWebhookApp,
  UpdateApp,
  PickGoogleAdsCustomers,
  PickMetaAdAccounts,
  ConnectMeta,
  UpdateConnection,
} from '@brigade/contracts'
import { installAppSkills } from '../app-skills.js'
import { appFor, appKey, requireAccountManager, requireAppManager } from '../apps.js'
import { stripeAccountLabel, stripeAccountOf, stripeAccounts } from '../connectors/stripe.js'
import type { ApiKeyCredential, ConnectorKind } from '../connectors/types.js'
import { syncConnection } from '../subscriptions/index.js'
import { accountKey } from '../subscriptions/stripe.js'
import { deleteTriggers } from './triggers.js'
import {
  githubAccount,
  githubAuthorizeUrl,
  githubConfigured,
  githubInstallUrl,
  verifiedInstallation,
} from '../connectors/github-app.js'
import {
  exchangeGoogleCode,
  googleAccount,
  googleAuthUrl,
  googleConfigured,
  googleMcpConfigured,
  isGoogleKind,
  revokeGoogle,
  GOOGLE_KINDS,
  mayRevokeGoogle,
  removeAndRevokeGoogle,
  type GoogleCredential,
  type GoogleKind,
} from '../connectors/google-oauth.js'
import {
  callMcpTool,
  exchangeMcpCode,
  inspectMcp,
  listMcpTools,
  mcpAuthUrl,
  mcpRedirectUri,
  mcpServerInfo,
  pkceVerifier,
  revokeMcp,
  type McpCredential,
  type McpOAuthClient,
} from '../connectors/mcp.js'
import type { McpServer } from '../connectors/types.js'
import {
  asServer,
  catalogTools,
  customMcp,
  inRegion,
  mcpAppKey,
  normalUrl,
  toolPrefix,
  type CustomMcp,
} from '../mcp-servers.js'
import { checkMcpSignIn, forgetMcpTools } from '../mcp-tools.js'
import { authorisedFetch } from '../connector-calls.js'
import { listAdsCustomers, pickedCustomers, type AdsCustomer } from '../connectors/google-ads.js'
import { listMetaAdAccounts, pickedAdAccounts, type MetaAdAccount } from '../connectors/meta-ads.js'
import {
  exchangeMetaCode,
  metaAccount,
  metaAuthUrl,
  metaConfigured,
  type MetaCredential,
} from '../connectors/meta-oauth.js'
import { appOpen, featuresOfUser } from '../features.js'
import { prisma, scoped, type ScopedDb } from '../db.js'
import { hashToken } from '../hub.js'
import {
  parseBody,
  requireRole,
  requireUser,
  requireWorkspace,
  resolveScope,
  type AppEnv,
  type WorkspaceScope,
} from '../scope.js'
import { deleteSecret, openSecret, replaceSecret, sealSecret } from '../vault.js'

const stateIdentifier = (state: string) => `oauth-state:${hashToken(state)}`
/** A member's GitHub connect request, from "Connect GitHub" until GitHub sends them back. */
const githubPending = (userId: string) => `github-pending:${userId}`
const STATE_MS = 10 * 60_000
type OAuthState = {
  organizationId: string
  workspaceId: string
  memberId: string
  userId: string
  kind:
    | GoogleKind
    | 'github'
    | 'cloudflare'
    | 'google_cloud'
    | 'google_drive_mcp'
    | 'google_docs_mcp'
    | 'google_sheets_mcp'
    | 'neon'
    | 'supabase'
    | 'atlassian'
    | 'notion'
    | 'linear'
    | 'mixpanel'
    | 'resend'
    | 'replicate'
    | 'openrouter'
    | 'posthog'
    | 'dataforseo'
    | 'ahrefs'
    | 'expo'
    | 'vercel'
    | 'revenuecat'
    | 'stripe'
    | 'meta_ads'
    | 'mcp'
  /** mcp: the App of the server added by its URL. */
  appId?: string
  /** A built-in App with a server per data region: the region picked. */
  region?: string
  /** The account being reconnected, when its sign-in alone cannot say which it is (Stripe's). */
  reconnect?: string
  /** github: the installation GitHub named, still to be checked against the person. */
  installationId?: number
  /** An MCP server's sign-in: the PKCE verifier for its code. */
  verifier?: string
  /** An MCP server's sign-in: the client ID it was authorized for, to exchange its code as. */
  mcpClientId?: string
  /** The dashboard page to send the person back to; default the Connections page. */
  returnTo?: string
  /** The page that started the sign-in reads its result by this (signInResult), on its own. */
  attempt?: string
}

/**
 * A sign-in's result, kept for the page that started it: it reads it by the attempt it was given
 * (GET /connections/sign-in/:attempt), whether or not the sign-in tab's own word reaches it (in
 * Brigade.app, a brigade:// link the browser may not open). Only for that same person, and only
 * the account this sign-in connected, so nothing else is taken for it.
 */
const attemptIdentifier = (attempt: string) => `sign-in-result:${attempt}`
const newAttempt = () => randomBytes(18).toString('base64url')
async function keepResult(grant: OAuthState, query: string) {
  if (!grant.attempt) return
  const result = new URLSearchParams(query)
  const value = {
    userId: grant.userId,
    ...(result.get('connected') ? { connected: result.get('connected') } : {}),
    ...(result.get('error') ? { error: result.get('error') } : {}),
  }
  await prisma.verification
    .create({
      data: {
        id: randomUUID(),
        identifier: attemptIdentifier(grant.attempt),
        value: JSON.stringify(value),
        expiresAt: new Date(Date.now() + STATE_MS),
      },
    })
    .catch((error) =>
      console.error('sign-in result not kept:', error instanceof Error ? error.message : error),
    )
}

/** Back to the dashboard after a connect attempt, with its result in the query. */
const backTo = (returnTo: string | undefined, query: string) => {
  const path = returnTo ?? '/app/connections'
  return `${env.WEB_URL[0]}${path}${path.includes('?') ? '&' : '?'}${query}`
}

/**
 * The connect request a state was issued for. It must be the same signed-in
 * member, still in that workspace. Returns the reason otherwise.
 */
async function takeState(identifier: string, userId: string) {
  const row = await prisma.verification.findFirst({
    where: { identifier, expiresAt: { gt: new Date() } },
  })
  if (!row) return 'expired'
  await prisma.verification.deleteMany({ where: { id: row.id } })
  const grant = JSON.parse(row.value) as OAuthState
  const scope = await resolveScope({
    userId,
    activeOrganizationId: grant.organizationId,
    activeWorkspaceId: grant.workspaceId,
  })
  if (!scope || scope.userId !== grant.userId) return 'forbidden'
  return { grant, scope }
}

const saveState = (identifier: string, value: OAuthState) =>
  prisma.verification.create({
    data: {
      id: randomUUID(),
      identifier,
      value: JSON.stringify(value),
      expiresAt: new Date(Date.now() + STATE_MS),
    },
  })

/**
 * Seal the credential, if any, in the vault and record the connection as an
 * account of its App, adding the App the first time. A personal account (a
 * mailbox, a calendar) starts as the member's own: used only in their threads.
 */
export async function createConnection(
  scope: WorkspaceScope,
  connection: {
    kind: ConnectorKind
    label: string
    externalAccount: string | null
    externalUrl?: string
    mcpUrl?: string
  },
  credential: object | null,
  /** An MCP server added by its URL: its App, added before its first account signs in. */
  existing?: { id: string },
  /** The row this sign-in repairs, when its label alone cannot say which (Stripe's). */
  repair?: string,
  /**
   * false: only `repair` says which row this sign-in renews, never the account's name (a pasted
   * key, whose accounts are told apart by id: two may share a name).
   */
  matchByName = true,
) {
  const db = scoped(scope)
  const id = randomUUID()
  const custom = connection.kind === 'webhook'
  const app =
    existing ??
    (await appFor(db, scope, appKey(connection.kind, id), custom ? connection.label : null))
  // The member signing in again to an account they already have (Reconnect): the same
  // account gets the new credential, rather than a second row beside the broken one.
  const same =
    credential && repair
      ? await db.connection.findFirst({
          where: {
            id: repair,
            appId: app.id,
            createdByMemberId: scope.memberId,
            status: { not: 'removed' },
          },
        })
      : credential && connection.externalAccount && matchByName
        ? await db.connection.findFirst({
            where: {
              appId: app.id,
              externalAccount: connection.externalAccount,
              mcpUrl: connection.mcpUrl ?? null,
              createdByMemberId: scope.memberId,
              status: { not: 'removed' },
            },
          })
        : null
  if (same && credential) {
    if (same.vaultSecretId) await replaceSecret(db, scope, same.vaultSecretId, credential)
    const vaultSecretId = same.vaultSecretId ?? (await sealSecret(db, scope, credential))
    await db.connection.updateMany({
      where: { id: same.id },
      data: { status: 'active', vaultSecretId },
    })
    forgetMcpTools(same.id)
    await syncConnection(scope, same.id).catch((error) =>
      console.error('resubscribe failed:', error instanceof Error ? error.message : error),
    )
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'connection.reconnected',
      target: { type: 'connection', id: same.id },
      data: { kind: connection.kind, account: connection.externalAccount },
    })
    return { ...same, status: 'active' as const, vaultSecretId }
  }
  const vaultSecretId = credential ? await sealSecret(db, scope, credential) : null
  const row = await db.connection.create({
    data: {
      ...connection,
      id,
      appId: app.id,
      // A server with nothing to sign in to is nobody's own account.
      reach: appCatalog[connection.kind].personal && credential ? 'mine' : 'workspace',
      vaultSecretId,
      createdByMemberId: scope.memberId,
    } as never,
  })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'connection.created',
    target: { type: 'connection', id: row.id },
    data: { kind: connection.kind, account: connection.externalAccount },
  })
  return row
}

/** A Google Ads account of this workspace, still connected. */
async function googleAdsConnection(db: ScopedDb, id: string) {
  const connection = await db.connection.findFirst({
    where: { id, kind: 'google_ads', status: { not: 'removed' } },
  })
  if (!connection) throw new HTTPException(404, { message: 'Google Ads account not found' })
  return connection
}

/** The customers a Google Ads account reaches, Google's refusal as a readable error. */
async function adsCustomersOf(
  db: ScopedDb,
  scope: WorkspaceScope,
  connection: Awaited<ReturnType<typeof googleAdsConnection>>,
) {
  try {
    return await listAdsCustomers(await authorisedFetch(db, scope, connection))
  } catch (error) {
    throw new HTTPException(502, {
      message: `Google Ads: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
}

/** A Meta Ads account of this workspace, still connected. */
async function metaAdsConnection(db: ScopedDb, id: string) {
  const connection = await db.connection.findFirst({
    where: { id, kind: 'meta_ads', status: { not: 'removed' } },
  })
  if (!connection) throw new HTTPException(404, { message: 'Meta Ads account not found' })
  return connection
}

/** The ad accounts a Meta Ads account reaches, Meta's refusal as a readable error. */
async function metaAdAccountsOf(
  db: ScopedDb,
  scope: WorkspaceScope,
  connection: Awaited<ReturnType<typeof metaAdsConnection>>,
) {
  try {
    return await listMetaAdAccounts(await authorisedFetch(db, scope, connection))
  } catch (error) {
    throw new HTTPException(502, {
      message: `Meta Ads: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
}

/**
 * The member's Meta Ads account this sign-in renews: the one whose token was issued to the same
 * Facebook user (its app-scoped ID, kept with the token). None: the sign-in adds an account.
 */
export async function metaConnectionOf(scope: WorkspaceScope, userId: string) {
  const db = scoped(scope)
  const rows = await db.connection.findMany({
    where: { kind: 'meta_ads', createdByMemberId: scope.memberId, status: { not: 'removed' } },
    select: { id: true, vaultSecretId: true },
  })
  for (const row of rows) {
    if (!row.vaultSecretId) continue
    const kept = await openSecret<MetaCredential>(db, scope, row.vaultSecretId).catch(() => null)
    if (kept?.userId === userId) return row.id
  }
  return undefined
}

/** Whether each App can be connected on this Brigade server: Google's and GitHub's need their apps set up. */
export const availableApps = (): Record<ConnectorKind, boolean> => ({
  gmail: googleConfigured(),
  google_calendar: googleConfigured(),
  google_drive: googleConfigured(),
  google_docs: googleConfigured(),
  google_sheets: googleConfigured(),
  google_search_console: googleConfigured(),
  google_analytics: googleConfigured(),
  google_ads: googleConfigured(),
  google_play: googleConfigured(),
  meta_ads: metaConfigured(),
  stripe: true,
  github: githubConfigured(),
  cloudflare: true,
  google_cloud: googleMcpConfigured(),
  google_drive_mcp: googleMcpConfigured(),
  google_docs_mcp: googleMcpConfigured(),
  google_sheets_mcp: googleMcpConfigured(),
  neon: true,
  supabase: true,
  atlassian: true,
  notion: true,
  linear: true,
  mixpanel: true,
  resend: true,
  replicate: true,
  openrouter: true,
  posthog: true,
  dataforseo: true,
  ahrefs: true,
  revenuecat: true,
  expo: true,
  vercel: true,
  email: !unavailable('email'),
  mcp: true,
  webhook: true,
})

export const connections = new Hono<AppEnv>()
  .use(requireUser)

  /**
   * Google's redirect back after consent. The state was issued to this same
   * signed-in member and workspace; tokens go straight into the vault.
   */
  .get('/oauth/google/callback', async (c) => {
    let back: (query: string) => Response | Promise<Response> = (query: string) =>
      c.redirect(backTo(undefined, query))
    const taken = await takeState(stateIdentifier(c.req.query('state') ?? ''), c.var.userId)
    if (typeof taken === 'string') return back(`error=${taken}`)
    const { grant, scope } = taken
    back = async (query: string) => {
      await keepResult(grant, query)
      return c.redirect(backTo(grant.returnTo, query))
    }
    if (!isGoogleKind(grant.kind)) return back('error=forbidden')
    if (c.req.query('error') || !c.req.query('code')) return back('error=declined')

    let credential: GoogleCredential
    let account: string | null
    try {
      credential = await exchangeGoogleCode(c.req.query('code')!)
      account = await googleAccount(grant.kind, credential.accessToken)
    } catch (error) {
      console.error('google connection failed:', error instanceof Error ? error.message : error)
      return back('error=google')
    }
    const connection = await createConnection(
      scope,
      { kind: grant.kind, label: connectors[grant.kind]!.label, externalAccount: account },
      credential,
    )
    return back(`connected=${connection.id}`)
  })

  /**
   * Meta's redirect back after its sign-in (Facebook Login for Business, on Brigade's Meta app):
   * the code for a long-lived user token, straight into the vault.
   */
  .get('/oauth/meta/callback', async (c) => {
    let back: (query: string) => Response | Promise<Response> = (query: string) =>
      c.redirect(backTo(undefined, query))
    const taken = await takeState(stateIdentifier(c.req.query('state') ?? ''), c.var.userId)
    if (typeof taken === 'string') return back(`error=${taken}`)
    const { grant, scope } = taken
    back = async (query: string) => {
      await keepResult(grant, query)
      return c.redirect(backTo(grant.returnTo, query))
    }
    if (grant.kind !== 'meta_ads') return back('error=forbidden')
    if (c.req.query('error') || !c.req.query('code')) return back('error=declined')

    let credential: MetaCredential
    let account: { id: string | null; name: string | null }
    try {
      credential = await exchangeMetaCode(c.req.query('code')!)
      account = await metaAccount(credential.accessToken)
    } catch (error) {
      console.error('meta connection failed:', error instanceof Error ? error.message : error)
      return back('error=meta')
    }
    // Who signed in is told by Meta's user ID, never by the name, which two people may share and
    // anyone may change: without it the account cannot be told apart from another.
    if (!account.id) {
      console.error('meta connection failed: /me gave no user id')
      return back('error=meta')
    }
    const repair = await metaConnectionOf(scope, account.id)
    const connection = await createConnection(
      scope,
      { kind: 'meta_ads', label: connectors.meta_ads!.label, externalAccount: account.name },
      { ...credential, userId: account.id },
      undefined,
      repair,
      false,
    )
    // A Facebook user renamed since: the row shows the name they have now.
    if (repair && account.name)
      await scoped(scope).connection.updateMany({
        where: { id: connection.id },
        data: { externalAccount: account.name },
      })
    return back(`connected=${connection.id}`)
  })

  /**
   * An MCP server's redirect back after its sign-in: the code and the PKCE
   * verifier for tokens, straight into the vault. The App's skills come with
   * its first account.
   */
  .get('/oauth/mcp/callback', async (c) => {
    let back: (query: string) => Response | Promise<Response> = (query: string) =>
      c.redirect(backTo(undefined, query))
    const taken = await takeState(stateIdentifier(c.req.query('state') ?? ''), c.var.userId)
    if (typeof taken === 'string') return back(`error=${taken}`)
    const { grant, scope } = taken
    back = async (query: string) => {
      await keepResult(grant, query)
      return c.redirect(backTo(grant.returnTo, query))
    }
    const db = scoped(scope)
    // A server added by its URL, from its App; else a built-in App's.
    const added =
      grant.kind === 'mcp' && grant.appId
        ? await db.app.findFirst({ where: { id: grant.appId } })
        : null
    const config = added ? customMcp(added) : null
    const builtIn = connectors[grant.kind]?.mcp
    const server = config ? asServer(config) : builtIn && inRegion(builtIn, { id: grant.region })
    if (!server || !grant.verifier || (grant.kind === 'mcp' && !added))
      return back('error=forbidden')
    if (c.req.query('error') || !c.req.query('code')) return back('error=declined')

    let credential: McpCredential
    let email: string | null
    try {
      const own = config ? await ownClient(db, scope, config) : undefined
      ;({ credential, email } = await exchangeMcpCode(
        server,
        c.req.query('code')!,
        grant.verifier,
        own,
        grant.mcpClientId,
      ))
    } catch (error) {
      console.error('mcp connection failed:', error instanceof Error ? error.message : error)
      return back('error=mcp')
    }
    const signedIn = bearer(credential.accessToken)
    const kind = grant.kind as ConnectorKind
    // Stripe: a Brigade account is one Stripe account in one mode (connectors/stripe.ts), named
    // from this one answer, so that the row always says which.
    let stripeLabel: string | null = null
    let repair: string | undefined
    if (kind === 'stripe') {
      const accounts = stripeAccounts(
        await callMcpTool(signedIn, server, 'list_available_accounts_or_orgs', {}).catch(
          () => null,
        ),
      )
      if (accounts.length !== 1) {
        await revokeMcp(credential)
        return back('error=stripe_accounts')
      }
      stripeLabel = stripeAccountLabel(accounts[0]!)
      repair = (await sameStripeAccount(db, scope, stripeLabel, grant.reconnect)) ?? undefined
    }
    // An App that names its accounts (Linear's workspace, Atlassian's site) wins over the
    // sign-in's email, which would show the same on each of a member's accounts.
    // An App whose accounts have a stable id beside their name (RevenueCat's projects, which
    // may share a name): the sign-in renews the member's account of that same id, never one
    // that only has the same name, and keeps the id with its tokens.
    const byId = server.account && 'tool' in server.account && !!server.account.id
    const identified = byId ? await keyAccount(server, signedIn) : null
    if (identified?.accountId) {
      credential = { ...credential, accountId: identified.accountId }
      repair = await sameAccountRow(db, scope, kind, identified.accountId)
    }
    const account =
      stripeLabel ??
      (identified
        ? (identified.account ?? email)
        : server.account
          ? ((await mcpAccount(server, signedIn)) ?? email)
          : (email ?? (await mcpAccount(server, signedIn))))
    // The row would show only the App's name: say so, as the provider's reply may have changed.
    if (!account) console.warn(`mcp connection of ${kind}: no account name`)
    const connection = await createConnection(
      scope,
      {
        kind,
        label: added?.name ?? appCatalog[kind].name,
        externalAccount: account,
        ...(server.regions ? { mcpUrl: server.url } : {}),
      },
      credential,
      added ?? undefined,
      repair,
      !byId,
    )
    if (added && config) await refreshApp(db, added.id, config, server, signedIn)
    const repository = appCatalog[kind].skills
    if (repository) {
      const has = await db.skillPack.count({ where: { appId: connection.appId } })
      if (!has)
        await installAppSkills(
          db,
          scope,
          { type: 'member', id: scope.memberId },
          { id: connection.appId, name: appCatalog[kind].name },
          repository,
        )
          .then(({ skipped }) => {
            if (skipped.length)
              console.warn(`app skills left out: ${skipped.map((s) => s.name).join(', ')}`)
          })
          .catch((error) =>
            console.error('app skills failed:', error instanceof Error ? error.message : error),
          )
    }
    return back(`connected=${connection.id}`)
  })

  /**
   * GitHub's setup URL, after the app is installed or its repositories change.
   * The installation id here is only a claim: the member signs in to GitHub
   * next, and the callback checks that they reach that installation.
   */
  .get('/oauth/github/setup', async (c) => {
    const back = (query: string) => c.redirect(backTo(undefined, query))
    // A member of an organization asked its owners to install the app; nothing is installed yet.
    if (c.req.query('setup_action') === 'request') return back('error=github_requested')
    const installationId = Number(c.req.query('installation_id'))
    if (!Number.isSafeInteger(installationId) || installationId <= 0) return back('error=declined')
    const taken = await takeState(githubPending(c.var.userId), c.var.userId)
    if (typeof taken === 'string') return back(`error=${taken}`)
    const state = randomBytes(24).toString('base64url')
    await saveState(stateIdentifier(state), { ...taken.grant, installationId })
    return c.redirect(githubAuthorizeUrl(state))
  })

  /** GitHub's redirect back after the member signs in. The vault keeps only the installation id. */
  .get('/oauth/github/callback', async (c) => {
    let back = (query: string) => c.redirect(backTo(undefined, query))
    const taken = await takeState(stateIdentifier(c.req.query('state') ?? ''), c.var.userId)
    if (typeof taken === 'string') return back(`error=${taken}`)
    const { grant, scope } = taken
    back = (query: string) => c.redirect(backTo(grant.returnTo, query))
    if (grant.kind !== 'github' || !grant.installationId) return back('error=forbidden')
    if (c.req.query('error') || !c.req.query('code')) return back('error=declined')

    let installation: Awaited<ReturnType<typeof verifiedInstallation>>
    try {
      installation = await verifiedInstallation(c.req.query('code')!, grant.installationId)
    } catch (error) {
      console.error('github connection failed:', error instanceof Error ? error.message : error)
      return back('error=github')
    }
    if (!installation) return back('error=github_not_yours')

    // Changing the repositories on GitHub comes back here too: refresh the connection, don't add one.
    const db = scoped(scope)
    const existing = await db.connection.findFirst({
      where: { kind: 'github', externalUrl: installation.html_url, status: { not: 'removed' } },
    })
    if (existing) {
      await db.connection.updateMany({
        where: { id: existing.id },
        data: { externalAccount: githubAccount(installation), status: 'active' },
      })
      return back(`connected=${existing.id}`)
    }
    const connection = await createConnection(
      scope,
      {
        kind: 'github',
        label: connectors.github!.label,
        externalAccount: githubAccount(installation),
        externalUrl: installation.html_url,
      },
      { installationId: installation.id },
    )
    return back(`connected=${connection.id}`)
  })

  .use(requireWorkspace)

  .get('/', async (c) => {
    const rows = await c.var.db.connection.findMany({
      where: { status: { not: 'removed' } },
      include: {
        grants: { select: { teammateId: true, scope: true } },
        // How its triggers' events reach Brigade, and the last failure, if any.
        subscriptions: { select: { resource: true, mode: true, error: true, expiresAt: true } },
      },
      orderBy: { createdAt: 'asc' },
    })
    const [apps, members, packs, features] = await Promise.all([
      c.var.db.app.findMany({ orderBy: { createdAt: 'asc' } }),
      // Who connected each account.
      c.var.db.member.findMany({ select: { id: true, user: { select: { name: true } } } }),
      // The skills that came with each App.
      c.var.db.skillPack.findMany({
        where: { appId: { not: null } },
        select: {
          appId: true,
          skills: { select: { name: true, description: true }, orderBy: { name: 'asc' } },
        },
      }),
      featuresOfUser(c.var.userId, c.var.scope.workspaceId),
    ])
    // Apps behind a feature the member lacks (src/features.ts): not offered, not connectable.
    const kinds = Object.keys(appCatalog) as ConnectorKind[]
    const hidden = kinds.filter((kind) => !appOpen(kind, features))
    const available = availableApps()
    for (const kind of hidden) available[kind] = false
    return c.json({
      members: Object.fromEntries(members.map((m) => [m.id, m.user.name])),
      apps: apps.map((a) => ({
        id: a.id,
        key: a.key,
        name: a.name,
        mcp: mcpView(customMcp(a)),
        disabledTools: a.disabledTools,
        createdByMemberId: a.createdByMemberId,
        skills: packs.filter((p) => p.appId === a.id).flatMap((p) => p.skills),
      })),
      catalog: Object.fromEntries(
        (Object.keys(appCatalog) as ConnectorKind[]).map((kind) => {
          const { personal: _personal, skills: source, ...app } = appCatalog[kind]
          const regions = connectors[kind]?.mcp?.regions
          return [
            kind,
            {
              ...app,
              tools: toolCatalog(kind),
              source: source ?? null,
              // A server per data region: the member picks one as an account signs in.
              regions: regions
                ? Object.entries(regions).map(([id, r]) => ({ id, label: r.label }))
                : null,
            },
          ]
        }),
      ),
      available,
      hidden,
      connections: rows.map(({ vaultSecretId: _secret, ...row }) => row),
    })
  })

  /** Start Google's consent flow for a new connection. */
  .post('/google', async (c) => {
    if (!googleConfigured())
      throw new HTTPException(409, { message: 'Google is not configured on this Brigade server' })
    const { kind, returnTo } = await parseBody(c.req.raw, ConnectGoogle)
    if (!appOpen(kind, await featuresOfUser(c.var.userId, c.var.scope.workspaceId)))
      throw new HTTPException(403, {
        message: `${appCatalog[kind].name} is not open to your account yet`,
      })
    const state = randomBytes(24).toString('base64url')
    const attempt = newAttempt()
    await saveState(stateIdentifier(state), { ...c.var.scope, kind, returnTo, attempt })
    return c.json({ url: googleAuthUrl(kind, state), attempt })
  })

  /** Start Meta's sign-in (Facebook Login for Business) for a new Meta Ads account. */
  .post('/meta', async (c) => {
    if (!metaConfigured())
      throw new HTTPException(409, { message: 'Meta is not configured on this Brigade server' })
    const { returnTo } = await parseBody(c.req.raw, ConnectMeta)
    if (!appOpen('meta_ads', await featuresOfUser(c.var.userId, c.var.scope.workspaceId)))
      throw new HTTPException(403, { message: 'Meta Ads is not open to your account yet' })
    const state = randomBytes(24).toString('base64url')
    const attempt = newAttempt()
    await saveState(stateIdentifier(state), {
      ...c.var.scope,
      kind: 'meta_ads',
      returnTo,
      attempt,
    })
    return c.json({ url: metaAuthUrl(state), attempt })
  })

  /**
   * What an MCP server is and how its accounts sign in, from its URL alone: the dashboard
   * shows it as a card before anyone signs in, with only the fields its sign-in needs.
   */
  .post('/mcp/inspect', async (c) => {
    const { url } = await parseBody(c.req.raw, InspectMcp)
    let inspection: Awaited<ReturnType<typeof inspectMcp>>
    try {
      inspection = await inspectMcp(url)
    } catch (error) {
      throw new HTTPException(400, {
        message: error instanceof Error ? error.message : 'Not an MCP server',
      })
    }
    const app = await c.var.db.app.findFirst({
      where: {
        key: mcpAppKey(inspection.url),
        connections: { some: { status: { not: 'removed' } } },
      },
    })
    return c.json({
      ...inspection,
      app: app ? { id: app.id, name: app.name ?? inspection.name } : null,
      redirectUri: mcpRedirectUri(),
    })
  })

  /**
   * An account on an MCP server added by its URL. Adds its App the first time, then
   * signs in the way the server asks: its OAuth (the provider's page, in a window of
   * its own), a key the member pasted (checked against the server), or nothing.
   */
  .post('/mcp/server', async (c) => {
    const { scope, db } = c.var
    const input = await parseBody(c.req.raw, ConnectMcpServer)
    const app = await mcpApp(db, scope, input)
    const config = customMcp(app)!
    const server = asServer(config)
    const name = app.name ?? 'MCP server'
    const label = { kind: 'mcp' as const, label: name }

    if (config.auth === 'none') {
      // Nothing to sign in to: one account, for every teammate given it.
      const existing = await db.connection.findFirst({
        where: { appId: app.id, status: { not: 'removed' } },
      })
      if (existing) return c.json({ id: existing.id, appId: app.id }, 200)
      const plain = (url: string, init?: RequestInit) => fetch(url, init)
      const connection = await createConnection(
        scope,
        { ...label, externalAccount: null },
        null,
        app,
      )
      await refreshApp(db, app.id, config, server, plain)
      return c.json({ id: connection.id, appId: app.id }, 201)
    }

    if (config.auth === 'api_key') {
      if (!input.apiKey) throw new HTTPException(400, { message: 'Paste the key for this server' })
      const header = config.header
        ? { [config.header]: input.apiKey }
        : { authorization: `Bearer ${input.apiKey}` }
      const keyed = (url: string, init: RequestInit = {}) =>
        fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...header } })
      try {
        await listMcpTools(keyed, server)
      } catch (error) {
        throw new HTTPException(400, {
          message: `${name} did not accept that key (${error instanceof Error ? error.message : 'error'})`,
        })
      }
      const connection = await createConnection(
        scope,
        { ...label, externalAccount: await mcpAccount(server, keyed) },
        { apiKey: input.apiKey },
        app,
      )
      await refreshApp(db, app.id, config, server, keyed)
      return c.json({ id: connection.id, appId: app.id }, 201)
    }

    // OAuth: the provider's own sign-in page.
    const state = randomBytes(24).toString('base64url')
    const attempt = newAttempt()
    const verifier = pkceVerifier()
    let url: string
    let mcpClientId: string
    try {
      ;({ url, clientId: mcpClientId } = await mcpAuthUrl(
        server,
        state,
        verifier,
        await ownClient(db, scope, config),
      ))
    } catch (error) {
      throw new HTTPException(502, {
        message: `${name} did not answer: ${error instanceof Error ? error.message : 'error'}`,
      })
    }
    await saveState(stateIdentifier(state), {
      ...scope,
      kind: 'mcp',
      appId: app.id,
      returnTo: input.returnTo,
      verifier,
      mcpClientId,
      attempt,
    })
    return c.json({ url, appId: app.id, attempt })
  })

  /**
   * An account of an App that signs in to its MCP server with a pasted key (RevenueCat): the
   * key is checked against the server before it is kept, and the row named from it.
   */
  .post('/mcp/key', async (c) => {
    const { scope, db } = c.var
    const { kind, apiKey, reconnect } = await parseBody(c.req.raw, ConnectMcpKey)
    const server = connectors[kind]!.mcp!
    const name = appCatalog[kind].name
    const keyed = (url: string, init: RequestInit = {}) =>
      fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${apiKey}` },
      })
    try {
      await listMcpTools(keyed, server)
    } catch (error) {
      throw new HTTPException(400, {
        message: `${name} did not accept that key (${error instanceof Error ? error.message : 'error'})`,
      })
    }
    // Which account the key reaches, by name for its row and by id to tell it apart.
    const { account, accountId } = await keyAccount(server, keyed)
    if (!account) console.warn(`mcp connection of ${kind}: no account name`)
    if (!accountId)
      throw new HTTPException(400, {
        message: `${name} did not say which account that key reaches`,
      })
    // The member's account this key reaches already, by id: it gets the new key. A reconnect
    // keeps the row's name and grants, so only with a key of that same account.
    const same = await sameAccountRow(db, scope, kind, accountId)
    if (reconnect) {
      const row = await db.connection.findFirst({
        where: {
          id: reconnect,
          kind,
          createdByMemberId: scope.memberId,
          status: { not: 'removed' },
        },
      })
      if (!row) throw new HTTPException(404, { message: 'Connection not found' })
      const refused = keyReconnectRefusal(name, reconnect, same, account)
      if (refused) throw new HTTPException(400, { message: refused })
    }
    const credential: ApiKeyCredential = { apiKey, accountId }
    const connection = await createConnection(
      scope,
      { kind, label: name, externalAccount: account },
      credential,
      undefined,
      same,
      false,
    )
    return c.json({ id: connection.id }, 201)
  })

  /** Start an MCP App's sign-in, on its server's own OAuth. */
  .post('/mcp', async (c) => {
    const { kind, region, returnTo, reconnect } = await parseBody(c.req.raw, ConnectMcp)
    if (!appOpen(kind, await featuresOfUser(c.var.userId, c.var.scope.workspaceId)))
      throw new HTTPException(403, {
        message: `${appCatalog[kind].name} is not open to your account yet`,
      })
    let server: McpServer
    try {
      server = inRegion(connectors[kind]!.mcp!, { id: region })
    } catch {
      throw new HTTPException(400, { message: `${appCatalog[kind].name} has no region ${region}` })
    }
    const state = randomBytes(24).toString('base64url')
    const attempt = newAttempt()
    const verifier = pkceVerifier()
    let url: string
    let mcpClientId: string
    try {
      ;({ url, clientId: mcpClientId } = await mcpAuthUrl(server, state, verifier))
    } catch (error) {
      throw new HTTPException(502, {
        message: `${appCatalog[kind].name} did not answer: ${error instanceof Error ? error.message : 'error'}`,
      })
    }
    await saveState(stateIdentifier(state), {
      ...c.var.scope,
      kind,
      returnTo,
      verifier,
      mcpClientId,
      ...(region ? { region } : {}),
      ...(reconnect ? { reconnect } : {}),
      attempt,
    })
    return c.json({ url, attempt })
  })

  /**
   * What a sign-in this person started came back with (keepResult): the account it connected,
   * or why not; nothing while it is still going on.
   */
  .get('/sign-in/:attempt', async (c) => {
    const row = await prisma.verification.findFirst({
      where: {
        identifier: attemptIdentifier(c.req.param('attempt')),
        expiresAt: { gt: new Date() },
      },
    })
    const result = row
      ? (JSON.parse(row.value) as { userId: string; connected?: string; error?: string })
      : null
    if (!result || result.userId !== c.var.userId) return c.json({})
    return c.json({
      ...(result.connected ? { connected: result.connected } : {}),
      ...(result.error ? { error: result.error } : {}),
    })
  })

  /**
   * Start a GitHub connection: install Brigade's GitHub App and pick the
   * repositories. One request per member at a time.
   */
  .post('/github', async (c) => {
    if (!githubConfigured())
      throw new HTTPException(409, { message: 'GitHub is not configured on this Brigade server' })
    // The body is optional: the Connections page sends none.
    const body = ConnectGitHub.safeParse(await c.req.json().catch(() => ({})))
    if (!body.success) throw new HTTPException(400, { message: 'Not a dashboard path' })
    const { returnTo } = body.data
    const identifier = githubPending(c.var.scope.userId)
    await prisma.verification.deleteMany({ where: { identifier } })
    await saveState(identifier, { ...c.var.scope, kind: 'github', returnTo })
    return c.json({ url: githubInstallUrl() })
  })

  /**
   * A custom app that posts events to Brigade. Nothing to sign in to: its
   * triggers, added next, each carry their own URL and signing secret.
   */
  .post('/webhook', async (c) => {
    const { scope } = c.var
    const input = await parseBody(c.req.raw, ConnectWebhookApp)
    const connection = await createConnection(
      scope,
      { kind: 'webhook', label: input.label, externalAccount: null },
      null,
    )
    return c.json({ id: connection.id }, 201)
  })

  /** Every call made through a connection: who, what, on which object, and the outcome. */
  .get('/:id/calls', async (c) => {
    const connection = await c.var.db.connection.findFirst({ where: { id: c.req.param('id') } })
    if (!connection) throw new HTTPException(404, { message: 'Connection not found' })
    const calls = await c.var.db.connectionCall.findMany({
      where: { connectionId: connection.id },
      include: { teammate: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    })
    return c.json(calls)
  })

  /**
   * Whether an account still signs in, checked as a ticket offers to give it. A built-in MCP App's
   * tools come from its server, and an account it refuses (an expired key) gives a teammate no
   * tools and no word why: checked, it is marked needs_reauth, and the ticket offers to reconnect
   * it instead. Brigade's own connectors list their tools whatever the account's state, and a call
   * refused says to reconnect it. A server that does not answer leaves the account as it is.
   */
  .post('/:id/check', async (c) => {
    const { scope, db } = c.var
    const connection = await db.connection.findFirst({
      where: { id: c.req.param('id'), status: { not: 'removed' } },
    })
    if (!connection) throw new HTTPException(404, { message: 'Connection not found' })
    requireAccountManager(scope, connection)
    if (connection.status === 'active' && connectors[connection.kind]?.mcp)
      await checkMcpSignIn(db, scope, connection).catch((error: unknown) =>
        console.warn(`check of ${connection.id}: ${String(error)}`),
      )
    const now = await db.connection.findFirst({
      where: { id: connection.id },
      select: { status: true },
    })
    return c.json({ status: now?.status ?? 'removed' })
  })

  /**
   * Google Ads: every customer account the signed-in Google account reaches (directly, or through
   * a manager account it holds), and those picked for teammates. Read with the account's own token.
   */
  .get('/:id/google-ads/customers', async (c) => {
    const { scope, db } = c.var
    const connection = await googleAdsConnection(db, c.req.param('id'))
    requireAccountManager(scope, connection)
    const found = await adsCustomersOf(db, scope, connection)
    return c.json({
      ...found,
      picked: pickedCustomers(connection.settings).map((p) => p.id),
    })
  })

  /**
   * Google Ads: pick the customer accounts teammates reach through this account. Each is checked
   * against what the account reaches now, which also says the manager it goes through; the
   * dashboard's word for it is not taken. Manager accounts hold no campaigns of their own.
   */
  .put('/:id/google-ads/customers', async (c) => {
    const { scope, db } = c.var
    const connection = await googleAdsConnection(db, c.req.param('id'))
    requireAccountManager(scope, connection)
    const { ids } = await parseBody(c.req.raw, PickGoogleAdsCustomers)
    const { customers } = await adsCustomersOf(db, scope, connection)
    const picked: AdsCustomer[] = []
    for (const id of new Set(ids)) {
      const customer = customers.find((x) => x.id === id)
      if (!customer)
        throw new HTTPException(400, { message: `This Google account does not reach ${id}` })
      if (customer.manager)
        throw new HTTPException(400, {
          message: `${customer.name ?? id} is a manager account: pick the accounts it manages`,
        })
      picked.push({
        id: customer.id,
        loginCustomerId: customer.loginCustomerId,
        name: customer.name,
        ...(customer.currency ? { currency: customer.currency } : {}),
        ...(customer.timeZone ? { timeZone: customer.timeZone } : {}),
      })
    }
    await db.connection.updateMany({
      where: { id: connection.id },
      data: { settings: { customers: picked } },
    })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'connection.google_ads_customers',
      target: { type: 'connection', id: connection.id },
      data: { customers: picked.map((p) => p.id) },
    })
    return c.json({ picked: picked.map((p) => p.id) })
  })

  /**
   * Meta Ads: every ad account the signed-in Facebook user reaches (their own, and those of the
   * businesses they work in), and those picked for teammates.
   */
  .get('/:id/meta-ads/accounts', async (c) => {
    const { scope, db } = c.var
    const connection = await metaAdsConnection(db, c.req.param('id'))
    requireAccountManager(scope, connection)
    const found = await metaAdAccountsOf(db, scope, connection)
    return c.json({
      ...found,
      picked: pickedAdAccounts(connection.settings).map((p) => p.id),
    })
  })

  /**
   * Meta Ads: pick the ad accounts teammates reach through this account. Each is checked against
   * what the account reaches now; the dashboard's word for it is not taken.
   */
  .put('/:id/meta-ads/accounts', async (c) => {
    const { scope, db } = c.var
    const connection = await metaAdsConnection(db, c.req.param('id'))
    requireAccountManager(scope, connection)
    const { ids } = await parseBody(c.req.raw, PickMetaAdAccounts)
    const { accounts } = await metaAdAccountsOf(db, scope, connection)
    const picked: MetaAdAccount[] = []
    for (const id of new Set(ids)) {
      const account = accounts.find((a) => a.id === id)
      if (!account)
        throw new HTTPException(400, { message: `This Facebook account does not reach ${id}` })
      picked.push({
        id: account.id,
        name: account.name,
        business: account.business ?? null,
        ...(account.currency ? { currency: account.currency } : {}),
        ...(account.timeZone ? { timeZone: account.timeZone } : {}),
      })
    }
    await db.connection.updateMany({
      where: { id: connection.id },
      data: { settings: { accounts: picked } },
    })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'connection.meta_ads_accounts',
      target: { type: 'connection', id: connection.id },
      data: { accounts: picked.map((p) => p.id) },
    })
    return c.json({ picked: picked.map((p) => p.id) })
  })

  /** Rename an account, or change where teammates may use it. */
  .patch('/:id', async (c) => {
    const { scope, db } = c.var
    const connection = await db.connection.findFirst({
      where: { id: c.req.param('id'), status: { not: 'removed' } },
    })
    if (!connection) throw new HTTPException(404, { message: 'Connection not found' })
    requireAccountManager(scope, connection)
    const input = await parseBody(c.req.raw, UpdateConnection)
    if (input.inbox !== undefined && connection.kind !== 'gmail')
      throw new HTTPException(400, { message: 'Only a Gmail account goes in the Inbox' })
    if (input.sendPolicy !== undefined) {
      if (connection.kind !== 'gmail' && connection.kind !== 'email')
        throw new HTTPException(400, { message: 'Only a mailbox sends email' })
      // Brigade's addresses are the workspace's: an owner's or admin's, as their rules are.
      if (connection.kind === 'email') requireRole(scope, 'owner', 'admin')
    }
    await db.connection.updateMany({ where: { id: connection.id }, data: input })
    if (input.sendPolicy !== undefined && input.sendPolicy !== connection.sendPolicy)
      await audit({
        ...scope,
        actor: { type: 'member', id: scope.memberId },
        action: 'connection.send_policy',
        target: { type: 'connection', id: connection.id },
        data: { sendPolicy: input.sendPolicy },
      })
    if (connection.kind === 'webhook' && input.label)
      await db.app.updateMany({ where: { id: connection.appId }, data: { name: input.label } })
    // Gmail in the Inbox is read for it; out of it, or back to its owner's, it is not.
    if (
      connection.kind === 'gmail' &&
      ((input.reach && input.reach !== connection.reach) ||
        (input.inbox !== undefined && input.inbox !== connection.inbox))
    )
      await syncConnection(scope, connection.id).catch((error) =>
        console.warn(`inbox: ${connection.id} not resynced`, error),
      )
    if (input.reach && input.reach !== connection.reach)
      await audit({
        ...scope,
        actor: { type: 'member', id: scope.memberId },
        action: 'connection.reach',
        target: { type: 'connection', id: connection.id },
        data: { reach: input.reach },
      })
    return c.json({ ok: true })
  })

  /** Disconnect: revoke at the provider, delete the credential, keep the call log. */
  .delete('/:id', async (c) => {
    const { scope, db } = c.var
    const connection = await db.connection.findFirst({
      where: { id: c.req.param('id'), status: { not: 'removed' } },
    })
    if (!connection) throw new HTTPException(404, { message: 'Connection not found' })
    requireAccountManager(scope, connection)
    await disconnect(scope, db, connection)
    return c.body(null, 204)
  })

  /** Turn an App's tools on or off, for every account and teammate. */
  .patch('/apps/:id', async (c) => {
    const { scope, db } = c.var
    const app = await db.app.findFirst({
      where: { id: c.req.param('id') },
      include: { connections: { where: { status: { not: 'removed' } } } },
    })
    if (!app) throw new HTTPException(404, { message: 'App not found' })
    requireAppManager(scope, app, app.connections)
    const { disabledTools } = await parseBody(c.req.raw, UpdateApp)
    const kind = app.connections[0]?.kind ?? (app.key as ConnectorKind)
    const known = new Set(
      (customMcp(app)?.tools ?? toolCatalog(kind)).map((t: { name: string }) => t.name),
    )
    const unknown = disabledTools.filter((t) => !known.has(t))
    if (unknown.length)
      throw new HTTPException(400, { message: `Not a tool of this App: ${unknown.join(', ')}` })
    await db.app.updateMany({ where: { id: app.id }, data: { disabledTools } })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'app.tools',
      target: { type: 'app', id: app.id },
      data: { disabledTools },
    })
    return c.json({ ok: true })
  })

  /**
   * Add (or update) the skills that come with an App, e.g. when they did not come
   * with its first account. Says which were left out and why.
   */
  .post('/apps/:id/skills', async (c) => {
    const { scope, db } = c.var
    const app = await db.app.findFirst({
      where: { id: c.req.param('id') },
      include: { connections: { where: { status: { not: 'removed' } } } },
    })
    if (!app) throw new HTTPException(404, { message: 'App not found' })
    requireAppManager(scope, app, app.connections)
    const kind = (app.connections[0]?.kind ?? app.key) as ConnectorKind
    const repository = appCatalog[kind]?.skills
    if (!repository) throw new HTTPException(400, { message: 'This App has no skills' })
    let result: Awaited<ReturnType<typeof installAppSkills>>
    try {
      result = await installAppSkills(
        db,
        scope,
        { type: 'member', id: scope.memberId },
        { id: app.id, name: appCatalog[kind].name },
        repository,
      )
    } catch (error) {
      throw new HTTPException(502, {
        message: `The skills could not be read from ${repository}: ${error instanceof Error ? error.message : 'error'}`,
      })
    }
    if (result.added === 0)
      throw new HTTPException(409, {
        message: `None of its skills could be added: ${result.skipped
          .slice(0, 5)
          .map((s) => `${s.name} (${s.problem})`)
          .join(', ')}${result.skipped.length > 5 ? '…' : ''}`,
      })
    return c.json(result)
  })

  /** Remove an App: disconnect every account in it. The App stays for the call logs. */
  .delete('/apps/:id', async (c) => {
    const { scope, db } = c.var
    const app = await db.app.findFirst({
      where: { id: c.req.param('id') },
      include: { connections: { where: { status: { not: 'removed' } } } },
    })
    if (!app) throw new HTTPException(404, { message: 'App not found' })
    requireAppManager(scope, app, app.connections)
    for (const connection of app.connections) await disconnect(scope, db, connection)
    // Its skills go with it; adding it again brings them back.
    await db.skillPack.deleteMany({ where: { appId: app.id } })
    // So does the OAuth client a member gave for its server: adding it again asks again.
    const config = customMcp(app)
    if (config?.client) {
      if (config.client.secretId) await deleteSecret(db, config.client.secretId)
      const { client: _client, ...rest } = config
      await db.app.updateMany({ where: { id: app.id }, data: { mcp: rest } })
    }
    return c.body(null, 204)
  })

/**
 * Whether no other active connection, in any workspace, signs in to this Google account with
 * Brigade's client: revoking its token would revoke theirs too (mayRevokeGoogle).
 */
async function mayRevokeGoogleAccount(connection: { id: string; externalAccount?: string | null }) {
  if (!connection.externalAccount) return true
  const others = await prisma.connection.findMany({
    where: {
      id: { not: connection.id },
      kind: { in: GOOGLE_KINDS },
      status: { not: 'removed' },
      externalAccount: { equals: connection.externalAccount, mode: 'insensitive' },
    },
    select: { externalAccount: true },
    take: 1,
  })
  return mayRevokeGoogle(connection.externalAccount, others)
}

/**
 * The Apps that sign in to Google's MCP servers with Brigade's Google client for agents
 * (GOOGLE_MCP_CLIENT_ID). Like the Apps on Brigade's other Google client, they share one grant
 * per Google account: revoking one connection's token signs out every other one.
 */
const GOOGLE_MCP_KINDS: ConnectorKind[] = [
  'google_cloud',
  'google_drive_mcp',
  'google_docs_mcp',
  'google_sheets_mcp',
]

/**
 * Whether no other active connection, in any workspace, signs in to this Google account with
 * Brigade's Google client for agents. A server added by its URL on Google's sign-in uses that
 * client too (mcp.ts): any other one on the same address counts, since which server it reaches
 * is not checked here; at worst, a grant stays live while its token is gone from the vault.
 */
async function mayRevokeGoogleMcpAccount(connection: {
  id: string
  externalAccount?: string | null
}) {
  if (!connection.externalAccount) return true
  const others = await prisma.connection.findMany({
    where: {
      id: { not: connection.id },
      kind: { in: [...GOOGLE_MCP_KINDS, 'mcp'] },
      status: { not: 'removed' },
      externalAccount: { equals: connection.externalAccount, mode: 'insensitive' },
    },
    select: { externalAccount: true },
    take: 1,
  })
  return mayRevokeGoogle(connection.externalAccount, others)
}

/** Revoke at the provider, delete the credential, drop grants and triggers, keep the call log. */
export async function disconnect(
  scope: WorkspaceScope,
  db: ScopedDb,
  connection: {
    id: string
    kind: ConnectorKind
    vaultSecretId: string | null
    appId: string
    externalAccount?: string | null
  },
) {
  // One of Brigade's own addresses: it stops receiving; its name stays reserved for good.
  if (connection.kind === 'email')
    await db.mailAddress.updateMany({
      where: { connectionId: connection.id },
      data: { releasedAt: new Date(), connectionId: null },
    })
  // Unsubscribe at the vendor while the credential still works: Stripe endpoints, Gmail watches,
  // Calendar channels.
  await syncConnection(scope, connection.id, { removing: true }).catch((error) =>
    console.error('unsubscribe failed:', error instanceof Error ? error.message : error),
  )
  if (connection.vaultSecretId) {
    // Google and MCP tokens are revoked at the provider. A Stripe key from before Stripe signed in
    // is revoked in Stripe's dashboard. A GitHub installation stays: other workspaces may use it;
    // it is uninstalled on GitHub.
    const auth =
      connection.kind === 'mcp'
        ? customMcp((await db.app.findFirst({ where: { id: connection.appId } })) ?? {})?.auth ===
          'oauth'
          ? 'mcp'
          : 'api_key'
        : connectors[connection.kind]?.auth
    if (auth === 'google' || auth === 'mcp') {
      const credential = await openSecret<GoogleCredential | McpCredential>(
        db,
        scope,
        connection.vaultSecretId,
      ).catch(() => null)
      // Marked removed first, so that another account disconnected at the same moment counts
      // this one as gone (removeAndRevokeGoogle).
      if (credential && auth === 'google')
        await removeAndRevokeGoogle({
          markRemoved: () =>
            db.connection.updateMany({ where: { id: connection.id }, data: { status: 'removed' } }),
          usedElsewhere: async () => !(await mayRevokeGoogleAccount(connection)),
          revoke: () => revokeGoogle(credential as GoogleCredential),
        })
      // Brigade's Google client for agents: one grant per Google account, as above.
      if (
        credential &&
        auth === 'mcp' &&
        env.GOOGLE_MCP_CLIENT_ID &&
        (credential as McpCredential).clientId === env.GOOGLE_MCP_CLIENT_ID
      )
        await removeAndRevokeGoogle({
          markRemoved: () =>
            db.connection.updateMany({ where: { id: connection.id }, data: { status: 'removed' } }),
          usedElsewhere: async () => !(await mayRevokeGoogleMcpAccount(connection)),
          revoke: () => revokeMcp(credential as McpCredential),
        })
      else if (credential && auth === 'mcp') await revokeMcp(credential as McpCredential)
    }
    forgetMcpTools(connection.id)
    await db.connection.updateMany({
      where: { id: connection.id },
      data: { status: 'removed', vaultSecretId: null },
    })
    await deleteSecret(db, connection.vaultSecretId)
  } else {
    await db.connection.updateMany({ where: { id: connection.id }, data: { status: 'removed' } })
  }
  await db.grant.deleteMany({ where: { connectionId: connection.id } })
  await deleteTriggers(db, { connectionId: connection.id })
  await audit({
    ...scope,
    actor: { type: 'member', id: scope.memberId },
    action: 'connection.removed',
    target: { type: 'connection', id: connection.id },
    track: { app: connection.kind },
  })
}

/**
 * The member's row this Stripe sign-in repairs, labelled as the sign-in names it, so that it
 * keeps its access, triggers and webhook endpoint rather than a second row being added: the one
 * its owner is reconnecting, when it is this account and mode or names none (a row from when one
 * sign-in could stand for several accounts); else the one with this label; else the one for this
 * account and mode under another label (renamed, or connected with a key before Brigade signed
 * in to Stripe); else a row that names no account and has a webhook endpoint on this one. Null:
 * a new row.
 */
export async function sameStripeAccount(
  db: ScopedDb,
  scope: WorkspaceScope,
  label: string,
  reconnect?: string,
) {
  const account = stripeAccountOf(label)
  if (!account) return null
  const resource = accountKey(account)
  const rows = await db.connection.findMany({
    where: { kind: 'stripe', createdByMemberId: scope.memberId, status: { not: 'removed' } },
    include: { subscriptions: { select: { resource: true } } },
    orderBy: { createdAt: 'asc' },
  })
  /** Whether a row is this account and mode; null when its label names none. */
  const isThis = (r: { externalAccount: string | null }) => {
    const other = stripeAccountOf(r.externalAccount)
    return other ? accountKey(other) === resource : null
  }
  const same =
    rows.find((r) => r.id === reconnect && isThis(r) !== false) ??
    rows.find((r) => r.externalAccount === label) ??
    rows.find((r) => isThis(r) === true) ??
    rows.find((r) => isThis(r) === null && r.subscriptions.some((s) => s.resource === resource))
  if (!same) return null
  if (same.externalAccount !== label)
    await db.connection.updateMany({ where: { id: same.id }, data: { externalAccount: label } })
  return same.id
}

/** A fetch that sends an access token. */
const bearer =
  (token: string) =>
  (target: string, init: RequestInit = {}) =>
    fetch(target, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
    })

/**
 * Who an MCP account signed in as, to show which one it is: the tool its App names
 * (Neon's and Supabase's organizations), else the server's whoami tool when it has one
 * (an email or an account name), else nothing.
 */
async function mcpAccount(server: McpServer, signedIn: typeof fetch | ReturnType<typeof bearer>) {
  try {
    if (server.account && 'url' in server.account) {
      const response = await signedIn(server.account.url)
      return response.ok ? server.account.name(await response.json()) : null
    }
    if (server.account) {
      const output = await callMcpTool(signedIn, server, server.account.tool, {})
      // Text that held JSON came back parsed already: what is left is plain text (Resend's).
      return server.account.name(output)
    }
    const output = await callMcpTool(signedIn, server, 'whoami', {})
    const who = (typeof output === 'string' ? JSON.parse(output) : output) as {
      email?: string
      name?: string
      id?: string
    }
    return who.email ?? who.name ?? who.id ?? null
  } catch {
    return null
  }
}

/**
 * Why a key may not reconnect an account, or null: it must reach that same account, by id
 * (`same`: the member's account the key reaches, if any). Two RevenueCat projects may share a
 * name, so the name alone cannot say.
 */
export function keyReconnectRefusal(
  app: string,
  reconnect: string,
  same: string | undefined,
  key: string | null,
) {
  if (same === reconnect) return null
  return `That key reaches ${key ? `another ${app} account (${key})` : `another ${app} account`}: paste a key of this account, or add it as another account`
}

/**
 * The member's account of an App reaching this account id, whether signed in with a key or the
 * provider's OAuth: both keep the id with their credential.
 */
async function sameAccountRow(
  db: ScopedDb,
  scope: WorkspaceScope,
  kind: ConnectorKind,
  accountId: string,
) {
  const rows = await db.connection.findMany({
    where: { kind, createdByMemberId: scope.memberId, status: { not: 'removed' } },
  })
  for (const row of rows) {
    if (!row.vaultSecretId) continue
    const kept = await openSecret<{ accountId?: string }>(db, scope, row.vaultSecretId).catch(
      () => null,
    )
    if (kept?.accountId === accountId) return row.id
  }
  return undefined
}

/** The account a pasted key or a sign-in reaches: its name for the row, and its stable id. */
async function keyAccount(server: McpServer, keyed: Parameters<typeof mcpAccount>[1]) {
  if (!server.account || !('tool' in server.account) || !server.account.id)
    return { account: await mcpAccount(server, keyed), accountId: null }
  try {
    const output = await callMcpTool(keyed, server, server.account.tool, {})
    return { account: server.account.name(output), accountId: server.account.id(output) }
  } catch {
    return { account: null, accountId: null }
  }
}

/** An App's MCP server as the dashboard shows it: never its client's secret. */
function mcpView(config: CustomMcp | null) {
  if (!config) return null
  return {
    url: config.url,
    auth: config.auth,
    transport: config.transport,
    header: config.header ?? null,
    clientId: config.client?.id ?? null,
    icons: config.icons,
    description: config.description,
    tools: config.tools,
  }
}

/** The client a member registered at the provider for this server, with its secret. */
async function ownClient(
  db: ScopedDb,
  scope: WorkspaceScope,
  config: CustomMcp,
): Promise<McpOAuthClient | undefined> {
  if (!config.client) return undefined
  const secret = config.client.secretId
    ? await openSecret<{ clientSecret: string }>(db, scope, config.client.secretId)
    : null
  return { clientId: config.client.id, clientSecret: secret?.clientSecret ?? null }
}

/**
 * The App of an MCP server added by its URL, as the member's request needs it: the one
 * named, or the one for that URL (added the first time, its server inspected again here
 * rather than trusted from the dashboard). A client the member gives is kept with it.
 */
async function mcpApp(
  db: ScopedDb,
  scope: WorkspaceScope,
  input: {
    url?: string
    appId?: string
    name?: string
    header?: string
    apiKey?: string
    clientId?: string
    clientSecret?: string
  },
) {
  if (input.appId) {
    const app = await db.app.findFirst({ where: { id: input.appId } })
    if (!app || !customMcp(app))
      throw new HTTPException(404, { message: 'That MCP server is not in this workspace' })
    return withClient(db, scope, app, input)
  }
  let inspection: Awaited<ReturnType<typeof inspectMcp>>
  try {
    inspection = await inspectMcp(input.url!)
  } catch (error) {
    throw new HTTPException(400, {
      message: error instanceof Error ? error.message : 'Not an MCP server',
    })
  }
  // A server that registers no OAuth client often takes a token too (GitHub's, a personal one).
  const byKey =
    inspection.signIn === 'api_key' || (inspection.signIn === 'oauth_client' && !!input.apiKey)
  if (inspection.signIn === 'oauth_client' && !input.clientId && !byKey)
    throw new HTTPException(400, {
      message: `${inspection.name} needs an OAuth client: register one with its provider and enter its client ID, or paste a token`,
    })
  const key = mcpAppKey(inspection.url)
  const existing = await db.app.findFirst({
    where: { key },
    include: { connections: { where: { status: { not: 'removed' } } } },
  })
  if (existing && existing.connections.length > 0 && customMcp(existing))
    return withClient(db, scope, existing, input)
  // Not added yet, or every account of it was removed: set it up as this member asks.
  const others = await db.app.findMany({ where: { key: { startsWith: 'mcp:' } } })
  const name = input.name ?? inspection.name
  const prior = existing ? customMcp(existing) : null
  // Kept from before, so the names of tools turned off still match.
  const prefix =
    prior?.prefix ??
    toolPrefix(
      name,
      others.flatMap((a) => customMcp(a)?.prefix ?? []),
    )
  const config: CustomMcp = {
    url: normalUrl(inspection.url),
    transport: inspection.transport,
    auth: inspection.signIn === 'none' ? 'none' : byKey ? 'api_key' : 'oauth',
    ...(byKey && input.header ? { header: input.header } : {}),
    // The member kept the name Brigade guessed from the host: the server may say its own later.
    ...(inspection.signIn !== 'none' && (!input.name || input.name === inspection.name)
      ? { guessedName: true }
      : {}),
    prefix,
    icons: inspection.icons,
    description: inspection.description,
    tools: inspection.tools
      ? inspection.tools.map((t) => ({ ...t, name: mcpToolName(prefix, t.name) }))
      : (prior?.tools ?? []),
  }
  const app = existing
    ? await db.app
        .updateMany({
          where: { id: existing.id },
          data: { name, mcp: config, createdByMemberId: scope.memberId },
        })
        .then(() => db.app.findFirstOrThrow({ where: { id: existing.id } }))
    : await appFor(db, scope, key, name).then(async (added) => {
        await db.app.updateMany({ where: { id: added.id }, data: { name, mcp: config } })
        return db.app.findFirstOrThrow({ where: { id: added.id } })
      })
  return withClient(db, scope, app, input)
}

/** Keep the OAuth client a member gave with the App (its secret in the vault). */
async function withClient<A extends { id: string; mcp: unknown }>(
  db: ScopedDb,
  scope: WorkspaceScope,
  app: A,
  input: { clientId?: string; clientSecret?: string },
) {
  const config = customMcp(app)!
  if (!input.clientId || config.auth !== 'oauth') return app
  if (config.client?.secretId) await deleteSecret(db, config.client.secretId)
  const secretId = input.clientSecret
    ? await sealSecret(db, scope, { clientSecret: input.clientSecret })
    : undefined
  const mcp: CustomMcp = {
    ...config,
    client: { id: input.clientId, ...(secretId ? { secretId } : {}) },
  }
  await db.app.updateMany({ where: { id: app.id }, data: { mcp } })
  return { ...app, mcp }
}

/**
 * Once an account works: the server's tools for the App's switches, and its own icon
 * when it shows one only to signed-in accounts.
 */
async function refreshApp(
  db: ScopedDb,
  appId: string,
  config: CustomMcp,
  server: McpServer,
  signedIn: (url: string, init?: RequestInit) => Promise<Response>,
) {
  try {
    const [tools, info] = await Promise.all([
      listMcpTools(signedIn, server),
      mcpServerInfo(signedIn, server).catch(() => null),
    ])
    const icons =
      info?.icon && !config.icons.includes(info.icon) ? [info.icon, ...config.icons] : config.icons
    const { guessedName: _guessed, ...rest } = config
    const named = config.guessedName && info?.name ? info.name.slice(0, 80) : null
    if (named) {
      // Its accounts were labelled with the guess too.
      const app = await db.app.findFirst({ where: { id: appId } })
      if (app?.name)
        await db.connection.updateMany({
          where: { appId, label: app.name },
          data: { label: named },
        })
    }
    await db.app.updateMany({
      where: { id: appId },
      data: {
        ...(named ? { name: named } : {}),
        mcp: { ...(named ? rest : config), icons, tools: catalogTools(config.prefix, tools) },
      },
    })
  } catch (error) {
    console.warn('mcp tools not listed:', error instanceof Error ? error.message : error)
  }
}
