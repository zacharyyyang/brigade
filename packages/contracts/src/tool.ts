// Apps (docs/apps.md), called tools in the code: small web apps that live in the
// library. An app is a folder named `<name>.webapp` holding `app.json` and `index.html`;
// teammates make
// them in threads, people open them in a sandboxed frame served from the same
// separate origin as designs. Unlike a design, an app works: through a bridge to
// the dashboard around it, it lists library folders it declares, keeps state
// (the viewer's own, and shared), calls App accounts (connected apps) people attached
// to it, and sends messages to its thread. The dashboard asks the person before anything
// that changes something outside the app.
import { z } from 'zod'
import { LibraryPath } from './library.js'

/** An app's folder ends with this. */
export const TOOL_SUFFIX = '.webapp'
/** Every app has one, at the top of its folder. */
export const TOOL_MANIFEST = 'app.json'
/** The page an app opens on. */
export const TOOL_ENTRY = 'index.html'
/** Written by `save_app` when the computer can render the app: the gallery's picture. */
export const TOOL_THUMBNAIL = 'thumbnail.png'
/** Files a teammate saves in one app. */
export const TOOL_FILES_MAX = 200

/** The app folder a library path is in or is ("a/b.webapp" for "a/b.webapp/app.js"), if any. */
export function toolFolderOf(path: string): string | undefined {
  const parts = path.split('/')
  const at = parts.findIndex((p) => p.endsWith(TOOL_SUFFIX) && p.length > TOOL_SUFFIX.length)
  return at < 0 ? undefined : parts.slice(0, at + 1).join('/')
}

/** An app's own name: its folder's, without the suffix. */
export const toolName = (folder: string) => {
  const name = folder.split('/').pop()!
  return name.endsWith(TOOL_SUFFIX) ? name.slice(0, -TOOL_SUFFIX.length) : name
}

/**
 * Apps were `<name>.tool` folders before they were renamed: a runner from before that may still
 * save one with `save_tool`, which would make a folder nothing opens as an app. The API refuses
 * a teammate's save of such an app's page or manifest (`index.html`, `tool.json` at the top of a
 * `.tool` folder that is not inside an app), so the teammate hears it rather than a false success.
 * Other files of a `.tool` folder, and anything inside a `.webapp` app, save as usual.
 */
export function retiredAppFolderRefusal(path: string) {
  const parts = path.split('/')
  const at = parts.findIndex(
    (part) =>
      (part.endsWith('.tool') && part.length > '.tool'.length) ||
      (part.endsWith(TOOL_SUFFIX) && part.length > TOOL_SUFFIX.length),
  )
  const retired =
    at >= 0 &&
    parts[at]!.endsWith('.tool') &&
    at === parts.length - 2 &&
    (parts[at + 1] === 'tool.json' || parts[at + 1] === TOOL_ENTRY)
  return retired
    ? 'Apps are now `<name>.webapp` folders with an `app.json`, saved with `save_app`: a `.tool` ' +
        "folder no longer opens as an app. Once Brigade on this teammate's computer is updated, " +
        'save it again there.'
    : null
}

/** The library path of an app's manifest. */
export const toolManifestPath = (folder: string) => `${folder}/${TOOL_MANIFEST}`

/** An App's operation, by the name its catalog gives it (`list_issues`, `search_console_query`). */
export const ToolOperationName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^\S+$/, 'An operation name, without spaces')

/**
 * The operations a tool's declarations let it use on an account, given the needs that account
 * answers (those of its kind): undefined for any, when one of them lists none; else those listed by
 * one of them. The API calls by this (apps/api/src/tools.ts) and the Accounts panel shows it.
 */
export function declaredOperations(
  needs: readonly Pick<ToolAppNeed, 'operations'>[],
): string[] | undefined {
  if (needs.some((need) => need.operations === undefined)) return undefined
  return [...new Set(needs.flatMap((need) => need.operations ?? []))]
}

/** Whether a tool's declarations let it use an operation of an account (declaredOperations). */
export function declaresOperation(
  needs: readonly Pick<ToolAppNeed, 'operations'>[],
  operation: string,
) {
  if (needs.length === 0) return false
  const declared = declaredOperations(needs)
  return declared === undefined || declared.includes(operation)
}

/**
 * Whether a tool's declarations name an operation of an account: what a public link may offer.
 * Unlike declaresOperation, an App asked for without its `operations` names none.
 */
export function namesOperation(
  needs: readonly Pick<ToolAppNeed, 'operations'>[],
  operation: string,
) {
  return needs.some((need) => need.operations?.includes(operation) ?? false)
}

/** An App a tool asks for: its kind (`github`, `posthog`…) and whether it changes things there. */
export const ToolAppNeed = z.object({
  kind: z.string().trim().min(1).max(100),
  access: z.enum(['read', 'read_write']).default('read'),
  /** Why, in a line, shown to the person attaching an account. */
  why: z.string().max(300).optional(),
  /**
   * The operations it calls, by name (`list_issues`): shown to the person attaching an account,
   * and the only ones its page may list or call. Left out, every operation of its access. A bad
   * name is left out; a list left empty that way allows none rather than all.
   */
  operations: z
    .array(ToolOperationName.nullable().catch(null))
    .max(100)
    .transform((list) => [...new Set(list.filter((o): o is string => o !== null))])
    .optional()
    .catch([]),
  /**
   * Its queries, by name (docs/apps.md, Queries): each an operation and its input, written here,
   * whose strings hold typed parameters (`{{from:date}}`, QUERY_PARAM_TYPES). Its page runs one by
   * name with values for them (`brigade.apps.query("visits", { from: "2026-11-01" })`) and Brigade
   * fills it in: the page never writes a query. Through a public link, only these run.
   * Unreadable, none (null).
   */
  queries: z
    .record(
      z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
      z.object({ operation: ToolOperationName, input: z.unknown() }),
    )
    .nullable()
    .optional()
    .catch(null),
})
export type ToolAppNeed = z.infer<typeof ToolAppNeed>

/**
 * The types of a query's parameters (`{{name:type}}`), each what a value of it may be: short
 * values that cannot end a quoted string or add to a query. Never free text.
 */
export const QUERY_PARAM_TYPES = {
  date: '\\d{4}-\\d{2}-\\d{2}',
  datetime: '\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,6})?)?Z?',
  int: '-?\\d{1,15}',
  number: '-?\\d{1,15}(?:\\.\\d{1,15})?',
  // Dashes only between other characters: a word never makes `--` with the text around it.
  word: '(?=[A-Za-z0-9_.-]{1,100}$)[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*',
} as const
type QueryParamType = keyof typeof QUERY_PARAM_TYPES

const QUERY_PARAM = /\{\{([A-Za-z][A-Za-z0-9_]{0,63}):([a-z]+)\}\}/g
/** Longest string a filled query may hold. */
const QUERY_STRING_MAX = 50_000

/**
 * Whether a place in a query's text is inside a single-quoted literal of it: `\\` escapes, and
 * quotes in a comment (`-- …`, `/* … *\/`) or a quoted name (`"…"`, `` `…` ``) count for nothing.
 */
function quotedAt(text: string, at: number) {
  let i = 0
  while (i < at) {
    const c = text[i]!
    const two = text.slice(i, i + 2)
    let end: number
    if (two === '--') end = text.indexOf('\n', i)
    else if (two === '/*') end = text.indexOf('*/', i + 2) + 1
    else if (c === '"' || c === '`' || c === "'") {
      end = i + 1
      while (end < text.length && text[end] !== c) end += text[end] === '\\' ? 2 : 1
    } else {
      i++
      continue
    }
    // Inside a single-quoted literal that reaches the place: quoted. Inside anything else: not.
    if (end === -1 || end === 0 || end >= at) return c === "'" && two !== '--' && two !== '/*'
    i = end + 1
  }
  return false
}

/**
 * A query's input with its parameters filled in (docs/apps.md, Queries), or why not: every
 * parameter it uses given, of its type, and none other. A parameter alone in a string is a JSON
 * value of its own (an `int` or a `number` a JSON number); elsewhere its value goes in as text, where it can only
 * be a value: a number there is never negative (`x -{{n:int}}` would make `--`, a comment), and a
 * `word` goes only inside a quoted literal of the template, else it could name a column or end the
 * query with `--`. A template that puts one elsewhere runs nothing.
 */
export function fillQuery(
  template: unknown,
  params: unknown,
): { ok: true; input: unknown } | { ok: false; error: string } {
  if (params === undefined || params === null) params = {}
  if (typeof params !== 'object' || Array.isArray(params))
    return { ok: false, error: "A query's parameters are an object of values" }
  const given = params as Record<string, unknown>
  const used = new Set<string>()
  const value = (name: string, type: string, inText: boolean): string | number => {
    if (!Object.hasOwn(QUERY_PARAM_TYPES, type))
      throw new Error(`The query's parameter ${name} has no type Brigade knows: ${type}`)
    used.add(name)
    const v = Object.hasOwn(given, name) ? given[name] : undefined
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`${name} is not a ${type}`)
    const text = typeof v === 'number' ? String(v) : v
    if (
      typeof text !== 'string' ||
      !new RegExp(`^(?:${QUERY_PARAM_TYPES[type as QueryParamType]})$`).test(text) ||
      (inText && text.startsWith('-'))
    )
      throw new Error(`${name} must be a ${type}${inText ? ', not negative' : ''}`)
    return text
  }
  const fill = (t: unknown, depth: number): unknown => {
    if (depth > 20) throw new Error('The query is too deep')
    if (typeof t === 'string') {
      // A whole value: a JSON value of its own, never text of a query.
      const whole = /^\{\{([A-Za-z][A-Za-z0-9_]{0,63}):([a-z]+)\}\}$/.exec(t)
      if (whole) {
        const v = value(whole[1]!, whole[2]!, false)
        return whole[2] === 'int' || whole[2] === 'number' ? Number(v) : v
      }
      const out = t.replace(QUERY_PARAM, (_, name: string, type: string, at: number) => {
        if (type === 'word' && !quotedAt(t, at))
          throw new Error(`The query puts ${name}, a word, outside quotes: it runs nothing`)
        return String(value(name, type, true))
      })
      if (out.length > QUERY_STRING_MAX) throw new Error('The query is too long')
      return out
    }
    if (Array.isArray(t)) return t.map((x) => fill(x, depth + 1))
    if (t !== null && typeof t === 'object')
      return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, fill(v, depth + 1)]))
    return t
  }
  try {
    const input = fill(template ?? {}, 0)
    const extra = Object.keys(given).filter((k) => !used.has(k))
    if (extra.length) return { ok: false, error: `The query takes no ${extra.join(', ')}` }
    return { ok: true, input }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

/** A query of the needs an account answers, by name: undefined when none has it. */
export function queryOf(needs: readonly Pick<ToolAppNeed, 'queries'>[], name: string) {
  for (const need of needs)
    if (need.queries && Object.hasOwn(need.queries, name)) return need.queries[name]!
  return undefined
}

/** How many of those needs' queries run an operation. */
export const queriesOf = (needs: readonly Pick<ToolAppNeed, 'queries'>[], operation: string) =>
  needs.reduce(
    (n, need) =>
      n + Object.values(need.queries ?? {}).filter((q) => q.operation === operation).length,
    0,
  )

/** An origin a tool's script may call directly (a public API): `https://api.example.com`. */
export const ToolHost = z
  .string()
  .max(200)
  .regex(/^https:\/\/[a-z0-9.-]+(:\d+)?$/i, 'An https origin, without a path')

/** `app.json`, written by the teammate. Lenient: an app with a bad entry still opens. */
export const ToolManifest = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  /** Library folders the tool lists and reads (its own folder always). A bad one is left out. */
  reads: z
    .array(LibraryPath.nullable().catch(null))
    .max(20)
    .transform((list) => list.filter((p): p is string => p !== null))
    .optional(),
  /** Apps it calls; a person attaches an account of each. */
  apps: z
    .array(ToolAppNeed.nullable().catch(null))
    .max(10)
    .transform((list) => list.filter((a): a is ToolAppNeed => a !== null))
    .optional(),
  /** Public APIs its script calls directly, with no account of the workspace. */
  hosts: z
    .array(ToolHost.nullable().catch(null))
    .max(20)
    .transform((list) => list.filter((h): h is string => h !== null))
    .optional(),
})
export type ToolManifest = z.infer<typeof ToolManifest>

/**
 * The app's `index.html` document id a request is for, beside its folder: when another app was
 * saved at that folder since (the app moved, its folder reused), the request is refused (409
 * `app_moved`) rather than made for the other one. An installed app's window sends it, and the
 * dashboard's side of the bridge for every call of an app's page.
 */
export const ToolId = z.string().min(1).max(200).optional()

export const OpenToolView = z.object({ path: LibraryPath, id: ToolId })

/** An App account attached to a tool, as its viewer sees it. */
export type ToolAccount = {
  connectionId: string
  kind: string
  /** The App's name, and the account (the GitHub organization, the Gmail address). */
  app: string
  account: string
  access: 'read' | 'read_write'
  /** Whether this viewer's calls may use it: a personal account works for its owner only. */
  usable: boolean
  /** The tool changed since it was attached: its calls wait until someone allows it again. */
  changed: boolean
  attachedBy: string | null
  /**
   * The operations the tool may call with it, as the API decides (declaredOperations): null for
   * any of its access. Missing from an API older than declarations.
   */
  operations?: string[] | null
}

/** What the dashboard needs to show a tool. */
export type ToolView = {
  /** Its page on the sandbox origin, good for a few hours. */
  url: string
  /** The key its page's bridge connects with (lib/tool-host.ts): only that page knows it. */
  bridgeKey: string
  folder: string
  manifest: ToolManifest | null
  /** The tool's id: its `index.html`'s. State and attached accounts stay with it when it moves. */
  toolId: string
  /** The thread that saved it last, when this member may see it: where its messages go. */
  thread: { id: string; title: string | null; mayPrompt: boolean } | null
  teammate: { id: string; name: string } | null
  accounts: ToolAccount[]
  /** Accounts of the workspace this member may attach, by the App the tool asks for. */
  attachable: {
    connectionId: string
    kind: string
    app: string
    account: string
    /** What the tool could call with it, once attached (ToolAccount's). */
    operations?: string[] | null
  }[]
  /** Whether this member may attach and detach accounts. */
  mayAttach: boolean
  /** The version of its files this view shows (ToolRevision). */
  revision?: string
  expiresAt: string
}

/**
 * The version of an app's files the person looked at (the view's `revision`): attaching an account
 * or allowing the app again is refused (409 `app_changed`) once it changed since, so that what is
 * allowed is what the Accounts panel showed. Left out by a dashboard older than it.
 */
export const ToolRevision = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional()

export const AttachToolAccount = z.object({
  path: LibraryPath,
  id: ToolId,
  connectionId: z.string().min(1).max(64),
  access: z.enum(['read', 'read_write']),
  revision: ToolRevision,
})

export const DetachToolAccount = z.object({
  path: LibraryPath,
  id: ToolId,
  connectionId: z.string().min(1).max(64),
})

/** Allow a tool's accounts again after it changed: every account attached to it. */
export const ApproveToolChange = z.object({ path: LibraryPath, id: ToolId, revision: ToolRevision })

/** Longest key a tool keeps state under, and largest value. */
export const TOOL_STATE_KEY_MAX = 200
export const TOOL_STATE_VALUE_MAX = 100_000
/** Keys a tool keeps per owner (each viewer's own, and the shared ones). */
export const TOOL_STATE_KEYS_MAX = 2000

const StateKey = z.string().min(1).max(TOOL_STATE_KEY_MAX)

/** State a tool keeps: `shared` for everyone who opens it, else the viewer's own. */
export const ToolStateRequest = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('get'),
    path: LibraryPath,
    id: ToolId,
    shared: z.boolean(),
    key: StateKey,
  }),
  z.object({
    op: z.literal('list'),
    path: LibraryPath,
    id: ToolId,
    shared: z.boolean(),
    prefix: z.string().max(TOOL_STATE_KEY_MAX).optional(),
    /** The next page: the `next` the last one gave. */
    after: z.string().max(TOOL_STATE_KEY_MAX).optional(),
  }),
  z.object({
    op: z.literal('set'),
    path: LibraryPath,
    id: ToolId,
    shared: z.boolean(),
    key: StateKey,
    value: z.unknown(),
    /** Write only over this version (0: only when the key is new); absent: whatever is there. */
    version: z.number().int().min(0).optional(),
  }),
  z.object({
    op: z.literal('delete'),
    path: LibraryPath,
    id: ToolId,
    shared: z.boolean(),
    key: StateKey,
    version: z.number().int().min(1).optional(),
  }),
])
export type ToolStateRequest = z.infer<typeof ToolStateRequest>

/** A key's value and version (0 when it has none). */
export type ToolStateEntry = {
  key: string
  value: unknown
  version: number
  updatedAt: string | null
}

/** Library files a tool lists, from a folder it declares. */
export const ToolFilesRequest = z.object({
  path: LibraryPath,
  id: ToolId,
  folder: LibraryPath,
})

export type ToolFile = {
  path: string
  name: string
  contentType: string
  size: number
  updatedAt: string
  /** Where its page can load it from, on the sandbox origin, while its address works. */
  url: string
}

/** An operation of an attached account, for the tool to call. */
export type ToolOperation = {
  name: string
  description: string
  write: boolean
  inputSchema: unknown
}

export const ToolOperationsRequest = z.object({
  path: LibraryPath,
  id: ToolId,
  connectionId: z.string().min(1).max(64),
})

export const ToolCall = z.object({
  path: LibraryPath,
  id: ToolId,
  connectionId: z.string().min(1).max(64),
  operation: z.string().min(1).max(200),
  input: z.unknown(),
  /**
   * The person confirmed this write in the dashboard's own dialog. Only the dashboard sets it: the
   * tool's page cannot reach the API, only ask the dashboard.
   */
  confirmed: z.boolean().optional(),
})
export type ToolCall = z.infer<typeof ToolCall>

/**
 * What the page of an app's public link (docs/apps.md, Public links) asks the API, through the
 * public page around it (apps/web/app/s/[token]): POST /api/shared/:token/app/<what>. An account
 * is named by the link's reference for it (SharedFile's `app.accounts`), or by its App's kind.
 */
export const PublicToolCall = z.object({
  account: z.string().min(1).max(200),
  operation: z.string().min(1).max(200),
  input: z.unknown(),
})
export type PublicToolCall = z.infer<typeof PublicToolCall>

export const PublicToolOperations = z.object({ account: z.string().min(1).max(200) })

/** A query of the app's (`queries`) to run, by name, with values for its parameters. */
const QueryRun = {
  name: z.string().min(1).max(64),
  params: z.record(z.string(), z.union([z.string().max(200), z.number()])).optional(),
}

/** POST /api/apps/query: a member's page runs one of its app's queries. */
export const ToolQuery = z.object({
  path: LibraryPath,
  id: ToolId,
  ...QueryRun,
  /** The account to run it with, when several answer it: else the first that does. */
  connectionId: z.string().min(1).max(64).optional(),
})
export type ToolQuery = z.infer<typeof ToolQuery>

/** POST /api/shared/:token/app/query: the same through a public link. */
export const PublicToolQuery = z.object({
  ...QueryRun,
  account: z.string().min(1).max(200).optional(),
})
export type PublicToolQuery = z.infer<typeof PublicToolQuery>

/** Only the shared keys, read: a visitor has no state of their own and changes nothing. */
export const PublicToolState = z.discriminatedUnion('op', [
  z.object({ op: z.literal('get'), key: StateKey }),
  z.object({
    op: z.literal('list'),
    prefix: z.string().max(TOOL_STATE_KEY_MAX).optional(),
    after: z.string().max(TOOL_STATE_KEY_MAX).optional(),
  }),
])
export type PublicToolState = z.infer<typeof PublicToolState>

export const PublicToolFiles = z.object({ folder: LibraryPath })

/** The answer to a tool's call: what the App returned. */
export type ToolCallResult = { ok: true; output: unknown } | { ok: false; error: string }

/**
 * The bridge between a tool's page and the dashboard around it, by postMessage.
 * The page sends `{source: 'brigade-tool', id, method, params}`; the dashboard
 * answers `{source: 'brigade-host', id, ok, result | error}`.
 */
export const TOOL_METHODS = [
  'me',
  'files.list',
  'state.get',
  'state.list',
  'state.set',
  'state.delete',
  'apps.list',
  'apps.operations',
  'apps.call',
  'apps.query',
  'thread.send',
  'badge.set',
] as const
export type ToolMethod = (typeof TOOL_METHODS)[number]

export const ToolBridgeRequest = z.object({
  source: z.literal('brigade-tool'),
  id: z.union([z.string().max(100), z.number()]),
  method: z.enum(TOOL_METHODS),
  params: z.record(z.string(), z.unknown()).default({}),
})
export type ToolBridgeRequest = z.infer<typeof ToolBridgeRequest>

/** A message a tool sends to its thread, at most this long. */
export const TOOL_MESSAGE_MAX = 20_000

// The script the sandbox host adds first to a tool's pages (docs/apps.md): it
// gives the page `window.brigade`, whose calls go to the dashboard around it,
// since the page's origin is opaque and it reaches nothing of the API itself.
// The dashboard checks each call, makes it with the person's session, asks the
// person before any that changes something, and answers.
//
// The calls go over a MessageChannel of this document's own: the script opens it
// as it runs, sending the dashboard one end with `connect` and the key the host
// wrote into the script for this tool's address. A frame keeps its window when it
// navigates, so a page the tool's frame goes to next (a link to another site)
// would pass any check on the window: without the key it opens no channel, and
// answers to this document's calls go to its port, gone with it. As the page
// goes, it says so (`bye`): what it asked and waits for is dropped.
// Outside Brigade (the page opened on its own, or rendered by check_design),
// every call fails saying so, and `brigade.inBrigade` is false.
//
const SOURCE = String.raw`(function () {
  if (window.brigade) return
  var script = document.currentScript
  var key = (script && script.getAttribute('data-key')) || ''
  var framed = window.parent !== window && !!key
  var pending = {}
  var next = 1
  var port = null
  if (framed) {
    var channel = new MessageChannel()
    port = channel.port1
    port.onmessage = function (event) {
      var m = event.data
      if (!m || m.source !== 'brigade-host' || typeof m.id !== 'string' || !pending[m.id]) return
      var p = pending[m.id]
      delete pending[m.id]
      if (m.ok) return p.resolve(m.result)
      var error = new Error(m.error || 'The call failed')
      if (m.code) error.code = m.code
      p.reject(error)
    }
    window.parent.postMessage({ source: 'brigade-tool', type: 'connect', key: key }, '*', [
      channel.port2,
    ])
    window.addEventListener('pagehide', function () {
      port.postMessage({ source: 'brigade-tool', type: 'bye' })
    })
  }
  var call = function (method, params) {
    if (!framed)
      return Promise.reject(new Error('Open this tool in Brigade to use brigade.' + method))
    return new Promise(function (resolve, reject) {
      var id = 'c' + next++
      pending[id] = { resolve: resolve, reject: reject }
      port.postMessage({ source: 'brigade-tool', id: id, method: method, params: params || {} })
    })
  }
  var state = function (shared) {
    return {
      get: function (key) {
        return call('state.get', { shared: shared, key: key })
      },
      list: function (prefix, options) {
        return call('state.list', { shared: shared, prefix: prefix, after: options && options.after })
      },
      set: function (key, value, options) {
        return call('state.set', {
          shared: shared,
          key: key,
          value: value,
          version: options && options.version,
        })
      },
      delete: function (key, options) {
        return call('state.delete', { shared: shared, key: key, version: options && options.version })
      },
    }
  }
  window.brigade = {
    inBrigade: framed,
    me: function () {
      return call('me')
    },
    files: {
      list: function (folder) {
        return call('files.list', { folder: folder })
      },
    },
    state: state(false),
    shared: state(true),
    apps: {
      list: function () {
        return call('apps.list')
      },
      operations: function (account) {
        return call('apps.operations', { account: account })
      },
      call: function (account, operation, input) {
        return call('apps.call', { account: account, operation: operation, input: input || {} })
      },
      query: function (name, params, account) {
        return call('apps.query', { name: name, params: params || {}, account: account })
      },
    },
    thread: {
      send: function (text) {
        return call('thread.send', { text: text })
      },
    },
    badge: {
      set: function (count) {
        return call('badge.set', { count: count })
      },
      clear: function () {
        return call('badge.set', { count: 0 })
      },
    },
  }
})()`

/** The bridge, as a script tag for the start of a tool page's head. */
/**
 * The bridge, as a script tag for the start of a tool page's head, with the key of the tool's
 * address (none outside Brigade: it connects nowhere).
 */
export const toolBridgeScript = (key = '') =>
  `<script data-brigade-tool-bridge${key ? ` data-key="${key.replace(/[^\w-]/g, '')}"` : ''}>${SOURCE}</script>`
