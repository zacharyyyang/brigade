import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { asSchema, jsonSchema, tool, type ToolExecutionOptions } from 'ai'
import {
  BRIGADE_CALL_TOOL,
  BRIGADE_TOOLS_TOOL,
  antigravityToolProxy,
  antigravityToolsNote,
  piAppToolsNote,
  piToolProxy,
  unwrapProxyCall,
} from '../src/harness/antigravity-tools.js'
import { CATALOG_TOOL } from '../src/harness/tools.js'
import { EventMapper } from '../src/harness/events.js'
import { laterTools } from '../src/harness/index.js'

const opts = (toolCallId = 'tc-1'): ToolExecutionOptions => ({ toolCallId, messages: [] })

function sampleTools() {
  const calls: { name: string; input: unknown; toolCallId: string }[] = []
  const tools = {
    github_create_pull_request: tool({
      description: 'Open a pull request from a branch into another.',
      inputSchema: jsonSchema<{ repository: string; title: string; head: string; base?: string }>({
        type: 'object',
        properties: {
          repository: { type: 'string', description: 'owner/name' },
          title: { type: 'string' },
          head: { type: 'string' },
          base: { type: 'string' },
        },
        required: ['repository', 'title', 'head'],
      }),
      execute: async (input, { toolCallId }) => {
        calls.push({ name: 'github_create_pull_request', input, toolCallId })
        return { number: 42, url: 'https://github.com/acme/web/pull/42' }
      },
    }),
    open_ticket: tool({
      description: 'Open a ticket for a person to approve or grant access.',
      inputSchema: jsonSchema<{ title: string; asks: unknown[] }>({
        type: 'object',
        properties: {
          title: { type: 'string' },
          asks: { type: 'array', items: { type: 'object' } },
        },
        required: ['title', 'asks'],
      }),
      execute: async (input, { toolCallId }) => {
        calls.push({ name: 'open_ticket', input, toolCallId })
        return { opened: true }
      },
    }),
    list_schedules: tool({
      description: 'List your schedules on the accounts of the person in this thread.',
      inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
      execute: async (input, { toolCallId }) => {
        calls.push({ name: 'list_schedules', input, toolCallId })
        return { schedules: [] }
      },
    }),
  }
  return { tools, calls }
}

test('exposes only two small proxy tools well below Antigravity eager budget', () => {
  const { tools } = sampleTools()
  const proxy = antigravityToolProxy(tools)
  assert.deepEqual(Object.keys(proxy), [BRIGADE_TOOLS_TOOL, BRIGADE_CALL_TOOL])
  const totalBytes = Object.entries(proxy).reduce((sum, [name, t]) => {
    const schema = t.inputSchema == null ? {} : asSchema(t.inputSchema).jsonSchema
    return sum + JSON.stringify({ name, description: t.description, parameters: schema }).length
  }, 0)
  assert.ok(totalBytes < 2_000, `expected proxy schemas < 2000 B, got ${totalBytes}`)
})

test('brigade_tools lists names, fetches exact schemas, and searches by keyword', async () => {
  const { tools } = sampleTools()
  const proxy = antigravityToolProxy(tools)
  const discover = proxy[BRIGADE_TOOLS_TOOL]!.execute!

  const listed = (await discover({}, opts())) as { tools: string[] }
  assert.deepEqual(listed.tools, ['github_create_pull_request', 'open_ticket', 'list_schedules'])

  const exact = (await discover(
    {
      names: [
        'github_create_pull_request',
        'mcp_ai-sdk-harness-tools_open_ticket',
        'does_not_exist',
      ],
    },
    opts(),
  )) as { tools: { name: string; inputSchema: { required?: string[] } }[]; unknown?: string[] }
  assert.deepEqual(
    exact.tools.map((t) => t.name),
    ['github_create_pull_request', 'open_ticket'],
  )
  assert.deepEqual(exact.tools[0]!.inputSchema.required, ['repository', 'title', 'head'])
  assert.deepEqual(exact.unknown, ['does_not_exist'])

  const searched = (await discover({ query: 'pull request' }, opts())) as {
    tools: { name: string; inputSchema?: unknown }[]
  }
  assert.equal(searched.tools[0]!.name, 'github_create_pull_request')
  assert.ok(searched.tools[0]!.inputSchema)
})

test('brigade_call delegates execution, checks required fields, and normalizes MCP prefixes', async () => {
  const { tools, calls } = sampleTools()
  const proxy = antigravityToolProxy(tools)
  const invoke = proxy[BRIGADE_CALL_TOOL]!.execute!

  const res = await invoke(
    {
      name: 'mcp_ai-sdk-harness-tools_github_create_pull_request',
      input: { repository: 'acme/web', title: 'Add proxy', head: 'brigade/test' },
    },
    opts('call-42'),
  )
  assert.deepEqual(res, { number: 42, url: 'https://github.com/acme/web/pull/42' })
  assert.deepEqual(calls, [
    {
      name: 'github_create_pull_request',
      input: { repository: 'acme/web', title: 'Add proxy', head: 'brigade/test' },
      toolCallId: 'call-42',
    },
  ])

  // Optional input defaults to {} for parameterless tools.
  assert.deepEqual(await invoke({ name: 'list_schedules' }, opts('call-43')), { schedules: [] })

  // JSON-encoded object strings are accepted too.
  assert.deepEqual(
    await invoke(
      {
        name: 'github_create_pull_request',
        input: JSON.stringify({
          repository: 'acme/web',
          title: 'T',
          head: 'b',
        }) as unknown as Record<string, unknown>,
      },
      opts('call-44'),
    ),
    { number: 42, url: 'https://github.com/acme/web/pull/42' },
  )

  await assert.rejects(
    () => invoke({ name: 'github_create_pull_request', input: { repository: 'acme/web' } }, opts()),
    /Missing required parameter\(s\) for github_create_pull_request: title, head/,
  )
  await assert.rejects(
    () => invoke({ name: 'no_such_tool', input: {} }, opts()),
    /Unknown Brigade tool "no_such_tool"/,
  )
})

test('EventMapper unwraps brigade_call to real tool names for PRs, tickets, questions, and answers', () => {
  const emitted: AgentEvent[] = []
  const toolCalls = new Map<string, { toolName: string; input: unknown }>()
  const mapper = new EventMapper(
    (e) => emitted.push(e),
    toolCalls,
    undefined,
    undefined,
    () => 'm-1',
  )

  // 1. Proxied github_create_pull_request emits real tool.started and tool.finished.
  mapper.map({
    type: 'tool-call',
    toolCallId: 'tc-pr',
    toolName: BRIGADE_CALL_TOOL,
    input: {
      name: 'github_create_pull_request',
      input: { repository: 'acme/web', title: 'Ship', head: 'brigade/x' },
    },
  })
  mapper.map({
    type: 'tool-result',
    toolCallId: 'tc-pr',
    toolName: BRIGADE_CALL_TOOL,
    output: { number: 7 },
  })
  assert.equal(emitted[0]!.type, 'tool.started')
  assert.equal(
    (emitted[0] as Extract<AgentEvent, { type: 'tool.started' }>).toolName,
    'github_create_pull_request',
  )
  assert.deepEqual((emitted[0] as Extract<AgentEvent, { type: 'tool.started' }>).input, {
    repository: 'acme/web',
    title: 'Ship',
    head: 'brigade/x',
  })
  assert.equal(emitted[1]!.type, 'tool.finished')
  assert.equal(
    (emitted[1] as Extract<AgentEvent, { type: 'tool.finished' }>).toolName,
    'github_create_pull_request',
  )

  // 2. Proxied open_ticket emits ticket.opened and records open_ticket in toolCalls.
  emitted.length = 0
  mapper.map({
    type: 'tool-call',
    toolCallId: 'tc-ticket',
    toolName: BRIGADE_CALL_TOOL,
    input: {
      name: 'open_ticket',
      input: { title: 'Approve', asks: [{ type: 'approval', title: 'Send it', draft: 'Hello' }] },
    },
  })
  assert.equal(emitted[0]!.type, 'ticket.opened')
  assert.equal(toolCalls.get('tc-ticket')?.toolName, 'open_ticket')

  // 3. Proxied ask_user emits question.asked and records ask_user in toolCalls.
  emitted.length = 0
  mapper.map({
    type: 'tool-call',
    toolCallId: 'tc-ask',
    toolName: BRIGADE_CALL_TOOL,
    input: {
      name: 'ask_user',
      input: { questions: [{ id: 'q1', question: 'Which one?' }] },
    },
  })
  assert.equal(emitted[0]!.type, 'question.asked')
  assert.equal(toolCalls.get('tc-ask')?.toolName, 'ask_user')

  // 4. Proxied answer_message emits message.done with answers and suppresses tool.finished.
  emitted.length = 0
  mapper.map({
    type: 'tool-call',
    toolCallId: 'tc-ans',
    toolName: BRIGADE_CALL_TOOL,
    input: { name: 'answer_message', input: { text: 'On it!' } },
  })
  mapper.map({
    type: 'tool-result',
    toolCallId: 'tc-ans',
    toolName: BRIGADE_CALL_TOOL,
    output: { shown: true },
  })
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0]!.type, 'message.done')
  assert.equal((emitted[0] as Extract<AgentEvent, { type: 'message.done' }>).text, 'On it!')
  assert.equal((emitted[0] as Extract<AgentEvent, { type: 'message.done' }>).answers, 'm-1')

  // 5. Proxied tool-error unwraps toolName too.
  emitted.length = 0
  mapper.map({
    type: 'tool-call',
    toolCallId: 'tc-err',
    toolName: BRIGADE_CALL_TOOL,
    input: { name: 'start_preview', input: { repository: 'acme/web' } },
  })
  mapper.map({
    type: 'tool-error',
    toolCallId: 'tc-err',
    toolName: BRIGADE_CALL_TOOL,
    error: new Error('port in use'),
  })
  assert.equal(emitted[1]!.type, 'tool.finished')
  assert.equal(
    (emitted[1] as Extract<AgentEvent, { type: 'tool.finished' }>).toolName,
    'start_preview',
  )
  assert.equal((emitted[1] as Extract<AgentEvent, { type: 'tool.finished' }>).isError, true)

  // 6. brigade_tools stays as-is (not unwrapped).
  assert.equal(unwrapProxyCall(BRIGADE_TOOLS_TOOL, { query: 'pr' }), undefined)
})

test('antigravityToolsNote lists available tools and proxy usage', () => {
  const note = antigravityToolsNote(['github_create_pull_request', 'open_ticket'])
  assert.match(note, /brigade_tools/)
  assert.match(note, /brigade_call/)
  assert.match(note, /github_create_pull_request, open_ticket/)
  assert.equal(antigravityToolsNote([]), '')
})

test("antigravityToolsNote steers off Antigravity's own schedule tool, to Brigade's wake-up", () => {
  // On 2026-12-15 a routine's run waited on Antigravity's own 43-minute timer and was stopped.
  const note = antigravityToolsNote(['set_wakeup', 'create_schedule', 'open_ticket'])
  assert.match(note, /Never use Antigravity's own `schedule` tool/)
  assert.match(note, /brigade_call\(\{ name: "set_wakeup"/)
  assert.match(note, /`create_schedule`/)
  // A thread without create_schedule is not pointed to it.
  assert.doesNotMatch(antigravityToolsNote(['set_wakeup']), /create_schedule/)
})

test("a schedule's run, which has no wake-up, is told off Antigravity's timer too", () => {
  // That run was a routine's: its tools, as createAgent makes them, have no wake-up to point to.
  const spec = {
    sessionId: 'run',
    origin: 'schedule',
    teammate: { id: 'neon', name: 'Neon', harness: 'antigravity', kind: 'teammate' },
  } as unknown as ThreadSpec
  const names = ['open_ticket', ...Object.keys(laterTools(spec, async () => ({})))]
  assert.ok(!names.includes('set_wakeup'), names.join(', '))
  const note = antigravityToolsNote(names)
  assert.match(note, /Never use Antigravity's own `schedule` tool/)
  assert.match(note, /cannot set a wake-up/)
  assert.doesNotMatch(note, /set_wakeup/)
  // In a thread a person started, the same teammate is pointed to its wake-up.
  const asked = Object.keys(laterTools({ ...spec, origin: 'member' }, async () => ({})))
  assert.match(antigravityToolsNote(['open_ticket', ...asked]), /name: "set_wakeup"/)
})

test('on Pi, non-core Brigade tools and App tools go behind the proxy; core, waiting tools and App catalogs stay direct', async () => {
  const called: string[] = []
  const make = (name: string) =>
    tool({
      description: `The ${name} tool.`,
      inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object', properties: {} }),
      execute: async () => {
        called.push(name)
        return name
      },
    })
  const catalog = make('posthog_find')
  ;(catalog as unknown as Record<symbol, boolean>)[CATALOG_TOOL] = true
  // Waiting tool (no execute, e.g. open_ticket on Pi): must stay direct so Pi pauses on it.
  const waitingTicket = tool({
    description: 'Open a ticket.',
    inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object', properties: {} }),
  })
  const all = {
    neon_run_sql: make('neon_run_sql'),
    github_create_pull_request: make('github_create_pull_request'),
    posthog_find: catalog,
    create_schedule: make('create_schedule'),
    theme_set: make('theme_set'),
    open_ticket: waitingTicket,
    search_workspace: make('search_workspace'),
  }
  const { tools, proxied } = piToolProxy(all)
  assert.deepEqual(proxied, [
    'neon_run_sql',
    'github_create_pull_request',
    'create_schedule',
    'theme_set',
  ])
  assert.deepEqual(Object.keys(tools).sort(), [
    BRIGADE_CALL_TOOL,
    BRIGADE_TOOLS_TOOL,
    'open_ticket',
    'posthog_find',
    'search_workspace',
  ])
  assert.equal(tools.open_ticket, waitingTicket)
  assert.equal(tools.search_workspace, all.search_workspace)
  await tools[BRIGADE_CALL_TOOL]!.execute!({ name: 'neon_run_sql', input: {} }, opts())
  await tools[BRIGADE_CALL_TOOL]!.execute!({ name: 'create_schedule', input: {} }, opts('tc-2'))
  assert.deepEqual(called, ['neon_run_sql', 'create_schedule'])
  // Eager core tools are direct, not duplicated behind the proxy.
  await assert.rejects(
    async () =>
      tools[BRIGADE_CALL_TOOL]!.execute!({ name: 'open_ticket', input: {} }, opts('tc-3')),
    /Unknown Brigade tool/,
  )
  const note = piAppToolsNote(proxied)
  assert.match(note, /neon_run_sql, github_create_pull_request, create_schedule, theme_set/)
  assert.equal(piAppToolsNote([]), '')
})

test('on Pi when every tool is core or waiting, the tools are left as they are', () => {
  const own = {
    open_ticket: tool({
      description: 'Open a ticket.',
      inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object', properties: {} }),
    }),
    search_workspace: tool({
      description: 'Search workspace.',
      inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object', properties: {} }),
      execute: async () => 'ok',
    }),
  }
  const { tools, proxied } = piToolProxy(own)
  assert.equal(tools, own)
  assert.deepEqual(proxied, [])
})
