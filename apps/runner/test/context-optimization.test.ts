import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import {
  BUILTIN_SKILLS,
  type AccountRef,
  type AgentEvent,
  type ThreadSpec,
} from '@brigade/contracts'
import { asSchema, jsonSchema, tool } from 'ai'
import { fitted, listModelsWithLimits, parseModelLimits } from '../src/endpoint.js'
import {
  BRIGADE_CALL_TOOL,
  BRIGADE_TOOLS_TOOL,
  piAppToolsNote,
  piToolProxy,
} from '../src/harness/antigravity-tools.js'
import { EventMapper } from '../src/harness/events.js'
import { agentKey, piMcpServer } from '../src/harness/index.js'
import { createLocalSandboxSession, freePort } from '../src/harness/local-sandbox.js'
import { capTextOutput, capToolOutput, TOOL_OUTPUTS_DIR } from '../src/harness/output-cap.js'
import {
  createPiHarness,
  DEFAULT_ENDPOINT_CONTEXT_WINDOW,
  endpointProvider,
  loginCredentials,
  piModel,
  toolOutputGuard,
} from '../src/harness/pi.js'
import {
  appTools,
  askUserTool,
  boardTools,
  childTools,
  createMissionTools,
  credentialTools,
  doneTools,
  goalTools,
  libraryTools,
  listTools,
  OPEN_TICKET_TOOL,
  openTicketTool,
  playbookInstallTools,
  previewTools,
  repoTools,
  reviewTools,
  scheduleTools,
  startedThreadTools,
  themeTools,
  withCodexNamespace,
} from '../src/harness/tools.js'
import { widgetTools } from '../src/harness/widget-tools.js'
import { builtinSkills, instructions } from '../src/instructions.js'
import { layerMemory, memorySection } from '../src/memory-layers.js'
import { loadPi } from '../src/pi-package.js'

const sampleSpec = (overrides: Partial<ThreadSpec> = {}): ThreadSpec =>
  ({
    sessionId: 's-ctx-1',
    starter: true,
    origin: 'member',
    teammate: {
      id: 'neon',
      name: 'Neon',
      harness: 'antigravity',
      kind: 'teammate',
      instructions: '',
    },
    connectors: [],
    fallbacks: [],
    harnesses: ['claude_code', 'codex', 'pi', 'antigravity'],
    skills: Array.from({ length: 12 }, (_, i) => ({
      name: `skill-${i}`,
      description: `Skill ${i} description`,
      instructions: 'Do the thing.',
      files: [],
      refs: [],
    })),
    items: [],
    designSystems: [],
    themes: true,
    missions: true,
    machine: true,
    devices: true,
    git: { token: 't', url: 'https://example.com', email: 'a@b.c', name: 'Neon' },
    projects: Array.from({ length: 6 }, (_, i) => ({
      id: `p${i}`,
      name: `Project ${i}`,
      brief: 'Long project description that repeats background details. '.repeat(6),
      folder: `Projects/Project ${i}`,
      repositories: [`org/repo-${i}`],
    })),
    project: {
      id: 'p0',
      name: 'Project 0',
      brief: 'Main project brief.',
      memory: '',
      folder: 'Projects/Project 0',
      repositories: ['org/repo-0'],
      connections: [],
      reviewPolicy: 'teammate',
    },
    library: 'read',
    libraryFolders: [],
    ...overrides,
  }) as unknown as ThreadSpec

test('instructions stay compact (< 24 KB with memory) and place memory near the top so Antigravity never truncates it', () => {
  const memoryText = Array.from(
    { length: 20 },
    (_, i) => `- Core fact ${i}: important workspace rule.`,
  ).join('\n')
  const memory = {
    dir: '/home/bt-test/threads/s-ctx-1',
    workspace: layerMemory(memoryText, 'workspace'),
    project: layerMemory(memoryText, 'project'),
    teammate: layerMemory('- Remember to run tests.', 'teammate'),
  }
  const text = instructions(sampleSpec(), memory, '/var/lib/brigade/library/ws', { ready: true })

  // Must stay well under Antigravity's 24 KB rule-file truncation limit.
  assert.ok(
    Buffer.byteLength(text) < 22_000,
    `expected instructions < 22 KB, got ${Buffer.byteLength(text)} bytes`,
  )
  // Memory must appear near the top (well before the 24 KB mark and before static workflow prose).
  const memIdx = text.indexOf('## Workspace memory')
  const codeIdx = text.indexOf('## Code')
  assert.ok(
    memIdx > 0 && memIdx < codeIdx,
    'memory should appear before static code/workflow sections',
  )
  // Duplicate workspace skill list is omitted from AGENTS.md (skills are loaded from .agents/skills).
  assert.doesNotMatch(text, /skill-0.*skill-1/)
  // Compact project listing omits other projects' long briefs inside a project thread.
  assert.doesNotMatch(text, /Long project description that repeats/)
  // Consolidated workflow rules live in the on-demand brigade-workflows built-in skill.
  const skills = builtinSkills(sampleSpec(), '/var/lib/brigade/library/ws')
  const wf = skills.find((s) => s.name === 'brigade-workflows')
  assert.ok(wf, 'brigade-workflows built-in skill exists')
  assert.ok(
    BUILTIN_SKILLS.some((s) => s.name === 'brigade-workflows'),
    'brigade-workflows is registered in BUILTIN_SKILLS',
  )
  // Regression check: brigade-workflows preserves all workflow procedures moved out of AGENTS.md.
  for (const required of [
    'create_schedule',
    'create_trigger',
    'set_wakeup',
    'start_child',
    'start_thread',
    'complete_item',
    'show_playbook',
    'create_mission',
    'theme_set',
  ]) {
    assert.ok(wf.instructions.includes(required), `brigade-workflows missing ${required}`)
  }
})

test('heavy memory keeps full topic descriptions on Claude/Codex/Pi and compacts only Antigravity past 23.8 KB', () => {
  const mkTopics = (count: number) =>
    Array.from(
      { length: count },
      (_, i) =>
        `## Topic ${i}\n\nRead when changing feature area ${i}, accounts, settings, deployments, billing, permissions, or troubleshooting regressions.\n\n- Fact A for topic ${i}.\n- Fact B for topic ${i}.`,
    ).join('\n\n')
  const core = Array.from(
    { length: 12 },
    (_, i) => `- Core rule ${i}: ${'important workspace detail '.repeat(8)}`,
  ).join('\n')
  const memory = {
    dir: '/home/bt-test/threads/s-heavy-1',
    workspace: layerMemory(`${core}\n\n${mkTopics(15)}`, 'workspace'),
    project: layerMemory(`${core}\n\n${mkTopics(13)}`, 'project'),
    teammate: layerMemory('- Remember to run tests.', 'teammate'),
  }

  // Default memorySection strips redundant "Read when " without truncating keywords.
  const sec = memorySection(memory.project, memory.dir, 'project')
  assert.doesNotMatch(sec, /- Topic 0: Read when /)
  assert.match(sec, /troubleshooting regressions \(2L\): `topic-0\.md`/)

  // Claude Code / Codex / Pi keep full topic descriptions so no trigger keywords are lost.
  const spec = sampleSpec()
  for (const harness of ['claude_code', 'codex', 'pi'] as const) {
    const text = instructions(
      { ...spec, teammate: { ...spec.teammate, harness } },
      memory,
      '/var/lib/brigade/library/ws',
      { ready: true },
    )
    assert.match(text, /troubleshooting regressions \(2L\): `topic-0\.md`/, harness)
  }

  // Antigravity compacts topic index descriptions only when AGENTS.md would exceed 23.8 KB.
  const agySpec = (overrides: Partial<ThreadSpec> = {}) =>
    sampleSpec({
      teammate: {
        id: 'neon',
        name: 'Neon',
        harness: 'antigravity',
        kind: 'teammate',
        instructions: '',
        model: null,
      },
      ...overrides,
    })
  const parentText = instructions(agySpec(), memory, '/var/lib/brigade/library/ws', {
    ready: true,
  })
  const childText = instructions(
    agySpec({
      origin: 'child',
      parent: { id: 'p-1', title: 'Parent task' },
      tree: { level: 1, rootId: 'p-1' },
    }),
    memory,
    '/var/lib/brigade/library/ws',
    { ready: true },
  )
  assert.ok(
    Buffer.byteLength(parentText) < 23_800,
    `heavy Antigravity parent AGENTS.md should fit under 23.8 KB cap, got ${Buffer.byteLength(parentText)} B`,
  )
  assert.ok(
    Buffer.byteLength(childText) < 23_800,
    `heavy Antigravity child AGENTS.md should fit under 23.8 KB cap, got ${Buffer.byteLength(childText)} B`,
  )
  for (const snippet of [
    'needs_parent',
    'start_child',
    'set_wakeup',
    'call `report` once',
    'who sent it and from where',
    'go quiet without deciding',
  ]) {
    assert.ok(childText.includes(snippet), `child instructions missing ${snippet}`)
  }
})

test('piMcpServer sets cwd: / and teammate HOME on cloud computers so deferred browser MCP connects without EACCES', async () => {
  const srv = { command: '/usr/bin/node', args: ['/opt/runner/browser-relay.js', '9222'] }
  const local = await piMcpServer(srv, undefined, 'sess-1')
  assert.equal(local.type, 'stdio')
  assert.equal(local.exposure, 'deferred')
  assert.equal(local.command, srv.command)
  assert.deepEqual(local.args, srv.args)
  assert.ok(local.description && local.description.length > 0)
  assert.equal('cwd' in local, false)

  const cloud = await piMcpServer(srv, 'bt-teammate1', 'sess-1')
  assert.equal(cloud.type, 'stdio')
  assert.equal(cloud.exposure, 'deferred')
  assert.equal(cloud.cwd, '/')
  assert.equal(cloud.command, 'env')
  assert.ok(cloud.args.includes('-i'))
  assert.ok(cloud.args.includes('HOME=/home/bt-teammate1'))
  assert.ok(cloud.args.some((a) => a.startsWith('PATH=')))
  assert.ok(cloud.description && cloud.description.length > 0)
})

test('instructions preserve all critical protocols and mode-specific sections without regression', () => {
  const emptyMemory = {
    dir: '/work',
    workspace: layerMemory('', 'workspace'),
    project: layerMemory('', 'project'),
    teammate: layerMemory('', 'teammate'),
  }
  const base = instructions(sampleSpec(), emptyMemory, '/lib', { ready: true })
  // Core syntax blocks and tool pointers must remain intact.
  for (const snippet of [
    '```replies',
    '[merge] Merge #158',
    '[preview] Start the preview',
    '```choices',
    '```done',
    'search_workspace',
    'read_board',
    'checkout_repository',
    'github_create_pull_request',
    'list_apps',
    'list_credentials',
    'fill_credential',
    'open_ticket',
    'brigade-workflows',
    'https://www.brigade.lol/docs',
    'child thread handles the review',
    'never try to get around it',
    '## Previews',
  ]) {
    assert.ok(base.includes(snippet), `standard instructions missing ${snippet}`)
  }

  // Without a browser, instructions warn not to work around sign-in with another credential kind.
  const noBrowser = instructions(sampleSpec(), emptyMemory, '/lib', { ready: false })
  assert.match(noBrowser, /do not ask for a different kind of credential/i)
  assert.doesNotMatch(noBrowser, /desktop control/)

  // On a local desktop with computer use enabled, Do what you can yourself names the desktop tools.
  const withComputer = instructions(sampleSpec(), emptyMemory, '/lib', { ready: false }, true)
  assert.match(
    withComputer,
    /desktop control \(`computer_snapshot`, `computer_screenshot`, `computer_act`\)/,
  )
  assert.ok(
    Buffer.byteLength(withComputer) - Buffer.byteLength(noBrowser) < 160,
    'desktop control hint should stay tiny (< 160 B)',
  )

  // Without GitHub (spec.git = false), previews and brigade-previews stay available for local/thread apps.
  const noGitSpec = sampleSpec({ git: false })
  const noGit = instructions(noGitSpec, emptyMemory, '/lib', { ready: true })
  assert.match(noGit, /## Previews/)
  assert.ok(
    builtinSkills(noGitSpec, '/lib').some((s) => s.name === 'brigade-previews'),
    'brigade-previews skill stays available without GitHub',
  )

  // Active list items, active missions, child threads, playbooks, and Chief stay inline.
  const withList = instructions(
    sampleSpec({ items: [{ id: 'it1', text: 'Ship v2', path: 'roadmap.md', done: false }] }),
    emptyMemory,
    '/lib',
    { ready: true },
  )
  assert.match(withList, /## Your list items/)
  assert.match(withList, /Ship v2/)

  const withMission = instructions(
    sampleSpec({
      mission: {
        id: 'm1',
        title: 'Grow blog',
        objective: '10k visits',
        teammate: { id: 'neon', name: 'Neon' },
        number: null,
      },
    }),
    emptyMemory,
    '/lib',
    { ready: true },
  )
  assert.match(withMission, /## Mission\n\nThis thread works for the mission "Grow blog"/)
  assert.match(withMission, /plan_action/)

  const asChild = instructions(
    sampleSpec({ parent: { id: 'p-1', title: 'Parent task' } }),
    emptyMemory,
    '/lib',
    { ready: true },
  )
  assert.match(asChild, /## This is a child thread/)
  assert.match(asChild, /call `report` once/)
  assert.doesNotMatch(asChild, /## Done/)

  const asPlaybook = instructions(
    sampleSpec({
      playbook: {
        installationId: 'pi-1',
        runId: 'pr-1',
        name: 'Support triage',
        apps: ['gmail'],
        roles: [],
        dryRun: false,
      },
    }),
    emptyMemory,
    '/lib',
    { ready: true },
  )
  assert.match(asPlaybook, /## Playbook/)
  assert.match(asPlaybook, /playbook_report/)
  assert.doesNotMatch(asPlaybook, /## Connected apps/)

  const asChief = instructions(
    sampleSpec({
      teammate: {
        id: 'chief',
        name: 'Chief',
        harness: 'claude_code',
        kind: 'chief',
        instructions: '',
        model: null,
      },
      project: null,
    }),
    emptyMemory,
    '/lib',
    { ready: true },
  )
  assert.match(asChief, /## You are the chief/)
  assert.match(asChief, /propose_team/)
  // Workspace-level thread (no spec.project) still includes short project briefs.
  assert.match(asChief, /Long project description/)
})

test('withCodexNamespace tags deferred tools with x-codex-namespace while keeping core tools eager and compact', () => {
  const noop = async () => ({})
  const allCodexTools = {
    ...withCodexNamespace(
      credentialTools({ list: noop, use: noop, save: noop, fill: noop } as any),
      { name: 'brigade_credentials', description: 'Credentials' },
      true,
    ),
    ...withCodexNamespace(
      libraryTools({
        access: 'read',
        libraryDir: '/lib',
        call: noop,
        readFile: noop,
        stageFile: noop,
        listFiles: noop,
        renderDesign: noop,
      } as any),
      { name: 'brigade_library', description: 'Library' },
      true,
      new Set(['search_workspace']),
    ),
    ...repoTools(noop as any),
    ...withCodexNamespace(
      startedThreadTools(noop as any, { playbook: false }),
      { name: 'brigade_threads', description: 'Threads' },
      true,
    ),
    ...withCodexNamespace(
      scheduleTools(noop as any),
      { name: 'brigade_schedules', description: 'Schedules' },
      true,
    ),
    ...withCodexNamespace(
      appTools(noop as any, { playbook: false }),
      { name: 'brigade_apps', description: 'Apps' },
      true,
    ),
    ...withCodexNamespace(
      boardTools(noop as any, { playbook: false }),
      { name: 'brigade_board', description: 'Board' },
      true,
    ),
    ...withCodexNamespace(
      listTools(noop as any),
      { name: 'brigade_lists', description: 'Lists' },
      true,
    ),
    ...withCodexNamespace(
      childTools(noop as any, { child: false, follow: true, tree: { level: 0, rootId: 'r' } }),
      { name: 'brigade_children', description: 'Children' },
      true,
    ),
    ...withCodexNamespace(
      reviewTools(noop as any),
      { name: 'brigade_reviews', description: 'Reviews' },
      true,
    ),
    ...withCodexNamespace(
      playbookInstallTools(noop as any),
      { name: 'brigade_playbooks', description: 'Playbooks' },
      true,
    ),
    ...withCodexNamespace(
      goalTools(noop as any, { top: true }),
      { name: 'brigade_goals', description: 'Goals' },
      true,
    ),
    ...withCodexNamespace(
      themeTools(noop as any),
      { name: 'brigade_themes', description: 'Themes' },
      true,
    ),
    ...withCodexNamespace(
      createMissionTools(noop as any),
      { name: 'brigade_missions', description: 'Missions' },
      true,
    ),
    ...doneTools(noop as any, { child: false, playbook: false, scheduled: false }),
    ...withCodexNamespace(
      previewTools(
        { start: noop, check: noop, save: noop, stop: noop, logs: noop } as any,
        {} as any,
      ),
      { name: 'brigade_previews', description: 'Previews' },
      true,
    ),
    ...withCodexNamespace(
      widgetTools({ check: noop, readFile: noop, upload: noop } as any),
      { name: 'brigade_widgets', description: 'Widgets' },
      true,
    ),
    ask_user: askUserTool,
    open_ticket: openTicketTool,
  }

  let eagerCount = 0
  let deferredCount = 0
  let eagerBytes = 0
  for (const [name, t] of Object.entries(allCodexTools)) {
    const schema = asSchema(t.inputSchema).jsonSchema as Record<string, unknown>
    if (schema['x-codex-namespace']) {
      deferredCount++
    } else {
      eagerCount++
      eagerBytes += JSON.stringify({ name, description: t.description, parameters: schema }).length
    }
  }
  assert.ok(
    deferredCount >= 40,
    `expected >= 40 deferred Brigade tools on Codex, got ${deferredCount}`,
  )
  assert.ok(eagerCount <= 8, `expected <= 8 eager Brigade tools on Codex, got ${eagerCount}`)
  assert.ok(
    eagerBytes < 16_000,
    `expected eager Brigade schemas < 16 KB on Codex, got ${eagerBytes}`,
  )
  // search_workspace stays eager; save/fetch/schedule/preview tools are deferred.
  assert.equal(
    (asSchema(allCodexTools.search_workspace!.inputSchema).jsonSchema as Record<string, unknown>)[
      'x-codex-namespace'
    ],
    undefined,
  )
  assert.deepEqual(
    (asSchema(allCodexTools.create_schedule!.inputSchema).jsonSchema as Record<string, unknown>)[
      'x-codex-namespace'
    ],
    { name: 'brigade_schedules', description: 'Schedules' },
  )
})

test('parseModelLimits and endpointProvider respect per-model context windows and default safely to 64k', async () => {
  assert.deepEqual(parseModelLimits({ id: 'a', context_length: 32768, max_output_tokens: 4096 }), {
    contextWindow: 32768,
    maxTokens: 4096,
  })
  assert.deepEqual(parseModelLimits({ id: 'b', max_model_len: 16384 }), { contextWindow: 16384 })
  assert.equal(parseModelLimits({ id: 'c' }), undefined)

  const discovered = await listModelsWithLimits(
    'http://localhost:11434/v1',
    'none',
    (async () =>
      new Response(
        JSON.stringify({
          data: [{ id: 'qwen-32k', context_length: 32768, max_tokens: 4096 }, { id: 'bare-model' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch,
  )
  assert.deepEqual(discovered.models, ['bare-model', 'qwen-32k'])
  assert.deepEqual(discovered.limits, { 'qwen-32k': { contextWindow: 32768, maxTokens: 4096 } })

  const provider = endpointProvider({
    baseUrl: 'http://127.0.0.1:9999/v1',
    key: 'tok',
    name: 'localhost:11434',
    models: discovered.models,
    limits: discovered.limits,
  })
  const byId = new Map(provider.models.map((m) => [m.id, m]))
  assert.equal(byId.get('qwen-32k')?.contextWindow, 32768)
  assert.equal(byId.get('qwen-32k')?.maxTokens, 4096)
  assert.equal(byId.get('bare-model')?.contextWindow, DEFAULT_ENDPOINT_CONTEXT_WINDOW)
  assert.equal(byId.get('bare-model')?.maxTokens, 16384)

  // fitted() prunes limits for dropped models and drops limits before trimming models if huge.
  const bigModels = Array.from({ length: 260 }, (_, i) => `org/${'m'.repeat(280)}-${i}`)
  const fit = fitted({
    baseUrl: 'http://localhost:11434/v1',
    key: 'none',
    models: bigModels,
    limits: Object.fromEntries(bigModels.map((m) => [m, { contextWindow: 32768 }])),
  })
  assert.ok(fit.models.length > 0 && fit.models.length < bigModels.length)
  assert.equal(fit.limits, undefined)
})

test('capToolOutput and capTextOutput spool oversized results to .brigade-tool-outputs/ and preserve small ones', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'brigade-cap-'))
  try {
    const small = { rows: [1, 2, 3] }
    assert.deepEqual(await capToolOutput(small, { workDir, toolName: 'posthog_query' }), small)

    const huge = { rows: Array.from({ length: 400 }, (_, i) => ({ id: i, text: 'x'.repeat(100) })) }
    const capped = (await capToolOutput(huge, {
      workDir,
      toolName: 'posthog_query',
      maxChars: 2_000,
    })) as { truncated: boolean; savedTo: string; preview: string; totalChars: number }
    assert.equal(capped.truncated, true)
    assert.ok(capped.savedTo.startsWith(`${TOOL_OUTPUTS_DIR}/posthog_query-`))
    assert.ok(capped.preview.length <= 2_200)
    const onDisk = JSON.parse(await readFile(join(workDir, capped.savedTo), 'utf8'))
    assert.deepEqual(onDisk, huge)

    // Pi toolOutputGuard caps MCP/proxy text blocks while keeping image blocks and structuredContent intact.
    let handler: ((event: any) => Promise<any>) | undefined
    const ext = toolOutputGuard({ workDir, maxChars: 1_500 })
    ext(
      {
        on: (name: string, fn: any) => {
          if (name === 'tool_result') handler = fn
        },
      } as any,
      {} as any,
    )
    assert.ok(handler)
    const img = { type: 'image', data: 'abc', mimeType: 'image/png' }
    const structured = { pageTitle: 'Example' }
    const res = await handler!({
      type: 'tool_result',
      toolName: 'mcp__browser__browser_snapshot',
      content: [{ type: 'text', text: 'line\n'.repeat(2_000) }, img],
      structuredContent: structured,
    })
    assert.ok(res?.content)
    assert.equal(res.content[1], img)
    assert.deepEqual(res.structuredContent, structured)
    assert.ok(res.content[0].text.length <= 1_700)
    assert.match(res.content[0].text, /\.brigade-tool-outputs\/mcp__browser__browser_snapshot-/)

    // Built-in Pi tools (read, bash, grep, find) and brigade_tools are NEVER capped so spooled
    // files and large source files can be read without recursive truncation.
    for (const unguarded of ['read', 'bash', 'grep', 'find', BRIGADE_TOOLS_TOOL]) {
      const skipped = await handler!({
        type: 'tool_result',
        toolName: unguarded,
        content: [{ type: 'text', text: 'line\n'.repeat(2_000) }],
      })
      assert.equal(skipped, undefined, `${unguarded} must not be capped by toolOutputGuard`)
    }

    const smallText = await capTextOutput('short', { workDir, toolName: 'test', maxChars: 1_000 })
    assert.equal(smallText.truncated, false)
    assert.equal(smallText.text, 'short')
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

test('end-to-end Pi turn: defers non-core Brigade tools and Browser MCP, discovers/calls both, spools huge outputs, and preserves screenshots', async () => {
  const pi = await loadPi(
    process.env.PI_TEST_INSTALL_ROOT
      ? { fromPackage: false, root: process.env.PI_TEST_INSTALL_ROOT }
      : {},
  )
  const configDir = await mkdtemp(join(tmpdir(), 'pi-opt-cfg-'))
  const workDir = await mkdtemp(join(tmpdir(), 'pi-opt-work-'))
  await writeFile(
    join(configDir, '.credentials.json'),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-oat01-opt-test-token-aaaaaaaaaaaa',
        refreshToken: 'sk-ant-ort01-refresh',
        expiresAt: Date.now() + 8 * 3600_000,
      },
    }),
  )

  type Step = { tool: string; input: object } | { text: string }
  const sent: { body: any }[] = []
  const steps: Step[] = [
    // 1. Discover and invoke a deferred Brigade tool via brigade_tools + brigade_call.
    { tool: BRIGADE_TOOLS_TOOL, input: { names: ['create_schedule'] } },
    {
      tool: BRIGADE_CALL_TOOL,
      input: { name: 'create_schedule', input: { name: 'Daily digest' } },
    },
    // 2. Call a tool that returns a huge text payload -> spooled to .brigade-tool-outputs/.
    { tool: BRIGADE_CALL_TOOL, input: { name: 'giant_query', input: {} } },
    // 3. Load deferred browser MCP tool via Pi's native tool_search and take a screenshot.
    { tool: 'tool_search', input: { query: 'screenshot' } },
    { tool: 'mcp__browser__browser_take_screenshot', input: {} },
    { text: 'All optimized flows worked.' },
  ]

  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    return Buffer.concat(chunks).toString('utf8')
  }

  let server: Server | undefined
  try {
    server = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req))
      sent.push({ body })
      const step = steps.shift() ?? { text: 'Done.' }
      const tools: { name: string }[] = body.tools ?? []
      const usage = { input_tokens: 10, output_tokens: 5 }
      const events: [string, object][] = [
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: `msg_${sent.length}`,
              type: 'message',
              role: 'assistant',
              model: 'claude-opus-5-5',
              content: [],
              stop_reason: null,
              usage,
            },
          },
        ],
      ]
      if ('tool' in step) {
        const name = tools.find((t) => t.name.toLowerCase() === step.tool.toLowerCase())?.name
        if (!name) {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: `Pi offered no tool ${step.tool}: ${tools.map((t) => t.name).join(', ')}`,
              },
            }),
          )
        }
        events.push(
          [
            'content_block_start',
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: `toolu_${sent.length}`, name, input: {} },
            },
          ],
          [
            'content_block_delta',
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) },
            },
          ],
        )
      } else {
        events.push(
          [
            'content_block_start',
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          ],
          [
            'content_block_delta',
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: step.text },
            },
          ],
        )
      }
      events.push(
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool' in step ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: 5 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      )
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
      )
    })
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const scheduledCalls: unknown[] = []
    const rawTools = {
      search_workspace: tool({
        description: 'Search workspace.',
        inputSchema: jsonSchema({ type: 'object', properties: { query: { type: 'string' } } }),
        execute: async () => ({ results: [] }),
      }),
      create_schedule: tool({
        description: 'Create a recurring schedule.',
        inputSchema: jsonSchema({
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        }),
        execute: async (input) => {
          scheduledCalls.push(input)
          return { id: 'sched-1' }
        },
      }),
      giant_query: tool({
        description: 'Returns a massive payload to verify spooling.',
        inputSchema: jsonSchema({ type: 'object', properties: {} }),
        execute: async () => 'row-data-'.repeat(4_000),
      }),
      // Extra non-core tools that should all be hidden behind brigade_tools/brigade_call.
      ...Object.fromEntries(
        Array.from({ length: 25 }, (_, i) => [
          `extra_brigade_tool_${i}`,
          tool({
            description: `Extra tool ${i} with verbose docs `.repeat(8),
            inputSchema: jsonSchema({ type: 'object', properties: { arg: { type: 'string' } } }),
            execute: async () => 'ok',
          }),
        ]),
      ),
      [OPEN_TICKET_TOOL]: openTicketTool,
    }

    const { tools: proxiedTools, proxied } = piToolProxy(rawTools)
    const account: AccountRef = { id: 'acc-pi-opt', provider: 'claude_code', source: 'machine' }
    const fixture = fileURLToPath(new URL('./fixtures/screenshot-mcp.ts', import.meta.url))
    const agent = new HarnessAgent({
      harness: createPiHarness({
        pi,
        account,
        effort: undefined,
        mcpServers: {
          browser: {
            type: 'stdio',
            command: process.execPath,
            args: ['--import', import.meta.resolve('tsx'), fixture],
            exposure: 'deferred',
          },
        },
        skills: [],
        outputGuard: { workDir, maxChars: 2_000 },
        credentials: loginCredentials(account, { env: { CLAUDE_CONFIG_DIR: configDir } }),
        providers: { anthropic: { baseUrl } } as never,
      }),
      tools: proxiedTools,
      toolApproval: Object.fromEntries(
        Object.keys(proxiedTools).map((name) => [name, 'not-applicable' as const]),
      ),
      model: piModel(account, 'claude-opus-5-5'),
      instructions: `You are Neon.\n\n${piAppToolsNote(proxied)}`,
      permissionMode: 'allow-all',
      sandboxConfig: { workDir: '.' },
    })
    const sandbox = createLocalSandboxSession({
      id: `pi-opt-${Date.now()}`,
      workingDirectory: workDir,
      port: await freePort(),
      env: { PATH: process.env.PATH ?? '', HOME: workDir },
      shell: 'bash',
    })
    const session = await agent.createSession({
      sessionId: `pi-opt-${Date.now()}`,
      sandboxSession: sandbox,
    })
    const events: AgentEvent[] = []
    try {
      const mapper = new EventMapper((e) => events.push({ ...e, at: '' } as AgentEvent))
      const result = await agent.stream({ session, prompt: 'Run all optimized checks' })
      for await (const part of result.fullStream) mapper.map(part)
      assert.equal(mapper.error, undefined)

      // Turn 1 wire payload: deferred Brigade tools & deferred Browser MCP tool are NOT sent eagerly.
      const initialToolNames: string[] = (sent[0]!.body.tools ?? []).map((t: { name: string }) =>
        t.name.toLowerCase(),
      )
      assert.ok(!initialToolNames.includes('create_schedule'), 'create_schedule must be deferred')
      assert.ok(
        !initialToolNames.includes('extra_brigade_tool_0'),
        'non-core Brigade tools must be deferred',
      )
      assert.ok(
        !initialToolNames.includes('mcp__browser__browser_take_screenshot'),
        'deferred browser MCP tool must not be eager on request 1',
      )
      assert.ok(initialToolNames.includes(BRIGADE_TOOLS_TOOL))
      assert.ok(initialToolNames.includes(BRIGADE_CALL_TOOL))
      assert.ok(initialToolNames.includes('tool_search'))

      // Deferred Brigade tool executed and EventMapper unwrapped it to its real name.
      assert.deepEqual(scheduledCalls, [{ name: 'Daily digest' }])
      assert.ok(
        events.some(
          (e) => e.type === 'tool.finished' && e.toolName === 'create_schedule' && !e.isError,
        ),
      )

      // Giant tool output was spooled to .brigade-tool-outputs/ instead of flooding request 4.
      const afterGiant = JSON.stringify(sent[3]!.body.messages)
      assert.match(afterGiant, /\.brigade-tool-outputs\//)
      assert.ok(
        afterGiant.length < 12_000,
        `giant payload should be capped, got ${afterGiant.length}`,
      )

      // Deferred browser MCP tool was loaded via tool_search and returned its image intact.
      const afterShot = JSON.stringify(sent[5]!.body.messages)
      assert.match(afterShot, /"type":"image"/)
      assert.match(afterShot, /image\/png/)
      assert.ok(
        events.some((e) => e.type === 'message.done' && /All optimized flows worked/.test(e.text)),
      )
    } finally {
      await session.destroy().catch(() => undefined)
      await sandbox.destroy()
    }
  } finally {
    if (server) await new Promise<void>((done) => server!.close(() => done()))
    await rm(configDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  }
})

test('with Auto-merge on, teammates say the pull request merges by itself instead of a button', () => {
  const memory = {
    dir: '/work',
    workspace: layerMemory('', 'workspace'),
    project: layerMemory('', 'project'),
    teammate: layerMemory('', 'teammate'),
  }
  const told = (autoMerge?: boolean) =>
    instructions(sampleSpec({ autoMerge }), memory, '/lib', { ready: true })
  assert.match(told(true), /Auto-merge is on for this thread/)
  assert.match(told(true), /Merge a ready PR that Auto-merge left: `\[merge\] Merge #158`/)
  for (const off of [told(false), told()]) {
    assert.doesNotMatch(off, /Auto-merge/)
    assert.match(off, /- Merge a ready PR: `\[merge\] Merge #158`/)
  }
  // Turned on or off in Preferences, it reaches a session under way from its next turn.
  assert.notEqual(agentKey(sampleSpec({ autoMerge: true })), agentKey(sampleSpec()))
  assert.equal(agentKey(sampleSpec({ autoMerge: false })), agentKey(sampleSpec()))
})
