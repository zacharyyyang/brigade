// Connector tools: AI SDK tools whose execute forwards the call to the API,
// which checks the grant, asks for approval if needed, and makes the request.
import { stat } from 'node:fs/promises'
import { posix, resolve, win32 } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { asSchema, jsonSchema, tool, type JSONSchema7, type Tool } from 'ai'
import {
  ATTACHMENT_MAX,
  CHILD_WAIT_MAX_MINUTES,
  CHILD_WAIT_MINUTES,
  SUBTHREAD_DEPTH,
  SUBTHREADS_AT_WORK,
  CHIEF_NAME,
  COMPLETE_THREAD_TOOL,
  READ_BOARD_TOOL,
  DONE_SUMMARY_MAX,
  DoneSummary,
  FOLLOWERS_PER_THREAD,
  isChiefName,
  DESIGN_ENTRY,
  DESIGN_FILES_MAX,
  DESIGN_MANIFEST,
  DESIGN_SUFFIX,
  DESIGN_SYSTEM_FILES_MAX,
  DESIGN_SYSTEM_PREVIEW,
  DESIGN_SYSTEM_README,
  DESIGN_SYSTEM_TOKENS,
  DESIGN_THUMBNAIL,
  TOOL_ENTRY,
  TOOL_FILES_MAX,
  TOOL_MANIFEST,
  TOOL_SUFFIX,
  toolFolderOf,
  ToolManifest,
  designFolderOf,
  DesignManifest,
  formatMention,
  parseSkillMarkdown,
  PROPOSE_SKILL_TOOL,
  REPORT_FILES_MAX,
  REPORT_MAX,
  type ReworkPlan,
  SKILL_ENTRY,
  SKILL_FILE_MAX,
  SKILL_TOTAL_MAX,
  SkillContent,
  TeamProposal,
  TRASH_DAYS,
  WAKEUP_MAX_DAYS,
  WAKEUP_MIN_MINUTES,
  WAKEUPS_IN_A_ROW,
  WAKEUPS_PER_THREAD,
  type ConnectorGrant,
  type DesignPersonEdit,
  type DeviceInfo,
  type DeviceListResponse,
  type DevicePlatform,
  PreviewDevice,
  type ScheduleOperation,
  GoalContractInput,
  EFFORTS,
  type Effort,
  scheduleModelIds,
  CHAT_THREADS_AT_WORK,
  END_TURN_TOOL,
  MESSAGE_USER_TOOL,
} from '@brigade/contracts'
import { ComputerUseError, Line, type RequestOptions } from '../computer-use.js'
import type { AppInput } from './desktop-tools.js'
import type { DraftBatch } from './draft-batch.js'
import type { LibraryOperation, StagedFile } from '../uploads.js'
import type { Arrivals, Cut } from './arrivals.js'
import { answerText, errorMessage } from './events.js'
import { isPage, isPin, pinScripts, PINNED_FOLDER } from '../pin-scripts.js'
import { STAND_IN } from '../library.js'

export type ConnectorCaller = (call: {
  connectionId: string
  operation: string
  input: unknown
  toolCallId: string
  toolName: string
}) => Promise<unknown>

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24)

/**
 * Marks a tool's input schema so the Codex bridge (patched) sends it as a
 * deferred tool in this namespace: the model finds it through tool search
 * instead of getting every schema each turn. Claude Code defers MCP tools on its own.
 */
const NAMESPACE = 'x-codex-namespace'

/**
 * Tag a set of Brigade tools with a Codex deferred namespace (`x-codex-namespace`) when `defer`
 * is enabled, except any names listed in `keep` (which stay eagerly loaded). Keeps Codex from
 * sending ~50 rarely-used Brigade tool schemas on every turn.
 */
export function withCodexNamespace(
  tools: Record<string, Tool>,
  namespace: { name: string; description: string },
  defer: boolean,
  keep: ReadonlySet<string> = new Set(),
): Record<string, Tool> {
  if (!defer) return tools
  const out: Record<string, Tool> = {}
  for (const [name, t] of Object.entries(tools)) {
    if (keep.has(name) || t.inputSchema == null) {
      out[name] = t
      continue
    }
    let raw: unknown
    try {
      raw = asSchema(t.inputSchema).jsonSchema
    } catch {
      out[name] = t
      continue
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      out[name] = t
      continue
    }
    out[name] = {
      ...t,
      inputSchema: jsonSchema({
        ...(raw as JSONSchema7),
        [NAMESPACE]: namespace,
      } as JSONSchema7),
    }
  }
  return out
}

/**
 * An App whose operations' schemas weigh more than this goes behind a catalog (catalogTools)
 * rather than a tool per operation: PostHog's 250 operations, 2.6 MB of schemas, held about
 * 100 MB in each Claude Code process and its bridge, and their names alone ~17k tokens of each
 * request.
 */
const CATALOG_MIN_CHARS = Number(process.env.BRIGADE_CATALOG_MIN_CHARS) || 300_000
/** Apps the dashboard shows cards for by tool name (pull requests, emails): never catalogued. */
const CARD_KINDS = new Set(['github', 'gmail', 'email'])
/** The catalog tools of an App, always loaded in Claude Code: they are small (CATALOG_TOOL). */
export const CATALOG_TOOL = Symbol('catalog tool')
/**
 * The most a search answers, its operations together, and the start of each one's description
 * it gives. Kept compact so a single discovery call does not flood smaller context windows.
 */
const FOUND_CHARS = 16_000
const FOUND_DESCRIPTION_CHARS = 500
const FOUND_MAX = 12
/**
 * The most one operation's description and schema take when described. Past it, the schema
 * keeps its descriptions only near its top (SCHEMA_NOTES_DEPTH), then none: its shape stays
 * whole, and the operation's own description keeps its start (DESCRIBED_DESCRIPTION_CHARS).
 */
const DESCRIBED_CHARS = 24_000
const DESCRIBED_DESCRIPTION_CHARS = 3_000
const SCHEMA_NOTES_DEPTH = 2

/**
 * JSON Schema's keywords whose value is a schema (or, for `items`, a list of them), a list of
 * schemas, or a map of names to schemas (`dependencies` maps a name to a schema or to a list of
 * names). Every other keyword's value is data (`const`, `enum`, `default`, `examples`,
 * `required`, `dependentRequired`…), kept as it is: a key named `description` there is a value.
 */
const SCHEMA_KEYWORDS = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contentSchema',
])
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * A JSON schema without the notes (`description`) of its subschemas deeper than `depth` (every
 * one when below zero): what it accepts stays the same. Only schemas are walked, through the
 * keywords that hold them; data in it stays whole.
 */
export function withoutDeepNotes(schema: unknown, depth: number, level = 0): unknown {
  if (!isRecord(schema)) return schema
  const sub = (value: unknown) => withoutDeepNotes(value, depth, level + 1)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description' && level > depth) continue
    if (SCHEMA_KEYWORDS.has(key)) out[key] = Array.isArray(value) ? value.map(sub) : sub(value)
    else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) out[key] = value.map(sub)
    else if (SCHEMA_MAPS.has(key) && isRecord(value))
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, v]) => [name, Array.isArray(v) ? v : sub(v)]),
      )
    else out[key] = value
  }
  return out
}

const charsOf = (value: unknown) => JSON.stringify(value ?? {}).length

const catalogued = (kind: string, grants: ConnectorGrant[]) => {
  if (CARD_KINDS.has(kind)) return false
  const seen = new Set<string>()
  let chars = 0
  for (const grant of grants)
    for (const operation of grant.operations) {
      if (seen.has(operation.name)) continue
      seen.add(operation.name)
      chars += JSON.stringify(operation.inputSchema ?? {}).length + operation.description.length
    }
  return chars > CATALOG_MIN_CHARS
}

/**
 * A big App's operations behind three tools: `<app>_find` searches them (each found one with its
 * description, and its input schema while they fit), `<app>_describe` gives one's schema, and
 * `<app>_run` calls one, on an account when the thread has several. Like a tool search, then its
 * call: a thread holds a few KB instead of megabytes, and reads a schema only when it uses it.
 * The API still checks each call by its operation (scope, approvals).
 */
function catalogTools(
  kind: string,
  grants: ConnectorGrant[],
  call: ConnectorCaller,
  options: { defer?: boolean },
): Record<string, Tool> {
  const label = grants[0]!.label
  const accountOf = (grant: ConnectorGrant) => grant.externalAccount ?? grant.label
  const accounts = grants.map(accountOf)
  const several = grants.length > 1
  /**
   * Each operation as its accounts have it: one variant for those whose grant gives it the same
   * description and schema, another for each that differs.
   */
  type Variant = {
    name: string
    description: string
    write: boolean
    inputSchema: unknown
    grants: ConnectorGrant[]
  }
  const operations = new Map<string, Variant[]>()
  for (const grant of grants)
    for (const operation of grant.operations) {
      const variants = operations.get(operation.name) ?? []
      const same = variants.find(
        (v) =>
          v.write === !!operation.write &&
          v.description === operation.description &&
          JSON.stringify(v.inputSchema) === JSON.stringify(operation.inputSchema),
      )
      if (same) same.grants.push(grant)
      else variants.push({ ...operation, write: !!operation.write, grants: [grant] })
      operations.set(operation.name, variants)
    }
  const where = several
    ? `${label}, the account in \`account\`: ${accounts.join(', ')}`
    : `${label}: ${accounts[0]}`
  const namespace = { name: kind, description: `${label}: ${accounts.join(', ')}` }
  const schema = (value: JSONSchema7) =>
    jsonSchema<any>({
      ...value,
      ...(options.defer ? { [NAMESPACE]: namespace } : {}),
    } as JSONSchema7)
  /** An operation as told: the start of its description when it is long (`shortened`). */
  const entry = (v: Variant, descriptionChars = Infinity) => ({
    operation: v.name,
    description: v.description.slice(0, descriptionChars),
    ...(v.description.length > descriptionChars ? { shortened: true } : {}),
    ...(v.write ? { write: true } : {}),
    ...(several ? { accounts: v.grants.map(accountOf) } : {}),
  })
  /**
   * An operation described: whole while it fits DESCRIBED_CHARS, else its schema without the
   * notes deep in it, then without any, and the start of its description.
   */
  const described = (v: Variant) => {
    const whole = { ...entry(v), inputSchema: v.inputSchema }
    if (charsOf(whole) <= DESCRIBED_CHARS) return whole
    const short = entry(v, DESCRIBED_DESCRIPTION_CHARS)
    const condensed = {
      ...short,
      inputSchema: withoutDeepNotes(v.inputSchema, SCHEMA_NOTES_DEPTH),
      condensed: 'Notes deep in the schema are left out; what it accepts is whole.',
    }
    if (charsOf(condensed) <= DESCRIBED_CHARS) return condensed
    return {
      ...short,
      inputSchema: withoutDeepNotes(v.inputSchema, -1),
      condensed: "The schema's notes are left out; what it accepts is whole.",
    }
  }
  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  const find = `${kind}_find`
  const describe = `${kind}_describe`
  const run = `${kind}_run`
  const unknownOperation = (operation: string) =>
    new Error(`${label} has no operation ${operation}: ${find} finds them`)
  /** The variant of an operation an account has, or an error saying which accounts do. */
  const variantFor = (operation: string, account: string | undefined, describing = false) => {
    const variants = operations.get(operation)
    if (!variants) throw unknownOperation(operation)
    // Described without an account, an operation all its accounts have alike.
    if (describing && account === undefined && variants.length === 1) return variants[0]!
    const variant = several
      ? variants.find((v) => v.grants.some((g) => accountOf(g) === account))
      : variants[0]
    if (!variant)
      throw new Error(
        `${operation} has no ${label} account "${String(account)}": use one of ${variants
          .flatMap((v) => v.grants.map(accountOf))
          .join(', ')}`,
      )
    return variant
  }
  const accountParam: Record<string, JSONSchema7> = several
    ? {
        account: {
          type: 'string',
          enum: accounts,
          description: `The ${label} account to use`,
        },
      }
    : {}
  const tools: Record<string, Tool> = {
    [find]: tool({
      description:
        `Find ${label}'s operations for a task, by words of what you want to do (empty: all of them, by name). ` +
        `Each comes with its description (its start when long)${several ? ', the accounts that have it' : ''}, and ` +
        `its input schema while they fit; call ${describe} for one without, then ${run} to call it. [${where}]`,
      inputSchema: schema({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What you want to do, in a few words' },
        },
        required: ['query'],
      }),
      execute: async (input: { query?: string }) => {
        const wanted = words(input.query ?? '')
        if (wanted.length === 0) return { operations: [...operations.keys()] }
        const scored = [...operations.values()]
          .flat()
          .map((v) => {
            const name = words(v.name)
            const text = words(v.description)
            const score = wanted.reduce(
              (sum, w) =>
                sum +
                (name.some((n) => n === w)
                  ? 4
                  : name.some((n) => n.startsWith(w) || w.startsWith(n))
                    ? 2
                    : 0) +
                (text.includes(w) ? 1 : 0),
              0,
            )
            return { v, score }
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, FOUND_MAX)
        // The best first: each takes its share of FOUND_CHARS, its schema while that fits too;
        // past it, the others come by name.
        let budget = FOUND_CHARS
        return {
          operations: scored.map(({ v }) => {
            const told = entry(v, FOUND_DESCRIPTION_CHARS)
            const size = charsOf(told)
            if (size > budget) return { operation: v.name }
            budget -= size
            const schemaSize = charsOf(v.inputSchema)
            if (schemaSize > budget) return told
            budget -= schemaSize
            return { ...told, inputSchema: v.inputSchema }
          }),
        }
      },
    }),
    [describe]: tool({
      description:
        `The description and input schema of one of ${label}'s operations (${find} finds them)` +
        `${several ? ', as the account given has it (needed when its accounts have it differently)' : ''}; ` +
        `a very long one comes condensed, what its schema accepts whole. [${where}]`,
      inputSchema: schema({
        type: 'object',
        properties: {
          operation: { type: 'string', description: 'The operation, as found' },
          ...accountParam,
        },
        required: ['operation'],
      }),
      execute: async (input: { operation: string; account?: string }) =>
        described(variantFor(input.operation, input.account, true)),
    }),
    [run]: tool({
      description:
        `Call one of ${label}'s operations with its input, as its schema says (${describe}). ` +
        `An operation that makes a change may need a person's approval. [${where}]`,
      inputSchema: schema({
        type: 'object',
        properties: {
          operation: { type: 'string', description: 'The operation, as found' },
          ...accountParam,
          input: { type: 'object', description: "The operation's input, as its schema says" },
        },
        required: ['operation', ...(several ? ['account'] : []), 'input'],
      }),
      execute: async (
        input: { operation: string; account?: string; input?: unknown },
        { toolCallId },
      ) => {
        const variant = variantFor(input.operation, input.account)
        const grant = several
          ? variant.grants.find((g) => accountOf(g) === input.account)!
          : variant.grants[0]!
        return call({
          connectionId: grant.connectionId,
          operation: variant.name,
          input: input.input ?? {},
          toolCallId,
          toolName: run,
        })
      },
    }),
  }
  for (const t of Object.values(tools))
    (t as unknown as Record<symbol, boolean>)[CATALOG_TOOL] = true
  return tools
}

/** The parameter naming the account, on an App tool shared by its accounts (connectorTools). */
const ACCOUNT_PARAM = 'account'

const isObjectSchema = (schema: unknown): schema is JSONSchema7 =>
  typeof schema === 'object' &&
  schema !== null &&
  (schema as JSONSchema7).type === 'object' &&
  !('oneOf' in schema || 'anyOf' in schema || 'allOf' in schema || '$ref' in schema)

/** The Apps an access ask may name (open_ticket's app.kind): an MCP server added by its URL is mcp. */
export const TICKET_APP_KINDS = [
  'gmail',
  'google_calendar',
  'google_drive',
  'google_docs',
  'google_sheets',
  'google_search_console',
  'google_analytics',
  'google_ads',
  'google_play',
  'meta_ads',
  'stripe',
  'github',
  'cloudflare',
  'google_cloud',
  'google_drive_mcp',
  'google_docs_mcp',
  'google_sheets_mcp',
  'neon',
  'supabase',
  'atlassian',
  'notion',
  'linear',
  'mixpanel',
  'resend',
  'replicate',
  'openrouter',
  'posthog',
  'dataforseo',
  'ahrefs',
  'revenuecat',
  'expo',
  'vercel',
  'mcp',
] as const

/**
 * The tools of the Apps granted to a thread. An App with one account: one tool per operation.
 * With several, one tool per operation all the same, whose `account` parameter picks the account
 * among those whose grant has the operation (a read-only grant has no writes): its schema, often
 * the biggest part of a thread's tools (PostHog's run to 100 KB), is sent once rather than once
 * per account. An operation whose schemas differ between accounts, or that takes an `account` of
 * its own, keeps a tool per account, its name suffixed with the account's.
 */
export function connectorTools(
  grants: ConnectorGrant[],
  call: ConnectorCaller,
  options: { defer?: boolean } = {},
): Record<string, Tool> {
  const tools: Record<string, Tool> = {}
  const write = ' makes a change, a person may need to approve it'
  const accountOf = (grant: ConnectorGrant) => grant.externalAccount ?? grant.label
  const make = (
    name: string,
    description: string,
    schema: JSONSchema7,
    namespace: { name: string; description: string },
    route: (input: unknown) => { grant: ConnectorGrant; input: unknown },
    operation: string,
  ) =>
    (tools[name] = tool({
      description,
      inputSchema: jsonSchema({
        ...schema,
        ...(options.defer ? { [NAMESPACE]: namespace } : {}),
      } as JSONSchema7),
      execute: async (input, { toolCallId }) => {
        const to = route(input)
        return call({
          connectionId: to.grant.connectionId,
          operation,
          input: to.input,
          toolCallId,
          toolName: name,
        })
      },
    }))
  const kinds = [...new Set(grants.map((g) => g.kind))]
  for (const kind of kinds) {
    const ofKind = grants.filter((g) => g.kind === kind)
    if (catalogued(kind, ofKind)) {
      Object.assign(tools, catalogTools(kind, ofKind, call, options))
      continue
    }
    if (ofKind.length === 1) {
      const grant = ofKind[0]!
      const account = accountOf(grant)
      const namespace = { name: kind, description: `${grant.label}: ${account}` }
      for (const operation of grant.operations)
        make(
          operation.name,
          `${operation.description} [${grant.label}: ${account}${operation.write ? `;${write}` : ''}]`,
          operation.inputSchema as JSONSchema7,
          namespace,
          (input) => ({ grant, input }),
          operation.name,
        )
      continue
    }
    const label = ofKind[0]!.label
    const names = [...new Set(ofKind.flatMap((g) => g.operations.map((o) => o.name)))]
    for (const operationName of names) {
      const having = ofKind.flatMap((grant) => {
        const operation = grant.operations.find((o) => o.name === operationName)
        return operation ? [{ grant, operation }] : []
      })
      const first = having[0]!.operation
      const same = having.every(
        ({ operation }) =>
          operation.write === first.write &&
          operation.description === first.description &&
          JSON.stringify(operation.inputSchema) === JSON.stringify(first.inputSchema),
      )
      const schema = first.inputSchema as JSONSchema7
      const accounts = having.map(({ grant }) => accountOf(grant))
      const shared =
        same &&
        new Set(accounts).size === accounts.length &&
        isObjectSchema(schema) &&
        !(schema.properties && ACCOUNT_PARAM in schema.properties)
      if (!shared) {
        // A tool per account, as before.
        for (const { grant, operation } of having) {
          const account = accountOf(grant)
          make(
            `${operation.name}_${slug(account)}`.slice(0, 64),
            `${operation.description} [${grant.label}: ${account}${operation.write ? `;${write}` : ''}]`,
            operation.inputSchema as JSONSchema7,
            { name: `${kind}_${slug(account)}`, description: `${grant.label}: ${account}` },
            (input) => ({ grant, input }),
            operation.name,
          )
        }
        continue
      }
      make(
        operationName,
        `${first.description} [${label}, the account in \`${ACCOUNT_PARAM}\`: ${accounts.join(', ')}${first.write ? `;${write}` : ''}]`,
        {
          ...schema,
          properties: {
            [ACCOUNT_PARAM]: {
              type: 'string',
              enum: accounts,
              description: `The ${label} account to use`,
            },
            ...schema.properties,
          },
          required: [ACCOUNT_PARAM, ...(schema.required ?? [])],
        },
        { name: kind, description: `${label}: ${accounts.join(', ')}` },
        (input) => {
          const { [ACCOUNT_PARAM]: account, ...rest } = (input ?? {}) as Record<string, unknown>
          const to = having.find(({ grant }) => accountOf(grant) === account)
          if (!to)
            throw new Error(
              `${operationName} has no ${label} account "${String(account)}": use one of ${accounts.join(', ')}`,
            )
          return { grant: to.grant, input: rest }
        },
        operationName,
      )
    }
  }
  return tools
}

/**
 * Brigade's question tool, for harnesses whose adapter has no question tool of
 * its own (Codex). It has no execute: the turn pauses until a person answers
 * in the thread, and the answer comes back as its result.
 */
export const ASK_USER_TOOL = 'ask_user'

export const askUserTool = tool({
  description:
    'Ask the person who gave you this task one or more questions and wait for their answer. ' +
    'Use it when you need a decision or information only they have; offer options when there are clear choices. ' +
    'Never ask for a password, key or other secret here: set secret: true and they pick a saved credential, ' +
    'or, for one the vault lacks, open a ticket with an access ask of kind credential so they can save it.',
  inputSchema: jsonSchema<{ questions: unknown[] }>({
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short id, unique among these questions' },
            question: { type: 'string' },
            header: { type: 'string', description: 'A short label, e.g. "Database"' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['id', 'label'],
              },
            },
            allowMultiple: { type: 'boolean', description: 'Several options may be picked' },
            allowFreeForm: { type: 'boolean', description: 'They may answer in their own words' },
            secret: {
              type: 'boolean',
              description: 'The answer is a credential: they pick one from the vault',
            },
          },
          required: ['id', 'question'],
        },
      },
    },
    required: ['questions'],
  }),
})

/**
 * Brigade's ticket tool, for both harnesses: the teammate asks a person for
 * sign-off, a choice, access, an action or information. Like ask_user it has
 * no execute; the turn pauses until every ask is answered.
 */
export const OPEN_TICKET_TOOL = 'open_ticket'

export const openTicketTool = tool({
  description:
    'Open a ticket for a person and wait until they answer it. Brigade asks a person by itself only where a ' +
    "tool says so (an App write that may need a person's approval, saving a credential, a trigger), and never " +
    'needs a ticket of yours to approve that same call. Elsewhere nothing waits for a person, so open one when ' +
    'you judge a person should decide first: sign-off on a draft or plan before you send or apply it ' +
    '(approval), a choice (decision), a connection or credential you lack (access), something only a person can do ' +
    'such as a phone call (action), or information only they have (input). Put several asks in one ticket rather than ' +
    'opening several. When a website stops you with a human check (a CAPTCHA, a "verify you are human" box, a ' +
    'bot or firewall block page), use an action ask with browser: true and leave the page open: the person takes ' +
    'over your browser from the ticket, clears it and hands back. Never ask for a password, key or other secret ' +
    'in words. For values a preview needs that only a person has (a third-party API key), use a variables ask: the ' +
    "person sets them for the repository's preview, and each start_preview gives them to the app; you learn which " +
    'were set, never their values. For a login or key the vault lacks, ' +
    'use an access ask of kind credential and fill in `credential` with what you know (one field per value the ' +
    'service needs, and the other teammates that will use it): the person saves it to the ' +
    'vault right in the ticket, and its mention comes back for you to use at once. When you lack write or folder ' +
    'access to the document library, use an access ask of kind library (with `library: { scope: "read_write" }` for ' +
    'the whole library, or add `path` for one folder): an admin grants it right from the ticket. Write it to be read at a glance: ' +
    "the ticket's title says what it is about once, each ask's title says what to do, without repeating it, and " +
    'anything a person copies elsewhere (an address, a value, a command) goes in `backticks`, which gives it a copy ' +
    'button.',
  inputSchema: jsonSchema<{ title: string; asks: unknown[] }>({
    type: 'object',
    properties: {
      title: { type: 'string', description: 'What the ticket is about, in a few words' },
      asks: {
        type: 'array',
        minItems: 1,
        maxItems: 6,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short id, unique among these asks' },
            type: {
              type: 'string',
              enum: ['approval', 'decision', 'access', 'action', 'input', 'variables'],
            },
            title: {
              type: 'string',
              description: 'approval and action: what to sign off on or to do',
            },
            draft: {
              type: 'string',
              description:
                'approval: the full draft or plan, in Markdown, exactly as you would send or apply it',
            },
            question: { type: 'string', description: 'decision and input: what you ask' },
            options: {
              type: 'array',
              description: 'decision: the choices. Leave out for approve / decline',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['id', 'label'],
              },
            },
            kind: {
              type: 'string',
              enum: ['connection', 'credential', 'library'],
              description: 'access: what you lack',
            },
            what: {
              type: 'string',
              description: 'access: which service or credential, e.g. "Stripe"',
            },
            reason: { type: 'string', description: 'access: what you need it for' },
            app: {
              type: 'object',
              description:
                'access to an App (kind connection): which, and the access you need. The person grants it from the ticket, or connects the App there first. Ask read_write only when you must send or change something there. For an MCP server, such as one the person gives you a URL for, use kind mcp with its url: they add it and sign in from the ticket. For an MCP server already added, such as one a message mentions as an App, use kind mcp and put its name in what, and its server id when list_apps gives one; the url can be left out',
              properties: {
                kind: { type: 'string', enum: [...TICKET_APP_KINDS] },
                scope: { type: 'string', enum: ['read', 'read_write'] },
                url: {
                  type: 'string',
                  description: 'kind mcp: the MCP server URL, e.g. https://mcp.example.com/mcp',
                },
                server: {
                  type: 'string',
                  description:
                    'kind mcp: a server already added, by its id as list_apps gives it (app.server): the ticket finds that one, whatever its name',
                },
                repository: {
                  type: 'string',
                  description:
                    'kind github: the repository you need, as owner/name (e.g. acme/web), such as one checkout_repository could not reach. The person installs the GitHub app on it, or adds it, from the ticket',
                },
                account: {
                  type: 'string',
                  description:
                    'The account you mean, as its row shows it (e.g. the Gmail address), when you know which: the ticket picks it first',
                },
                permission: {
                  type: 'string',
                  description:
                    'A permission an account you already have lacks, which the person allows on the provider\'s consent page as they sign in to it again, e.g. "Account API Tokens: Write" on Cloudflare\'s. The ticket offers to reconnect the account: never write steps for that',
                },
                teammate: {
                  type: 'string',
                  description:
                    'The teammate the access is for, by name, when it is not you: e.g. the one a playbook you install hands this App to',
                },
              },
              required: ['kind', 'scope'],
            },
            credential: {
              type: 'object',
              description:
                'access to a credential: what you know of it, to fill in the form the person saves it with. Never a secret',
              properties: {
                kind: { type: 'string', enum: ['website', 'database', 'api_key', 'other'] },
                name: { type: 'string', description: 'e.g. "Reddit"' },
                url: {
                  type: 'string',
                  description:
                    "website: the sign-in page, e.g. https://www.reddit.com/login (the password is only typed on its domain). api_key: the API's base URL",
                },
                username: {
                  type: 'string',
                  description: 'website: the username or email, if known',
                },
                secretLabel: {
                  type: 'string',
                  description:
                    'What the main secret field is called, when "API key" or "Value" would leave the person unsure which value goes there, e.g. "API key (X-API-Key header)"',
                },
                secretHint: {
                  type: 'string',
                  description:
                    'Where the person finds the main value, e.g. "Settings → Integrations → API keys, in the service’s dashboard"',
                },
                fields: {
                  type: 'array',
                  maxItems: 5,
                  description:
                    'api_key, database or other: each more value the service needs besides the main one (a second key, a client secret), as a labelled field of its own, given to you as its own variable. Only for values only the person has: a fixed value the docs give, find and use yourself',
                  items: {
                    type: 'object',
                    properties: {
                      name: {
                        type: 'string',
                        description:
                          'Its environment variable, e.g. CLIENT_SECRET; not API_KEY, API_URL, SECRET or a database one',
                      },
                      label: { type: 'string', description: 'What the person reads above it' },
                      hint: { type: 'string', description: 'Where to find it' },
                    },
                    required: ['name', 'label'],
                  },
                },
                teammates: {
                  type: 'array',
                  items: { type: 'string' },
                  maxItems: 10,
                  description:
                    'The other teammates that will use it too, by name: given it, each may use it in any thread without asking again, as you may',
                },
              },
            },
            library: {
              type: 'object',
              description:
                'access to the document library (kind library): whole library (omit path) or a specific folder (path, e.g. "Projects/Website"), and the access you need (read or read_write, default read_write). An admin grants it right from the ticket',
              properties: {
                path: {
                  type: 'string',
                  description:
                    'Folder path such as "Projects/Website" when you only need one folder; omit for the whole library',
                },
                scope: { type: 'string', enum: ['read', 'read_write'] },
                teammate: {
                  type: 'string',
                  description: 'The teammate the access is for, by name, when it is not you',
                },
              },
            },
            steps: {
              type: 'array',
              items: { type: 'string' },
              description:
                'action: what to do, in order: one short line each, such as "Development → MCP connectors → Create", with no asides in parentheses; put what they need to know (use a test account, why) in the title instead',
            },
            browser: {
              type: 'boolean',
              description:
                'action: done in your browser on this computer, such as a "verify you are human" check or a sign-in only a person can do. The person takes over your browser from the ticket; leave the page open and omit redundant sign-in URLs from the title and steps',
            },
            secret: {
              type: 'boolean',
              description: 'input: the answer is a credential; they pick one from the vault',
            },
            repository: {
              type: 'string',
              description: 'variables: the repository (owner/name) whose preview needs them',
            },
            variables: {
              type: 'array',
              maxItems: 20,
              description:
                'variables: what the app needs, by environment variable name. Only values you cannot make up or run locally',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'e.g. "STRIPE_SECRET_KEY"' },
                  description: {
                    type: 'string',
                    description:
                      'What the app uses it for and where to get one, e.g. "Payments on /checkout: a test-mode key from the Stripe dashboard"',
                  },
                  secret: {
                    type: 'boolean',
                    description: 'false for a setting that is not secret (default true)',
                  },
                },
                required: ['name'],
              },
            },
          },
          required: ['id', 'type'],
        },
      },
    },
    required: ['title', 'asks'],
  }),
})

/**
 * The team card shows under the chief's reply, whether it comes before or after
 * it. It is best called right before the reply: text written before a tool call
 * may come back only as the server's summary of it (narration). Its result never
 * asks for the reply outright: the chief knows whether it wrote it, and one told
 * to write it again did. Replies and choices are blocks in the reply (replyCard).
 */
const UNDER_REPLY =
  'It shows under your reply: call it right before writing that reply, as text written before a tool call ' +
  'may reach the person only as a summary. If you wrote the reply already, do not write it again.'
const SHOWN =
  'Shown under your reply. If you have not written that reply yet, write it now as text; if you have, ' +
  'your turn is over: write nothing more.'

/**
 * A teammate's answer, at once, to a person's message given to its running turn: a question it
 * can answer now. Brigade shows it as the teammate's message under theirs, word for word, and
 * keeps it in sight once the turn ends, where text written between steps can fold away with them
 * or reach the person only as the server's summary of it (narration). EventMapper records the
 * call as that message (answerText); the call itself shows nothing.
 */
export const answerMessageTool = tool({
  description:
    'Answer at once a message a person wrote while you work (it says so), in a line or two, then go on with ' +
    'the work. It shows as your message, word for word, under theirs, and stays there once your turn ends. ' +
    "Only for such a message: your turn's reply is still text, at its end, without that answer again.",
  inputSchema: jsonSchema<{ text: string }>({
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Your answer, as you would write it to them' },
    },
    required: ['text'],
  }),
  execute: async (input) => {
    if (!answerText(input)) throw new Error('Give your answer as text')
    return { shown: true, next: 'Shown under their message. Go on with the work.' }
  },
})

/**
 * A project chat's lead (docs/project-chat.md), in a turn no person's message started: what it tells
 * the person, which EventMapper records as its message, or that there is nothing to tell them. All
 * else it writes in such a turn folds away.
 */
export const chatTools: Record<string, Tool> = {
  [MESSAGE_USER_TOOL]: tool({
    description:
      'Tell the person something in a turn their message did not start (their project’s threads’ news, a ' +
      'wake-up): the only thing they read of it. A result they wait for, a problem, a choice only they can ' +
      'make: the point first, in a few lines, with links. Once a turn at most. In a turn their message ' +
      'started, just reply.',
    inputSchema: jsonSchema<{ text: string }>({
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Your message, in Markdown, as you would write it to them',
        },
      },
      required: ['text'],
    }),
    execute: async (input) => {
      if (!answerText(input)) throw new Error('Give your message as text')
      return {
        shown: true,
        next: 'Shown to them. Finish what remains, then end your turn without repeating it.',
      }
    },
  }),
  [END_TURN_TOOL]: tool({
    description:
      'End a turn the person’s message did not start with nothing to tell them: it folds away and notifies ' +
      'nobody. Call it last, then write nothing more.',
    inputSchema: jsonSchema<{ reason: string }>({
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'What you did, in a few words, e.g. "Sent the review back for two fixes"',
        },
      },
      required: ['reason'],
    }),
    execute: async () => ({ ended: true, next: 'Write nothing more.' }),
  }),
}

/** The chief's proposal of teammates, shown as a card a person edits and accepts. */
export const proposeTeamTool = tool({
  description:
    'Show the person the teammates you suggest as a card they can edit, then create with one click; your reply ' +
    'describes the team. Their answer arrives as their next message: "Created the team: …" naming the new ' +
    'teammates, or their own words to change it. ' +
    UNDER_REPLY,
  inputSchema: jsonSchema<TeamProposal>({
    type: 'object',
    properties: {
      teammates: {
        type: 'array',
        minItems: 1,
        maxItems: 5,
        items: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: `A short first name, e.g. "Riley"; never "${CHIEF_NAME}"`,
            },
            role: {
              type: 'string',
              description:
                'One line: what it does, e.g. "Ships features and fixes bugs in acme/web"',
            },
            instructions: {
              type: 'string',
              description:
                'Written to the teammate as "you": the role, what it owns, how it works, what it asks a person first',
            },
            connections: {
              type: 'array',
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  kind: {
                    type: 'string',
                    enum: [
                      'gmail',
                      'google_calendar',
                      'google_drive',
                      'google_docs',
                      'google_sheets',
                      'google_search_console',
                      'google_analytics',
                      'stripe',
                      'github',
                    ],
                  },
                  scope: {
                    type: 'string',
                    enum: ['read', 'read_write'],
                    description:
                      'read_write only when the role must send or change something there',
                  },
                  why: { type: 'string', description: 'A few words, e.g. "to answer customers"' },
                },
                required: ['kind', 'scope'],
              },
            },
          },
          required: ['name', 'role', 'instructions'],
        },
      },
    },
    required: ['teammates'],
  }),
  execute: async (input) => {
    const parsed = TeamProposal.safeParse(input)
    if (!parsed.success) throw new Error(`Invalid proposal: ${parsed.error.message}`)
    const names = parsed.data.teammates.map((t) => t.name.toLowerCase())
    if (names.some(isChiefName)) throw new Error(`"${CHIEF_NAME}" is your name; pick another`)
    if (new Set(names).size !== names.length) throw new Error('Give each teammate its own name')
    return {
      shown: parsed.data.teammates.length,
      next: `${SHOWN} The person edits the card and creates the team, or answers in their own words.`,
    }
  },
})

type Credentials = {
  canFill: boolean
  list: (call: Call) => Promise<unknown>
  env: (
    credentialId: string,
    call: Call,
    /** Why the teammate needs it: shown to the person asked to allow it. */
    purpose?: string,
  ) => Promise<{
    file: string
    variables: string[]
    credential: { name: string; details: unknown }
  }>
  fill: (credentialId: string, submit: boolean, call: Call, purpose?: string) => Promise<unknown>
  save: (input: SaveInput, call: Call) => Promise<unknown>
}
type SaveInput =
  | {
      mode: 'create'
      kind: 'website' | 'database' | 'api_key' | 'other'
      name: string
      details: object
      secretFile: string
    }
  | { mode: 'update'; credentialId: string; changes: object; secretFile?: string }
type Call = { toolCallId: string; toolName: string; input: unknown }

const MENTIONS =
  'Members mention credentials in messages as @[Name](credential:<id>). You may use a credential shared with you once a member mentions it in this thread or a person approves, or right away when you may use it without asking (list_credentials says which). ' +
  'One not shared with you needs its creator or an admin to allow it. ' +
  'For one the vault lacks, open a ticket with an access ask of kind credential: the person saves it from the ticket.'

/** Why the teammate needs a credential: shown to the person asked to allow it. */
const PURPOSE = {
  type: 'string',
  description:
    'Why you need it now, in a few words a person reads before allowing it, e.g. "To count sign-ups in the production database"',
} as const

/** A purpose as the API takes it: trimmed, at most 300 characters, none when empty. */
export const purposeOf = (purpose: unknown) =>
  typeof purpose === 'string' && purpose.trim() ? purpose.trim().slice(0, 300) : undefined

/** The vault's credentials, as tools. Their secrets never appear in a tool result. */
export function credentialTools(credentials: Credentials): Record<string, Tool> {
  const tools: Record<string, Tool> = {
    list_credentials: tool({
      description: `List the vault's credentials you may use, and those mentioned in this thread: names, kinds, non-secret details such as URL, username or host, and whether using one needs approval. Never the secrets. ${MENTIONS}`,
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: (input, { toolCallId }) =>
        credentials.list({ toolCallId, toolName: 'list_credentials', input }),
    }),
    use_credential: tool({
      description:
        `Get a database, API key or other non-website credential as a private env file on this computer. ` +
        `Returns the file and its variable names (e.g. DATABASE_URL, PGPASSWORD, API_KEY), not the values. ` +
        `Load it only in the command that needs it, e.g. \`set -a; . <file>; set +a; psql "$DATABASE_URL"\`. ` +
        `Never print, copy or commit the file or its values. ${MENTIONS}`,
      inputSchema: jsonSchema<{ credentialId: string; purpose?: string }>({
        type: 'object',
        properties: { credentialId: { type: 'string' }, purpose: PURPOSE },
        required: ['credentialId'],
      }),
      execute: async (input, { toolCallId }) => {
        const result = await credentials.env(
          input.credentialId,
          { toolCallId, toolName: 'use_credential', input },
          purposeOf(input.purpose),
        )
        return {
          credential: result.credential.name,
          details: result.credential.details,
          file: result.file,
          variables: result.variables,
          note: 'The file is removed when this thread goes idle; call use_credential again if it is gone.',
        }
      },
    }),
  }
  tools.save_credential = tool({
    description:
      `Save a secret you produced to the vault: a password you set while creating an account, an API key you generated, a password a site made you reset. ` +
      `Write the secret alone to a file first, without printing it (e.g. redirect the command that makes it), and pass the file's path: never put a secret in a tool call. ` +
      `mode create: a new credential, which only you may use until someone shares it. mode update: a new secret, and optionally a new name, username, database or notes, for one you may use; ` +
      `where a credential's secret goes (its URL, host or port) cannot be changed here. A person approves before anything is kept; the replaced secret can be restored. ` +
      `Delete the file once it is saved.`,
    inputSchema: jsonSchema<{
      mode: 'create' | 'update'
      secretFile?: string
      credentialId?: string
      kind?: 'website' | 'database' | 'api_key' | 'other'
      name?: string
      url?: string
      username?: string
      engine?: 'postgres' | 'mysql' | 'mongodb' | 'other'
      host?: string
      port?: number
      database?: string
      notes?: string
    }>({
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['create', 'update'] },
        secretFile: {
          type: 'string',
          description:
            'Path to a file holding only the secret. Required to create; optional to update.',
        },
        credentialId: { type: 'string', description: 'update: the credential to change' },
        kind: {
          type: 'string',
          enum: ['website', 'database', 'api_key', 'other'],
          description:
            'create: website (a login typed into a sign-in page), database, api_key or other',
        },
        name: { type: 'string', description: 'A short name, e.g. "Acme dashboard (support bot)"' },
        url: {
          type: 'string',
          description: "create: a website's sign-in page, or an API's base URL",
        },
        username: { type: 'string' },
        engine: { type: 'string', enum: ['postgres', 'mysql', 'mongodb', 'other'] },
        host: { type: 'string', description: "create: a database's host" },
        port: { type: 'number' },
        database: { type: 'string' },
        notes: { type: 'string', description: 'For teammates: what it is for, any limits' },
      },
      required: ['mode'],
    }),
    execute: async (input, { toolCallId }) => {
      const call = { toolCallId, toolName: 'save_credential', input }
      const defined = <T extends object>(o: T) =>
        Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''))
      if (input.mode === 'create') {
        if (!input.secretFile || !input.kind || !input.name)
          throw new Error('To create a credential, give secretFile, kind and name')
        const saved = await credentials.save(
          {
            mode: 'create',
            kind: input.kind,
            name: input.name,
            details: defined({
              url: input.url,
              username: input.username,
              engine: input.engine,
              host: input.host,
              port: input.port,
              database: input.database,
              notes: input.notes,
            }),
            secretFile: input.secretFile,
          },
          call,
        )
        return { saved, note: 'Saved. Delete the secret file now.' }
      }
      if (!input.credentialId) throw new Error('To update a credential, give its credentialId')
      if (input.url || input.host || input.port || input.engine || input.kind)
        throw new Error(
          "Where a credential's secret goes (its URL, host, port, engine) or its kind can only be changed by a person in the vault",
        )
      const saved = await credentials.save(
        {
          mode: 'update',
          credentialId: input.credentialId,
          changes: defined({
            name: input.name,
            username: input.username,
            database: input.database,
            notes: input.notes,
          }),
          ...(input.secretFile ? { secretFile: input.secretFile } : {}),
        },
        call,
      )
      return {
        saved,
        ...(input.secretFile ? { note: 'Saved. Delete the secret file now.' } : {}),
      }
    },
  })
  if (credentials.canFill)
    tools.fill_credential = tool({
      description:
        `Sign in to a website with a login from the vault: Brigade types the username and password into your current tab of that site ` +
        `(which must be on the credential's own domain) and presses Enter, so you never see the password. ` +
        `Open the sign-in page in your browser first. On a two-step sign-in, call it again on the password page. ` +
        `Never read the password back from the page. ${MENTIONS}`,
      inputSchema: jsonSchema<{ credentialId: string; submit?: boolean; purpose?: string }>({
        type: 'object',
        properties: {
          credentialId: { type: 'string' },
          submit: { type: 'boolean', description: 'Press Enter after filling (default true)' },
          purpose: PURPOSE,
        },
        required: ['credentialId'],
      }),
      execute: (input, { toolCallId }) =>
        credentials.fill(
          input.credentialId,
          input.submit ?? true,
          { toolCallId, toolName: 'fill_credential', input },
          purposeOf(input.purpose),
        ),
    })
  return tools
}

export type LibraryCaller = (call: {
  /** A save's bytes and a proposal's files are uploaded to the bucket before the hub hears of them. */
  operation: LibraryOperation
  toolCallId: string
  toolName: string
  input: unknown
}) => Promise<unknown>

/**
 * The library path library_fetch is given as: itself, its path in the teammate's mirror (on Windows
 * with backslashes, in any case), or its stand-in's.
 */
export function libraryPathOf(
  given: string,
  libraryDir: string,
  path: typeof posix = process.platform === 'win32' ? win32 : posix,
) {
  let at = given.trim()
  if (path.isAbsolute(at)) {
    const inMirror = path.relative(libraryDir, at)
    if (inMirror && !inMirror.startsWith('..') && !path.isAbsolute(inMirror)) at = inMirror
  }
  if (path === win32) at = at.replaceAll('\\', '/')
  at = at.replace(/^\/+/, '')
  return at.endsWith(STAND_IN) ? at.slice(0, -STAND_IN.length) : at
}

/**
 * The workspace's search (library, memory, past thread summaries) and, with a
 * read-write grant on the library or a folder of it, saving, moving and
 * deleting library files. The API checks the grant.
 */
export function libraryTools(options: {
  access: 'read' | 'read_write'
  /** Folders where the teammate's access differs from `access`. */
  folders?: { path: string; access: 'read' | 'read_write' }[]
  libraryDir: string
  call: LibraryCaller
  /** Reads a file the teammate wrote on this computer, as the teammate. */
  readFile: (path: string) => Promise<Buffer>
  /** Copies a file the teammate wrote, as the teammate, to be sent as it streams (save_to_library). */
  stageFile: (path: string) => Promise<StagedFile>
  /** The files in a folder on this computer, as the teammate: paths relative to it. */
  listFiles: (folder: string) => Promise<string[]>
  /** Render a design folder with this computer's Chrome: screenshots and the page's errors. */
  renderDesign: (
    folder: string,
    options: { viewports?: string[]; shots?: boolean; thumbnail?: boolean },
  ) => Promise<{ screenshots: string[]; errors: string[]; thumbnail?: string }>
  /** Tools (docs/apps.md): the thread's starter has them. */
  tools?: boolean
  /**
   * Downloads a library file kept off this computer (a video, audio, a file over 100 MB) into the
   * teammate's mirror, and gives its path there (library.ts fetch). Without it, no library_fetch.
   */
  fetchFile?: (path: string) => Promise<string>
  /** Downloads the CDN scripts save_app pins (pin-scripts.ts); the global fetch unless a test's. */
  fetch?: NonNullable<Parameters<typeof pinScripts>[1]>['fetch']
}): Record<string, Tool> {
  /** A folder's files on this computer, as paths relative to it, without dotfiles and node_modules. */
  const folderFiles = async (folder: string) =>
    (await options.listFiles(folder)).filter(
      (f) => !f.split('/').some((part) => part.startsWith('.') || part === 'node_modules'),
    )
  /**
   * Save a folder's files to the library under `path`, with a picture for each
   * design in it that has none (`''` for the folder itself). Best effort: not
   * every computer has Chrome.
   */
  const saveFolder = async (
    folder: string,
    path: string,
    files: string[],
    designs: string[],
    call: { toolCallId: string; toolName: string; input: unknown },
    onSaved?: (file: string, output: unknown) => void,
    /** Files saved with these bytes rather than as they are in the folder, or added. */
    contents?: ReadonlyMap<string, Buffer>,
  ) => {
    const sources = new Map<string, string | Buffer>(files.map((f) => [f, `${folder}/${f}`]))
    for (const [file, bytes] of contents ?? []) sources.set(file, bytes)
    for (const design of designs) {
      const at = (file: string) => (design ? `${design}/${file}` : file)
      if (sources.has(at(DESIGN_THUMBNAIL)) || !sources.has(at(DESIGN_ENTRY))) continue
      const shot = await options
        .renderDesign(design ? `${folder}/${design}` : folder, { shots: false, thumbnail: true })
        .catch(() => undefined)
      if (shot?.thumbnail) sources.set(at(DESIGN_THUMBNAIL), shot.thumbnail)
    }
    const saved: string[] = []
    for (const [file, source] of sources) {
      const bytes = typeof source === 'string' ? await options.readFile(source) : source
      try {
        const output = await options.call({
          ...call,
          operation: { name: 'save', path: `${path}/${file}`, bytes },
        })
        onSaved?.(file, output)
      } catch (error) {
        throw new Error(
          `Saved ${saved.length} of ${sources.size} files, then ${file} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      saved.push(file)
    }
    return saved.length
  }
  /**
   * When an app has too many files: the pins of its folder (a copy of the saved app keeps those of
   * earlier saves) whose name no other file of it mentions, for the teammate to remove from the
   * folder. Only named, never left out of a save here: a page may load one some other way.
   */
  const unusedPinsHint = async (folder: string, files: string[]) => {
    const pins = files.filter(isPin)
    if (!pins.length) return ''
    const mentioned = new Set<string>()
    for (const file of files.filter((f) => !isPin(f))) {
      const bytes = await options.readFile(`${folder}/${file}`).catch(() => undefined)
      if (!bytes) continue
      for (const pin of pins)
        if (bytes.includes(pin.split('/').pop()!.slice(0, 16))) mentioned.add(pin)
    }
    const unused = pins.filter((p) => !mentioned.has(p))
    return unused.length
      ? `. ${unused.length} of its pinned scripts are named by none of its other files (pinned by earlier saves): ` +
          `remove those no page loads from the folder and save again: ${unused.slice(0, 50).join(', ')}` +
          (unused.length > 50 ? '…' : '')
      : ''
  }
  const tools: Record<string, Tool> = {
    search_workspace: tool({
      description:
        `Search the workspace's shared knowledge by keywords: its document library (mirrored read-only at ${options.libraryDir}), ` +
        `the workspace, project and teammate memory, lines removed from memory (with why), and summaries of past threads, ` +
        "each with the thread's mention, to name it by in a reply. " +
        'Use it before asking a person something the team may already know.',
      inputSchema: jsonSchema<{ query: string; limit?: number }>({
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keywords; "quotes" for a phrase, -word to exclude',
          },
          limit: { type: 'number', description: 'At most this many results (default 8, up to 20)' },
        },
        required: ['query'],
      }),
      execute: async (input, { toolCallId }) => {
        const hits = (await options.call({
          operation: { name: 'search', query: input.query, limit: Math.min(input.limit ?? 8, 20) },
          toolCallId,
          toolName: 'search_workspace',
          input,
        })) as { kind: string; path: string; sessionId?: string | null; title?: string }[]
        const away = async (path: string) =>
          !!options.fetchFile &&
          !(await stat(`${options.libraryDir}/${path}`).then(
            () => true,
            () => false,
          )) &&
          (await stat(`${options.libraryDir}/${path}${STAND_IN}`).then(
            () => true,
            () => false,
          ))
        const kept = new Set(
          (
            await Promise.all(
              hits.map(async (hit) =>
                hit.kind === 'library' && (await away(hit.path)) ? hit.path : '',
              ),
            )
          ).filter(Boolean),
        )
        return hits.map((hit) =>
          hit.kind === 'library'
            ? {
                ...hit,
                file: `${options.libraryDir}/${hit.path}`,
                ...(kept.has(hit.path)
                  ? {
                      note: 'Not downloaded on this computer: call library_fetch with its path first',
                    }
                  : {}),
              }
            : // A thread named by its mention is a link people open in the dashboard.
              hit.kind === 'thread_summary' && hit.sessionId
              ? {
                  ...hit,
                  mention: formatMention({
                    kind: 'thread',
                    id: hit.sessionId,
                    label: hit.title?.replace(/^Thread: /, '') || hit.sessionId,
                  }),
                }
              : hit,
        )
      },
    }),
  }
  const fetchFile = options.fetchFile
  if (fetchFile)
    tools.library_fetch = tool({
      description:
        `Download a library file kept off this computer into your mirror at ${options.libraryDir}. Videos, audio ` +
        `and files over 100 MB are downloaded only when needed: until then a "<name>${STAND_IN}" note stands in ` +
        'for each. Once downloaded it stays as long as it is used, and goes back to its note after a week unused. ' +
        'Gives its path on this computer.',
      inputSchema: jsonSchema<{ path: string }>({
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: `Its library path (e.g. "Projects/X/videos/launch.mp4"), or its path in your mirror`,
          },
        },
        required: ['path'],
      }),
      execute: async (input) => {
        return { file: await fetchFile(libraryPathOf(input.path, options.libraryDir)) }
      },
    })
  // Any teammate may propose; an admin decides in a ticket, so nothing waits on the answer.
  tools[PROPOSE_SKILL_TOOL] = tool({
    description:
      'Propose a skill for the workspace, or a change to one: how to do a kind of work, for teammates to follow ' +
      'when the work calls for it. Write its folder on this computer first: a SKILL.md (YAML frontmatter with ' +
      '`name`, lowercase words joined by hyphens, and `description`, when to use it; then the steps) and the text ' +
      'files it points to. To change a skill, propose it whole under its name. An admin approves it in a ticket; it ' +
      'applies to threads that start after that. Do not wait for the answer.',
    inputSchema: jsonSchema<{ folder: string; reason?: string; onlyMe?: boolean }>({
      type: 'object',
      properties: {
        folder: {
          type: 'string',
          description: 'The skill folder on this computer, with its SKILL.md',
        },
        reason: {
          type: 'string',
          description:
            'For the admin: the work it comes from and why it is worth keeping, in a line or two',
        },
        onlyMe: {
          type: 'boolean',
          description:
            "A new skill for your own threads only, not every teammate's: a task a person taught you",
        },
      },
      required: ['folder'],
    }),
    execute: async (input, { toolCallId }) => {
      const folder = input.folder.replace(/\/+$/, '')
      const paths = await folderFiles(folder)
      if (!paths.includes(SKILL_ENTRY)) throw new Error(`${folder} has no ${SKILL_ENTRY}`)
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const text = (bytes: Buffer) => {
        if (bytes.includes(0)) return null
        try {
          return decoder.decode(bytes)
        } catch {
          return null
        }
      }
      const entry = text(await options.readFile(`${folder}/${SKILL_ENTRY}`))
      if (entry === null) throw new Error(`${SKILL_ENTRY} is not text`)
      const parsed = parseSkillMarkdown(entry)
      const files: { path: string; content: string; bytes: Buffer }[] = []
      const skipped: string[] = []
      for (const path of paths) {
        if (path === SKILL_ENTRY) continue
        const bytes = await options.readFile(`${folder}/${path}`)
        const content = text(bytes)
        if (content === null) skipped.push(path)
        else if (bytes.length > SKILL_FILE_MAX)
          throw new Error(
            `${path} is too large: a skill's file can be up to ${SKILL_FILE_MAX / 1024 / 1024} MB`,
          )
        else files.push({ path, content, bytes })
      }
      if (files.reduce((sum, f) => sum + f.bytes.length, 0) > SKILL_TOTAL_MAX)
        throw new Error(`The skill is too large: up to ${SKILL_TOTAL_MAX / 1024 / 1024} MB in all`)
      const skill = SkillContent.safeParse({
        name: parsed.name ?? '',
        description: parsed.description ?? '',
        instructions: parsed.instructions,
        files: files.map(({ path, content }) => ({ path, content })),
      })
      if (!skill.success)
        throw new Error(
          `Not a skill yet: ${skill.error.issues.map((i) => `${i.path.join('.') || 'skill'}: ${i.message}`).join('; ')}`,
        )
      const result = (await options.call({
        operation: {
          name: 'skill_proposal',
          // Its files go to the bucket first; the proposal names them by their SHA-256.
          proposal: {
            skill: { ...skill.data, files: [] },
            reason: input.reason?.trim().slice(0, 1000) ?? '',
            teammateOnly: input.onlyMe === true,
          },
          files: files.map(({ path, bytes }) => ({ path, bytes })),
        },
        toolCallId,
        toolName: PROPOSE_SKILL_TOOL,
        input,
      })) as { ticketId: string; change: boolean }
      return {
        ...result,
        name: skill.data.name,
        files: files.length,
        ...(skipped.length > 0 ? { skipped: `Left out (not text): ${skipped.join(', ')}` } : {}),
        status:
          'Proposed. An admin approves it in a ticket; it applies to threads that start after that. Go on with your work.',
      }
    },
  })
  if (options.access === 'read_write' || options.folders?.some((f) => f.access === 'read_write')) {
    tools.save_to_library = tool({
      description:
        `Add a file to the workspace's document library, or replace the one at that path, so the team and other teammates can use it. ` +
        `Write the file on this computer first, then pass its path. The library copy at ${options.libraryDir} is read-only; it updates shortly after. ` +
        `To change a file already there, start from that library copy: people and other threads change library files, ` +
        `and a save over a change you have not seen is refused, with the file as it is now.`,
      inputSchema: jsonSchema<{ file: string; path: string; base?: string }>({
        type: 'object',
        properties: {
          file: {
            type: 'string',
            description:
              'The file on this computer (absolute, or relative to your working directory)',
          },
          path: {
            type: 'string',
            description: 'Where it goes in the library, e.g. "guides/refunds.md"',
          },
          base: {
            type: 'string',
            description:
              'After a refused save: the SHA-256 it gave, once your file is the text it gave with your change on it. Saved only if the library file is still that one',
          },
        },
        required: ['file', 'path'],
      }),
      execute: async (input, { toolCallId }) => {
        const file = await options.stageFile(input.file)
        return options.call({
          operation: {
            name: 'save',
            path: input.path,
            file,
            guard: true,
            ...(input.base ? { base: input.base } : {}),
          },
          toolCallId,
          toolName: 'save_to_library',
          input,
        })
      },
    })
    tools.move_in_library = tool({
      description:
        `Move or rename a file in the workspace's library, or a folder with everything in it. ` +
        `Refused when something is already at the new path. Documents and memory that name the old path keep it: update those that matter.`,
      inputSchema: jsonSchema<{ path: string; to: string }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Its library path, e.g. "guides/refunds.md"' },
          to: {
            type: 'string',
            description: 'Its whole new path, e.g. "guides/billing/refunds.md"',
          },
        },
        required: ['path', 'to'],
      }),
      execute: (input, { toolCallId }) =>
        options.call({
          operation: { name: 'move', path: input.path, to: input.to },
          toolCallId,
          toolName: 'move_in_library',
          input,
        }),
    })
    tools.delete_from_library = tool({
      description:
        `Put a file of the workspace's library, or a folder with everything in it, in the library's trash, ` +
        `where a person can restore it for ${TRASH_DAYS} days. Delete only what a person asked you to, ` +
        `or what you saved yourself and nobody needs any more (a draft, a copy, a note that only points elsewhere).`,
      inputSchema: jsonSchema<{ path: string }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Its library path, e.g. "guides/old-refunds.md"' },
        },
        required: ['path'],
      }),
      execute: (input, { toolCallId }) =>
        options.call({
          operation: { name: 'delete', path: input.path },
          toolCallId,
          toolName: 'delete_from_library',
          input,
        }),
    })
    tools.save_design = tool({
      description:
        `Save a design (a page, screen, prototype, slide or one-pager) to the library, where people view and comment on it. ` +
        `Make it in a folder on this computer with ${DESIGN_ENTRY} and ${DESIGN_MANIFEST} at its top, then pass the folder. ` +
        `Every file in it is saved; saving again replaces them. People edit saved designs by hand: a save over their ` +
        `edits is refused once, saying what to do.`,
      inputSchema: jsonSchema<{ folder: string; path: string; overwrite?: boolean }>({
        type: 'object',
        properties: {
          folder: {
            type: 'string',
            description:
              'The folder on this computer (absolute, or relative to your working directory)',
          },
          path: {
            type: 'string',
            description: `Where it goes in the library, ending in "${DESIGN_SUFFIX}", e.g. "acme/pricing-page${DESIGN_SUFFIX}"`,
          },
          overwrite: {
            type: 'boolean',
            description:
              'Save even though a person edited the saved design since you last saved it: only when your files were made from the library copy that has their edits',
          },
        },
        required: ['folder', 'path'],
      }),
      execute: async (input, { toolCallId }) => {
        const path = input.path.replace(/\/+$/, '')
        if (!path.endsWith(DESIGN_SUFFIX) || path.split('/').pop() === DESIGN_SUFFIX)
          throw new Error(`The library path must end in "<name>${DESIGN_SUFFIX}"`)
        const files = await folderFiles(input.folder)
        for (const needed of [DESIGN_ENTRY, DESIGN_MANIFEST])
          if (!files.includes(needed)) throw new Error(`The folder has no ${needed} at its top`)
        if (files.length > DESIGN_FILES_MAX)
          throw new Error(
            `A design can have up to ${DESIGN_FILES_MAX} files; this folder has ${files.length}`,
          )
        const folder = input.folder.replace(/\/+$/, '')
        const manifest = await options
          .readFile(`${folder}/${DESIGN_MANIFEST}`)
          .then((bytes) => DesignManifest.safeParse(JSON.parse(bytes.toString('utf8'))).data)
          .catch(() => undefined)
        const missing = (manifest?.boards ?? []).filter((b) => !files.includes(b.file))
        if (missing.length)
          throw new Error(
            `${DESIGN_MANIFEST} lists boards whose page is not in the folder: ${missing.map((b) => b.file).join(', ')}`,
          )
        if (!input.overwrite) {
          // Before saving anything: a person may have changed the saved design on its canvas.
          const edited = (await options
            .call({
              operation: { name: 'design_edits', path },
              toolCallId,
              toolName: 'save_design',
              input,
            })
            // An API from before canvases does not know the question: nobody edited by hand.
            .catch(() => [])) as DesignPersonEdit[]
          const overwritten = edited.filter((e) => files.includes(e.file))
          if (overwritten.length)
            throw new Error(
              `${overwritten.map((e) => `${e.by} edited \`${e.file}\``).join(', ')} on the canvas after you last saved ` +
                `${overwritten.length > 1 ? 'them' : 'it'}. Copy the library's copy (${options.libraryDir}/${path}/) into your ` +
                'folder and make your change on it, then save. If your files were made from that copy, save again with overwrite: true. Nothing was saved.',
            )
        }
        const saved = await saveFolder(folder, path, files, [''], {
          toolCallId,
          toolName: 'save_design',
          input,
        })
        return { path, files: saved }
      },
    })
    tools.save_design_system = tool({
      description:
        'Save a design system to the library and register it, so teammates follow it in their designs. ' +
        `Make it in a folder on this computer: ${DESIGN_SYSTEM_README} (the rules), ${DESIGN_SYSTEM_TOKENS} (the tokens), ` +
        `assets/ and ${DESIGN_SYSTEM_PREVIEW}/ (a design that shows it), then pass the folder. Every file in it is saved. ` +
        'Saving again with the same name replaces its files and updates it; what you leave out keeps its value.',
      inputSchema: jsonSchema<{
        folder: string
        path: string
        name: string
        description?: string
        default?: boolean
        repositories?: string[]
        folders?: string[]
      }>({
        type: 'object',
        properties: {
          folder: {
            type: 'string',
            description:
              'The folder on this computer (absolute, or relative to your working directory)',
          },
          path: {
            type: 'string',
            description: 'Its library folder, e.g. "design-systems/acme"',
          },
          name: { type: 'string', description: 'What designs name it, e.g. "acme"' },
          description: {
            type: 'string',
            description: 'One line: the product or brand it is for',
          },
          default: {
            type: 'boolean',
            description:
              "Use it where no other applies. Default: yes for the workspace's first design system",
          },
          repositories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Work in these repositories (owner/name) follows it',
          },
          folders: {
            type: 'array',
            items: { type: 'string' },
            description: 'Designs saved in these library folders follow it',
          },
        },
        required: ['folder', 'path', 'name'],
      }),
      execute: async (input, { toolCallId }) => {
        const path = input.path.replace(/\/+$/, '')
        if (designFolderOf(path))
          throw new Error(
            `A design system's library path is a plain folder, not one ending in "${DESIGN_SUFFIX}"`,
          )
        const files = await folderFiles(input.folder)
        for (const needed of [DESIGN_SYSTEM_README, DESIGN_SYSTEM_TOKENS])
          if (!files.includes(needed)) throw new Error(`The folder has no ${needed} at its top`)
        if (files.length > DESIGN_SYSTEM_FILES_MAX)
          throw new Error(
            `A design system can have up to ${DESIGN_SYSTEM_FILES_MAX} files; this folder has ${files.length}`,
          )
        const folder = input.folder.replace(/\/+$/, '')
        const designs = [...new Set(files.map((f) => designFolderOf(f)).filter((d) => d != null))]
        const call = { toolCallId, toolName: 'save_design_system', input }
        const saved = await saveFolder(folder, path, files, designs, call)
        const registered = await options.call({
          ...call,
          operation: {
            name: 'design_system',
            designSystem: {
              name: input.name,
              path,
              ...(input.description !== undefined ? { description: input.description } : {}),
              ...(input.default !== undefined ? { isDefault: input.default } : {}),
              ...(input.repositories ? { repositories: input.repositories } : {}),
              ...(input.folders ? { folders: input.folders } : {}),
            },
          },
        })
        return {
          ...(registered as object),
          files: saved,
          ...(designs.includes(DESIGN_SYSTEM_PREVIEW)
            ? { preview: `${path}/${DESIGN_SYSTEM_PREVIEW}` }
            : {}),
        }
      },
    })
    if (options.tools) {
      tools.save_app = tool({
        description:
          'Save an app (a small web app people use in Brigade: a dashboard, a review board, a tracker) to the library. ' +
          `Make it in a folder on this computer with ${TOOL_ENTRY} and ${TOOL_MANIFEST} at its top, then pass the folder. ` +
          'Every file in it is saved; saving again replaces them. Read the `brigade-apps` skill first.',
        inputSchema: jsonSchema<{ folder: string; path: string }>({
          type: 'object',
          properties: {
            folder: {
              type: 'string',
              description:
                'The folder on this computer (absolute, or relative to your working directory)',
            },
            path: {
              type: 'string',
              description: `Where it goes in the library, ending in "${TOOL_SUFFIX}", e.g. "acme/clip-review${TOOL_SUFFIX}"`,
            },
          },
          required: ['folder', 'path'],
        }),
        execute: async (input, { toolCallId }) => {
          const path = input.path.replace(/\/+$/, '')
          if (toolFolderOf(path) !== path)
            throw new Error(`The library path must end in "<name>${TOOL_SUFFIX}"`)
          const files = await folderFiles(input.folder)
          if (!files.includes(TOOL_ENTRY))
            throw new Error(`The folder has no ${TOOL_ENTRY} at its top`)
          if (!files.includes(TOOL_MANIFEST))
            throw new Error(`The folder has no ${TOOL_MANIFEST} at its top`)
          const folder = input.folder.replace(/\/+$/, '')
          if (files.length > TOOL_FILES_MAX)
            throw new Error(
              `An app can have up to ${TOOL_FILES_MAX} files; this folder has ${files.length}` +
                (await unusedPinsHint(folder, files)),
            )
          const manifest = await options
            .readFile(`${folder}/${TOOL_MANIFEST}`)
            .then((bytes) => ToolManifest.safeParse(JSON.parse(bytes.toString('utf8'))))
            .catch((error: unknown) => ({ success: false as const, error }))
          if (!manifest.success)
            throw new Error(
              `${TOOL_MANIFEST} is not valid: ${errorMessage(manifest.error)}. Nothing was saved.`,
            )
          // Its CDN scripts, pinned: its page runs only scripts from its own files. Each page read
          // in turn, and kept only when its tags are rewritten.
          const pinning = await pinScripts(
            files.filter(isPage).map((file) => ({
              file,
              read: () => options.readFile(`${folder}/${file}`),
            })),
            // The library takes paths of up to 500 characters.
            { fetch: options.fetch, pathMax: 500 - path.length - 1 },
          )
          const contents = new Map<string, Buffer>(pinning.files)
          for (const [file, html] of pinning.pages) contents.set(file, Buffer.from(html, 'utf8'))
          // Every file of the folder is saved, its pins too: nothing a page may load is left out.
          const sent = files
          const pins = [...pinning.files.keys()]
          const added = pins.filter((f) => !sent.includes(f))
          if (sent.length + added.length > TOOL_FILES_MAX)
            throw new Error(
              `An app can have up to ${TOOL_FILES_MAX} files; with its ${added.length} pinned scripts this one has ${sent.length + added.length}` +
                (await unusedPinsHint(folder, files)),
            )
          let mention: string | undefined
          const saved = await saveFolder(
            folder,
            path,
            // Its pinned scripts first: a page never points to one not saved yet.
            [...pins, ...sent.filter((f) => !pins.includes(f))],
            [''],
            { toolCallId, toolName: 'save_app', input },
            (file, output) => {
              // Its page's mention, labelled with the app: it opens the app from your reply.
              const id = /\(document:([^)\s]+)\)/.exec(
                String((output as { mention?: unknown } | null)?.mention ?? ''),
              )?.[1]
              if (file === TOOL_ENTRY && id) mention = `@[${path}](document:${id})`
            },
            contents,
          )
          // Scripts pinned by an earlier save that this one neither has nor pins: named, never
          // removed here, since a page saved before and not this time may still load one.
          const kept = new Set([...files, ...pins])
          const unused = (
            await options
              .listFiles(`${options.libraryDir}/${path}/${PINNED_FOLDER}`)
              .catch(() => [] as string[])
          )
            .map((name) => `${PINNED_FOLDER}/${name}`)
            .filter((file) => !kept.has(file))
          const apps = manifest.data.apps ?? []
          return {
            path,
            files: saved,
            ...(mention ? { mention } : {}),
            ...(pinning.pinned.length
              ? {
                  pinned:
                    `Its CDN scripts were saved in its ${PINNED_FOLDER}/ folder, and its pages load them from there ` +
                    `(the folder on this computer is as it was): ${pinning.pinned.map((p) => `${p.url} → ${p.file}`).join('; ')}. ` +
                    'Each save downloads them again: a script that changed since makes the app ask again for its accounts.',
                }
              : {}),
            ...(unused.length
              ? {
                  pinnedBefore:
                    `In its ${PINNED_FOLDER}/ folder in the library, and neither in the folder on this computer nor pinned by this save: ${unused.join(', ')}. ` +
                    'Saving never removes them, since a page may still load one.',
                }
              : {}),
            ...(pinning.unscanned.length
              ? {
                  notScanned: pinning.unscanned.map((u) => `${u.file}: ${u.why}`).join('; '),
                }
              : {}),
            ...(pinning.unpinned.length
              ? {
                  notPinned:
                    'These scripts were left as they were, and will not load in the app, which runs only its own files: ' +
                    pinning.unpinned.map((u) => `${u.url} (${u.why})`).join('; ') +
                    '. Copy each one into the folder and load it with a relative src, or point to a single-file build and save again.',
                }
              : {}),
            ...(apps.length
              ? {
                  accounts:
                    `It asks for ${apps.map((a) => a.kind).join(', ')}: a person attaches an account of each from the app's ` +
                    'Accounts button. Its calls to an account wait until then, and again after each save that changes it.',
                }
              : {}),
          }
        },
      })
      tools.read_app_state = tool({
        description:
          'Read the state an app in the library keeps: its shared keys, and the own keys of the person this thread works for ' +
          '(what they picked, rated or noted in it). Read only.',
        inputSchema: jsonSchema<{ path: string }>({
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: `The app's library path, ending in "${TOOL_SUFFIX}"`,
            },
          },
          required: ['path'],
        }),
        execute: (input, { toolCallId }) =>
          options.call({
            operation: { name: 'tool_state', path: input.path.replace(/\/+$/, '') },
            toolCallId,
            toolName: 'read_app_state',
            input,
          }),
      })
    }
    tools.check_design = tool({
      description:
        'Render a design (or app) folder on this computer with Chrome, before you hand it over: screenshots at its viewports ' +
        '(one per slide for a deck) and the errors its page logged (scripts, files that failed to load). ' +
        'Open the screenshots to look at them, fix what is off, and check again.',
      inputSchema: jsonSchema<{ folder: string; viewports?: ('desktop' | 'tablet' | 'mobile')[] }>({
        type: 'object',
        properties: {
          folder: {
            type: 'string',
            description: `The design folder on this computer, with ${DESIGN_ENTRY} at its top`,
          },
          viewports: {
            type: 'array',
            items: { type: 'string', enum: ['desktop', 'tablet', 'mobile'] },
            description: `Default: those in ${DESIGN_MANIFEST}, else desktop and mobile`,
          },
        },
        required: ['folder'],
      }),
      execute: async (input) => {
        const result = await options.renderDesign(input.folder, {
          ...(input.viewports ? { viewports: input.viewports } : {}),
        })
        return {
          screenshots: result.screenshots,
          errors: result.errors.length ? result.errors : 'none',
          next: 'Open each screenshot file to look at it.',
        }
      },
    })
  }
  return tools
}

// Same evidence on a new assignment and a continuation. The child still needs a complete brief.
const reworkSchema: JSONSchema7 = {
  type: 'object',
  description:
    'Include for child assignments from the first attempt. Omit for ordinary messages. No secrets. ' +
    'Compare history and reports, including A-B-A. A failed dispatch is no trial. If repeating ' +
    'ineffective work, rethink it yourself. Change the method or show a real change in inputs or ' +
    'evidence. Rewording or switching assignees alone changes nothing. If still stuck, pause only ' +
    'this issue and report attempts, evidence, blocker and recommendation.',
  properties: {
    issue: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: 'Stable task or defect key',
    },
    method: {
      type: 'string',
      minLength: 1,
      maxLength: 500,
      description: 'Stable action or hypothesis. Reuse for the same approach.',
    },
    basis: {
      type: 'string',
      minLength: 1,
      maxLength: 1000,
      description:
        'Actual input, artifact revision or relevant evidence. No timestamps or round numbers.',
    },
    previous: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: 'What ran, its result and why it failed, or first attempt',
    },
    check: {
      type: 'string',
      minLength: 1,
      maxLength: 1000,
      description: 'What distinguishes this attempt and how to test it',
    },
  },
  required: ['issue', 'method', 'basis', 'previous', 'check'],
  additionalProperties: false,
}

/**
 * Threads it starts at the top, and writes in later (docs/hand-offs.md): start_thread hands a goal
 * of its own, or work another teammate carries through, to a thread in the sidebar; message_thread
 * writes in one it started, or in one of its children. The API checks every call. A playbook's run
 * starts none outside it: what started it is untrusted, and a thread outside the run has none of
 * its limits. It writes only in its own children.
 */
export function startedThreadTools(
  call: ScheduleCaller,
  options: {
    playbook: boolean
    top?: boolean
    chat?: boolean
    draft?: (threadId: string, text: string, batch: DraftBatch) => string
  },
): Record<string, Tool> {
  const message = (description: string, threadId: string) =>
    tool({
      description,
      inputSchema: jsonSchema<{ threadId: string; text: string; rework?: ReworkPlan; requestIds?: number[]; draftBatch?: DraftBatch }>({
        type: 'object',
        properties: {
          ...(options.chat ? { requestIds: requestIdsField } : {}),
          threadId: { type: 'string', description: threadId },
          text: { type: 'string', description: 'The message, in Markdown' },
          rework: reworkSchema,
          ...(options.draft ? {
            draftBatch: {
              type: 'object' as const,
              description: 'For an enrolled author continuing an approved batch of new drafts only. Give the exact new folder name and complete relative file list. No paths outside this assignment, overwrites or helper files. Delivered to the original writer for per-file checks.',
              additionalProperties: false,
              required: ['folder', 'files'],
              properties: {
                folder: { type: 'string' as const },
                files: { type: 'array' as const, minItems: 1, maxItems: 32, uniqueItems: true, items: { type: 'string' as const } },
              },
            },
          } : {}),
        },
        required: ['threadId', 'text'],
      }),
      execute: (input, { toolCallId }) => {
        let text = input.text
        if (input.draftBatch !== undefined) {
          if (!options.draft || options.chat || options.playbook)
            throw new Error('This thread cannot dispatch an author batch')
          text = options.draft(input.threadId, text, input.draftBatch)
        }
        return call({
          operation: {
            name: 'message_thread',
            threadId: input.threadId,
            text,
            ...(input.rework !== undefined ? { rework: input.rework } : {}),
            ...(options.chat && input.requestIds ? { requestIds: input.requestIds } : {}),
          },
          toolCallId,
          toolName: 'message_thread',
          input,
        })
      },
    })
  if (options.playbook || options.chat)
    return {
      message_thread: message(
        'Write in one of your child threads (threadId, from list_children), which carries on and reports to you ' +
          'again. Nowhere else.',
        'One of your child threads',
      ),
    }
  // The chief starts no thread at the top: work it hands over is a child thread (start_child), which
  // reports back here when done. A thread at the top would report to nobody.
  if (options.top === false)
    return {
      message_thread: message(
        'Write in another thread: one of your child threads (from list_children), which carries on and reports ' +
          'to you again, or another thread you work in (one a person gave you, such as a thread a message or ' +
          'search_workspace names), where its teammate reads it and answers there. Nowhere else. To talk to a ' +
          'person, open a ticket instead.',
        'One of your child threads, or another thread you work in',
      ),
    }
  return {
    start_thread: tool({
      description:
        'Start work in a thread of its own, at the top: in the sidebar, on this computer and the accounts of the ' +
        'person in this thread, for whoever asked here. For a goal of yours that came up here but is not this ' +
        "thread's work (leave teammate out), or work another teammate takes on and carries through (teammate). " +
        'Not for work whose result must come back here: that is start_child. The thread does not see this ' +
        'conversation: write a brief that stands alone (the goal, what done looks like, where the specs are). ' +
        'With lines of a list (list and items), it works on them, as when a person hands lines over. One goal is ' +
        'one thread and one deliverable, however big: never a thread per step. It goes in the project you set, ' +
        "else the list's, else this thread's.",
      inputSchema: jsonSchema<{
        title: string
        brief: string
        teammate?: string
        project?: string
        list?: string
        items?: string[]
      }>({
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short and plain, e.g. "Add CSV export to billing"',
          },
          brief: { type: 'string', description: 'The work, standing alone' },
          teammate: {
            type: 'string',
            description: 'Who does it: a teammate id or name, never a person. Unset: you.',
          },
          project: {
            type: 'string',
            description:
              'The project it belongs to: its id or name from your instructions, or "none" for no project.',
          },
          list: { type: 'string', description: "A list's library path, with items" },
          items: {
            type: 'array',
            items: { type: 'string' },
            description:
              "Lines of the list it works on: each line's id, or its text (all of it, or enough of its start to be the only one)",
          },
        },
        required: ['title', 'brief'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'start_thread',
            title: input.title,
            brief: input.brief,
            ...(input.teammate ? { teammate: input.teammate } : {}),
            ...(input.project ? { project: input.project === 'none' ? null : input.project } : {}),
            ...(input.list ? { list: input.list } : {}),
            ...(input.items?.length ? { items: input.items } : {}),
          },
          toolCallId,
          toolName: 'start_thread',
          input,
        }),
    }),
    message_thread: message(
      'Write in another thread: one you started (start_thread) or another thread you work in (one a person gave ' +
        'you, such as a thread a message or search_workspace names), where its teammate reads it and answers ' +
        'there; or one of your child threads (from list_children), which carries on and reports to you again. ' +
        'Nowhere else. To talk to a person, open a ticket instead.',
      'A thread you started, another thread you work in, or one of your child threads',
    ),
  }
}

export type ScheduleCaller = (call: {
  operation: ScheduleOperation
  toolCallId: string
  toolName: string
  input: unknown
}) => Promise<unknown>

const CRON =
  'Five-field cron: minute hour day-of-month month day-of-week, e.g. "0 9 * * 1-5" for 09:00 on weekdays, ' +
  '"30 7 * * 1" for 07:30 on Mondays, "0 */2 * * *" every two hours. Runs at least 5 minutes apart.'
const TIMEZONE =
  'IANA timezone the hours are in, e.g. "Europe/Paris". Use the person\'s if you know it.'
const SCHEDULE_MODEL =
  'The model its runs start on instead of your own, by id: only when the person asks for one. ' +
  `One of: ${scheduleModelIds().join(', ')}.`
const SCHEDULE_EFFORT =
  'How hard its runs think instead of the default: only when the person asks for it.'
const EFFORT_IDS = EFFORTS.map((e) => e.id)

/**
 * Chief for the person (docs/chief-answers.md). In its daily pass, the thread Brigade starts for
 * it: answer a question in the person's name, try a failed thread again, and report what is left
 * to them. Elsewhere: their rules, written with them.
 */
export function chiefTools(
  call: ScheduleCaller,
  options: { pass: boolean; acts?: boolean },
): Record<string, Tool> {
  if (!options.pass)
    return {
      chief_rules: tool({
        description:
          "Save the person's rules for their teammates, whole, once they agreed to them: short lines in their words " +
          'that settle what they would otherwise be asked. Every teammate working for them reads them. An empty text ' +
          'clears them.',
        inputSchema: jsonSchema<{ rules: string }>({
          type: 'object',
          properties: {
            rules: {
              type: 'string',
              description: 'The rules, whole, one per line (at most 4000 characters)',
            },
          },
          required: ['rules'],
        }),
        execute: (input, { toolCallId }) =>
          call({
            operation: { name: 'chief_rules', rules: input.rules },
            toolCallId,
            toolName: 'chief_rules',
            input,
          }),
      }),
    }
  const pass = {
    chief_answer: tool({
      description:
        "Answer a question item of your brief in the person's name, when one of their rules plainly settles it: the " +
        'teammate gets the answer as their click, with why and the rule.',
      inputSchema: jsonSchema<{ item: number; option: number; reason: string; rule: string }>({
        type: 'object',
        properties: {
          item: { type: 'number', description: 'The question, by its number in your brief' },
          option: { type: 'number', description: 'The answer, by its number (1 for the first)' },
          reason: { type: 'string', description: 'Why, in a line the person reads' },
          rule: { type: 'string', description: 'Their rule that settles it, in their words' },
        },
        required: ['item', 'option', 'reason', 'rule'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'chief_answer',
            item: Math.round(input.item),
            option: Math.round(input.option),
            reason: input.reason,
            rule: input.rule,
          },
          toolCallId,
          toolName: 'chief_answer',
          input,
        }),
    }),
    chief_retry: tool({
      description:
        "Try a failed item's turn again, when its error looks passing (a timeout, a lost connection, a limit since reset).",
      inputSchema: jsonSchema<{ item: number; reason: string }>({
        type: 'object',
        properties: {
          item: { type: 'number', description: 'The failed thread, by its number in your brief' },
          reason: { type: 'string', description: 'Why it may go through now, in a line' },
        },
        required: ['item', 'reason'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'chief_retry', item: Math.round(input.item), reason: input.reason },
          toolCallId,
          toolName: 'chief_retry',
          input,
        }),
    }),
    chief_report: tool({
      description:
        'Once, last: what is still theirs (each with what you would do), what you noticed across their threads, and ' +
        'new rules worth proposing from their recent answers. Then end your turn without a reply.',
      inputSchema: jsonSchema<{
        decisions?: { item: number; recommendation: string; option?: number; rule?: string }[]
        notes?: { item?: number; text: string }[]
        rules?: { line: string; why: string }[]
      }>({
        type: 'object',
        properties: {
          decisions: {
            type: 'array',
            description: 'What is still theirs to decide',
            items: {
              type: 'object',
              properties: {
                item: { type: 'number', description: 'By its number in your brief' },
                recommendation: { type: 'string', description: 'What you would do, in a line' },
                option: {
                  type: 'number',
                  description: 'For a question: the answer you would pick, by its number',
                },
                rule: {
                  type: 'string',
                  description:
                    'For a question: their rule your pick goes by, in their words; leave it out when none settles it',
                },
              },
              required: ['item', 'recommendation'],
            },
          },
          notes: {
            type: 'array',
            description: 'What you see across their threads that they would want to know',
            items: {
              type: 'object',
              properties: {
                item: { type: 'number', description: 'The item it is about, if one' },
                text: { type: 'string', description: 'In a line or two' },
              },
              required: ['text'],
            },
          },
          rules: {
            type: 'array',
            description: 'At most three new rules from their recent answers',
            items: {
              type: 'object',
              properties: {
                line: {
                  type: 'string',
                  description: 'The rule, one line, in their language and words',
                },
                why: { type: 'string', description: 'The answers it comes from, in a line' },
              },
              required: ['line', 'why'],
            },
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'chief_report',
            decisions: (input.decisions ?? []).map((d) => ({
              item: Math.round(d.item),
              recommendation: d.recommendation,
              ...(d.option !== undefined ? { option: Math.round(d.option) } : {}),
              ...(d.rule?.trim() ? { rule: d.rule.trim() } : {}),
            })),
            notes: (input.notes ?? []).map((n) => ({
              ...(n.item !== undefined ? { item: Math.round(n.item) } : {}),
              text: n.text,
            })),
            rules: input.rules ?? [],
          },
          toolCallId,
          toolName: 'chief_report',
          input,
        }),
    }),
  }
  // While it only recommends (no chief_acts), its report is its one way out.
  return options.acts ? pass : { chief_report: pass.chief_report }
}

/**
 * Lists (docs/lists.md): checklist lines of library Markdown files that work is attached to.
 * A line work is attached to has an id, in a marker at its end (`<!-- item:<id> -->`); the API
 * changes the file itself, credited to this thread, within the teammate's library access.
 */
export function listTools(call: ScheduleCaller): Record<string, Tool> {
  const item = {
    type: 'string',
    description: "A line's id, or its text (all of it, or enough of its start to be the only one)",
  } as const
  return {
    list_items: tool({
      description:
        'Read a list: the checklist lines of a Markdown file of the library, each ticked or not, with its id when ' +
        'work is attached to it, the threads and pull requests on it, and the library paths of the files under it. ' +
        'Without a path: the items this thread works on.',
      inputSchema: jsonSchema<{ path?: string }>({
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The file\'s library path, e.g. "Projects/Acme/launch.md"',
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'list_items', ...(input.path ? { path: input.path } : {}) },
          toolCallId,
          toolName: 'list_items',
          input,
        }),
    }),
    link_items: tool({
      description:
        'Attach lines of a list to this thread, as the items you work on: they show this thread on their line, ' +
        'and you get their ids for complete_item and for the items of the pull request you open. Use it when you ' +
        'take on lines the person named that are not yet your items.',
      inputSchema: jsonSchema<{ path: string; items: string[] }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: "The list's library path" },
          items: { type: 'array', items: item, minItems: 1 },
        },
        required: ['path', 'items'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'link_items', path: input.path, items: input.items },
          toolCallId,
          toolName: 'link_items',
          input,
        }),
    }),
    complete_item: tool({
      description:
        'Tick a line of a list once its work is really done: each point of what done means for it checked, ' +
        'with what shows it in the note after it (e.g. "Sitemap read by Google, 7 URLs, 31 Oct"). Brigade ' +
        'changes the file, credited to you. For work a pull request finishes, name the item in that pull ' +
        "request's items.closes instead: it is ticked when merged. When whether it is done is a matter of " +
        'judgment (a video, copy, a design), do not tick it: show it to the person and let them tick it. Never ' +
        'tick what is only partly done: add_item what remains of it (remainsOf) instead.',
      inputSchema: jsonSchema<{ item: string; path?: string; note: string }>({
        type: 'object',
        properties: {
          item,
          path: {
            type: 'string',
            description: "The list's library path; needed when naming the line by its text",
          },
          note: {
            type: 'string',
            description:
              'What shows it is done, in a few words after the line, e.g. "Neon PITR set to 7 days, 29 Oct"',
          },
        },
        required: ['item', 'note'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'complete_item',
            item: input.item,
            ...(input.path ? { path: input.path } : {}),
            note: input.note,
          },
          toolCallId,
          toolName: 'complete_item',
          input,
        }),
    }),
    add_item: tool({
      description:
        'Add a line to a list, attached to this thread: what remains of an item (remainsOf: nested under it, ' +
        'which Brigade ticks once all its remaining lines are ticked), or a follow-up the work showed (after a ' +
        'line, nested under it with nested: true, at the end of a section by its heading, or at the end of the ' +
        "file). Write it as the list's other lines are written, in their language.",
      inputSchema: jsonSchema<{
        path: string
        text: string
        after?: string
        nested?: boolean
        section?: string
        remainsOf?: string
      }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: "The list's library path" },
          text: { type: 'string', description: 'The line, without its checkbox' },
          after: { ...item, description: `The line it follows. ${item.description}` },
          nested: { type: 'boolean', description: 'Under the line `after`, as part of it' },
          section: {
            type: 'string',
            description: 'A heading of the file, to add it at the end of that section',
          },
          remainsOf: {
            ...item,
            description: `The item this line is what remains of, in the same list. ${item.description}`,
          },
        },
        required: ['path', 'text'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'add_item',
            path: input.path,
            text: input.text,
            ...(input.after ? { after: input.after } : {}),
            ...(input.nested ? { nested: true } : {}),
            ...(input.section ? { section: input.section } : {}),
            ...(input.remainsOf ? { remainsOf: input.remainsOf } : {}),
          },
          toolCallId,
          toolName: 'add_item',
          input,
        }),
    }),
  }
}

/**
 * Wake-ups alone, in a child thread a teammate started (wakesInChild): it checks on something
 * later, and reports from the turn one brings. The API checks the thread too (mayWake).
 */
export function wakeupTools(call: ScheduleCaller): Record<string, Tool> {
  const { set_wakeup, list_wakeups, cancel_wakeup } = scheduleTools(call)
  return { set_wakeup: set_wakeup!, list_wakeups: list_wakeups!, cancel_wakeup: cancel_wakeup! }
}

/**
 * Schedules: the teammate prompted with the same instructions on a cron
 * schedule, on the thread starter's accounts. The API checks the thread (a
 * member's, not a trigger's or a schedule's) and whose schedules they are.
 */
const QUIET =
  'Silent: true keeps runs of their own out of the sidebar, Today and notifications, shown only once a ' +
  'person takes part or a run needs one (a ticket); its failures still reach the person. false: back in ' +
  'the sidebar.'

export function scheduleTools(call: ScheduleCaller): Record<string, Tool> {
  return {
    create_schedule: tool({
      description:
        'Set up recurring work: you are prompted with these instructions on a schedule, each run in a fresh ' +
        'thread on the accounts of the person in this thread. Use it when the person asks for something to happen ' +
        'repeatedly or at set times ("every morning", "each Monday", "daily at 6pm"). Each run starts with no memory ' +
        'of this conversation, so write instructions that stand alone: the inputs by name (repositories, mailboxes, ' +
        'documents, searches), the steps, where the result goes (an email, a pull request, the library) and when to ' +
        'open a ticket instead. By default each run is a child thread of this one: it reports here and wakes you ' +
        'only when it has something to say, so follow-ups of this conversation (watch a fix, a release, a reply) ' +
        'come back here. attachToThread false makes runs stand alone in the sidebar, for reports of their own ' +
        '(a weekly digest); with quiet true too, they stay out of the sidebar (upkeep such as sorting an inbox), ' +
        'shown only once a person takes part or a run needs one. Do not ask first; create it, then tell the ' +
        'person in one line when it runs.',
      inputSchema: jsonSchema<{
        title: string
        instructions: string
        cron: string
        timezone?: string
        attachToThread?: boolean
        quiet?: boolean
        model?: string
        effort?: Effort
      }>({
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short, e.g. "Weekly PR digest"' },
          instructions: { type: 'string', description: 'What to do on each run, standing alone' },
          cron: { type: 'string', description: CRON },
          timezone: { type: 'string', description: TIMEZONE },
          attachToThread: {
            type: 'boolean',
            description:
              'true (default): each run reports to this thread as its child. false: runs are threads of their own.',
          },
          quiet: { type: 'boolean', description: QUIET },
          model: { type: 'string', description: SCHEDULE_MODEL },
          effort: { type: 'string', enum: EFFORT_IDS, description: SCHEDULE_EFFORT },
        },
        required: ['title', 'instructions', 'cron'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'create',
            title: input.title,
            instructions: input.instructions,
            cron: input.cron,
            ...(input.timezone ? { timezone: input.timezone } : {}),
            ...(input.attachToThread !== undefined ? { attachToThread: input.attachToThread } : {}),
            ...(input.quiet !== undefined ? { quiet: input.quiet } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
          },
          toolCallId,
          toolName: 'create_schedule',
          input,
        }),
    }),
    list_schedules: tool({
      description:
        'List your schedules on the accounts of the person in this thread: id, title, cron, timezone, ' +
        'whether paused, the next runs.',
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: (input, { toolCallId }) =>
        call({ operation: { name: 'list' }, toolCallId, toolName: 'list_schedules', input }),
    }),
    update_schedule: tool({
      description:
        'Change one of your schedules when the person asks: its title, instructions, timing, model or effort, ' +
        'make its runs silent (quiet), or pause and resume it (paused). Only schedules that run on the accounts of the person in this thread. ' +
        'Deleting is done by people, on the Routines page.',
      inputSchema: jsonSchema<{
        scheduleId: string
        title?: string
        instructions?: string
        cron?: string
        timezone?: string
        paused?: boolean
        quiet?: boolean
        model?: string
        effort?: Effort | 'default'
      }>({
        type: 'object',
        properties: {
          scheduleId: { type: 'string', description: 'From list_schedules' },
          title: { type: 'string' },
          instructions: { type: 'string', description: 'Replaces them whole' },
          cron: { type: 'string', description: CRON },
          timezone: { type: 'string', description: TIMEZONE },
          paused: { type: 'boolean', description: 'true pauses it, false resumes it' },
          quiet: { type: 'boolean', description: `${QUIET} Applies to its next runs.` },
          model: {
            type: 'string',
            description: `${SCHEDULE_MODEL} "default": back to your own model.`,
          },
          effort: {
            type: 'string',
            enum: [...EFFORT_IDS, 'default'],
            description: `${SCHEDULE_EFFORT} "default": back to the default.`,
          },
        },
        required: ['scheduleId'],
      }),
      execute: (input, { toolCallId }) => {
        const { model, effort, ...rest } = input
        return call({
          operation: {
            name: 'update',
            ...rest,
            // "default" puts back the teammate's own model, or the harness's own effort.
            ...(model ? { model: model === 'default' ? null : model } : {}),
            ...(effort ? { effort: effort === 'default' ? null : effort } : {}),
          },
          toolCallId,
          toolName: 'update_schedule',
          input,
        })
      },
    }),
    list_triggers: tool({
      description:
        "List what can start a thread for you on its own: each App account's events (connectionId, event, " +
        'options), and your triggers with their URLs and instructions.',
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'list_triggers' },
          toolCallId,
          toolName: 'list_triggers',
          input,
        }),
    }),
    create_trigger: tool({
      description:
        "Make an outside event start a thread for you, on the accounts of the person in this thread: an App's " +
        'event from list_triggers (connectionId, event, options), or any service that can send a webhook as a ' +
        'new custom app (customApp, event "received"), which gets a URL of its own. Use it when the person asks ' +
        'for work to start when something happens ("each failed payment", "every new Sentry error"). Each event ' +
        'starts a fresh thread with your instructions first, then the event: write them to stand alone. An owner ' +
        'or admin approves it first and the call waits for their decision; then it returns the URL, and a custom ' +
        "app's signing secret as a credential only you may use. Set up the sender yourself when you can reach it.",
      inputSchema: jsonSchema<{
        connectionId?: string
        customApp?: string
        event: string
        options?: Record<string, string>
        label: string
        instructions: string
        verification?: 'hmac' | 'none'
        reason?: string
      }>({
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'An App account, from list_triggers' },
          customApp: {
            type: 'string',
            description: 'Instead of connectionId: the name of a new custom app, e.g. "Sentry"',
          },
          event: {
            type: 'string',
            description: 'The event, from list_triggers; "received" for a custom app',
          },
          options: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: "The event's options by name, from list_triggers",
          },
          label: { type: 'string', description: 'Short, e.g. "Failed payments"' },
          instructions: {
            type: 'string',
            description: 'What to do with each event, standing alone',
          },
          verification: {
            type: 'string',
            enum: ['hmac', 'none'],
            description:
              'Custom apps only: hmac when the sender can sign its body with a secret (code you write), none when it cannot (most SaaS webhooks)',
          },
          reason: {
            type: 'string',
            description: 'For the person who approves: what the person here asked for',
          },
        },
        required: ['event', 'label', 'instructions'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'create_trigger',
            ...(input.connectionId ? { connectionId: input.connectionId } : {}),
            ...(input.customApp ? { customApp: input.customApp } : {}),
            event: input.event,
            options: input.options ?? {},
            label: input.label,
            instructions: input.instructions,
            ...(input.verification ? { verification: input.verification } : {}),
            ...(input.reason ? { reason: input.reason } : {}),
          },
          toolCallId,
          toolName: 'create_trigger',
          input,
        }),
    }),
    set_wakeup: tool({
      description:
        'Be prompted again in this thread later, with this conversation, to check on something that is not ' +
        'ready yet: a deploy, a CI run, a site coming up ("check again in 10 minutes"). A reply to an email you ' +
        'sent from this thread (Gmail, or email_send) and mail to a sign-up address you made wake you by ' +
        'themselves; set one for those only as a deadline. Give minutes ' +
        `or at (${WAKEUP_MIN_MINUTES} minute to ${WAKEUP_MAX_DAYS} days ahead) and a note saying what to check; ` +
        'the note is the prompt you get back. Then end your turn: never sleep or poll in a loop to wait. ' +
        "Prefer what notifies you by itself (a child thread's report, such as a pull request's review, or a ticket) when there is one. " +
        `At most ${WAKEUPS_PER_THREAD} pending per thread, and ${WAKEUPS_IN_A_ROW} in a row without a word ` +
        'from a person. Only in a thread a person started, or in a child thread, whose report waits for ' +
        'the turn it brings.',
      inputSchema: jsonSchema<{ minutes?: number; at?: string; note: string }>({
        type: 'object',
        properties: {
          minutes: { type: 'number', description: 'In this many minutes. Or at.' },
          at: {
            type: 'string',
            description:
              'An ISO 8601 time with its offset, e.g. "2026-10-16T09:00:00+02:00". Or minutes.',
          },
          note: {
            type: 'string',
            description:
              'What to check and how, standing alone, e.g. "Check CI on PR #412; if green, merge it as asked"',
          },
        },
        required: ['note'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'wake',
            note: input.note,
            ...(input.minutes !== undefined ? { minutes: input.minutes } : {}),
            ...(input.at !== undefined ? { at: input.at } : {}),
          },
          toolCallId,
          toolName: 'set_wakeup',
          input,
        }),
    }),
    list_wakeups: tool({
      description: 'List your pending wake-ups in this thread: id, note and when.',
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: (input, { toolCallId }) =>
        call({ operation: { name: 'list_wakeups' }, toolCallId, toolName: 'list_wakeups', input }),
    }),
    cancel_wakeup: tool({
      description:
        'Cancel one of your pending wake-ups in this thread, e.g. once what it was to check is done.',
      inputSchema: jsonSchema<{ wakeupId: string }>({
        type: 'object',
        properties: { wakeupId: { type: 'string', description: 'From list_wakeups' } },
        required: ['wakeupId'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'cancel_wakeup', wakeupId: input.wakeupId },
          toolCallId,
          toolName: 'cancel_wakeup',
          input,
        }),
    }),
  }
}

/** What list_apps says on an API from before it, which cannot read the call. */
const LIST_APPS_UNKNOWN =
  "Brigade's server does not have list_apps yet: it is older than this computer's runner. Until it updates, " +
  "ask for an App with open_ticket's access ask, whose app.kind names every App you can ask for."

/**
 * The Apps a teammate can suggest from what a person needs: its accounts here, the workspace's
 * it may ask for, and those a person may connect (src/app-calls.ts in the API). Names only; an
 * account's tools still come with its grant. None in a playbook's run, which has only the Apps
 * the playbook declares (the API refuses it too).
 */
export function appTools(
  call: ScheduleCaller,
  options: { playbook: boolean },
): Record<string, Tool> {
  if (options.playbook) return {}
  return {
    list_apps: tool({
      description:
        'List the Apps, one line each: the accounts you use here, the accounts of the workspace not granted to you, ' +
        'and the Apps nobody has connected for you yet, each with the app.kind an open_ticket access ask takes. ' +
        'Call it when a person wants to use a service you have no account for ("track my Google rankings", ' +
        '"connect my Gmail"), then propose granting or connecting one with a ticket.',
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: (input, { toolCallId }) =>
        call({ operation: { name: 'list_apps' }, toolCallId, toolName: 'list_apps', input }).catch(
          (error: unknown) => {
            // An API from before it answers that it cannot read the call (hub/runner-messages.ts).
            if (errorMessage(error).includes('could not read this call'))
              throw new Error(LIST_APPS_UNKNOWN)
            throw error
          },
        ),
    }),
  }
}

/** What read_board says on an API from before it, which cannot read the call. */
const READ_BOARD_UNKNOWN =
  "Brigade's server does not have read_board yet: it is older than this computer's runner. Until it " +
  'updates, search_workspace finds the summaries of threads once they are idle.'

/**
 * The Board (docs/board.md, Read by teammates): what waits on a person, what moves and what was
 * done across the workspace, its routines and the threads that stopped, as the person the thread
 * works for sees them; or one thread's sub-threads. Read only. None in a playbook's run, which
 * reads its own threads alone (the API refuses it too).
 */
export function boardTools(
  call: ScheduleCaller,
  options: { playbook: boolean },
): Record<string, Tool> {
  if (options.playbook) return {}
  return {
    [READ_BOARD_TOOL]: tool({
      description:
        "Read the workspace's Board, as the person this thread works for sees it: needsYou (what waits on a " +
        'person, and why: an open ticket or question, a teammate waiting on an answer, a pull request to merge, ' +
        'choices to pick, a failed thread or routine), inProgress (at work, in review, or waiting on a ' +
        'wake-up), doneThisWeek, each routine with its health and last run, and the threads that stopped ' +
        "without being done. With threadId, that thread's sub-threads instead: who works in each, what it is " +
        'at, the start of its report, when it last moved. Use it to check on work across threads and ' +
        'teammates; your own child threads are in list_children. Read only: it writes nowhere.',
      inputSchema: jsonSchema<{ project?: string; threadId?: string }>({
        type: 'object',
        properties: {
          project: {
            type: 'string',
            description: "A project's id or name: its part of the Board only",
          },
          threadId: {
            type: 'string',
            description: 'A thread of the workspace (from the Board or a mention): its sub-threads',
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: READ_BOARD_TOOL,
            ...(input.project ? { project: input.project } : {}),
            ...(input.threadId ? { threadId: input.threadId } : {}),
          },
          toolCallId,
          toolName: READ_BOARD_TOOL,
          input,
        }).catch((error: unknown) => {
          // An API from before it answers that it cannot read the call (hub/runner-messages.ts).
          if (errorMessage(error).includes('could not read this call'))
            throw new Error(READ_BOARD_UNKNOWN)
          throw error
        }),
    }),
  }
}

/** What complete_thread says on an API from before it, which cannot read the call. */
const COMPLETE_THREAD_UNKNOWN =
  "Brigade's server does not have complete_thread yet: it is older than this computer's runner. Until it " +
  'updates, say in your reply, in a line, what was delivered; a person marks the thread done.'

/**
 * Done (docs/board.md): the teammate declares the work asked in its thread delivered, with a line
 * on what was. Only in a thread a person talks to: a child reports, and a playbook's run ends with
 * its report (the API refuses them too, and a schedule's run, which the spec does not tell). A
 * done block at the end of the reply is the way its instructions give (declaredDone); the call
 * stays for a teammate used to it, never loaded up front.
 */
export function doneTools(
  call: ScheduleCaller,
  options: { child: boolean; playbook: boolean; scheduled?: boolean },
): Record<string, Tool> {
  if (options.child || options.playbook || options.scheduled) return {}
  return {
    [COMPLETE_THREAD_TOOL]: tool({
      description:
        'Declare this thread done, when the Done section of your instructions says: the work asked here is ' +
        'delivered and nothing is pending. A `done` block at the end of your reply does the same as your turn ' +
        'ends, with no call to wait on: prefer it. Brigade refuses it while something is still open here, and ' +
        'lists what.',
      inputSchema: jsonSchema<{ summary: string }>({
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description: `One line on what was delivered, at most ${DONE_SUMMARY_MAX} characters, e.g. "CSV export merged (#412) and live"`,
          },
        },
        required: ['summary'],
      }),
      execute: async (input, { toolCallId }) => {
        // Checked here, so that the API's "could not read this call" means only that it is older.
        const summary = DoneSummary.safeParse(input.summary)
        if (!summary.success)
          throw new Error(summary.error.issues[0]?.message ?? 'Say in a line what was delivered')
        return call({
          operation: { name: COMPLETE_THREAD_TOOL, summary: summary.data },
          toolCallId,
          toolName: COMPLETE_THREAD_TOOL,
          input,
        }).catch((error: unknown) => {
          // An API from before it answers that it cannot read the call (hub/runner-messages.ts).
          if (errorMessage(error).includes('could not read this call'))
            throw new Error(COMPLETE_THREAD_UNKNOWN)
          throw error
        })
      },
    }),
  }
}

/**
 * A playbook's run: its triage case once the event is sorted, and how it ended. Through the
 * schedule calls, which the API checks.
 */
export function playbookTools(call: ScheduleCaller): Record<string, Tool> {
  return {
    playbook_triage: tool({
      description:
        "Say the run's case, in the recipe's words (e.g. documented_question, bug, noise), once you have sorted " +
        'the event and before your first write through an App: what the playbook lets you do on your own may ' +
        'depend on it. Call it again if the case turns out to be another.',
      inputSchema: jsonSchema<{ case: string }>({
        type: 'object',
        properties: {
          case: { type: 'string', description: "The triage case, in the recipe's words" },
        },
        required: ['case'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'playbook_triage', case: input.case },
          toolCallId,
          toolName: 'playbook_triage',
          input,
        }),
    }),
    playbook_report: tool({
      description:
        "End a playbook's run: its case, in the recipe's words (e.g. documented_question, bug, noise), and its " +
        'outcome: resolved (done), escalated (a person must take it; open a ticket first), noise (nothing to do) ' +
        'or failed (say why in the summary). Call it once, when the run is done; a later event of the same ' +
        'conversation continues the run.',
      inputSchema: jsonSchema<{
        case: string
        outcome: 'resolved' | 'escalated' | 'noise' | 'failed'
        summary?: string
      }>({
        type: 'object',
        properties: {
          case: { type: 'string', description: "The triage case, in the recipe's words" },
          outcome: { type: 'string', enum: ['resolved', 'escalated', 'noise', 'failed'] },
          summary: { type: 'string', description: 'One or two lines: what was done' },
        },
        required: ['case', 'outcome'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'playbook_report',
            case: input.case,
            outcome: input.outcome,
            ...(input.summary ? { summary: input.summary } : {}),
          },
          toolCallId,
          toolName: 'playbook_report',
          input,
        }),
    }),
    file_idea: tool({
      description:
        "Keep an idea for the team, such as a customer's feature request: one line added to the playbook's " +
        'ideas list in the library, where a person decides what to do with it. It starts nothing.',
      inputSchema: jsonSchema<{ text: string }>({
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'What is asked, why, and who asked (their company), in one line',
          },
        },
        required: ['text'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'file_idea', text: input.text },
          toolCallId,
          toolName: 'file_idea',
          input,
        }),
    }),
  }
}

/**
 * Installing a playbook from the chat: its card, its settings one by one, a dry run on real
 * past events with every write simulated, its report, then the card that activates it.
 * Through the schedule calls, which the API checks.
 */
export function playbookInstallTools(call: ScheduleCaller): Record<string, Tool> {
  const send = (
    operation: ScheduleOperation,
    toolCallId: string,
    toolName: string,
    input: unknown,
  ) => call({ operation, toolCallId, toolName, input })
  const id = { type: 'string', description: 'The installationId configure_playbook gave' } as const
  return {
    show_playbook: tool({
      description:
        'Playbooks are whole jobs Brigade ships, ready to install (support, releases…): what starts them, their ' +
        'recipe, the Apps they need, their settings and the writes they may make. Without playbookKey: the catalog. ' +
        'With one: its card in the thread (what it does, its Apps, its author, its version). Use it when a person ' +
        'asks to install or see a playbook.',
      inputSchema: jsonSchema<{ playbookKey?: string }>({
        type: 'object',
        properties: { playbookKey: { type: 'string', description: 'e.g. brigade/support-bugs' } },
      }),
      execute: (input, { toolCallId }) =>
        send(
          {
            name: 'show_playbook',
            ...(input.playbookKey ? { playbookKey: input.playbookKey } : {}),
          },
          toolCallId,
          'show_playbook',
          input,
        ),
    }),
    configure_playbook: tool({
      description:
        'Install a playbook for the person in this thread, on their accounts: first with its playbookKey, then with ' +
        'the installationId it gives. Pass the answers you have by setting key; Brigade checks each by its type ' +
        'and says what is still missing, which question to ask next, and which Apps are missing. Ask one ' +
        'question at a time, and never invent an answer. Nothing runs until it is activated.',
      inputSchema: jsonSchema<{
        playbookKey?: string
        installationId?: string
        teammate?: string
        settings?: Record<string, string | number>
      }>({
        type: 'object',
        properties: {
          playbookKey: {
            type: 'string',
            description: 'To start installing one, e.g. brigade/support-bugs',
          },
          installationId: id,
          teammate: {
            type: 'string',
            description: 'The teammate that runs it, by name; leave out for yourself',
          },
          settings: {
            type: 'object',
            description:
              'Answers by setting key, e.g. { "product": "Acme", "inbox": "support@acme.com" }',
            additionalProperties: { type: ['string', 'number'] },
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        send(
          {
            name: 'configure_playbook',
            ...(input.playbookKey ? { playbookKey: input.playbookKey } : {}),
            ...(input.installationId ? { installationId: input.installationId } : {}),
            ...(input.teammate ? { teammate: input.teammate } : {}),
            settings: input.settings ?? {},
          },
          toolCallId,
          'configure_playbook',
          input,
        ),
    }),
    start_dry_run: tool({
      description:
        'Try an installed playbook on real past events (for Gmail, the latest mails its search matches) before ' +
        'it is active: each event a run of its own, every write simulated (recorded, answered with a fake ' +
        'success, never sent) and no push. Its progress shows under your reply, and you are woken here once ' +
        'all are done. It runs on the subscription of the person in this thread.',
      inputSchema: jsonSchema<{ installationId: string; last?: number }>({
        type: 'object',
        properties: {
          installationId: id,
          last: {
            type: 'number',
            description: 'Fewer events than the playbook replays, for a quick try (at most 20)',
          },
        },
        required: ['installationId'],
      }),
      execute: (input, { toolCallId }) =>
        send(
          {
            name: 'start_dry_run',
            installationId: input.installationId,
            ...(input.last ? { last: input.last } : {}),
          },
          toolCallId,
          'start_dry_run',
          input,
        ),
    }),
    dry_run_report: tool({
      description:
        "A playbook's latest dry run: for each event, the case found, what would have been done (each simulated " +
        'write with what it would have sent) and its thread, and the session minutes it took with a week at that ' +
        'pace. Shows its report in the thread, one card per event.',
      inputSchema: jsonSchema<{ installationId: string }>({
        type: 'object',
        properties: { installationId: id },
        required: ['installationId'],
      }),
      execute: (input, { toolCallId }) =>
        send(
          { name: 'dry_run_report', installationId: input.installationId },
          toolCallId,
          'dry_run_report',
          input,
        ),
    }),
    activate_playbook: tool({
      description:
        'Show the card that activates an installed playbook: its settings, Apps, actions and their levels, and ' +
        'whose accounts it runs on, with an Activate button. A click by an owner or admin activates it; a ' +
        "member's asks one. Only after its settings are all answered, usually after a dry run.",
      inputSchema: jsonSchema<{ installationId: string }>({
        type: 'object',
        properties: { installationId: id },
        required: ['installationId'],
      }),
      execute: (input, { toolCallId }) =>
        send(
          { name: 'activate_playbook', installationId: input.installationId },
          toolCallId,
          'activate_playbook',
          input,
        ),
    }),
    update_playbook: tool({
      description:
        "Move an installed playbook to its template's newer version, in place: its runs, numbers, action levels " +
        'and history are kept, and autonomy never grows. Without apply, it says what changes and which new ' +
        'settings need an answer; with apply: true and those answers, it updates (or says what is still missing). ' +
        'Give its installationId, or its playbookKey when only one is installed.',
      inputSchema: jsonSchema<{
        installationId?: string
        playbookKey?: string
        settings?: Record<string, string | number>
        replaceSkills?: string[]
        apply?: boolean
      }>({
        type: 'object',
        properties: {
          installationId: { type: 'string', description: 'The installed playbook' },
          playbookKey: { type: 'string', description: 'e.g. brigade/support-bugs' },
          settings: {
            type: 'object',
            description: 'Answers to its new settings by key, e.g. { "developer": "Sam" }',
            additionalProperties: { type: ['string', 'number'] },
          },
          replaceSkills: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Skills the workspace edited that should take the new version anyway, by name',
          },
          apply: {
            type: 'boolean',
            description: 'Update it now; leave out to see what changes first',
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        send(
          {
            name: 'update_playbook',
            ...(input.installationId ? { installationId: input.installationId } : {}),
            ...(input.playbookKey ? { playbookKey: input.playbookKey } : {}),
            settings: input.settings ?? {},
            ...(input.replaceSkills?.length ? { replaceSkills: input.replaceSkills } : {}),
            apply: input.apply ?? false,
          },
          toolCallId,
          'update_playbook',
          input,
        ),
    }),
  }
}

/**
 * Reviews: another teammate reviews a pull request of this thread's, or of one of its
 * children's, in a child thread of the thread that opened it, which Brigade starts with a
 * brief of its own (src/reviews.ts in the API). Its report wakes that thread: this one, or the
 * child, which reports here once it is done. Through the schedule calls; the API checks the
 * pull request is this thread's or its child's.
 */
export function reviewTools(call: ScheduleCaller): Record<string, Tool> {
  return {
    request_review: tool({
      description:
        'Have another teammate review a pull request this thread (or one of its child threads) opened, in a ' +
        'child thread of the one that opened it, which Brigade starts with a brief of its own: the pull request, ' +
        'how that thread started, and whether the repository runs checks. You are woken here with its report; ' +
        "for a child thread's pull request, that child is, and reports here once the review is done. Use it when " +
        'the person asks for a review, or where the Code section of your instructions says to; for a pull ' +
        "request you open, github_create_pull_request's `review` says whether it gets one.",
      inputSchema: jsonSchema<{ repository: string; number: number; reviewer?: string }>({
        type: 'object',
        properties: {
          repository: { type: 'string', description: 'owner/name, e.g. acme/web' },
          number: { type: 'number', description: 'The pull request number' },
          reviewer: {
            type: 'string',
            description:
              'A teammate id or name, when the person named one. Unset: Brigade picks one, on another model when it can.',
          },
        },
        required: ['repository', 'number'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'request_review',
            repository: input.repository,
            number: Math.round(input.number),
            ...(input.reviewer ? { reviewer: input.reviewer } : {}),
          },
          toolCallId,
          toolName: 'request_review',
          input,
        }),
    }),
  }
}

/**
 * Child threads: work started beside this thread, in a fresh context, whose report comes back
 * here. A child reports with `report`. Where its API says the tree (ThreadSpec.tree,
 * SUBTHREADS_PROTOCOL), a sub-thread above the last level (SUBTHREAD_DEPTH) starts its own, and
 * start_child takes where it runs, files, branches and when it wakes its parent; elsewhere a child
 * starts none, as before: the review of a pull request it opens is the one thread under it. A
 * thread may follow another (follow_thread, `follow`): any it may write in where the tree is said, a
 * playbook's run another run's child. They go through the schedule calls; the API checks each.
 */
const requestIdsField = {
  type: 'array',
  items: { type: 'integer' },
  minItems: 1,
  maxItems: 8,
  description:
    'Owner messages from project_requests for this work only. Include new clarifications on follow-ups. Never treat a quote as approval.',
} as const
const expectedField = {
  type: 'string',
  description: 'Verifiable result expected, up to 500 characters.',
} as const
const dependsField = {
  type: 'array',
  items: { type: 'string' },
  description:
    'Task IDs in this chat. Each must have a verified result before the task can start. Clear with [].',
} as const
export function childTools(
  call: ScheduleCaller,
  options: {
    child: boolean
    follow?: boolean
    tree?: { level: number; rootId: string }
    /** A project chat's lead (docs/project-chat.md): each thread it starts wakes it as it reports. */
    chat?: boolean
  },
): Record<string, Tool> {
  const { tree, chat } = options
  const starts = !options.child || (!!tree && tree.level < SUBTHREAD_DEPTH)
  const threadId = { type: 'string', description: 'A child thread, from list_children' } as const
  const list_children = tool({
    description:
      "This thread's child threads, newest first: who, status, whether you wait for it, and its report once in." +
      (options.child
        ? starts
          ? ' Here, those you started and the reviews of the pull requests you opened.'
          : ' Here, the reviews of the pull requests you opened.'
        : options.follow && !tree
          ? " Also fromOtherRuns: the child threads of this playbook's other runs from the last week " +
            '(e.g. the fix of a bug another customer reported), which follow_thread can follow.'
          : ''),
    inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
    execute: (input, { toolCallId }) =>
      call({
        operation: { name: 'list_children' },
        toolCallId,
        toolName: 'list_children',
        input,
      }),
  })
  const read_child = tool({
    description:
      "A child thread's full report, the files it sent (in your working folder), its last message and the pull " +
      'requests it opened' +
      (options.follow ? ', or those of a thread you follow (follow_thread).' : '.'),
    inputSchema: jsonSchema<{ threadId: string }>({
      type: 'object',
      properties: { threadId },
      required: ['threadId'],
    }),
    execute: (input, { toolCallId }) =>
      call({
        operation: { name: 'read_child', threadId: input.threadId },
        toolCallId,
        toolName: 'read_child',
        input,
      }),
  })
  const statuses = tree
    ? (['report', 'nothing', 'needs_person', 'needs_parent', 'failed'] as const)
    : (['report', 'nothing', 'needs_person', 'failed'] as const)
  const report = tool({
    description:
      'Report to the thread that started this one, once, when your work is done, then end your turn. ' +
      'status: report when you have something to tell (what you found or did, with links), nothing when there is ' +
      'nothing new (a scheduled check that found nothing: it wakes nobody), needs_person when the work cannot ' +
      'go on without a person and you leave it to them (say what they must do), ' +
      (tree
        ? 'needs_parent when you need a decision the thread that started you can make (say what, and your ' +
          'recommendation): it is woken at once and answers you here, '
        : '') +
      'failed when you could not do it (say why). That thread cannot see your files, ' +
      '/tmp included: never point it to one. Put all it needs in the summary, and send the files it needs ' +
      '(reproduction scripts, logs, screenshots) in files: Brigade puts them in its working folder. Without a ' +
      'report, your last message stands for it. Not while a review of a pull request you opened runs: end your ' +
      'turn instead, and report once it is done.',
    inputSchema: jsonSchema<{
      status: (typeof statuses)[number]
      summary: string
      files?: string[]
    }>({
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...statuses] },
        summary: {
          type: 'string',
          description:
            'The answer first, in a few lines (its note shows the start), then everything the parent needs in ' +
            `full, such as each finding with file:line and how to reproduce it. At most ${REPORT_MAX} characters.`,
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: `Paths of files to send, in your folder or /tmp: at most ${REPORT_FILES_MAX}, ${ATTACHMENT_MAX / (1024 * 1024)} MB each`,
        },
      },
      required: ['status', 'summary'],
    }),
    execute: (input, { toolCallId }) =>
      call({
        operation: {
          name: 'report',
          status: input.status,
          summary: input.summary,
          // Paths here: the harness sends the files first, and the report carries their ids.
          ...(input.files?.length ? { files: input.files } : {}),
        },
        toolCallId,
        toolName: 'report',
        input,
      }),
  })
  type StartInput = {
    taskId?: string
    taskVersion?: number
    requestIds?: number[]
    expected?: string
    dependsOn?: string[]
    title: string
    instructions: string
    rework?: ReworkPlan
    teammate?: string
    wait?: boolean
    timeoutMinutes?: number
    computer?: string
    files?: string[]
    repos?: { repository: string; branch: string }[]
    wake?: 'all' | 'each'
    model?: string
    effort?: string
  }
  const start_child = tool({
    description: chat
      ? 'Start a thread of this project that does a piece of work and reports to you: a fresh context, on the ' +
        "person's accounts, shown under this chat, where they can open it and write. First look for one on the " +
        'same thing in the list you are given: send it more with `message_thread` instead. It sees nothing of ' +
        'this chat: write instructions that stand alone (the goal, inputs by name, where the result goes, what ' +
        'done looks like). Pass taskId and taskVersion to delegate a saved task with its notes and requests. For new work choose requestIds via project_requests. Each of its reports ' +
        `comes to you after your turn ends. Return a status now if only waiting remains. Do not sleep or poll. At most ${CHAT_THREADS_AT_WORK} at work at once, each with sub-threads of its own if it needs them.`
      : 'Start work in a child thread (a sub-thread) of this one: a fresh context, on the accounts of the person in ' +
        'this thread, out of their sidebar and shown here. Do the work yourself unless it splits into parts that are ' +
        'independent, long, or need another computer or teammate; otherwise use your own sub-agents for parallel ' +
        'parts if you have them. Prefer few sub-threads with full briefs to many small ones. The child does not see this ' +
        'conversation: write instructions that stand alone (the goal, inputs by name, where the result goes, what ' +
        'done looks like), with one line on why this part is a sub-thread' +
        (tree ? ' and why on that computer' : '') +
        '. Its files are not visible from here: its report brings back what it found, and the ' +
        'files it sends with it come to your working folder. With wait (default), you are woken here once, with ' +
        'one note, when every child you wait for has reported: start them all, then end your turn; never wait or poll. ' +
        (tree
          ? `At most ${SUBTHREADS_AT_WORK} at work at once in this whole tree, over both levels; sub-threads go ` +
            `${SUBTHREAD_DEPTH} levels deep at most.` +
            (tree.level > 0
              ? ' You are a sub-thread: start one only for a part that splits again, never to hand your whole task down.'
              : '')
          : `At most ${SUBTHREADS_AT_WORK} at work at once.`),
    inputSchema: jsonSchema<StartInput>({
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short, e.g. "Bisect the Next 16.3 regression"' },
        instructions: { type: 'string', description: 'The work, standing alone' },
        rework: reworkSchema,
        teammate: {
          type: 'string',
          description:
            "Who does it: a teammate id or name. In a playbook's thread, one of its teammates by its key (e.g. developer). Unset: you.",
        },
        ...(chat
          ? {
              taskId: {
                type: 'string',
                description:
                  'Existing queued or active task. Omit requestIds, expected and dependsOn when using this.',
              },
              taskVersion: {
                type: 'integer',
                description: 'Required with taskId. Read project_tasks for the latest version.',
              },
              requestIds: requestIdsField,
              expected: expectedField,
              dependsOn: dependsField,
              model: {
                type: 'string',
                description:
                  'The model it runs on instead of its teammate’s own, by id: when the person asks for one, or the ' +
                  `work clearly needs less or more. One of: ${scheduleModelIds().join(', ')}.`,
              },
              effort: {
                type: 'string',
                enum: EFFORT_IDS,
                description: 'How hard it thinks, when it should differ from this chat.',
              },
            }
          : {
              wait: {
                type: 'boolean',
                description:
                  'true (default): woken when it and the others you wait for reported. false: woken only if it reports something, needs you, or fails.',
              },
              timeoutMinutes: {
                type: 'number',
                description: `Stop waiting after this long and hear what is done (default ${CHILD_WAIT_MINUTES}, at most ${CHILD_WAIT_MAX_MINUTES})`,
              },
            }),
        ...(tree
          ? {
              computer: {
                type: 'string',
                description:
                  'Where it runs: "same" (default) this computer; "cloud" the cloud computer, for long, heavy or ' +
                  'unattended work (renders, scraping, test suites, work that must go on with the laptop closed); ' +
                  '"mine" the own machine of the person this work is for, for their Mac apps, signed-in browser or ' +
                  'computer use; or the name of one of their machines when they have several. Never another ' +
                  "person's. Refused at once, with why, when it cannot run there: then pick another or ask the person.",
              },
              files: {
                type: 'array',
                items: { type: 'string' },
                description: `Files it needs, by path in your folder or /tmp: at most ${REPORT_FILES_MAX}, ${ATTACHMENT_MAX / (1024 * 1024)} MB each. They reach its working folder. Library documents need none: name them by path in the instructions.`,
              },
              repos: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    repository: { type: 'string', description: 'owner/name' },
                    branch: { type: 'string', description: 'The branch it starts from' },
                  },
                  required: ['repository', 'branch'],
                },
                description:
                  'Branches it starts from: each is pushed to GitHub from your checkout first (commit your changes ' +
                  'before: refused otherwise), and it checks it out and works on a branch of its own from it.',
              },
              ...(chat
                ? {}
                : {
                    wake: {
                      type: 'string',
                      enum: ['all', 'each'],
                      description:
                        'all (default): woken once, when all you wait for reported. each: woken by each of its reports, as ' +
                        'it comes, to go on without waiting for the slowest.',
                    },
                  }),
            }
          : {}),
      },
      required: ['title', 'instructions'],
    }),
    execute: (input, { toolCallId }) =>
      call({
        operation: {
          name: 'start_child',
          title: input.title,
          instructions: input.instructions,
          ...(input.rework !== undefined ? { rework: input.rework } : {}),
          ...(input.teammate ? { teammate: input.teammate } : {}),
          wait: input.wait ?? true,
          ...(input.timeoutMinutes ? { timeoutMinutes: Math.round(input.timeoutMinutes) } : {}),
          ...(tree ? subthreadFields(input) : {}),
          ...(chat && input.taskId ? { taskId: input.taskId, taskVersion: input.taskVersion } : {}),
          ...(chat && input.requestIds ? { requestIds: input.requestIds } : {}),
          ...(chat && input.expected ? { expected: input.expected } : {}),
          ...(chat && input.dependsOn ? { dependsOn: input.dependsOn } : {}),
          ...(chat && input.model ? { model: input.model } : {}),
          ...(chat && input.effort ? { effort: input.effort as Effort } : {}),
        },
        toolCallId,
        toolName: 'start_child',
        input,
      }),
  })
  const cancel_child = tool({
    description:
      'Stop a child thread that is no longer needed. You stop waiting for it; the others you wait for still count.',
    inputSchema: jsonSchema<{ threadId: string }>({
      type: 'object',
      properties: { threadId },
      required: ['threadId'],
    }),
    execute: (input, { toolCallId }) =>
      call({
        operation: { name: 'cancel_child', threadId: input.threadId },
        toolCallId,
        toolName: 'cancel_child',
        input,
      }),
  })
  const follow_thread = tool({
    description: tree
      ? 'Be woken by another thread’s report, without being its parent: a thread you may write in (another ' +
        'sub-thread of your tree, a thread you started, a thread at the top you are a teammate of)' +
        '. You are woken here once, with a short note, when it reports (a thread at the top: when its next turn ends, which ends the follow unless `keep`; a sub-thread: again if it reports later); read_child then gives its full report. Not your own child (its report already comes to you). Never wait or poll: end your turn. ' +
        `At most ${FOLLOWERS_PER_THREAD} threads follow one.`
      : 'Wait for a child thread of another run of this playbook, instead of starting the same work again: when a bug ' +
        'your customer reports is already being fixed there (list_children shows them in fromOtherRuns), follow ' +
        'that fix. You are woken here once, with a short note, when it reports (and again if it reports later); ' +
        'read_child then gives its full report. Tell your customer the team is on it, then end your turn: never ' +
        `wait or poll. Not your own child (its report already comes to you). At most ${FOLLOWERS_PER_THREAD} threads follow one.`,
    inputSchema: jsonSchema<{ threadId: string; keep?: boolean }>({
      type: 'object',
      properties: {
        threadId: {
          type: 'string',
          description: tree
            ? 'The thread to follow'
            : "A thread from list_children's fromOtherRuns",
        },
        ...(tree
          ? {
              keep: {
                type: 'boolean',
                description:
                  'A thread at the top: be woken at the end of every one of its turns, until unfollow_thread. ' +
                  'Only when a person asked to have its news here: to wait for an answer, leave it out.',
              },
            }
          : {}),
      },
      required: ['threadId'],
    }),
    execute: (input, { toolCallId }) =>
      call({
        operation: {
          name: 'follow_thread',
          threadId: input.threadId,
          ...(input.keep !== undefined ? { keep: input.keep } : {}),
        },
        toolCallId,
        toolName: 'follow_thread',
        input,
      }),
  })
  const unfollow_thread = tool({
    description:
      'Stop following a thread (follow_thread): its reports no longer wake you here. list_children shows those you follow. ' +
      'Do it once you have what you waited for, or when the person no longer wants its news here.',
    inputSchema: jsonSchema<{ threadId: string }>({
      type: 'object',
      properties: { threadId: { type: 'string', description: 'The thread to stop following' } },
      required: ['threadId'],
    }),
    execute: (input, { toolCallId }) =>
      call({
        operation: { name: 'unfollow_thread', threadId: input.threadId },
        toolCallId,
        toolName: 'unfollow_thread',
        input,
      }),
  })
  return {
    ...(chat
      ? {
          project_requests: tool({
            description:
              'Recent messages from the project chat owner, with request IDs. Use before to page back. Choose only messages for the work you are delegating.',
            inputSchema: jsonSchema<{ before?: number }>({
              type: 'object',
              properties: { before: { type: 'integer' } },
            }),
            execute: (input, { toolCallId }) =>
              call({
                operation: { name: 'project_requests', before: input.before },
                toolCallId,
                toolName: 'project_requests',
                input,
              }),
          }),
          project_tasks: tool({
            description:
              'Current project tasks in priority order, 20 per page. Pass taskId to read a complete task before resuming, including version, checkpoint, decisions, dependencies and worker.',
            inputSchema: jsonSchema<{ taskId?: string; offset?: number }>({
              type: 'object',
              properties: { taskId: { type: 'string' }, offset: { type: 'integer' } },
            }),
            execute: (input, { toolCallId }) =>
              call({
                operation: { ...input, name: 'project_tasks' },
                toolCallId,
                toolName: 'project_tasks',
                input,
              }),
          }),
          create_project_task: tool({
            description:
              'Queue one outcome you will do, delegate or wait for. Include the relevant owner request IDs. Search existing tasks first. Returns the task and version.',
            inputSchema: jsonSchema<
              Omit<Extract<ScheduleOperation, { name: 'create_project_task' }>, 'name'>
            >({
              type: 'object',
              properties: {
                goal: { type: 'string', maxLength: 120 },
                expected: expectedField,
                requestIds: requestIdsField,
                priority: { type: 'string', enum: ['high', 'normal', 'low'] },
                dependsOn: dependsField,
              },
              required: ['goal', 'expected'],
            }),
            execute: (input, { toolCallId }) =>
              call({
                operation: { ...input, name: 'create_project_task' },
                toolCallId,
                toolName: 'create_project_task',
                input,
              }),
          }),
          update_project_task: tool({
            description:
              'Use the latest version. Activate before working here. Before switching, yield (ready again) or pause with checkpoint and next. A pause always says what it waits for: ask, for something only the person can settle, or waitFor and until, for anything else. Pause again to change it. Take_back a settled assignment to work here. Return_to_thread restores its owner, then send message_thread. Finish only with a verified result. Reopen for changes. Without action, edit notes, request IDs, prerequisites or priority.',
            inputSchema: jsonSchema<
              Omit<Extract<ScheduleOperation, { name: 'update_project_task' }>, 'name'>
            >({
              type: 'object',
              properties: {
                taskId: { type: 'string' },
                version: { type: 'integer' },
                action: {
                  type: 'string',
                  enum: [
                    'activate',
                    'pause',
                    'yield',
                    'resume',
                    'take_back',
                    'return_to_thread',
                    'finish',
                    'reopen',
                  ],
                },
                checkpoint: {
                  type: 'string',
                  description:
                    'Last verified effects, paths and uncertainties. Never put secrets here.',
                  maxLength: 700,
                },
                next: {
                  type: 'string',
                  maxLength: 500,
                  description: 'Next step when resuming. Omit on finish.',
                },
                decision: { type: 'string', maxLength: 500 },
                result: { type: 'string', maxLength: 500 },
                ask: {
                  type: 'string',
                  maxLength: 300,
                  description:
                    'With pause: what you need from the person, standing alone, as you would ask them ("Approve the four launch emails: they are in Launch/emails.md"). It shows under Needs you until they answer.',
                },
                waitFor: {
                  type: 'string',
                  maxLength: 300,
                  description:
                    'With pause: the date or outside event it waits for ("Google indexes the new pages"). Not a report or a merge of your threads: those reach you by themselves.',
                },
                until: {
                  type: 'string',
                  description:
                    'With waitFor: when to look again, ISO 8601 with its time zone. You are woken then.',
                },
                expected: expectedField,
                priority: { type: 'string', enum: ['high', 'normal', 'low'] },
                dependsOn: dependsField,
                requestIds: requestIdsField,
              },
              required: ['taskId', 'version'],
            }),
            execute: (input, { toolCallId }) => {
              const operation = { ...input, name: 'update_project_task' as const }
              // Finish clears the next step on the server. Codex may send an empty
              // string to clear it, which would otherwise reject a valid result.
              if (operation.action === 'finish' || (!operation.action && operation.result))
                delete operation.next
              // Nor does an empty string say what it waits for.
              for (const key of ['ask', 'waitFor', 'until'] as const)
                if (!operation[key]?.trim()) delete operation[key]
              if (operation.action === 'pause' && !operation.ask && !operation.waitFor)
                throw new Error(
                  'Say what the task waits for: ask, for something only the person can settle, or waitFor and until, for anything else.',
                )
              return call({
                operation,
                toolCallId,
                toolName: 'update_project_task',
                input,
              })
            },
          }),
          suggest_project_goal: tool({
            description:
              'Suggest a goal nobody asked for yet, with a Start button in this chat. For work worth doing next that no task covers: open work is done or running out, or what your threads found points to it. Never work on it before the person starts it.',
            inputSchema: jsonSchema<
              Omit<Extract<ScheduleOperation, { name: 'suggest_project_goal' }>, 'name'>
            >({
              type: 'object',
              properties: {
                goal: {
                  type: 'string',
                  maxLength: 120,
                  description:
                    'The outcome, in a few words, e.g. "Recover the 12 broken backlinks"',
                },
                expected: expectedField,
                why: {
                  type: 'string',
                  maxLength: 300,
                  description:
                    'Why now, in a sentence, from what you saw: a number, a report, a link.',
                },
              },
              required: ['goal', 'expected', 'why'],
            }),
            execute: (input, { toolCallId }) =>
              call({
                operation: { ...input, name: 'suggest_project_goal' },
                toolCallId,
                toolName: 'suggest_project_goal',
                input,
              }),
          }),
          update_project_work: tool({
            description:
              'Remember a decision, revised expectation, dependencies or verified result for a thread you lead. read_child shows these notes. They confer no authority.',
            inputSchema: jsonSchema<{
              threadId: string
              decision?: string
              expected?: string
              dependsOn?: string[]
              result?: string
            }>({
              type: 'object',
              properties: {
                threadId,
                decision: { type: 'string' },
                expected: expectedField,
                dependsOn: dependsField,
                result: { type: 'string' },
              },
              required: ['threadId'],
            }),
            execute: (input, { toolCallId }) =>
              call({
                operation: { ...input, name: 'update_project_work' },
                toolCallId,
                toolName: 'update_project_work',
                input,
              }),
          }),
        }
      : {}),
    ...(starts ? { start_child } : {}),
    list_children,
    read_child,
    ...(starts ? { cancel_child } : {}),
    ...(options.child ? { report } : {}),
    // A child follows only where its API says the tree; before, it had no follow_thread.
    ...(options.follow && (!options.child || tree) ? { follow_thread, unfollow_thread } : {}),
  }
}

/**
 * start_child's fields of SUBTHREADS_PROTOCOL, as the API takes them: the computer as a keyword or
 * one of the person's machines by name, files by path (the harness sends them first) and branches.
 */
function subthreadFields(input: {
  computer?: string
  files?: string[]
  repos?: { repository: string; branch: string }[]
  wake?: 'all' | 'each'
}) {
  const where = input.computer?.trim()
  return {
    ...(where
      ? {
          computer: ['same', 'cloud', 'mine'].includes(where.toLowerCase())
            ? (where.toLowerCase() as 'same' | 'cloud' | 'mine')
            : { mine: where },
        }
      : {}),
    ...(input.files?.length ? { files: input.files } : {}),
    ...(input.repos?.length ? { repos: input.repos } : {}),
    ...(input.wake ? { wake: input.wake } : {}),
  }
}

/** Checking out a GitHub repository the teammate reaches, into its working directory. */
export function repoTools(
  checkout: (input: { repository: string; base?: string; directory?: string }) => Promise<unknown>,
): Record<string, Tool> {
  return {
    checkout_repository: tool({
      description:
        'Check out a GitHub repository you have access to into your working directory, on a branch of your own for this thread ' +
        '(brigade/...), and return where. Fast after the first time: the computer keeps a copy. Calling it again on a checkout ' +
        'fetches the latest from GitHub without touching your files. Push with `git push -u origin HEAD`; ' +
        'only branches under brigade/ can be pushed, so open a pull request with the GitHub tool to propose changes.',
      inputSchema: jsonSchema<{ repository: string; base?: string; directory?: string }>({
        type: 'object',
        properties: {
          repository: { type: 'string', description: 'owner/name, e.g. acme/web' },
          base: {
            type: 'string',
            description: 'The branch to start from (default: the default branch)',
          },
          directory: {
            type: 'string',
            description: 'Folder name in your working directory (default: the repository name)',
          },
        },
        required: ['repository'],
      }),
      execute: (input) => checkout(input),
    }),
  }
}

/** A teammate's thread preview: what previewTools reach (see previews.ts). */
export type PreviewTools = {
  start(
    input: {
      command: string
      cwd?: string
      port: number
      ports?: number[]
      timeoutMs?: number
      setup?: string
      env?: Record<string, string>
      envFile?: string
      credentials?: string[]
      envFiles?: string[]
      paths?: string[]
      repository?: string
      passed?: boolean
      archive?: string
      device?: PreviewDevice
    },
    signal?: AbortSignal,
  ): Promise<{
    status: string
    origins: Record<number, string>
    open?: string
    reason?: string
    logs?: string
    variables?: string[]
    device?: { status: string; name?: string; reason?: string }
  }>
  check(
    paths: string[],
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean
    pages: {
      path: string
      status: number
      finalPath: string
      title: string
      ok: boolean
      problems: string[]
      warnings: string[]
      screenshot: string
    }[]
    serverErrors: string[]
  }>
  save(
    reason?: string,
    inRepository?: boolean,
  ): Promise<{
    repository: string
    recipe: unknown
    file?: { file: string; changed: boolean; local: boolean }
  }>
  saved(repository: string): Promise<{
    recipe: {
      setup?: string
      command: string
      cwd: string
      port: number
      ports: number[]
      env: Record<string, string>
      envFile?: string
      credentials: string[]
      paths: string[]
      timeoutSeconds?: number
      passed?: boolean
      archive?: string
      inRepository?: boolean
      device?: PreviewDevice
    }
    checkout: string
    /** The checkout's settings files it came from, or Brigade, where it was saved. */
    from: string[] | 'brigade'
  } | null>
  /** Setups the repository's checkout has for other tools (orca.yaml, …). */
  otherSetups(repository: string): Promise<string[]>
  stop(): Promise<{ stopped: boolean }>
  logs(lines?: number): Promise<{
    status: string
    origins?: Record<number, string>
    open?: string
    logs: string
  }>
}

type PreviewInput = {
  command?: string
  cwd?: string
  port?: number
  ports?: number[]
  timeoutSeconds?: number
  setup?: string
  env?: Record<string, string>
  envFile?: string
  credentials?: string[]
  paths?: string[]
  repository?: string
  archive?: string
  device?: PreviewDevice
}

const NOT_READY =
  'Not ready yet: fix what the check found (read the screenshots, preview_logs and serverErrors), then call ' +
  'check_preview. Do not tell the person it is ready while a page fails. If a page needs a setting or a ' +
  'service the app does not have here, give it one (env, setup) or ask for its preview variables in a ticket.'

/** Check the preview's pages; a check that cannot run is reported, not thrown. */
async function checked(previews: PreviewTools, paths: string[], signal?: AbortSignal) {
  try {
    const result = await previews.check(paths, signal)
    return {
      ...result,
      note: result.ok
        ? 'Its pages passed the check. Save it with save_preview (unless it is saved and unchanged), then tell the person it is ready: they open it with Preview at the top of the thread.'
        : NOT_READY,
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      note: 'The check could not run: look at the pages yourself (your browser, or curl) before saying it is ready.',
    }
  }
}

/** Run the app being built so people can try it from the thread, check it, save how it starts. */
export function previewTools(
  previews: PreviewTools,
  credentials: Pick<Credentials, 'env'>,
): Record<string, Tool> {
  return {
    start_preview: tool({
      description:
        'Run the app you are working on as a live preview people open from this thread, e.g. its dev server, ' +
        'to try what you built: when the person asks for it. It keeps running after your turn ends; the thread ' +
        'has one preview, and starting another replaces it. Waits until the port answers, then opens `paths` (default "/") with Chrome as a ' +
        'person would and reports what is wrong with each: its status, a blank page, script errors, server errors, ' +
        'with screenshots. Fix those before telling anyone it is ready. ' +
        "For a repository set up before, pass only `repository` (owner/name): it starts as its checkout's " +
        ".brigade/settings.toml says (that branch's), else as saved in Brigade, setup included. Try that first in a " +
        'checkout; save yours with save_preview once its check passes. ' +
        'The app must listen on HOST and `port` (PORT), both set: HOST is 0.0.0.0 on a cloud computer and 127.0.0.1 ' +
        "on a member's own, where nobody else on its network should reach it. " +
        'Write the command with $PORT and $HOST (e.g. "pnpm dev --port $PORT --host $HOST"): when another preview has `port`, it gets a free one. ' +
        'People reach it through a proxy at one public address, in BRIGADE_PREVIEW_URL; the other `ports` are paths on it ' +
        "(/__ports/<port>/), each port's address in BRIGADE_PREVIEW_URL_<port>. Put what the app needs in `env`, " +
        'where ${BRIGADE_PREVIEW_URL} and ${BRIGADE_PREVIEW_URL_<port>} become the addresses (e.g. NEXTAUTH_URL, ' +
        'NEXT_PUBLIC_API_URL, auth callback URLs, allowed origins), and `envFile` if the app reads only its file. ' +
        'On a cloud computer that address lets in only browsers that came from Brigade (or opened `open`, in the ' +
        "result): the app's server must call itself at localhost, not there. " +
        "The repository's preview variables, which people set (ask with a variables ask in open_ticket), come on " +
        'top of `env`; the result lists their names. ' +
        "The proxy makes the app's cookies work in the dashboard's frame, shows a waiting page while the app starts, " +
        'and starts it again if it stops. Dev servers that check the Host header need the preview host (the one in ' +
        'BRIGADE_PREVIEW_URL) allowed ' +
        '(Vite: server.allowedHosts; Next.js: allowedDevOrigins). Use this instead of starting a server in the ' +
        'background yourself: those stop when your turn ends. ' +
        'A mobile app (React Native, Expo): run its dev server (Metro) as the preview with `device`, e.g. command ' +
        '"npx expo start --dev-client --localhost --port $PORT", port 8081, paths ["/status"], env ' +
        '{"NODE_OPTIONS": "--dns-result-order=ipv4first"} (Metro on 127.0.0.1): once it answers, the app ' +
        "opens on a simulator in the thread's Device view, in dev mode on it (installed first, with `device.install`, " +
        'when the simulator does not have it), so what is saved shows there at once; Preview does all of it again ' +
        "for a person in one click. Only on a member's own computer, for a thread whose starter has Device simulators.",
      inputSchema: jsonSchema<PreviewInput>({
        type: 'object',
        properties: {
          repository: {
            type: 'string',
            description:
              'owner/name: start its saved preview (nothing else needed), or, with the other fields, keep its address',
          },
          command: {
            type: 'string',
            description:
              'Starts the app and keeps running, e.g. "pnpm dev --port $PORT --host $HOST"',
          },
          cwd: {
            type: 'string',
            description: 'Where to run it, relative to your working directory, e.g. the checkout',
          },
          port: { type: 'number', description: 'The port of the page people open' },
          ports: {
            type: 'array',
            items: { type: 'number' },
            maxItems: 3,
            description:
              "Other ports the app's pages call from the browser, e.g. its API's: served under /__ports/<port>/ on the preview's address",
          },
          setup: {
            type: 'string',
            description:
              'Shell commands run first, in cwd, stopping at a failure: install dependencies, start its services ' +
              '(e.g. docker compose up -d), migrate, seed. Safe to run again: they run on each start. Longer, and only for the preview: ' +
              "a script in the repository's .brigade/ folder (e.g. .brigade/preview/setup.sh)",
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'Settings for setup and the app, e.g. {"NEXTAUTH_URL": "${BRIGADE_PREVIEW_URL}", "DATABASE_URL": "postgres://…localhost…"}. ' +
              'A secret the app only needs locally may be a random value here; one only a person has is a preview variable, never here.',
          },
          envFile: {
            type: 'string',
            description:
              'Also write env into this file, relative to cwd (e.g. ".env.local"), keeping its other lines',
          },
          credentials: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 10,
            description:
              'Vault credentials (by id) whose variables the app gets. Prefer preview variables: a preview with credentials needs you to start it',
          },
          paths: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 10,
            description:
              'Pages to check, e.g. ["/", "/signin", "/the-page-you-changed"]: the home page, sign-in, and what you built',
          },
          timeoutSeconds: {
            type: 'number',
            description:
              'How long to wait for the port to answer (default 120, 600 with setup; up to 600)',
          },
          archive: {
            type: 'string',
            description:
              'Shell commands run in cwd once the thread goes quiet, to free what setup made outside the ' +
              'checkout: e.g. "docker compose down -v", or dropping a database it created elsewhere',
          },
          device: {
            type: 'object',
            description:
              'A mobile app: opened on a simulator once the server answers, in dev mode on it. Saved with it by save_preview.',
            properties: {
              platform: { type: 'string', enum: ['ios', 'android'] },
              app: {
                type: 'string',
                description:
                  'Its iOS bundle identifier or Android package name (app.json ios.bundleIdentifier / android.package)',
              },
              url: {
                type: 'string',
                description:
                  'The link that opens the development build on the server, ${PORT} being its port, e.g. ' +
                  '"exp+<slug>://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${PORT}" (slug from app.json). ' +
                  "Android reaches the computer's localhost (adb reverse)",
              },
              install: {
                type: 'string',
                description:
                  'Run in cwd when the simulator does not have the app: builds and installs a development build, ' +
                  'e.g. "npx expo run:ios --no-bundler --device $BRIGADE_DEVICE_ID" or ' +
                  '"npx expo run:android --no-bundler --device $BRIGADE_DEVICE_NAME". Stopped once the app is installed',
              },
              name: {
                type: 'string',
                description:
                  'A device by its name in device_list, e.g. "iPhone 17 Pro" (default: one booted, else the first)',
              },
              os: {
                type: 'string',
                description:
                  'Only devices on this OS version, e.g. "26" for iOS 26.x, when the app does not run on a newer one',
              },
            },
            required: ['platform', 'app', 'url'],
          },
        },
      }),
      execute: async (args, { abortSignal, toolCallId }) => {
        let input = args
        let passed = false
        let from: string[] | undefined
        // Saved in Brigade before repositories had .brigade/settings.toml: the next save writes it.
        let unfiled = false
        if (args.repository && !args.command) {
          const saved = await previews.saved(args.repository)
          if (!saved) {
            const others = await previews.otherSetups(args.repository).catch(() => [])
            return {
              status: 'none',
              note:
                `${args.repository} has no preview set up: no .brigade/settings.toml in its checkout, none saved in Brigade. ` +
                (others.length
                  ? `Start from the setup and run scripts in its ${others.join(', ')}, and its README. `
                  : '') +
                'Set it up (setup, env, command), start it, and once its check passes, save it with save_preview.',
            }
          }
          const { recipe, checkout } = saved
          if (saved.from !== 'brigade') from = saved.from
          else if (recipe.inRepository !== false) unfiled = true
          passed = recipe.passed === true
          input = {
            ...recipe,
            cwd: recipe.cwd ? `${checkout}/${recipe.cwd}` : checkout,
            repository: args.repository,
            ...(args.paths?.length ? { paths: args.paths } : {}),
          }
        }
        if (!input.command || !input.port)
          throw new Error('Give the command and port, or a repository with a saved preview')
        const device = input.device ? PreviewDevice.safeParse(input.device) : undefined
        if (device && !device.success)
          throw new Error(
            `device: ${device.error.issues.map((i) => `${i.path.join('.') || 'it'}: ${i.message}`).join('; ')}`,
          )
        const envFiles: string[] = []
        for (const credentialId of input.credentials ?? []) {
          const released = await credentials.env(credentialId, {
            toolCallId,
            toolName: 'start_preview',
            input: { credentialId },
          })
          envFiles.push(released.file)
        }
        const paths = input.paths?.length ? input.paths : ['/']
        const result = await previews.start(
          {
            command: input.command,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            port: input.port,
            ...(input.ports?.length ? { ports: input.ports } : {}),
            ...(input.timeoutSeconds ? { timeoutMs: input.timeoutSeconds * 1000 } : {}),
            ...(input.setup?.trim() ? { setup: input.setup } : {}),
            ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}),
            ...(input.envFile ? { envFile: input.envFile } : {}),
            ...(input.credentials?.length ? { credentials: input.credentials, envFiles } : {}),
            paths,
            ...(input.repository ? { repository: input.repository } : {}),
            ...(passed ? { passed } : {}),
            ...(input.archive?.trim() ? { archive: input.archive } : {}),
            ...(device?.data ? { device: device.data } : {}),
          },
          abortSignal,
        )
        const onDevice = result.device
        const started = {
          ...result,
          ...(from ? { from } : {}),
          ...(onDevice?.status === 'failed'
            ? {
                deviceNote:
                  'The app did not open on the device: fix what `device.reason` and preview_logs say (its install ' +
                  'command, its id, its link), then start the preview again.',
              }
            : onDevice && onDevice.status !== 'open'
              ? {
                  deviceNote:
                    'The app is still being built or opened on the device; it goes on without you. Read preview_logs ' +
                    'later to see how it went.',
                }
              : {}),
        }
        if (result.status !== 'running') return started
        const check = await checked(previews, paths, abortSignal)
        return {
          ...started,
          check,
          ...(unfiled && check.ok
            ? {
                note:
                  "Its setup is saved in Brigade only, not in the repository's .brigade/settings.toml: save it " +
                  'with save_preview, which writes that file in the checkout, and commit it, in a pull request of ' +
                  'its own unless the person wants it in this one or an open pull request already adds it.',
              }
            : {}),
        }
      },
    }),
    check_preview: tool({
      description:
        "Open the running preview's pages with Chrome as a person would, again. Only when the person asks, " +
        'when the preview crashed or restarted, or once after you fixed what its last check found. Reports each ' +
        "page's status, whether it is blank, script and server errors, with screenshots to read. Not after " +
        'edits while the person tries it: the preview reloads by itself and they see it. Pass only the pages ' +
        'you need; once a check passed, it waits less for pages to settle.',
      inputSchema: jsonSchema<{ paths?: string[] }>({
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 10,
            description:
              'Pages to check (default: those it started with; after a check passed, the first of them)',
          },
        },
      }),
      execute: (input, { abortSignal }) => checked(previews, input.paths ?? [], abortSignal),
    }),
    save_preview: tool({
      description:
        "Save how this thread's preview starts (setup, env, credentials, command, ports, pages to check, archive, device) as its " +
        "repository's preview, so a later thread starts it in one step with start_preview({ repository }). " +
        'Only once its check passes, unless what it found is expected: then look at the screenshots and give the ' +
        '`reason` (e.g. "/admin redirects to sign-in"). Saving again replaces it. Secrets only a person has go in ' +
        "the repository's preview variables (a variables ask in open_ticket), never in env: they are kept beside it, " +
        'not in it. A random value for a secret the app only needs locally may stay in env. ' +
        'It is saved in Brigade and written to .brigade/settings.toml in the checkout, so each branch has its own ' +
        "and people review it as code: commit it. When the repository's people want none of Brigade's files in it, " +
        'save with `inRepository: false`: kept in Brigade only, for later saves too.',
      inputSchema: jsonSchema<{ reason?: string; inRepository?: boolean }>({
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Why what the last check found is expected, when it did not pass',
          },
          inRepository: {
            type: 'boolean',
            description:
              "false when the repository's people want none of Brigade's files in it; true to write the file again after that",
          },
        },
      }),
      execute: async (input) => {
        const { repository, file } = await previews.save(input.reason, input.inRepository)
        const where = !file
          ? "It is kept in Brigade only, not in the repository's files."
          : file.changed
            ? `It is in ${file.file} in the checkout too: commit it. The first time, in a pull request of its own ` +
              '("Add a Brigade preview") unless the person wants it in this one; later changes go with the code that needs them.'
            : `${file.file} in the checkout already says the same.`
        const local = file?.local
          ? " The checkout also has .brigade/settings.local.toml, a person's own settings, which were part of this " +
            'start: keep in settings.toml only what the team needs.'
          : ''
        return {
          saved: true,
          repository,
          ...(file ? { file: file.file, changed: file.changed } : {}),
          note: `Later threads start it with start_preview({ repository: "${repository}" }). ${where}${local} Mention in your reply that it is saved.`,
        }
      },
    }),
    stop_preview: tool({
      description: "Stop this thread's preview.",
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: () => previews.stop(),
    }),
    preview_logs: tool({
      description:
        "The latest output of this thread's preview (its dev server's console), e.g. to see why a page fails, " +
        'and, while it runs, its address by port (`origins`): test in your browser there rather than starting ' +
        'a copy of your own. On a cloud computer, open `open` first: the preview lets in only a browser that ' +
        'came with its token (for 5 minutes, then for the run), and answers 403 otherwise, also to requests ' +
        "the app's server makes to its own public address (use localhost there).",
      inputSchema: jsonSchema<{ lines?: number }>({
        type: 'object',
        properties: { lines: { type: 'number', description: 'How many lines (default 100)' } },
      }),
      execute: (input) => previews.logs(input.lines ?? 100),
    }),
  }
}

/** Mobile device simulators on the member's computer (see devices/index.ts, docs/devices.md). */
export type DeviceTools = {
  list: () => Promise<DeviceListResponse>
  open: (input: {
    deviceId?: string
    platform?: DevicePlatform
    boot?: boolean
  }) => Promise<{ device: DeviceInfo; command?: string; quickStart?: string }>
  screenshot: (input: {
    deviceId?: string
  }) => Promise<{ device: DeviceInfo; path: string; width: number; height: number }>
  close: (input: { deviceId?: string; shutdown?: boolean }) => Promise<void>
}

/**
 * Tools for listing, opening, screenshotting and closing iOS Simulators and Android Emulators on
 * the member's computer (behind the `devices` feature flag). Deferred under the `devices`
 * namespace on Codex so schemas load on demand.
 */
export function deviceTools(
  devices: DeviceTools,
  options: { defer?: boolean } = {},
): Record<string, Tool> {
  const namespace = {
    name: 'devices',
    description: 'Mobile device simulators (iOS Simulator and Android Emulator)',
  }
  const schema = <T>(value: JSONSchema7) =>
    jsonSchema<T>({
      ...value,
      ...(options.defer ? { [NAMESPACE]: namespace } : {}),
    } as JSONSchema7)

  return {
    device_list: tool({
      description:
        'List iOS Simulators and Android Emulators/devices available on this computer, whether each platform is ' +
        'ready, and which devices are currently open in this thread. On a cloud computer in Phase 1, reports that ' +
        'no local simulators are available and explains how to use a local Mac thread instead.',
      inputSchema: schema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: () => devices.list(),
    }),
    device_open: tool({
      description:
        'Open (and boot if needed) an iOS Simulator or Android Emulator in this thread so the member can watch ' +
        'and interact with it live in the Device view, and receive a pre-bound `agent-device` launcher path to ' +
        'drive apps on it (snapshot, press, fill, install, open). Pass `deviceId` or `platform`, or omit both ' +
        'when only one platform is available.',
      inputSchema: schema<{
        deviceId?: string
        platform?: DevicePlatform
        boot?: boolean
      }>({
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: 'Device UDID (iOS) or AVD/serial id (Android) from device_list',
          },
          platform: {
            type: 'string',
            enum: ['ios', 'android'],
            description: 'Platform to pick when deviceId is omitted',
          },
          boot: {
            type: 'boolean',
            description: 'Boot the simulator/emulator if it is currently shut down (default true)',
          },
        },
      }),
      execute: (input) => devices.open(input),
    }),
    device_screenshot: tool({
      description:
        'Capture a PNG screenshot of an open device simulator in this thread. Saves the PNG under your working ' +
        'directory (images/device-...) and returns its path and dimensions: open the file to inspect the screen.',
      inputSchema: schema<{ deviceId?: string }>({
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: 'Open device id to capture (default: the most recently opened device)',
          },
        },
      }),
      execute: async (input) => {
        const shot = await devices.screenshot(input)
        return {
          device: shot.device,
          path: shot.path,
          width: shot.width,
          height: shot.height,
          next: 'Open the file to look at it.',
        }
      },
    }),
    device_close: tool({
      description:
        'Close an open device in this thread, releasing its `agent-device` launcher and macOS sleep lock. ' +
        'By default keeps the simulator booted for quick reuse; pass `shutdown: true` to power it off too.',
      inputSchema: schema<{ deviceId?: string; shutdown?: boolean }>({
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: 'Open device id to close (omit to close all devices open in this thread)',
          },
          shutdown: {
            type: 'boolean',
            description: 'Also shut down the simulator/emulator process (default false)',
          },
        },
      }),
      execute: async (input) => {
        await devices.close(input)
        return { closed: true, deviceId: input.deviceId ?? null, shutdown: Boolean(input.shutdown) }
      },
    }),
  }
}

/** A command on the thread's machine, as machineTools give it back (see machine-runs.ts). */
export type MachineRunResult = {
  id: string
  command: string
  cwd: string
  status: 'starting' | 'running' | 'succeeded' | 'failed' | 'stopped' | 'timed_out'
  exitCode?: number
  startedAt: string
  endedAt?: string
  seconds: number
  output?: string
  files?: string[]
  library?: { file: string; path: string; size: string; mention?: string }[]
  notes: string[]
}

/** A teammate's commands on its thread's machine of its own: what machineTools reach. */
export type MachineRunTools = {
  run(
    input: {
      command: string
      cwd?: string
      outputs?: string[]
      library?: { from: string; to: string }[]
      env?: Record<string, string>
      envFiles?: string[]
      timeoutMs?: number
    },
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<MachineRunResult>
  get(id: string, waitMs: number, lines?: number, signal?: AbortSignal): Promise<MachineRunResult>
  stop(id: string): Promise<MachineRunResult>
  list(): Omit<MachineRunResult, 'output'>[]
}

/** How long a call waits for a command on the machine, unless it says, and at most. */
const MACHINE_WAIT_MINUTES = 10
const MACHINE_WAIT_MAX_MINUTES = 30

/** What to do next, by how the command stands. */
function machineNote(result: MachineRunResult) {
  switch (result.status) {
    case 'starting':
    case 'running':
      return (
        'Still running on the machine, where it goes on without this call. Wait for it with ' +
        `machine_run({ id: "${result.id}" }), or set a wake-up and end your turn; its outputs come back when it ends.`
      )
    case 'succeeded': {
      const said = ['Done.']
      if (result.files?.length)
        said.push(`Its outputs are in your folder: ${result.files.join(', ')}.`)
      if (result.library?.length)
        said.push(
          `Saved to the library from the machine: ${result.library
            .map((file) => file.mention ?? file.path)
            .join(', ')}. Name each by its mention in your reply.`,
        )
      return said.join(' ')
    }
    case 'stopped':
      return 'Stopped.'
    default:
      return (
        'It did not succeed: read its output and notes. machine_run with `lines` gives more of its output ' +
        '(up to 2000 lines).'
      )
  }
}

const withNote = (result: MachineRunResult) => ({ ...result, note: machineNote(result) })

/**
 * Why the wait ended before the command did (arrivals.ts), and what to do: the command goes on
 * on the machine either way. Once it ended meanwhile, the call says so as ever.
 */
function cutShort(result: ReturnType<typeof withNote>, cut: Cut) {
  if (result.status !== 'starting' && result.status !== 'running') return result
  const again = `machine_run({ id: "${result.id}" })`
  return {
    ...result,
    note:
      cut === 'message'
        ? 'A message came in while you waited: it comes with this result. Read it, and answer it if ' +
          `it asks something; the command goes on on the machine. Then wait again with ${again}, or ` +
          'set a wake-up and end your turn.'
        : "Brigade's runner is updating, which ended this wait: the command is still running on the " +
          `machine (id ${result.id}). Wait for it again with ${again}.`,
  }
}

/**
 * Runs a wait of a machine tool, cut short by a message that comes in or a hand-over to the
 * next runner (or by the call's own abort): the turn reads the message now, and an update
 * takes the turn over at once rather than stop it.
 */
async function cutWait(
  arrivals: Arrivals | undefined,
  abortSignal: AbortSignal | undefined,
  wait: (signal: AbortSignal | undefined) => Promise<MachineRunResult>,
) {
  if (!arrivals) return withNote(await wait(abortSignal))
  const watch = arrivals.watch(abortSignal)
  try {
    const result = withNote(await wait(watch.signal))
    return watch.cut ? cutShort(result, watch.cut) : result
  } finally {
    watch.release()
  }
}

/** Minutes a call waits, within bounds. */
const waitMs = (minutes: number | undefined) =>
  Math.min(Math.max(minutes ?? MACHINE_WAIT_MINUTES, 0), MACHINE_WAIT_MAX_MINUTES) * 60_000

/** Heavy commands on the thread's machine of its own: run, wait, read, stop. */
export function machineTools(
  runs: MachineRunTools,
  credentials: Pick<Credentials, 'env'>,
  arrivals?: Arrivals,
  /** The teammate may save to the library (somewhere in it): its commands may too, from there. */
  options: { library?: boolean } = {},
): Record<string, Tool> {
  const library = {
    type: 'array' as const,
    items: {
      type: 'object' as const,
      properties: {
        from: { type: 'string' as const, description: 'A file it makes, relative to cwd' },
        to: {
          type: 'string' as const,
          description: 'Its library path, e.g. "Projects/X/videos/video.mp4"',
        },
      },
      required: ['from', 'to'],
    },
    maxItems: 20,
    description:
      'Files it makes to save to the library straight from the machine once it succeeded, as save_to_library ' +
      'would (same access, size and checks), e.g. [{"from": "renders/video.mp4", "to": "Projects/X/videos/video.mp4"}]. ' +
      'Each one’s mention comes back; the file itself does not, unless also in `outputs`',
  }
  return {
    run_on_machine: tool({
      description:
        "Run a shell command on this thread's machine of its own (8 vCPU, 16 GB) instead of this computer, which " +
        'every teammate of the workspace shares: for work it cannot take without slowing everyone, a render or ' +
        'encode of video or audio, a transcription, a model run on video or images, Docker. Not for code work ' +
        '(installs, builds, a typecheck, lint, the tests of a change: here, since starting the machine takes ' +
        "longer; a whole suite: the repository's checks) nor quick commands (git, reading or searching files, " +
        'small scripts). ' +
        'The folder in `cwd` goes to the machine first: the whole checkout it is in, without .git, node_modules, ' +
        'what git ignores (.env files aside) and files over 2 GB, or the folder alone outside a checkout. Your ' +
        'copy there stays between commands, with what they installed: the next ones send only what changed. ' +
        "The thread's attached files are there too, whatever their size, at the same path relative to your " +
        'working directory as here (from a checkout in it, ../attachments/x.mov), as given to the thread: a ' +
        'copy you edited or removed here does not change them, except in a command run in the attachments ' +
        'folder, which goes as it is. ' +
        'It runs Ubuntu with Node.js, pnpm, Docker, Python, ffmpeg and Chrome, and sudo for anything else ' +
        "(apt-get), but none of this computer's environment, services or credentials: the command installs " +
        'what it needs (e.g. "pip install faster-whisper && python transcribe.py"), with settings in `env` and vault ' +
        'credentials in `credentials`; what it installs stays on its disk. ' +
        'Name in `outputs` the files or folders it makes that you need here (' +
        (options.library ? '' : 'a video, ') +
        'frames to look at, a transcript), relative to cwd: they come back to the same place in your folder ' +
        'once it ends, whether it succeeded or not. ' +
        (options.library
          ? 'A file for the library (a render, a video) goes there from the machine with `library` instead, never ' +
            'through this computer: do not bring it back to save it. '
          : '') +
        'Waits up to `waitMinutes` for it to end, or until a message comes in or Brigade updates; a longer ' +
        'one keeps running there: wait again with machine_run.',
      inputSchema: jsonSchema<{
        command: string
        cwd?: string
        outputs?: string[]
        library?: { from: string; to: string }[]
        env?: Record<string, string>
        credentials?: string[]
        timeoutMinutes?: number
        waitMinutes?: number
      }>({
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description:
              'Run with bash in cwd on the machine, e.g. "npx hyperframes render --quality looks -o renders/video.mp4"',
          },
          cwd: {
            type: 'string',
            description:
              'The folder it runs in, relative to your working directory: a checkout, a folder of one, or a ' +
              "project's folder (not your whole working directory)",
          },
          outputs: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 20,
            description:
              'Files or folders it makes, relative to cwd, brought back here once it ends, e.g. ["renders/frames"]',
          },
          ...(options.library ? { library } : {}),
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Settings it gets, e.g. {"NODE_OPTIONS": "--max-old-space-size=8192"}',
          },
          credentials: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 10,
            description:
              'Vault credentials (by id) whose variables it gets; their values are hidden in its output',
          },
          timeoutMinutes: {
            type: 'number',
            description: 'Stopped past this long (default 60, up to 360)',
          },
          waitMinutes: {
            type: 'number',
            description: `How long this call waits for it to end (default ${MACHINE_WAIT_MINUTES}, up to ${MACHINE_WAIT_MAX_MINUTES}; 0 to start it and go on)`,
          },
        },
        required: ['command'],
      }),
      execute: async (input, { abortSignal, toolCallId }) => {
        if (input.library?.length && !options.library)
          throw new Error(
            'You may not save to the library: name the files in `outputs` to bring them back instead',
          )
        const envFiles: string[] = []
        for (const credentialId of input.credentials ?? []) {
          const released = await credentials.env(credentialId, {
            toolCallId,
            toolName: 'run_on_machine',
            input: { credentialId },
          })
          envFiles.push(released.file)
        }
        return cutWait(arrivals, abortSignal, (signal) =>
          runs.run(
            {
              command: input.command,
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(input.outputs?.length ? { outputs: input.outputs } : {}),
              ...(input.library?.length ? { library: input.library } : {}),
              ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}),
              ...(envFiles.length ? { envFiles } : {}),
              ...(input.timeoutMinutes ? { timeoutMs: input.timeoutMinutes * 60_000 } : {}),
            },
            waitMs(input.waitMinutes),
            signal,
          ),
        )
      },
    }),
    machine_run: tool({
      description:
        'A command you started with run_on_machine: wait for it to end (up to `waitMinutes`, or until a ' +
        'message comes in or Brigade updates), read more of its output (`lines`), or stop it (`stop`). ' +
        'Without `id`, lists the commands of this thread.',
      inputSchema: jsonSchema<{
        id?: string
        waitMinutes?: number
        lines?: number
        stop?: boolean
      }>({
        type: 'object',
        properties: {
          id: { type: 'string', description: 'As run_on_machine gave it' },
          waitMinutes: {
            type: 'number',
            description: `How long to wait for it to end (default ${MACHINE_WAIT_MINUTES}, up to ${MACHINE_WAIT_MAX_MINUTES}; 0 not to wait)`,
          },
          lines: {
            type: 'number',
            description: 'How many of its last lines of output (default 60, up to 2000)',
          },
          stop: { type: 'boolean', description: 'Stop it, and all it started on the machine' },
        },
      }),
      execute: async (input, { abortSignal }) => {
        if (!input.id) return { commands: runs.list() }
        if (input.stop) return withNote(await runs.stop(input.id))
        const id = input.id
        return cutWait(arrivals, abortSignal, (signal) =>
          runs.get(id, waitMs(input.waitMinutes), input.lines, signal),
        )
      },
    }),
  }
}

/** Makes an image with Codex's image model, on the thread starter's Codex account. */
export type ImageMaker = (
  input: { prompt: string; references: string[]; toolCallId: string },
  abortSignal?: AbortSignal,
) => Promise<{ path: string; prompt?: string }>

/** For a teammate not on Codex, when the starter has a Codex account: images by Codex. */
export function imageTools(makeImage: ImageMaker): Record<string, Tool> {
  return {
    generate_image: tool({
      description:
        "Make an image (an illustration, a photo, an icon, a mockup, a banner) with OpenAI's image model, " +
        "through the Codex account of the person who started this thread. It spends that account's usage, " +
        'several times a text turn, so make the images asked for, not drafts. Returns the file it saved in your ' +
        'working directory (images/...), which the thread shows; open it to look at it. To change an image, ' +
        'give it as a reference with what to change.',
      inputSchema: jsonSchema<{ prompt: string; references?: string[] }>({
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description:
              'What to draw, in full: subject, style, composition, colours, any text it shows, and its shape (square, landscape, portrait)',
          },
          references: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Image files on this computer to start from or match (an earlier image to edit, a logo, a photo)',
          },
        },
        required: ['prompt'],
      }),
      execute: (input, { abortSignal, toolCallId }) =>
        makeImage(
          { prompt: input.prompt, references: input.references ?? [], toolCallId },
          abortSignal,
        ),
    }),
  }
}

/** Computer use on the person's own Mac, through Brigade Computer Use.app (see ../computer-use.ts). */
export type ComputerUse = {
  /** Asks the app, as this thread's turn (the indicator shows the teammate's name). */
  request: (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    options?: RequestOptions,
  ) => Promise<unknown>
  /** The working directory, where a command runs by default (computer_run). */
  workDir: string
  /** The environment a command gets: what the teammate's own shell gets, without its keys. */
  env: () => Record<string, string>
  /** Where the next screenshot goes: relative to the working directory, and absolute. */
  screenshotPath: () => { path: string; absolute: string }
  /** Show a screenshot in the thread, like a generated image. */
  share: (path: string, toolCallId: string) => void
}

/** computer_run: the helper's own bounds (apps/computer-use-macos Run.swift). */
const COMMAND_TIMEOUT_DEFAULT = 120
const COMMAND_TIMEOUT_MAX = 1800
const COMMAND_OUTPUT_MAX = 100_000

const ABOUT_WINDOWS =
  "On the person's own Windows PC (this computer), in their session. Coordinates are screen pixels " +
  'with the top-left of the main display at 0,0: the same units as computer_screenshot. Clicks, keys and ' +
  "the pointer are the person's own: act when they are not using the PC, or ask first."

const ABOUT_MAC =
  "On the person's own Mac (this computer), through Brigade Computer Use. Coordinates are screen points " +
  'with the top-left of the main display at 0,0: the same units as computer_screenshot and computer_ui_tree. ' +
  'While you act, a pill on their screen shows your name with a Stop button.'

/** On a member's Linux computer, where Brigade.app serves computer use itself. */
const ABOUT_COMPUTER_LINUX =
  "On the person's own Linux computer (this computer), through Brigade.app. Coordinates are screen points " +
  'with the top-left of the main display at 0,0: the same units as computer_screenshot and computer_ui_tree. ' +
  'Shortcuts use ctrl where a Mac uses cmd (cmd is the Super key here). ' +
  'While you act, a pill on their screen shows your name with a Stop button.'

const point = {
  x: { type: 'number', description: 'Screen x, in points' },
  y: { type: 'number', description: 'Screen y, in points' },
} as const

/** How long computer_open_app waits for a window of the app, and then for it to finish opening. */
const WINDOW_WAIT_MS = 5000
const WINDOW_SETTLE_MS = 300

const APP_FOR_KEYS = {
  type: 'string',
  description: 'The app it is for, by the name computer_apps lists (it must be running)',
} as const

/**
 * See and use the apps on a member's Mac or Linux computer: screenshots, the mouse and keyboard,
 * opening apps and reading their interface. For what nothing else reaches:
 * the shell, a CLI or an app's own tools come first.
 */
export function computerUseTools(
  computer: ComputerUse,
  /** Input for a named app, straight to its process (desktop-tools.ts's macAppInput). */
  appInput?: AppInput,
  /**
   * A Mac (Brigade Computer Use), a Linux computer (Brigade.app serves the same requests), or a
   * Windows PC (agent-desktop, harness/windows-computer.ts), which has no computer_run (its
   * commands need no helper's permission there) nor ui_tree.
   */
  system: 'mac' | 'windows' | 'linux' = process.platform === 'linux' ? 'linux' : 'mac',
): Record<string, Tool> {
  const windows = system === 'windows'
  const linux = system === 'linux'
  const about = windows ? ABOUT_WINDOWS : linux ? ABOUT_COMPUTER_LINUX : ABOUT_MAC
  /** "Mac", "PC" or "computer", as the descriptions name it. */
  const here = windows ? 'PC' : linux ? 'computer' : 'Mac'
  const act =
    (method: string) =>
    (input: object, { abortSignal }: { abortSignal?: AbortSignal }) =>
      computer.request(method, input as Record<string, unknown>, abortSignal)
  /**
   * Keys and text without an app go to the one in front, whatever it is: Brigade.app itself came
   * back to the front between two calls once, and a shortcut meant for TextEdit went elsewhere.
   * The answer names the app that was in front as they were sent. With an app named, they go to
   * that app's own process instead (appInput), so nothing that comes to the front meanwhile gets
   * them.
   */
  const frontApp = async (signal?: AbortSignal) => {
    const { apps } = (await computer.request('apps', {}, signal)) as {
      apps?: { name?: string; bundleId?: string; active?: boolean }[]
    }
    return apps?.find((running) => running.active)
  }
  /** Whether Brigade Computer Use checks a named app is in front as it sends a key (version 3). */
  let checking: Promise<boolean> | undefined
  const checksFront = (signal?: AbortSignal) =>
    (checking ??= computer
      .request('status', {}, signal)
      .then((status) => Number((status as { version?: unknown }).version) >= 3)
      .catch(() => {
        checking = undefined
        return false
      }))
  /** Keys for a named app, one after the other (computer_key). */
  const namedKeys = new Line()
  const inFront = async (signal?: AbortSignal) => (await frontApp(signal))?.name ?? 'unknown'
  /** Whether an app as computer_apps lists it is the one named (its name, bundle id or .app). */
  const isApp = (app: { name?: string; bundleId?: string } | undefined, named: string) => {
    const wanted = named.toLowerCase().replace(/\.app$/, '')
    return !!app && [app.name, app.bundleId].some((id) => id?.toLowerCase() === wanted)
  }
  const named = (app: string | undefined) => {
    if (!app) return
    if (!appInput)
      throw new Error(
        'Keys for a named app need agent-desktop, which this runner does not have: leave app out to send ' +
          'them to the app in front (bring it there with computer_open_app and check it with computer_apps).',
      )
    return appInput
  }
  const tools: Record<string, Tool> = {
    computer_screenshot: tool({
      description:
        'Take a screenshot of a display. Returns the PNG it saved in your working directory (images/...): open it ' +
        'to look at it. Take one before acting on what is on screen and after, to check it worked. With share, ' +
        'the thread shows it too, for when the person asked to see their screen. ' +
        about,
      inputSchema: jsonSchema<{ display?: number; share?: boolean }>({
        type: 'object',
        properties: {
          display: {
            type: 'number',
            description: '0 (default) is the main display; others follow',
          },
          share: { type: 'boolean', description: 'Also show it in the thread (default false)' },
        },
      }),
      execute: async (input, { abortSignal, toolCallId }) => {
        const { path, absolute } = computer.screenshotPath()
        const shot = (await computer.request(
          'screenshot',
          { path: absolute, display: input.display ?? 0 },
          abortSignal,
        )) as Record<string, unknown>
        if (input.share) computer.share(path, toolCallId)
        return {
          path,
          width: shot.width,
          height: shot.height,
          origin: shot.origin,
          displays: shot.displays,
          next: 'Open the file to look at it. A point in it is at screen (origin.x + x, origin.y + y).',
          ...(input.share ? { shared: 'The thread shows it: do not link or embed its file.' } : {}),
        }
      },
    }),
    computer_click: tool({
      description: 'Click at a point on screen. ' + about,
      inputSchema: jsonSchema<{
        x: number
        y: number
        button?: 'left' | 'right' | 'middle'
        count?: number
        modifiers?: string[]
      }>({
        type: 'object',
        properties: {
          ...point,
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            description: 'Default left',
          },
          count: { type: 'number', description: '2 for a double click, 3 for a triple click' },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['cmd', 'shift', 'alt', 'ctrl'] },
            description: 'Keys held during the click',
          },
        },
        required: ['x', 'y'],
      }),
      execute: act('click'),
    }),
    computer_move: tool({
      description:
        'Move the pointer to a point, e.g. to show a tooltip or a menu on hover. ' + about,
      inputSchema: jsonSchema<{ x: number; y: number }>({
        type: 'object',
        properties: point,
        required: ['x', 'y'],
      }),
      execute: act('move'),
    }),
    computer_drag: tool({
      description: 'Press at one point, drag to another and release. ' + about,
      inputSchema: jsonSchema<{ fromX: number; fromY: number; toX: number; toY: number }>({
        type: 'object',
        properties: {
          fromX: { type: 'number' },
          fromY: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
        },
        required: ['fromX', 'fromY', 'toX', 'toY'],
      }),
      execute: act('drag'),
    }),
    computer_scroll: tool({
      description: 'Scroll at a point. ' + about,
      inputSchema: jsonSchema<{
        x: number
        y: number
        direction: 'up' | 'down' | 'left' | 'right'
        amount?: number
      }>({
        type: 'object',
        properties: {
          ...point,
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          amount: { type: 'number', description: 'Lines to scroll (default 5)' },
        },
        required: ['x', 'y', 'direction'],
      }),
      execute: act('scroll'),
    }),
    computer_type: tool({
      description:
        'Type text where the keyboard focus is (focus the field first). Name the app: the text goes into ' +
        'the field that has its focus, even when another app comes to the front meanwhile, and the app ' +
        'stays where it is. Without one, it goes to the app in front, which the answer names (front), ' +
        'and a newline presses Return. computer_act (type, set_value) on a ref comes first. ' +
        about,
      inputSchema: jsonSchema<{ text: string; app?: string }>({
        type: 'object',
        properties: { text: { type: 'string' }, app: APP_FOR_KEYS },
        required: ['text'],
      }),
      execute: async (input, { abortSignal }) => {
        const target = named(input.app)
        if (target && input.app)
          return { to: input.app, ...(await target.type(input.app, input.text, abortSignal)) }
        const front = await inFront(abortSignal)
        await computer.request('type', { text: input.text }, abortSignal)
        return { ok: true, front }
      },
    }),
    computer_key: tool({
      description:
        `Press a key or a shortcut: "return", "escape", "tab", "${linux || windows ? 'ctrl+n' : 'cmd+n'}", "${linux || windows ? 'ctrl+shift+t' : 'cmd+shift+t'}", "down". Name the ` +
        'app it is for: it is sent only if that app is in front as it goes, to what has its focus (its ' +
        'dialogs and sheets too); nothing is sent otherwise. An app behind others takes no key, ' +
        "so it is refused there unless front: true brings the app forward first (taking the person's focus). " +
        'Without app, it goes to the app in front, which the answer names (front). ' +
        about,
      inputSchema: jsonSchema<{ key: string; app?: string; front?: boolean }>({
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Modifiers (cmd, shift, alt, ctrl) joined with +' },
          app: APP_FOR_KEYS,
          front: {
            type: 'boolean',
            description:
              "Bring the app to the front first when it is behind another, taking the person's focus: " +
              `only when they are not using the ${here} (default false)`,
          },
        },
        required: ['key'],
      }),
      execute: async (input, { abortSignal }) => {
        if (input.app) {
          const app = input.app
          // One named key at a time: the app checked (or brought) in front, the key sent, and the
          // front checked again, with no other named key in between.
          return namedKeys.run(async () => {
            // An app behind others takes no key: it has no window with the keyboard, and its menus,
            // which shortcuts go through, are off (Cmd+S to TextEdit behind Chrome did nothing).
            const front = await frontApp(abortSignal)
            let brought = false
            if (!isApp(front, app)) {
              if (!input.front)
                throw new Error(
                  `${app} is behind ${front?.name ?? 'another app'}, and an app behind others takes no key ` +
                    '(its menus, which shortcuts go through, are off there), so nothing was sent. If the person ' +
                    `is not using the ${here}, call again with front: true: it brings ${app} to the front first, ` +
                    'taking their focus. Text for one of its fields goes in from behind: computer_act on its ref, ' +
                    'or computer_type with app.',
                )
              const opened = (await computer.request('open_app', { app }, abortSignal)) as {
                name?: string
                active?: boolean
              }
              if (opened.active === false)
                throw new Error(
                  `${opened.name ?? app} did not come to the front, so nothing was sent.`,
                )
              brought = true
            }
            // The helper checks the app is in front and sends the key in one go, to what has the
            // keyboard: the app's Open and Save panels too, which run in a process of their own and
            // which a key for the app's process never reached (Cmd+Shift+G in TextEdit's save sheet).
            if (await checksFront(abortSignal)) {
              try {
                await computer.request('key', { key: input.key, app }, abortSignal)
              } catch (error) {
                if (error instanceof ComputerUseError && error.code === 'not_front')
                  throw new Error(
                    `${error.message}: another app came to the front meanwhile. Look at the screen before trying again.`,
                  )
                throw error
              }
              return { to: app, ...(brought ? { broughtToFront: true } : {}) }
            }
            // An older helper: to the app's process, which its Open and Save panels don't get.
            const target = named(app)!
            return {
              to: app,
              ...(brought ? { broughtToFront: true } : {}),
              ...(await target.press(app, input.key, abortSignal)),
              note: "Sent to the app's process: its Open and Save panels don't get keys this way until Brigade.app is updated (Check for Updates…).",
            }
          }, abortSignal)
        }
        const front = await inFront(abortSignal)
        await computer.request('key', { key: input.key }, abortSignal)
        return { ok: true, front }
      },
    }),
    computer_apps: tool({
      description: `The apps running on this ${here}, which one is in front. ` + about,
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: act('apps'),
    }),
    computer_open_app: tool({
      description:
        (linux
          ? 'Open an app (or bring it to the front) by the name computer_apps lists, its desktop entry ' +
            '(e.g. "Text Editor" or "org.gnome.TextEditor") or its command ("firefox"). It answers once a ' +
            'window of it is there, with its windows. '
          : 'Open an app (or bring it to the front) by name or bundle id, e.g. "Visual Studio Code" or ' +
            '"com.apple.Notes". It answers once a window of it is there, with its windows (an app may open ' +
            'on a dialog: TextEdit on its Open panel, whose New Document makes a document). ') +
        about,
      inputSchema: jsonSchema<{ app: string }>({
        type: 'object',
        properties: { app: { type: 'string' } },
        required: ['app'],
      }),
      execute: async (input, { abortSignal }) => {
        const opened = (await computer.request('open_app', input, abortSignal)) as Record<
          string,
          unknown
        >
        if (!appInput) return opened
        // Its window, once there: a snapshot taken at once read an Open panel still opening (empty)
        // or no window at all (WINDOW_NOT_FOUND).
        const name = typeof opened.name === 'string' && opened.name ? opened.name : input.app
        const until = Date.now() + WINDOW_WAIT_MS
        let windows = await appInput.windows(name, abortSignal)
        while (!windows.length && Date.now() < until) {
          await wait(250, undefined, abortSignal ? { signal: abortSignal } : {})
          windows = await appInput.windows(name, abortSignal)
        }
        if (windows.length)
          await wait(WINDOW_SETTLE_MS, undefined, abortSignal ? { signal: abortSignal } : {})
        return {
          ...opened,
          windows,
          ...(windows.length
            ? {}
            : {
                note: `No window of ${name} yet (an app of the menu bar has none): take a snapshot in a moment.`,
              }),
        }
      },
    }),
    computer_run: tool({
      description: linux
        ? 'Run a shell command (bash) in the person’s own desktop session, through Brigade.app: for a command ' +
          'that clicks, types in, reads or records other apps, such as agent-desktop (for what ' +
          'computer_snapshot and computer_act do not cover: its batch, wait or find), xdotool or a screen ' +
          'recorder. It gets the session’s display and buses whatever your shell has. Everything else goes in ' +
          'your shell. While it runs, the pill shows your name with Stop; whatever it leaves running in its ' +
          'process group is stopped when it ends. Returns its output (stdout and stderr, the last ' +
          `${COMMAND_OUTPUT_MAX / 1000} KB) and exit code. On the person's own Linux computer (this computer).`
        : 'Run a shell command (zsh) through Brigade Computer Use, so that it gets the helper’s Accessibility and ' +
          'Screen Recording: for a command that clicks, types in, reads or records other apps, such as ' +
          'agent-desktop (for what computer_snapshot and computer_act do not cover: its batch, wait or find), ' +
          'osascript with System Events or a screen recorder. Commands in your own shell have ' +
          'neither on this Mac, and fail for lack of them (agent-desktop: PERM_DENIED): run those here, and ' +
          'everything else in your shell. While it runs, the pill shows your name with Stop; whatever it leaves ' +
          'running in the background is stopped when it ends. Returns its output (stdout and stderr, the last ' +
          `${COMMAND_OUTPUT_MAX / 1000} KB) and exit code. On the person's own Mac (this computer).`,
      inputSchema: jsonSchema<{ command: string; cwd?: string; timeout?: number }>({
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: `The command line, run with ${linux ? 'bash' : 'zsh'} -c`,
          },
          cwd: {
            type: 'string',
            description: 'Where it runs: relative to your working directory (default), or absolute',
          },
          timeout: {
            type: 'number',
            description: `Seconds before it is stopped (default ${COMMAND_TIMEOUT_DEFAULT}, at most ${COMMAND_TIMEOUT_MAX})`,
          },
        },
        required: ['command'],
      }),
      execute: async (input, { abortSignal }) => {
        const timeout = Math.min(
          Math.max(Math.round(input.timeout ?? COMMAND_TIMEOUT_DEFAULT), 1),
          COMMAND_TIMEOUT_MAX,
        )
        // An interrupted turn stops its command too, rather than leaving it to its timeout.
        const cancel = () => void computer.request('cancel', {}).catch(() => undefined)
        abortSignal?.addEventListener('abort', cancel, { once: true })
        try {
          return await computer.request(
            'run',
            {
              command: input.command,
              cwd: resolve(computer.workDir, input.cwd ?? '.'),
              env: computer.env(),
              timeout,
            },
            abortSignal,
            { wait: (timeout + 30) * 1000, once: true },
          )
        } catch (error) {
          if (error instanceof ComputerUseError && error.code === 'unknown_method')
            throw new Error(
              `The Brigade Computer Use on this ${here} is too old to run commands: ask the person to update ` +
                'Brigade.app (Check for Updates… in its menu), then try again.',
            )
          throw error
        } finally {
          abortSignal?.removeEventListener('abort', cancel)
        }
      },
    }),
    computer_ui_tree: tool({
      description:
        "An app's interface as text: each element's role, title, value and frame [x,y w×h] in screen points. " +
        'Cheaper and more exact than a screenshot to find what to click: click the middle of its frame. ' +
        'computer_snapshot comes first: its refs act without moving the pointer. ' +
        about,
      inputSchema: jsonSchema<{
        app?: string
        maxDepth?: number
        maxNodes?: number
        menus?: boolean
      }>({
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: linux
              ? 'Name or desktop entry, as computer_apps lists it (default: the app in front)'
              : 'Name, bundle id or pid (default: the app in front)',
          },
          maxDepth: { type: 'number', description: 'Default 12' },
          maxNodes: { type: 'number', description: 'Default 400' },
          menus: { type: 'boolean', description: 'Include the menu bar (default false)' },
        },
      }),
      execute: act('ui_tree'),
    }),
  }
  // Windows: commands need no helper to reach other apps there (the shell's own do), and
  // computer_snapshot reads an app's tree.
  if (windows) {
    delete tools.computer_run
    delete tools.computer_ui_tree
  }
  return tools
}

/** The contract propose_goal takes (GoalContractInput), described for the model. */
const GOAL_CONTRACT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    outcome: {
      type: 'string',
      description: 'The result expected, in the person\'s language, in a line: "10 demos booked"',
    },
    deadline: {
      type: 'string',
      description:
        'When the result is due, ISO 8601 with its offset ("2026-11-14T18:00:00+01:00"). Leave it out for a work goal with no date: the budget\'s hours bound it.',
    },
    target: {
      type: 'object',
      description:
        "Where the measurement must land. Required, except for a command's exit code (it must exit 0) and the person's judgment.",
      properties: {
        comparison: { type: 'string', enum: ['at_least', 'at_most'] },
        value: { type: 'number' },
        unit: {
          type: 'string',
          description:
            'What the value counts, in the person\'s language: "demos", "€ MRR", "position"',
        },
      },
      required: ['comparison', 'value'],
    },
    recipe: {
      type: 'object',
      description:
        'How Brigade measures it, never you. kind command: a shell command run in your working folder on this computer, as you (read exit_code: reached when it exits 0; last_number: the last number it prints). ' +
        'kind app: a read operation of an App account you were granted (list_apps gives its connectionId; operation as its tool names it without the account suffix, input fixed), with read.path (dotted, with indexes, into its answer) and read.op value | count (the length of a list there) | sum (of read.field across a list); measured every everyMinutes (15 or more) and after each turn. ' +
        'kind list: a list file of the library (path): its ticked lines. kind person: no figure is possible; the person judges at the deadline or before.',
      properties: {
        kind: { type: 'string', enum: ['command', 'app', 'list', 'person'] },
        command: { type: 'string' },
        read: {
          description: 'command: "exit_code" or "last_number". app: { path, op, field }.',
        },
        timeoutMinutes: { type: 'number', description: 'command: at most 30, 10 by default' },
        everyMinutes: {
          type: 'number',
          description: 'app, list or command: also measured this often, at least 15',
        },
        connectionId: { type: 'string' },
        operation: { type: 'string' },
        input: { type: 'object' },
        path: { type: 'string', description: "list: the list file's library path" },
      },
      required: ['kind'],
    },
    permissions: {
      type: 'array',
      description:
        'Writes allowed in advance: each one precise operation of one App account with a cap a day, never a category. They go without asking within it; past the cap or outside the list, a write asks as usual. Ask only for what the goal needs.',
      items: {
        type: 'object',
        properties: {
          connectionId: { type: 'string' },
          operation: {
            type: 'string',
            description: 'As its tool names it without the account suffix: gmail_send',
          },
          label: {
            type: 'string',
            description: 'In the person\'s language: "Gmail: send, 20 a day"',
          },
          perDay: { type: 'number', description: 'At most this many calls in 24 hours' },
          onlyWhen: {
            type: 'array',
            description:
              'Only when each argument is one of its values: [{ argument: "subreddit", oneOf: ["a", "b"] }]',
            items: {
              type: 'object',
              properties: {
                argument: { type: 'string' },
                oneOf: { type: 'array', items: { type: 'string' } },
              },
              required: ['argument', 'oneOf'],
            },
          },
          afterChecks: {
            type: 'boolean',
            description: 'A merge only once every required check of its pull request passed',
          },
        },
        required: ['connectionId', 'operation', 'label', 'perDay'],
      },
    },
    budget: {
      type: 'object',
      description:
        "The person's subscription it may spend, sub-threads included, in tokens as Usage counts them (input with the cache, and output; a busy hour of work is often several million), and the longest it runs, in hours. It must never use up the quota their other threads need.",
      properties: { tokens: { type: 'number' }, hours: { type: 'number' } },
      required: ['tokens', 'hours'],
    },
    stallTurns: {
      type: 'number',
      description: 'Turns in a row without progress before it stops (6 by default)',
    },
  },
  required: ['outcome', 'recipe', 'budget'],
}

/**
 * Goals (docs/goals.md): the contract a `/goal` becomes, where it stands, and its summary once
 * over. In a thread a person started, at the top; a sub-thread working on one of its levers reads
 * where it stands. Through the schedule calls, which the API checks.
 */
export function goalTools(call: ScheduleCaller, options: { top: boolean }): Record<string, Tool> {
  const status = tool({
    description:
      "Where this thread's goal stands, as Brigade measures it: its status, the latest measurements, the budget spent, the deadline, turns without progress, and each permission's use today. Use it to see which levers move the measurement.",
    inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
    execute: (input, { toolCallId }) =>
      call({ operation: { name: 'goal_status' }, toolCallId, toolName: 'goal_status', input }),
  })
  if (!options.top) return { goal_status: status }
  return {
    propose_goal: tool({
      description:
        'Propose the contract of the goal the person set with /goal, for them to approve or correct in one click. Brigade then keeps you working until its measurement confirms it, its deadline or budget runs out, or nothing moves. Call it again to replace a proposal nobody decided yet.',
      inputSchema: jsonSchema<{ contract: GoalContractInput }>({
        type: 'object',
        properties: { contract: GOAL_CONTRACT_SCHEMA },
        required: ['contract'],
      }),
      execute: async (input, { toolCallId }) => {
        // Checked here, so the teammate reads what to fix rather than a schema error.
        const contract = GoalContractInput.safeParse(input.contract)
        if (!contract.success)
          throw new Error(
            `The contract is not complete: ${contract.error.issues
              .map((i) => `${i.path.join('.') || 'contract'}: ${i.message}`)
              .join('; ')}`,
          )
        return call({
          operation: { name: 'propose_goal', contract: contract.data },
          toolCallId,
          toolName: 'propose_goal',
          input,
        }).catch((error: unknown) => {
          if (errorMessage(error).includes('could not read this call'))
            throw new Error(GOALS_UNKNOWN)
          throw error
        })
      },
    }),
    goal_status: status,
    goal_report: tool({
      description:
        'Once Brigade says the goal is over: its summary, once. The final measurement and where it ended in `summary`, what moved the measurement in `worked`, what did nothing in `didNotWork`, a line each.',
      inputSchema: jsonSchema<{ summary: string; worked?: string[]; didNotWork?: string[] }>({
        type: 'object',
        properties: {
          summary: { type: 'string' },
          worked: { type: 'array', items: { type: 'string' } },
          didNotWork: { type: 'array', items: { type: 'string' } },
        },
        required: ['summary'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'goal_report',
            summary: input.summary,
            worked: input.worked ?? [],
            didNotWork: input.didNotWork ?? [],
          },
          toolCallId,
          toolName: 'goal_report',
          input,
        }),
    }),
  }
}

/** What propose_goal says on an API from before goals. */
const GOALS_UNKNOWN =
  "Brigade's server does not have goals yet: it is older than this computer's runner. Tell the person, and work on what they asked as a usual request."

/**
 * Missions (docs/missions.md): in a thread of a mission (the spec's `mission`), its teammates plan
 * dated actions Brigade runs at their time, and record what went out and the mission's number. The
 * API checks the thread belongs to the mission.
 */
const METRIC_SCHEMA: JSONSchema7 = {
  type: 'object',
  description:
    'The number it follows, when one says whether it works: "Followers", with its target',
  properties: {
    label: { type: 'string', description: 'Its name: "Followers"' },
    unit: { type: 'string', description: 'Its unit, if any: "€", "%"' },
    target: { type: 'number', description: 'Where it aims, if said: 2000' },
  },
  required: ['label'],
}

type MetricInput = { label: string; unit?: string; target?: number }

/**
 * A mission made of the work delegated in this thread (docs/missions.md), where its starter has
 * the feature, in a thread a person started at the top that belongs to none yet.
 */
export function createMissionTools(call: ScheduleCaller): Record<string, Tool> {
  return {
    create_mission: tool({
      description:
        'Make this thread a mission: ongoing work the person delegated to you (grow an account, answer a community, ' +
        'keep a channel going), with no end date. It shows on the Missions page with its plan, what waits on the ' +
        'person and what went out; this thread, its sub-threads and routines, and what you start from here belong ' +
        'to it. Only once the person delegated ongoing work or agreed to it: never for a one-off task or a deliverable.',
      inputSchema: jsonSchema<{ title: string; objective: string; metric?: MetricInput }>({
        type: 'object',
        properties: {
          title: { type: 'string', description: 'A few words: "Grow LinkedIn for brigade.lol"' },
          objective: {
            type: 'string',
            description:
              'What it is for, in one line: "2,000 followers by January, two posts a week"',
          },
          metric: METRIC_SCHEMA,
        },
        required: ['title', 'objective'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'create_mission',
            title: input.title,
            objective: input.objective,
            ...(input.metric ? { metric: input.metric } : {}),
          },
          toolCallId,
          toolName: 'create_mission',
          input,
        }),
    }),
  }
}

export function missionTools(
  call: ScheduleCaller,
  mission: { number: { label: string; unit: string | null } | null },
): Record<string, Tool> {
  const tools: Record<string, Tool> = {
    update_mission: tool({
      description:
        "Change this thread's mission when the person changes it: its title, objective or number (metric: null " +
        'drops it); archive: true once the person ends the work.',
      inputSchema: jsonSchema<{
        title?: string
        objective?: string
        metric?: MetricInput | null
        archive?: boolean
      }>({
        type: 'object',
        properties: {
          title: { type: 'string' },
          objective: { type: 'string' },
          metric: { anyOf: [METRIC_SCHEMA, { type: 'null' }] },
          archive: { type: 'boolean' },
        },
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'update_mission',
            ...(input.title ? { title: input.title } : {}),
            ...(input.objective ? { objective: input.objective } : {}),
            ...(input.metric !== undefined ? { metric: input.metric } : {}),
            ...(input.archive ? { archive: true } : {}),
          },
          toolCallId,
          toolName: 'update_mission',
          input,
        }),
    }),
    plan_action: tool({
      description:
        "Plan a dated action of this thread's mission (a post at 14:30 Monday, a reply once a thread opens): at its time " +
        'Brigade prompts the mission’s thread with your instructions, as a wake-up does, and it shows on the Missions ' +
        'page’s week. With a draft, a person approves it on a ticket before approveBy, or it does not go: at its time ' +
        'you get the approved draft. Use it only for what is truly dated; opportunistic work stays in routines.',
      inputSchema: jsonSchema<{
        at: string
        title: string
        instructions: string
        draft?: string
        approveBy?: string
      }>({
        type: 'object',
        properties: {
          at: {
            type: 'string',
            description: 'When it runs: ISO 8601 with its offset, e.g. "2026-11-17T14:30:00+01:00"',
          },
          title: {
            type: 'string',
            description: 'What it is, in a few words: "LinkedIn post: routines"',
          },
          instructions: {
            type: 'string',
            description: 'What to do then, standing alone: the prompt you get at its time',
          },
          draft: {
            type: 'string',
            description:
              'The exact text a person approves before it goes out, when it needs approval',
          },
          approveBy: {
            type: 'string',
            description:
              'With a draft: approved by then (ISO 8601), or it does not go. Default: 15 minutes before `at`',
          },
        },
        required: ['at', 'title', 'instructions'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'plan_action',
            at: input.at,
            title: input.title,
            instructions: input.instructions,
            ...(input.draft ? { draft: input.draft } : {}),
            ...(input.approveBy ? { approveBy: input.approveBy } : {}),
          },
          toolCallId,
          toolName: 'plan_action',
          input,
        }),
    }),
    list_actions: tool({
      description:
        "The mission's planned actions, with their ids and states (planned, awaiting_approval), and the latest that ran, were declined or expired.",
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: (input, { toolCallId }) =>
        call({ operation: { name: 'list_actions' }, toolCallId, toolName: 'list_actions', input }),
    }),
    cancel_action: tool({
      description:
        'Cancel a planned action of the mission that has not run (its approval ticket closes too).',
      inputSchema: jsonSchema<{ actionId: string }>({
        type: 'object',
        properties: { actionId: { type: 'string', description: 'From list_actions' } },
        required: ['actionId'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: { name: 'cancel_action', actionId: input.actionId },
          toolCallId,
          toolName: 'cancel_action',
          input,
        }),
    }),
    record_output: tool({
      description:
        'Record what went out for the mission (a post, a comment, a reply…) with its link, once it is out: it shows on ' +
        'the Missions page, instead of a log file. Later, call it again with its outputId and metrics to add the numbers ' +
        'you read where it went out (views, likes, comments). Brigade sees neither: they are your word, so record only ' +
        'what you saw.',
      inputSchema: jsonSchema<{
        outputId?: string
        kind?: string
        channel?: string
        url?: string
        summary?: string
        at?: string
        actionId?: string
        metrics?: Record<string, number>
      }>({
        type: 'object',
        properties: {
          outputId: { type: 'string', description: 'To update one recorded before: its id' },
          kind: {
            type: 'string',
            enum: ['post', 'comment', 'reply', 'article', 'email', 'other'],
          },
          channel: { type: 'string', description: 'Where: "linkedin", "x", "reddit r/selfhosted"' },
          url: { type: 'string', description: 'Its link' },
          summary: { type: 'string', description: 'What it was, in a line' },
          at: { type: 'string', description: 'When it went out (ISO 8601); default now' },
          actionId: { type: 'string', description: 'The planned action it carried out, if any' },
          metrics: {
            type: 'object',
            additionalProperties: { type: 'number' },
            description: 'Its numbers as read: { "views": 1200, "likes": 31 }',
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'record_output',
            ...(input.outputId ? { outputId: input.outputId } : {}),
            ...(input.kind
              ? { kind: input.kind as 'post' | 'comment' | 'reply' | 'article' | 'email' | 'other' }
              : {}),
            ...(input.channel ? { channel: input.channel } : {}),
            ...(input.url ? { url: input.url } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
            ...(input.at ? { at: input.at } : {}),
            ...(input.actionId ? { actionId: input.actionId } : {}),
            ...(input.metrics ? { metrics: input.metrics } : {}),
          },
          toolCallId,
          toolName: 'record_output',
          input,
        }),
    }),
  }
  if (mission.number)
    tools.record_number = tool({
      description:
        `Record the mission's number, ${mission.number.label}${mission.number.unit ? ` (${mission.number.unit})` : ''}, ` +
        'as you read it now where it lives (an analytics page). The Missions page draws its trend. Your word: record only ' +
        'what you read.',
      inputSchema: jsonSchema<{ value: number; note?: string }>({
        type: 'object',
        properties: {
          value: { type: 'number' },
          note: {
            type: 'string',
            description: 'Where it was read: "LinkedIn analytics, followers"',
          },
        },
        required: ['value'],
      }),
      execute: (input, { toolCallId }) =>
        call({
          operation: {
            name: 'record_number',
            value: input.value,
            ...(input.note ? { note: input.note } : {}),
          },
          toolCallId,
          toolName: 'record_number',
          input,
        }),
    })
  return tools
}

/** What a theme tool says on an API from before themes. */
const THEMES_UNKNOWN =
  "Brigade's server does not have themes yet: it is older than this computer's runner. Tell the person it comes with Brigade's next update."

/**
 * Themes (docs/themes.md): the look of the dashboard for the person who started the thread, in
 * their windows only. Through the schedule calls, which the API checks; theme_add_file's file is
 * uploaded by the harness before the call (themeFileCall in index.ts).
 */
export function themeTools(call: ScheduleCaller): Record<string, Tool> {
  const send = (
    operation: ScheduleOperation,
    toolCallId: string,
    toolName: string,
    input: unknown,
  ) =>
    call({ operation, toolCallId, toolName, input }).catch((error: unknown) => {
      if (errorMessage(error).includes('could not read this call')) throw new Error(THEMES_UNKNOWN)
      throw error
    })
  return {
    theme_read: tool({
      description:
        "Read the person's themes for Brigade's dashboard: the one they wear, the ones saved, their last look changes (each with its seq) and the guide to writing one (colours, CSS, files, stable selectors). Call it before your first theme_set in a thread. id: also return that saved theme whole.",
      inputSchema: jsonSchema<{ id?: string }>({
        type: 'object',
        properties: { id: { type: 'string', description: "A saved theme's id" } },
      }),
      execute: (input, { toolCallId }) =>
        send(
          { name: 'theme_read', ...(input.id ? { id: input.id } : {}) },
          toolCallId,
          'theme_read',
          input,
        ),
    }),
    theme_set: tool({
      description:
        "Restyle Brigade's dashboard for the person who started this thread, live in their windows only. With theme: save it (as id, or its name's slug) and wear it. With only id: wear that saved theme, or \"none\" for the dashboard's own look. Read theme_read's guide first; make one small change at a time and ask how it looks.",
      inputSchema: jsonSchema<{ id?: string; theme?: Record<string, unknown> }>({
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Lowercase letters, digits and dashes; "none" takes the theme off',
          },
          theme: {
            type: 'object',
            description:
              "The whole theme: { name, canvas?, accent?, colors?, radius?, font?, fontMono?, css? }, as theme_read's guide says",
            properties: {
              name: { type: 'string' },
              canvas: { type: 'string', description: 'Base background, hex' },
              accent: { type: 'string', description: 'Highlight, hex' },
              colors: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: 'Single colour tokens by name',
              },
              radius: { type: 'string', description: 'e.g. "0.5rem", "0"' },
              font: { type: 'string', description: 'A font-family list' },
              fontMono: { type: 'string', description: 'A font-family list for code' },
              css: { type: 'string', description: "Applied after the dashboard's own styles" },
            },
            required: ['name'],
          },
        },
      }),
      execute: (input, { toolCallId }) =>
        send(
          {
            name: 'theme_set',
            ...(input.id ? { id: input.id } : {}),
            ...(input.theme !== undefined ? { theme: input.theme } : {}),
          },
          toolCallId,
          'theme_set',
          input,
        ),
    }),
    theme_add_file: tool({
      description:
        'Copy an image (png, jpg, webp, gif, avif) or a font (woff2, woff, ttf, otf) from your folder or this thread\'s attachments into a saved theme, up to 5 MB. Its css then names it url("theme:<file>"): the answer gives the name. No SVG.',
      inputSchema: jsonSchema<{ id: string; path: string }>({
        type: 'object',
        properties: {
          id: { type: 'string', description: "The saved theme's id" },
          path: { type: 'string', description: 'The file, as you would read it' },
        },
        required: ['id', 'path'],
      }),
      execute: (input, { toolCallId }) =>
        send(
          { name: 'theme_add_file', id: input.id, path: input.path },
          toolCallId,
          'theme_add_file',
          input,
        ),
    }),
    theme_undo: tool({
      description:
        "Go back on the person's look changes: steps (default 1) undoes that many; seq (from theme_read's history) returns to the look right after that change, 0 to before any. An undo is a change too: undoing it again is a redo.",
      inputSchema: jsonSchema<{ steps?: number; seq?: number }>({
        type: 'object',
        properties: {
          steps: { type: 'number', description: 'How many changes to undo' },
          seq: { type: 'number', description: "A change's seq from theme_read" },
        },
      }),
      execute: (input, { toolCallId }) =>
        send(
          {
            name: 'theme_undo',
            ...(input.steps !== undefined ? { steps: input.steps } : {}),
            ...(input.seq !== undefined ? { seq: input.seq } : {}),
          },
          toolCallId,
          'theme_undo',
          input,
        ),
    }),
  }
}
