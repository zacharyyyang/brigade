// Antigravity tool proxy (docs/harnesses.md): `agy acp` hardcodes ForceAllToolsEager = true for
// per-session MCP servers passed via `session/new` (`mcpServers`), sharing one 20k-token budget
// with skills and other MCP servers (google-antigravity/antigravity-cli#1530). When Brigade
// registers ~80 tools (~84 KB of schemas), `agy` keeps the smallest and silently drops the
// largest — open_ticket, start_preview, github_create_pull_request, create_schedule, etc.
//
// Exposing all Brigade and connected App tools behind two tiny proxy tools (`brigade_tools` and
// `brigade_call`, ~1 KB total) prevents any tool from ever being evicted, regardless of how many
// Apps are connected. EventMapper (events.ts) unwraps `brigade_call` calls back to their real
// tool name and input so tickets, questions, PR/widget cards, and outputs behave identically to
// direct calls on Claude Code.
import { bareToolName } from '@brigade/contracts'
import { asSchema, jsonSchema, tool, type Tool, type ToolSet } from 'ai'
import { mcpToolOf } from './antigravity.js'
import { CATALOG_TOOL } from './tools.js'

/** Discovery tool: list all Brigade tools, search by keywords, or read exact schemas. */
export const BRIGADE_TOOLS_TOOL = 'brigade_tools'
/** Execution tool: invoke any Brigade or connected App tool by name with its input object. */
export const BRIGADE_CALL_TOOL = 'brigade_call'

const HOST_SERVER = 'ai-sdk-harness-tools'
const FOUND_CHARS = 16_000
const FOUND_DESCRIPTION_CHARS = 500
const FOUND_MAX = 8
const DESCRIBE_MAX = 8

type ToolEntry = {
  name: string
  description: string
  inputSchema: unknown
  tool: Tool
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

const charsOf = (value: unknown) => JSON.stringify(value).length

/** Strip the MCP server prefix if the model passed `mcp_ai-sdk-harness-tools_<name>`. */
function normalizeToolName(raw: string): string {
  const trimmed = raw.trim()
  return mcpToolOf(trimmed, HOST_SERVER) ?? trimmed
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse a proxied input value: plain object, or JSON string encoding one. */
function parseProxyInput(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return {}
  if (isPlainObject(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return {}
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isPlainObject(parsed)) return parsed
    } catch {}
  }
  return undefined
}

/**
 * Unwrap a `brigade_call` stream part back to the target Brigade tool's name and input so
 * EventMapper emits the real tool events (PR cards, tickets, questions, answers, outputs).
 */
export function unwrapProxyCall(
  toolName: string,
  input: unknown,
): { toolName: string; input: Record<string, unknown> } | undefined {
  if (bareToolName(toolName) !== BRIGADE_CALL_TOOL) return undefined
  if (!isPlainObject(input)) return undefined
  const rawName = typeof input.name === 'string' ? normalizeToolName(input.name) : ''
  if (!rawName) return undefined
  const unwrapped = parseProxyInput(input.input) ?? {}
  return { toolName: rawName, input: unwrapped }
}

function extractEntries(tools: ToolSet): Map<string, ToolEntry> {
  const entries = new Map<string, ToolEntry>()
  for (const [name, t] of Object.entries(tools)) {
    let inputSchema: unknown = { type: 'object', properties: {} }
    try {
      if (t.inputSchema != null) inputSchema = asSchema(t.inputSchema).jsonSchema
    } catch {}
    entries.set(name, {
      name,
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema,
      tool: t,
    })
  }
  return entries
}

/**
 * Wrap all Brigade and connected App tools behind `brigade_tools` and `brigade_call` so the
 * Antigravity MCP server stays ~1 KB total instead of exceeding `agy acp`'s 20k-token eager cap.
 */
export function antigravityToolProxy(tools: ToolSet): Record<string, Tool> {
  const entries = extractEntries(tools)
  const allNames = [...entries.keys()]

  return {
    [BRIGADE_TOOLS_TOOL]: tool({
      description:
        'Discover Brigade and connected App tools and read their input schemas before calling them ' +
        `with ${BRIGADE_CALL_TOOL}. Pass \`names\` for exact schemas, \`query\` to search by keywords, ` +
        'or neither to list all available tool names.',
      inputSchema: jsonSchema<{ names?: string[]; query?: string }>({
        type: 'object',
        properties: {
          names: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact tool names to get full descriptions and input schemas for',
          },
          query: {
            type: 'string',
            description: 'Keywords to search tool names and descriptions',
          },
        },
      }),
      execute: async (input) => {
        const names = Array.isArray(input?.names)
          ? input.names
              .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
              .slice(0, DESCRIBE_MAX)
          : []
        if (names.length > 0) {
          const found: { name: string; description: string; inputSchema: unknown }[] = []
          const unknown: string[] = []
          const seen = new Set<string>()
          for (const raw of names) {
            const name = normalizeToolName(raw)
            if (seen.has(name)) continue
            seen.add(name)
            const entry = entries.get(name)
            if (!entry) unknown.push(name)
            else
              found.push({
                name: entry.name,
                description: entry.description,
                inputSchema: entry.inputSchema,
              })
          }
          return {
            tools: found,
            ...(unknown.length ? { unknown } : {}),
          }
        }

        const wanted = words(typeof input?.query === 'string' ? input.query : '')
        if (wanted.length === 0) return { tools: allNames }

        const scored = [...entries.values()]
          .map((entry) => {
            const nameWords = words(entry.name)
            const descWords = words(entry.description)
            const score = wanted.reduce(
              (sum, w) =>
                sum +
                (nameWords.some((n) => n === w)
                  ? 4
                  : nameWords.some((n) => n.startsWith(w) || w.startsWith(n))
                    ? 2
                    : 0) +
                (descWords.includes(w) ? 1 : 0),
              0,
            )
            return { entry, score }
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, FOUND_MAX)

        let budget = FOUND_CHARS
        return {
          tools: scored.map(({ entry }) => {
            const summary = {
              name: entry.name,
              description: entry.description.slice(0, FOUND_DESCRIPTION_CHARS),
              ...(entry.description.length > FOUND_DESCRIPTION_CHARS ? { shortened: true } : {}),
            }
            const size = charsOf(summary)
            if (size > budget) return { name: entry.name }
            budget -= size
            const schemaSize = charsOf(entry.inputSchema)
            if (schemaSize > budget) return summary
            budget -= schemaSize
            return { ...summary, inputSchema: entry.inputSchema }
          }),
        }
      },
    }),

    [BRIGADE_CALL_TOOL]: tool({
      description:
        'Call any Brigade or connected App tool by name with its input object ' +
        `(check its schema with ${BRIGADE_TOOLS_TOOL} first).`,
      inputSchema: jsonSchema<{ name: string; input?: Record<string, unknown> }>({
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Tool name, e.g. "github_create_pull_request"',
          },
          input: {
            type: 'object',
            description: "The tool's input object, matching its schema",
          },
        },
        required: ['name'],
      }),
      execute: async (raw, options) => {
        const name = typeof raw?.name === 'string' ? normalizeToolName(raw.name) : ''
        if (!name) {
          throw new Error(
            `Missing tool name. Call ${BRIGADE_TOOLS_TOOL} to list available Brigade tools.`,
          )
        }
        const entry = entries.get(name)
        if (!entry || typeof entry.tool.execute !== 'function') {
          throw new Error(
            `Unknown Brigade tool "${name}". Call ${BRIGADE_TOOLS_TOOL} to see available tools.`,
          )
        }
        const parsedInput = parseProxyInput(raw.input)
        if (!parsedInput) {
          throw new Error(
            `Invalid input for ${name}: expected an object. Call ${BRIGADE_TOOLS_TOOL}({ names: [${JSON.stringify(name)}] }) to check its schema.`,
          )
        }
        const required = (entry.inputSchema as { required?: unknown } | null)?.required
        if (Array.isArray(required)) {
          const missing = required.filter(
            (key): key is string => typeof key === 'string' && parsedInput[key] === undefined,
          )
          if (missing.length > 0) {
            throw new Error(
              `Missing required parameter(s) for ${name}: ${missing.join(', ')}. ` +
                `Call ${BRIGADE_TOOLS_TOOL}({ names: [${JSON.stringify(name)}] }) to check its schema.`,
            )
          }
        }
        return await entry.tool.execute(parsedInput, options)
      },
    }),
  }
}

/**
 * Short system-prompt note for Antigravity listing its available Brigade and connected App tools
 * and how to invoke them through the proxy. Sent via `_meta.antigravity.systemPrompt.append`,
 * which is not subject to `AGENTS.md`'s 24 KB rule-file truncation limit.
 */
export function antigravityToolsNote(names: readonly string[]): string {
  if (names.length === 0) return ''
  return (
    '## Brigade tools\n\n' +
    `Your Brigade and connected App tools are accessed through \`${BRIGADE_TOOLS_TOOL}\` and ` +
    `\`${BRIGADE_CALL_TOOL}\` (not registered as individual MCP tools). ` +
    `Before calling a tool for the first time, call \`${BRIGADE_TOOLS_TOOL}({ names: ["tool_name"] })\` ` +
    `(or \`${BRIGADE_TOOLS_TOOL}({ query: "…" })\`) to read its description and input schema, then call ` +
    `\`${BRIGADE_CALL_TOOL}({ name: "tool_name", input: { … } })\`.\n\n` +
    `Available Brigade tools (${names.length}): ${names.join(', ')}.\n\n` +
    scheduleNote(names)
  )
}

/**
 * Antigravity's own `schedule` tool (a timer or cron that notifies the agent) keeps the turn
 * running until it fires, holding the thread and its computer, and nothing of it outlives the
 * session: on 2026-12-15 a routine's run waited 43 minutes on one to publish a Reddit post, and
 * was stopped as stuck before it fired. No setting of `agy` turns it off (its settings deny by
 * action and target, not by tool), so the teammate is told never to use it, as Claude Code's own
 * schedules are turned off (claude-settings.ts), and what to do instead with the tools it has: a
 * schedule's run, a playbook's thread and Chief have no wake-up (instructions.ts, wakesInChild).
 */
function scheduleNote(names: readonly string[]) {
  const never =
    "Never use Antigravity's own `schedule` tool (a timer or cron): it keeps your turn running " +
    'until it fires, and is lost when the computer or Brigade restarts.'
  const repeats = names.includes('create_schedule')
    ? ` For something that repeats, use \`create_schedule\`.`
    : ''
  if (names.includes('set_wakeup'))
    return (
      `${never} To come back to this thread later, call ` +
      `\`${BRIGADE_CALL_TOOL}({ name: "set_wakeup", … })\` and end your turn.${repeats}`
    )
  return (
    `${never} This thread cannot set a wake-up: do the work now rather than wait for a later ` +
    'time, or, when it can only be done later, say in your reply what is left and when, and end ' +
    `your turn.${repeats}`
  )
}

/**
 * Pi sends every active tool's description and schema with each request: keeping all connected App
 * tools and ~50 Brigade tools eager came to tens of thousands of tokens before the first message,
 * overwhelming smaller and local models. So on Pi, only a small core stays direct tools (waiting
 * tools with no execute, catalog search tools, and the tiny high-frequency tools in `eager`);
 * everything else goes behind `brigade_tools` and `brigade_call`, with their names listed here.
 */
export function piAppToolsNote(names: readonly string[]): string {
  if (names.length === 0) return ''
  return (
    '## Additional Brigade & App tools\n\n' +
    `These tools are reached through \`${BRIGADE_TOOLS_TOOL}\` and \`${BRIGADE_CALL_TOOL}\`, not as ` +
    `direct tools. Before calling one for the first time, read its description and input schema with ` +
    `\`${BRIGADE_TOOLS_TOOL}({ names: ["tool_name"] })\` (or search with ` +
    `\`${BRIGADE_TOOLS_TOOL}({ query: "…" })\`), then call ` +
    `\`${BRIGADE_CALL_TOOL}({ name: "tool_name", input: { … } })\`.\n\n` +
    `Available via ${BRIGADE_TOOLS_TOOL} (${names.length}): ${names.join(', ')}.`
  )
}

/**
 * Core Brigade tools kept eager on Pi: tiny, high-frequency tools needed without a discovery
 * round trip. Waiting tools (those without `execute`, such as `open_ticket` and `ask_user` on Pi)
 * and App catalog tools (`CATALOG_TOOL`) always stay eager too; all other tools go behind
 * `brigade_tools` and `brigade_call`.
 */
export const PI_EAGER_TOOLS: ReadonlySet<string> = new Set([
  'answer_message',
  'message_user',
  'end_turn',
  'search_workspace',
  'report',
  'complete_thread',
  'checkout_repository',
  'run_on_machine',
  'propose_team',
  'chief_answer',
  'chief_retry',
  'chief_report',
])

/**
 * A Pi turn's tools: everything executable outside `eager` (and not a `CATALOG_TOOL`) goes behind
 * `brigade_tools` and `brigade_call` so smaller models don't pay ~15–20k tokens of rarely-used
 * Brigade & App schemas on every request. Waiting tools (no `execute`) always stay direct so Pi
 * pauses on them properly. `proxied` names those behind the proxy (`piAppToolsNote`).
 */
export function piToolProxy(
  tools: Record<string, Tool>,
  eager: ReadonlySet<string> = PI_EAGER_TOOLS,
) {
  const proxied = Object.keys(tools).filter((name) => {
    const t = tools[name]!
    if (typeof t.execute !== 'function') return false
    if (eager.has(name)) return false
    if ((t as unknown as Record<symbol, unknown>)[CATALOG_TOOL]) return false
    return true
  })
  if (proxied.length === 0) return { tools, proxied }
  const behind = new Set(proxied)
  return {
    tools: {
      ...Object.fromEntries(Object.entries(tools).filter(([name]) => !behind.has(name))),
      ...antigravityToolProxy(Object.fromEntries(proxied.map((name) => [name, tools[name]!]))),
    },
    proxied,
  }
}
