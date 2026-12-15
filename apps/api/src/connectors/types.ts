import type { PermissionPolicy, ThreadAttachmentRef } from '@brigade/contracts'
import type { z } from 'zod'
import type { Scope } from '../db.js'

/** A file a call sends: its bytes stream from the bucket each time it is opened. */
export type SentFile = {
  name: string
  contentType: string
  size: number
  open: () => Promise<ReadableStream<Uint8Array>>
}

/** One thing a connector can do. Each declares whether it reads or writes and what it touches. */
export type Operation<I extends z.ZodType = z.ZodType> = {
  description: string
  write: boolean
  input: I
  /** The exact object a call touches, for approvals and the call log. */
  target: (input: z.infer<I>) => string
  run: (ctx: ConnectorContext, input: z.infer<I>) => Promise<unknown>
  /**
   * The input field listing files to send with the call (an email's attachments):
   * the teammate gives paths on its computer, the runner uploads them, and the
   * operation opens them with ctx.openFile by the ids it gets instead.
   */
  files?: string
  /**
   * Why the call cannot go, checked before anyone is asked to approve it (and again with what a
   * person changed): null when it can.
   */
  check?: (ctx: ConnectorContext, input: z.infer<I>) => Promise<string | null>
  /**
   * A write that asks a person even when the teammate's connector writes go without asking (an
   * email to someone outside the workspace), unless its own policy says otherwise.
   */
  asks?: (ctx: ConnectorContext, input: z.infer<I>, policy: PermissionPolicy) => Promise<boolean>
  /** A person approving the call may change its input (an email's draft) first. */
  editable?: boolean
  /**
   * What a person's changes (EditedEmail: to, cc, subject, text, sendAt) are in this operation's
   * input, when its fields are named otherwise (Gmail's body). Absent: taken as they are.
   */
  edited?: (changes: Record<string, unknown>) => Record<string, unknown>
}

/** The thread a call comes from, for connectors that act on Brigade's own data (the Email App). */
export type CallThread = {
  id: string
  projectId: string | null
  teammateId: string
  startedByMemberId: string
  origin: string
  status: string
}

/**
 * What an operation gets: an authorised fetch, and the call's id for vendor
 * idempotency keys. The credential stays inside the API.
 */
export type ConnectorContext = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  callId: string
  /**
   * A file for the calling thread, e.g. an email's attachment the teammate asked
   * for: kept once per `key` and put in the teammate's working folder. Returns where.
   */
  keepFile: (file: {
    /** The vendor's stable name for it within the connection, e.g. gmail:<messageId>:<partId>. */
    key: string
    name: string
    contentType: string
    bytes: () => Promise<Uint8Array>
    /** Its bytes as they arrive: taken in by the stream, preferred to `bytes`. */
    open?: () => Promise<OpenedFile>
  }) => Promise<ThreadAttachmentRef>
  /**
   * A file the teammate sends with this call, by the id the runner gave its upload: what it is,
   * and its bytes as they arrive from the bucket when opened (again for another try), never
   * held whole.
   */
  openFile: (id: string) => Promise<SentFile>
  /**
   * Such a file as a link the App fetches it from, signed for a while (file-links.ts): its bytes
   * stay in the bucket. Only for a call from a thread.
   */
  fileLink?: (id: string) => Promise<string>
  /**
   * A merge a playbook lets through on its own because its checks passed: the head commit they
   * passed on. The merge goes through only on that commit, never on one pushed since.
   */
  checkedSha?: string
  /**
   * Brigade's own connectors (auth brigade), and mailboxes Brigade keeps the mail of (Gmail): the
   * call's workspace, account, thread and teammate.
   */
  scope?: Scope
  connectionId?: string
  thread?: CallThread
  teammateId?: string
  /** The member who approved the call, when one did. */
  approvedByMemberId?: string
  /**
   * What the account's owner picked after signing in (Connection.settings): Google Ads' customers,
   * Meta Ads' ad accounts.
   */
  settings?: unknown
  /**
   * Run `work` alone on `key` at the provider (connector-leases.ts): another call on the same key
   * is refused while it runs. The signal aborts once the hold may be lost: work stops calling the
   * provider then. Absent where nothing can overlap (tests).
   */
  exclusive?: <T>(key: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T>
}

export type ConnectorKind =
  | 'gmail'
  | 'google_calendar'
  | 'google_drive'
  | 'google_docs'
  | 'google_sheets'
  | 'google_search_console'
  | 'google_analytics'
  | 'google_ads'
  | 'google_play'
  | 'meta_ads'
  | 'stripe'
  | 'github'
  | 'webhook'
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
  | 'revenuecat'
  | 'expo'
  | 'vercel'
  | 'email'
  | 'mcp'

/** A vendor API key, entered once in the dashboard and kept in the vault. */
export type ApiKeyCredential = {
  apiKey: string
  /** The account the key reaches, by the provider's stable id (RevenueCat's project), when known. */
  accountId?: string
}

/** A trigger option, shown as a text field. */
export type TriggerOption = {
  name: string
  label: string
  placeholder?: string
  help?: string
  required?: boolean
}

/** A file a connection offers: an email's attachment, a chat message's file. */
export type ExternalFile = {
  /** The vendor's stable name for it within the connection, e.g. gmail:<messageId>:<partId>. */
  key: string
  name: string
  contentType: string
  size: number
  /** Shown inside the message (an email's inline image) rather than attached to it. */
  inline?: boolean
  download: (ctx: Pick<ConnectorContext, 'fetch'>) => Promise<Uint8Array>
  /**
   * Its bytes as they arrive, and how many: taken in by the stream, never held whole (an
   * email's attachment). Preferred to `download` when given.
   */
  open?: (ctx: Pick<ConnectorContext, 'fetch'>) => Promise<OpenedFile>
}

/** A file's bytes as they arrive, and their number. */
export type OpenedFile = { body: ReadableStream<Uint8Array>; size: number }

/** A vendor event, as the ingress or the change reader hands it to the triggers. */
export type VendorEvent = {
  /** The vendor's id for this event, so a retried delivery starts nothing twice. */
  id: string
  /** The vendor's event type, e.g. payment_intent.succeeded or issues.opened. */
  type: string
  // biome-ignore lint: vendor payloads are untyped JSON
  payload: any
}

/** One kind of event that can start a thread, from a connector's catalog. */
export type TriggerDefinition = {
  label: string
  description: string
  options?: TriggerOption[]
  /** The vendor event types it listens to. */
  events: string[]
  /** Whether an event of a listed type concerns this trigger, given its options. */
  matches?: (
    event: VendorEvent,
    options: Record<string, string>,
    ctx: TriggerContext,
  ) => boolean | Promise<boolean>
  /** What the teammate reads first: a title and a few lines, before the raw payload. */
  describe: (event: VendorEvent) => { title: string; summary: string }
  /** The conversation an event belongs to (e.g. a Gmail thread): its later events continue the same thread. */
  conversation?: (event: VendorEvent) => string | undefined
  /** Files that come with the event (an email's attachments): given to its thread. */
  attachments?: (event: VendorEvent) => ExternalFile[]
  /**
   * The latest past events it would have started threads for, newest first, each with when
   * it happened: what a playbook's dry run replays.
   */
  replay?: (
    options: Record<string, string>,
    ctx: TriggerContext,
    last: number,
  ) => Promise<(VendorEvent & { at: string | null })[]>
  /**
   * A mailbox's rules: an event goes to the first trigger that matches it, in their order
   * (Trigger.position), never to several. Otherwise each matching trigger starts its thread.
   */
  exclusive?: boolean
}

/** What a trigger's checks get: the account's fetch, and which account it is. */
export type TriggerContext = Pick<ConnectorContext, 'fetch'> & { connectionId?: string }

export type ConnectorDefinition = {
  kind: ConnectorKind
  label: string
  /** The events that can start threads, by id. */
  triggers?: Record<string, TriggerDefinition>
  /**
   * google: OAuth tokens refreshed by the API. api_key: a key entered in the dashboard.
   * github_app: an installation of Brigade's GitHub App; tokens are minted per call.
   * mcp: an MCP server's own OAuth (discovery, client registration, PKCE), refreshed by the API.
   * brigade: Brigade's own service (the Email App): no credential, the API's own keys.
   * meta: a Meta user token from Brigade's Meta app (meta-oauth.ts), long-lived, not refreshed.
   */
  auth: 'google' | 'api_key' | 'github_app' | 'mcp' | 'brigade' | 'meta'
  /** Written in Brigade. An MCP connector has none: its tools come from the server. */
  operations: Record<string, Operation>
  /** A remote MCP server (Streamable HTTP) the API calls with the account's token. */
  mcp?: McpServer
}

export type McpServer = {
  url: string
  /**
   * One server per data region (Mixpanel's US, EU and India), by id, the first the default:
   * the member picks one as an account signs in, and the account keeps its server's URL.
   */
  regions?: Record<string, { label: string; url: string }>
  /**
   * The tools Brigade knows, by the server's names, for the App's tool switches before an
   * account connects and to say which change something. A tool not listed is a write unless
   * the server marks it readOnlyHint.
   */
  tools: Record<string, { description: string; write: boolean }>
  /**
   * How an account signs in. oauth (the default): the server's own OAuth. api_key: a key the
   * member pastes, sent in `header`. none: the server asks for nothing.
   */
  auth?: McpAuth
  /** sse: the older HTTP+SSE transport. Default: Streamable HTTP. */
  transport?: 'streamable' | 'sse'
  /** oauth: a client the member registered at the provider, for servers that register none. */
  client?: { id: string; secretId?: string }
  /** api_key: the header the key goes in. Default: Authorization, as a Bearer token. */
  header?: string
  /**
   * Which account signed in, for a server with no whoami tool: a tool to call (no input), or
   * a URL to GET with the same token, and the name to show from its output, such as the
   * account's organization.
   */
  account?: ({ tool: string } | { url: string }) & {
    name: (output: unknown) => string | null
    /**
     * The account's stable id from the same output, for a key the member pastes: two accounts
     * may share a name, and a key may reconnect only its own account.
     */
    id?: (output: unknown) => string | null
  }
  /**
   * Accounts may also sign in with a key the member pastes, beside the server's OAuth
   * (RevenueCat, whose OAuth came after its keys): a credential holding apiKey is sent as a
   * Bearer token.
   */
  keys?: boolean
  /** oauth: the scopes to ask for, when not all those the server lists. */
  scopes?: string[]
  /**
   * A call's object for approvals and the log, for servers whose tools take a whole API
   * request (Stripe's stripe_api_write): null to show its inputs as they are.
   */
  target?: (tool: string, input: Record<string, unknown>) => string | null
  /**
   * Arguments every call of an account carries, from its row (Stripe's account and mode): left
   * out of the tools teammates see, added to each call, and a call naming other values refused.
   * Null: the row does not say them, and the account signs in again.
   */
  fixed?: (connection: { externalAccount: string | null }) => Record<string, unknown> | null
  /** Tools teammates never get, such as changing which accounts the sign-in reaches. */
  hidden?: string[]
}

/**
 * The account's organizations as a name, from a list_organizations tool's output (an array, or
 * an object holding one: Supabase's `organizations`, Neon's `data` since November 2026): the only
 * one, or the first with how many more.
 */
export function organizationsName(output: unknown) {
  const held = output as { organizations?: unknown; data?: unknown } | null
  const list = Array.isArray(output) ? output : (held?.organizations ?? held?.data)
  if (!Array.isArray(list)) return null
  const names = list
    .map((o) => (o as { name?: unknown } | null)?.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
  if (!names.length) return null
  return names.length === 1 ? names[0]! : `${names[0]} +${names.length - 1}`
}

export type McpAuth = 'oauth' | 'api_key' | 'none'

export const op = <I extends z.ZodType>(o: Operation<I>) => o as unknown as Operation

export class ConnectorError extends Error {
  /** The vendor's HTTP status, when it answered one (json). */
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

/**
 * Vendors may echo part of a credential in errors (Stripe shows a masked key).
 * Nothing that looks like a key or token leaves the API, even masked.
 */
export function redact(text: string) {
  return (
    text
      .replace(/\b(sk|rk|pk|whsec)_(test_|live_)?[A-Za-z0-9*]+/g, '[redacted key]')
      // Neon API keys, Supabase access tokens and OAuth client secrets.
      .replace(/\b(napi|sbp|sba)_[A-Za-z0-9]+/g, '[redacted key]')
      .replace(/\bya29\.[\w-]+/g, '[redacted token]')
      // Meta user and page tokens.
      .replace(/\bEA[A-Za-z0-9]{30,}/g, '[redacted token]')
      .replace(/\b(gh[pousr]_[A-Za-z0-9]+|github_pat_\w+)/g, '[redacted token]')
      .replace(/\bBearer\s+[\w.*-]+/gi, 'Bearer [redacted]')
  )
}

/** Fetch JSON from a vendor API and turn its errors into readable ones. */
export async function json<T>(response: Response): Promise<T> {
  const body = await response.text()
  if (!response.ok) {
    let message = body.slice(0, 500)
    try {
      const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string }
      message = parsed.error?.message ?? parsed.message ?? message
    } catch {
      // not JSON
    }
    throw new ConnectorError(redact(`${response.status}: ${message}`), response.status)
  }
  return (body ? JSON.parse(body) : {}) as T
}
