// Google OAuth for connections. Tokens go straight into the vault.
import { env } from '../config.js'

/** The Apps that sign in with Brigade's Google client, each with its own consent. */
export type GoogleKind =
  | 'gmail'
  | 'google_calendar'
  | 'google_drive'
  | 'google_docs'
  | 'google_sheets'
  | 'google_search_console'
  | 'google_analytics'
  | 'google_ads'
  | 'google_play'

// Neither Search Console, Analytics, Google Ads nor Google Play says whose account it is, and Calendar's list can be left
// unticked: the address comes from userinfo.
const EMAIL = 'https://www.googleapis.com/auth/userinfo.email'

export const GOOGLE_SCOPES: Record<GoogleKind, string[]> = {
  gmail: [
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.send',
  ],
  google_calendar: [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.freebusy',
    // The account's address, which the person cannot untick on Google's consent screen.
    EMAIL,
  ],
  // Every file the account can open, to search, read and edit them.
  google_drive: ['https://www.googleapis.com/auth/drive'],
  // Documents and spreadsheets by id, and drive.file to create them in My Drive.
  google_docs: [
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/drive.file',
  ],
  google_sheets: [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive.file',
  ],
  // webmasters, not webmasters.readonly: submitting sitemaps and adding properties write.
  google_search_console: ['https://www.googleapis.com/auth/webmasters', EMAIL],
  google_analytics: ['https://www.googleapis.com/auth/analytics.readonly', EMAIL],
  // adwords is Google Ads' only scope: it reads and changes campaigns. Sensitive, not restricted.
  google_ads: ['https://www.googleapis.com/auth/adwords', EMAIL],
  // androidpublisher: releases, listings, reviews and products. playdeveloperreporting: the app
  // list (androidpublisher has none) and Android vitals.
  google_play: [
    'https://www.googleapis.com/auth/androidpublisher',
    'https://www.googleapis.com/auth/playdeveloperreporting',
    EMAIL,
  ],
}

export const isGoogleKind = (kind: string): kind is GoogleKind => kind in GOOGLE_SCOPES

export type GoogleCredential = {
  accessToken: string
  refreshToken: string | null
  expiresAt: number
}

export const googleConfigured = () => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
/** The second Google client, for Google's MCP servers (the Google Cloud App). */
export const googleMcpConfigured = () =>
  Boolean(env.GOOGLE_MCP_CLIENT_ID && env.GOOGLE_MCP_CLIENT_SECRET)
export const googleRedirectUri = () => `${env.API_URL}/api/connections/oauth/google/callback`

/**
 * Never include_granted_scopes: it adds to the request every scope the account granted to any
 * client of Brigade's Cloud project, the MCP one (Google Cloud) included. Google then warns that
 * the app is unverified as soon as one of them is, whatever the App being connected. Each
 * connection keeps its own token, so it needs its own App's scopes only.
 */
export function googleAuthUrl(kind: GoogleKind, state: string) {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: googleRedirectUri(),
    response_type: 'code',
    scope: GOOGLE_SCOPES[kind].join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`
}

async function tokenRequest(
  body: Record<string, string>,
): Promise<GoogleCredential & { scope?: string }> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
      ...body,
    }),
  })
  const data = (await response.json()) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error_description?: string
    error?: string
  }
  if (!response.ok || !data.access_token)
    throw new Error(
      `Google sign-in failed: ${data.error_description ?? data.error ?? response.status}`,
    )
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  }
}

export const exchangeGoogleCode = (code: string) =>
  tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: googleRedirectUri() })

export async function refreshGoogle(credential: GoogleCredential): Promise<GoogleCredential> {
  if (!credential.refreshToken)
    throw new Error('The Google connection has no refresh token; reconnect it')
  const next = await tokenRequest({
    refresh_token: credential.refreshToken,
    grant_type: 'refresh_token',
  })
  return { ...next, refreshToken: next.refreshToken ?? credential.refreshToken }
}

export async function revokeGoogle(credential: GoogleCredential) {
  await fetch(
    `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(credential.refreshToken ?? credential.accessToken)}`,
    { method: 'POST' },
  ).catch(() => undefined)
}

/** The account a credential belongs to, to show which one a connection is. Never the credential. */
export async function googleAccount(kind: GoogleKind, accessToken: string) {
  const headers = { authorization: `Bearer ${accessToken}` }
  if (
    kind === 'google_search_console' ||
    kind === 'google_analytics' ||
    kind === 'google_ads' ||
    kind === 'google_play' ||
    kind === 'google_calendar'
  ) {
    const user = (await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers,
    }).then((r) => r.json())) as { email?: string }
    if (user.email || kind !== 'google_calendar') return user.email ?? null
  }
  if (kind === 'gmail') {
    const profile = (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers,
    }).then((r) => r.json())) as { emailAddress?: string }
    return profile.emailAddress ?? null
  }
  // Drive's account holder, which every Drive scope reads, drive.file included.
  if (kind === 'google_drive' || kind === 'google_docs' || kind === 'google_sheets') {
    const about = (await fetch(
      'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
      {
        headers,
      },
    ).then((r) => r.json())) as { user?: { emailAddress?: string } }
    return about.user?.emailAddress ?? null
  }
  // A Calendar account connected before Brigade asked for its address: the primary calendar's
  // id is the account's address (its title can be renamed, its id cannot). Null when the
  // calendar list was not granted either.
  const primary = (await fetch(
    'https://www.googleapis.com/calendar/v3/users/me/calendarList/primary',
    { headers },
  )
    .then((r) => r.json())
    .catch(() => ({}))) as { id?: string }
  return primary.id ?? null
}

/** The Apps that sign in with Brigade's Google client, and so share one grant per account. */
export const GOOGLE_KINDS = Object.keys(GOOGLE_SCOPES) as GoogleKind[]

/**
 * Disconnect a Google account and revoke its grant unless another connection still uses it.
 * The connection is marked removed before the others are counted, so two last connections
 * removed at once cannot each count the other and both skip the revocation: whichever counts
 * second sees none left. When the count fails, the grant is revoked, as before this check.
 */
export async function removeAndRevokeGoogle(steps: {
  markRemoved: () => Promise<unknown>
  usedElsewhere: () => Promise<boolean>
  revoke: () => Promise<unknown>
}) {
  await steps.markRemoved()
  // The row is removed already, so a retry would not find it: when the count fails, revoke as
  // Brigade did before sharing was checked, rather than leave the grant live with nothing to
  // retry from. revokeGoogle swallows its own errors, so the caller's cleanup always goes on.
  const shared = await steps.usedElsewhere().catch((error: unknown) => {
    console.error(
      'google sharing check failed, revoking:',
      error instanceof Error ? error.message : error,
    )
    return false
  })
  if (!shared) await steps.revoke()
}

/**
 * Whether disconnecting an account may revoke its token at Google. Revoking any token of a grant
 * revokes the whole grant: every Brigade App signed in to that Google account, in every
 * workspace. So it is revoked only when no other active connection (Gmail, Drive, Docs…, here
 * or in another workspace) uses the same account. An account whose address is unknown is revoked,
 * as before: nothing says another connection shares it.
 */
export function mayRevokeGoogle(
  account: string | null,
  others: { externalAccount: string | null }[],
) {
  if (!account) return true
  const same = account.trim().toLowerCase()
  return !others.some((o) => o.externalAccount?.trim().toLowerCase() === same)
}
