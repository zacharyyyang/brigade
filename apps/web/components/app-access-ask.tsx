'use client'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import type { Ask, TicketAnswer } from '@brigade/contracts'
import { AppKeyForm } from '@/components/app-key-form'
import { AtlassianDomainHint } from '@/components/atlassian-domain-hint'
import { MixpanelMcpHint } from '@/components/mixpanel-mcp-hint'
import { RegionMenu } from '@/components/region-menu'
import { useDashboard } from '@/components/dashboard'
import { McpServerCard } from '@/components/mcp-server-card'
import { ProviderTile } from '@/components/provider-logo'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { api, isAdmin, useApi, type Connection, type ConnectionsResponse } from '@/lib/api'
import { askedServer } from '@/lib/asked-server'
import { onSignIn, openSignIn, type SignInResult } from '@/lib/sign-in-window'

type AppAsk = Extract<Ask, { type: 'access' }> & {
  app: NonNullable<Extract<Ask, { type: 'access' }>['app']>
}
type AccessReply = Extract<
  Extract<TicketAnswer, { action: 'answered' }>['replies'][string],
  { type: 'access' }
>

/** App names for a ticket's heading, before the catalog has loaded. An MCP server goes by its ask's. */
export const APP_NAMES: Record<string, string> = {
  gmail: 'Gmail',
  google_calendar: 'Google Calendar',
  google_drive: 'Google Drive',
  google_docs: 'Google Docs',
  google_sheets: 'Google Sheets',
  google_search_console: 'Google Search Console',
  google_analytics: 'Google Analytics',
  google_ads: 'Google Ads',
  google_play: 'Google Play',
  meta_ads: 'Meta Ads',
  stripe: 'Stripe',
  github: 'GitHub',
  cloudflare: 'Cloudflare',
  google_cloud: 'Google Cloud',
  google_drive_mcp: 'Google Drive (MCP)',
  google_docs_mcp: 'Google Docs (MCP)',
  google_sheets_mcp: 'Google Sheets (MCP)',
  neon: 'Neon',
  supabase: 'Supabase',
  atlassian: 'Atlassian',
  notion: 'Notion',
  linear: 'Linear',
  mixpanel: 'Mixpanel',
  resend: 'Resend',
  replicate: 'Replicate',
  openrouter: 'OpenRouter',
  posthog: 'PostHog',
  dataforseo: 'DataForSEO',
  ahrefs: 'Ahrefs',
  revenuecat: 'RevenueCat',
  expo: 'Expo',
  vercel: 'Vercel',
}

/** Where each App signs in. */
const SIGN_IN: Partial<Record<Connection['kind'], 'google' | 'github' | 'meta' | 'mcp' | 'key'>> = {
  gmail: 'google',
  google_calendar: 'google',
  google_drive: 'google',
  google_docs: 'google',
  google_sheets: 'google',
  google_search_console: 'google',
  google_analytics: 'google',
  google_ads: 'google',
  google_play: 'google',
  meta_ads: 'meta',
  github: 'github',
  stripe: 'mcp',
  cloudflare: 'mcp',
  google_cloud: 'mcp',
  google_drive_mcp: 'mcp',
  google_docs_mcp: 'mcp',
  google_sheets_mcp: 'mcp',
  neon: 'mcp',
  supabase: 'mcp',
  atlassian: 'mcp',
  notion: 'mcp',
  linear: 'mcp',
  mixpanel: 'mcp',
  resend: 'mcp',
  replicate: 'mcp',
  openrouter: 'mcp',
  posthog: 'mcp',
  dataforseo: 'mcp',
  ahrefs: 'mcp',
  expo: 'mcp',
  vercel: 'mcp',
  revenuecat: 'mcp',
}

/** How long Give waits for its accounts' check before it may be clicked anyway. */
const CHECK_WAIT_MS = 4000

/**
 * The account a ticket offers first: the one the teammate named, else one at a domain its ask
 * mentions (support@acme.com picks the acme.com account), else the first.
 */
function preferredAccount(givable: Connection[], ask: AppAsk) {
  const shown = (c: Connection) => (c.externalAccount ?? c.label ?? '').toLowerCase()
  const named = ask.app.account?.trim().toLowerCase()
  const text = `${ask.what} ${ask.reason ?? ''}`.toLowerCase()
  return (
    (named && givable.find((c) => shown(c) === named)) ||
    givable.find((c) => {
      const domain = shown(c).split('@')[1]
      return !!domain && text.includes(`@${domain}`)
    }) ||
    givable[0]
  )
}

/**
 * A teammate asks for an App: Give it the access (the API grants it as the
 * ticket is answered), or Decline. With no account yet, Connect signs in in a
 * window of its own and gives the access as soon as the account is there. A
 * GitHub ask for a repository no account reaches: install the GitHub app on its
 * owner, or add it to an installation, and the access goes once it is reachable.
 */
export function AppAccessAsk({
  ask,
  askerName: asker,
  onReply,
}: {
  ask: AppAsk
  askerName: string
  onReply: (reply: AccessReply) => void
}) {
  const { me, teammates } = useDashboard()
  // The teammate it is for: the one the ask names (a playbook's developer), by the id Brigade
  // put there when it stored the ticket, as granting reads it; else the one asking.
  const askerName = ask.app.teammate
    ? (teammates.find((t) => t.id === ask.app.teammate)?.name ?? ask.app.teammate)
    : asker
  const data = useApi<ConnectionsResponse>('/connections', ['connections.updated'])
  const kind = ask.app.kind as Connection['kind']
  // A GitHub repository: only the accounts whose installation reaches it, listed afresh.
  const repository = kind === 'github' ? ask.app.repository : undefined
  const reach = useApi<{ connections: string[] }>(
    repository ? `/repositories/${repository}/reach?fresh=1` : null,
  )
  // An MCP server, by its id, its URL or its name, as the API finds it (lib/asked-server.ts).
  const { serverId, serverUrl, server } = askedServer(ask, data.data?.apps)
  const name =
    server?.name ?? (serverId || serverUrl ? ask.what : data.data?.catalog[kind]?.name) ?? ask.what
  const connected = (data.data?.connections ?? []).filter(
    (c) =>
      c.kind === kind &&
      c.status === 'active' &&
      (!(serverId || serverUrl || server) || c.appId === server?.id),
  )
  const mayGive = (c: Connection) =>
    c.createdByMemberId === me.memberId || (isAdmin(me) && c.reach === 'workspace')
  const accounts = repository
    ? connected.filter((c) => reach.data?.connections.includes(c.id))
    : connected
  // Those this person may give. Another member's own account is left out: it is used only in
  // their threads. The API checks again that the account is usable in this thread.
  const givable = accounts.filter(mayGive)
  // The person's own accounts whose sign-in expired: reconnecting one here gives it. Not for a
  // GitHub repository (its installation reaches it); for an MCP server added by its URL, only
  // its own accounts, as for the active ones (one not added yet has none: its card signs in).
  const expired = repository
    ? []
    : (data.data?.connections ?? []).filter(
        (c) =>
          c.kind === kind &&
          c.status === 'needs_reauth' &&
          c.createdByMemberId === me.memberId &&
          (!(serverId || serverUrl || server) || c.appId === server?.id) &&
          // Already connected again beside it, before reconnecting renewed the same row.
          !givable.some((g) => g.externalAccount && g.externalAccount === c.externalAccount),
      )
  // A built-in MCP App's account may have stopped signing in unseen (OpenRouter's key lasts 7
  // days): each one this ticket could give is checked once, as it shows. One its server refuses
  // turns into Reconnect (the API marks it, and the list reloads), rather than an account given
  // with no tools. Give waits for the check, CHECK_WAIT_MS at most.
  const toCheck = givable
    .filter((c) => SIGN_IN[c.kind] === 'mcp')
    .map((c) => c.id)
    .join(',')
  const checked = useRef(new Set<string>())
  const [checking, setChecking] = useState(0)
  useEffect(() => {
    const ids = toCheck.split(',').filter((id) => id && !checked.current.has(id))
    if (!ids.length) return
    for (const id of ids) checked.current.add(id)
    setChecking((n) => n + 1)
    const checks = Promise.allSettled(
      ids.map((id) => api(`/connections/${id}/check`, { body: {} })),
    )
    void Promise.race([checks, new Promise((done) => setTimeout(done, CHECK_WAIT_MS))]).then(() => {
      setChecking((n) => n - 1)
      void data.reload()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- checks each account once, as it shows up
  }, [toCheck])
  const options = [...givable, ...expired]
  const preferred = preferredAccount(options, ask)
  // The installation on the repository's owner, if any, to add the repository to on GitHub. An
  // installation reaches only its own account's repositories: otherwise, install on the owner.
  const owner = repository?.split('/')[0]
  const addTo = connected.filter(
    (c) =>
      owner &&
      mayGive(c) &&
      c.externalUrl &&
      c.externalAccount?.split(' ')[0]?.toLowerCase() === owner,
  )
  const [picked, setPicked] = useState<string>()
  const chosen = options.find((c) => c.id === (picked ?? preferred?.id))
  const [waiting, setWaiting] = useState(false)
  // Signing in to an account again (its sign-in expired, or it lacks the permission asked for).
  const [reconnecting, setReconnecting] = useState(false)
  // The account the sign-in tab came back with: the same one, or another the person signed in to
  // instead (another mailbox). Only this sign-in's result says so (the account changes with its
  // settings too): from the tab, or from the API by its attempt, as Brigade.app hears from the
  // tab only through a brigade:// link the browser may not open.
  const [signedIn, setSignedIn] = useState<string>()
  const [attempt, setAttempt] = useState<string>()
  const reconnected = reconnecting ? givable.find((c) => c.id === signedIn) : undefined
  // A permission the account lacks: its owner signs in to it again and allows it there. An
  // active account too, which the access alone would not fix.
  const permission = ask.app.permission?.trim() || undefined
  // A server added by its URL signs in again on its own OAuth; one signed in to with a key cannot.
  const customOAuth = kind === 'mcp' && server?.mcp?.auth === 'oauth'
  const signInAgain =
    !!chosen &&
    (customOAuth
      ? (chosen.status === 'needs_reauth' || !!permission) &&
        chosen.createdByMemberId === me.memberId
      : !!SIGN_IN[kind] &&
        (chosen.status === 'needs_reauth' ||
          (!!permission && !repository && chosen.createdByMemberId === me.memberId)))
  const chosenOwner =
    chosen && chosen.createdByMemberId !== me.memberId
      ? (data.data?.members[chosen.createdByMemberId] ?? 'the member who connected it')
      : undefined
  const [error, setError] = useState<string>()
  // The key form of an App that signs in with one, and the account it reconnects if any.
  const [keying, setKeying] = useState<{ reconnect?: string }>()
  const access = ask.app.scope === 'read' ? 'read' : 'read and write'
  const give = (connectionId: string | undefined) =>
    onReply({ type: 'access', granted: true, ...(connectionId ? { connectionId } : {}) })

  // This sign-in's result from the API. A late answer for an earlier sign-in (the person
  // started again meanwhile) is ignored: only the current attempt's counts.
  const current = useRef<string | undefined>(undefined)
  const checkAttempt = (id: string) =>
    void api<SignInResult>(`/connections/sign-in/${id}`)
      .then(({ connected, error }) => {
        if (current.current !== id) return
        if (error) {
          setWaiting(false)
          setError('The sign-in did not go through. Try again.')
        } else if (connected) {
          setSignedIn(connected)
          void data.reload()
        }
      })
      .catch(() => {})
  // Signing in in its own window, or changing the repositories on GitHub: once the account shows
  // up (reaching the repository), the access goes with the answer. A sign-in the API tracks
  // (attempt) is answered only with its own result: the tab's word, which any sign-in in another
  // window may send too, only has it read now rather than at the next poll.
  useEffect(() => {
    if (!waiting) return
    return onSignIn(({ connected, error }) => {
      if (attempt) checkAttempt(attempt)
      else if (error) {
        setWaiting(false)
        setError('The sign-in did not go through. Try again.')
      } else if (connected) {
        setSignedIn(connected)
        void data.reload()
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listens while waiting, reloads the latest data
  }, [waiting, attempt])
  // The account this sign-in connected, once the list has it.
  const signedInTo = givable.find((c) => c.id === signedIn)
  useEffect(() => {
    if (!waiting) return
    if (attempt ? signedInTo : reconnecting ? reconnected : givable.length > 0) {
      setWaiting(false)
      give(signedInTo?.id ?? (givable.length === 1 || repository ? givable[0]!.id : undefined))
      return
    }
    const timer = setInterval(
      () => {
        void data.reload()
        if (repository) void reach.reload()
        if (attempt) checkAttempt(attempt)
      },
      repository ? 3000 : 2000,
    )
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- polls until an account shows up, not on each reload
  }, [waiting, givable.length, reconnected?.id, signedInTo?.id, attempt])

  /** Sign in at the provider: a new account, or the one given again (the API renews it). */
  async function connect(region?: string, again?: Connection) {
    setError(undefined)
    // An earlier sign-in's answers, still on their way, no longer count.
    current.current = undefined
    const route = again && customOAuth ? 'mcp/server' : SIGN_IN[kind]
    // A key: its form, in the ticket, for a new account or the one given again.
    if (route === 'key') return setKeying({ reconnect: again?.id })
    if (!route) return
    let started: string | undefined
    try {
      const inWindow = await openSignIn(async (returnTo) => {
        if (route === 'mcp/server') {
          // The App's own OAuth client: the same account comes back renewed.
          const { url, attempt } = await api<{ url: string; attempt?: string }>(
            '/connections/mcp/server',
            { body: { appId: again!.appId, ...(returnTo ? { returnTo } : {}) } },
          )
          started = attempt
          return url
        }
        const { url, attempt } = await api<{ url: string; attempt?: string }>(
          `/connections/${route}`,
          {
            body: {
              ...(route === 'github' || route === 'meta' ? {} : { kind }),
              ...(region ? { region } : {}),
              ...(returnTo ? { returnTo } : {}),
              ...(route === 'mcp' && again ? { reconnect: again.id } : {}),
            },
          },
        )
        started = attempt
        return url
      })
      if (!inWindow) return
      current.current = started
      setAttempt(started)
      setReconnecting(!!again)
      setSignedIn(undefined)
      setWaiting(true)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const decline = (
    <Button size="sm" variant="ghost" onClick={() => onReply({ type: 'access', granted: false })}>
      Decline
    </Button>
  )
  if (!data.data || (repository && !reach.data && !reach.error)) return null

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {!(serverUrl && accounts.length === 0) && (
          <ProviderTile kind={kind} icons={server?.mcp?.icons} small />
        )}
        {options.length > 0 ? (
          <>
            {options.length > 1 && (
              <Select value={chosen?.id} onValueChange={setPicked}>
                <SelectTrigger size="sm" aria-label={`Which ${name} account`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.externalAccount ?? c.label}
                      {c.status === 'needs_reauth' && ' · sign-in expired'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {signInAgain ? (
              // Its sign-in expired, or it lacks the permission: signing in again renews it, and
              // the access goes with it.
              <RegionMenu
                regions={data.data.catalog[kind]?.regions}
                onPick={(region) => void connect(region, chosen)}
              >
                <Button
                  size="sm"
                  disabled={waiting || !data.data.available[kind]}
                  onClick={
                    data.data.catalog[kind]?.regions
                      ? undefined
                      : () => void connect(undefined, chosen)
                  }
                >
                  {options.length > 1
                    ? `Reconnect and give ${askerName} ${access} access`
                    : `Reconnect ${chosen.externalAccount ?? chosen.label}`}
                </Button>
              </RegionMenu>
            ) : permission && chosenOwner ? (
              <span className="text-sm text-muted-foreground">
                Only {chosenOwner} can reconnect {chosen?.externalAccount ?? name} to allow it.
              </span>
            ) : (permission || chosen?.status === 'needs_reauth') && kind === 'mcp' ? (
              // Signed in with a key: the access alone would not allow it, nor renew a key refused.
              <Button size="sm" variant="outline" asChild>
                <Link href="/app/connections" target="_blank" rel="noreferrer">
                  Connect {name} again in Connected apps
                </Link>
              </Button>
            ) : (
              <Button size="sm" disabled={checking > 0} onClick={() => give(chosen?.id)}>
                Give {askerName} {access} access
              </Button>
            )}
            {decline}
          </>
        ) : repository && accounts.length === 0 ? (
          // No account reaches the repository: install the app on its owner, or add it on GitHub.
          <>
            <span className="text-sm text-muted-foreground">
              No {name} account here reaches <code>{repository}</code>.
            </span>
            {addTo.length === 0 ? (
              <Button
                size="sm"
                disabled={waiting || !data.data.available[kind]}
                onClick={() => void connect()}
              >
                Install {name} on {owner}
              </Button>
            ) : (
              addTo.map((c) => (
                <Button key={c.id} size="sm" asChild>
                  <a
                    href={c.externalUrl!}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => setWaiting(true)}
                  >
                    Add it on GitHub{addTo.length > 1 ? ` (${c.externalAccount ?? c.label})` : ''}
                  </a>
                </Button>
              ))
            )}
            {decline}
          </>
        ) : accounts.length === 0 && serverUrl ? (
          // Not added yet: the server's card, here in the ticket, then the access with it.
          <div className="flex w-full max-w-md flex-col gap-2">
            <McpServerCard
              url={serverUrl}
              connections={data.data.connections}
              reload={data.reload}
              action={`Connect and give ${askerName} ${access} access`}
              onConnected={({ connectionId }) => give(connectionId)}
            />
            <div>{decline}</div>
          </div>
        ) : accounts.length === 0 && SIGN_IN[kind] ? (
          <>
            <RegionMenu
              regions={data.data.catalog[kind]?.regions}
              onPick={(region) => void connect(region)}
            >
              <Button
                size="sm"
                disabled={waiting || !data.data.available[kind]}
                onClick={data.data.catalog[kind]?.regions ? undefined : () => void connect()}
              >
                Connect {name}
              </Button>
            </RegionMenu>
            {data.data.hidden?.includes(kind) && (
              <span className="text-sm text-muted-foreground">
                {name} is not available to your account yet.
              </span>
            )}
            {decline}
          </>
        ) : accounts.length === 0 ? (
          <>
            <Button size="sm" variant="outline" asChild>
              <Link href="/app/connections" target="_blank" rel="noreferrer">
                Add {name} in Connected apps
              </Link>
            </Button>
            {decline}
          </>
        ) : (
          <>
            <span className="text-sm text-muted-foreground">
              Only{' '}
              {[...new Set(accounts.map((c) => data.data!.members[c.createdByMemberId]))]
                .filter(Boolean)
                .join(', ') || 'the member who connected it'}{' '}
              or an admin can give access to {name}.
            </span>
            {decline}
          </>
        )}
      </div>
      {keying && (
        <div className="w-full max-w-md">
          <AppKeyForm
            kind={kind}
            name={name}
            reconnect={keying.reconnect}
            action={`${keying.reconnect ? 'Reconnect' : 'Connect'} and give ${askerName} ${access} access`}
            onConnected={(id) => {
              setKeying(undefined)
              void data.reload()
              give(id)
            }}
            onCancel={() => setKeying(undefined)}
          />
        </div>
      )}
      {permission && (
        <p className="text-sm text-muted-foreground">
          On {name}&apos;s page, also allow{' '}
          <span className="font-medium text-foreground">{permission}</span>.
        </p>
      )}
      {waiting && repository && (
        <p className="text-sm text-muted-foreground">
          Pick <code>{repository}</code> on GitHub, in the tab that opened. {askerName} gets{' '}
          {access} access as soon as an account reaches it.
        </p>
      )}
      {waiting && !repository && (
        <p className="text-sm text-muted-foreground">
          Finish signing in in the tab that opened. {askerName} gets {access} access as soon as{' '}
          {reconnecting
            ? `${chosen?.externalAccount ?? name} is reconnected`
            : `${name} is connected`}
          .
        </p>
      )}
      {reach.error && <p className="text-sm text-destructive-text">{reach.error.message}</p>}
      {waiting && kind === 'atlassian' && <AtlassianDomainHint />}
      {waiting && kind === 'mixpanel' && <MixpanelMcpHint />}
      {error && <p className="text-sm text-destructive-text">{error}</p>}
    </div>
  )
}
