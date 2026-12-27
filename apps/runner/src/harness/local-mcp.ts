// A Windows machine can opt individual tools with a stable pre-call catalog into
// Brigade's existing lazy transports. Never copy a login or edit a CLI's settings.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UsageRunKind } from '@brigade/contracts'
import { parse } from 'smol-toml'
import { z } from 'zod'
import { CLOUD, HOME } from '../config.js'

const names = z.enum([
  'playwright',
  'chrome-devtools',
  'obsidian-vault',
  'browser-bridge',
  'liteparse',
])
const policy = z
  .object({
    installation: z.string().regex(/^[a-z0-9][a-z0-9.-]+$/),
    codex: z.array(names),
    claude_code: z.array(names),
  })
  .strict()
const packages: Partial<Record<z.infer<typeof names>, [string, string]>> = {
  playwright: ['@playwright/mcp', 'playwright-mcp'],
  'chrome-devtools': ['chrome-devtools-mcp', 'chrome-devtools-mcp'],
  'obsidian-vault': ['@bitbonsai/mcpvault', 'mcpvault'],
}
const stdio = z.object({
  type: z.literal('stdio').optional(),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
})
type Local = {
  harness: string
  source: string
  runAs?: string
  env: Record<string, string>
  noTools?: boolean
}
type Paths = { platform: string; cloud: boolean; home: string; state: string }
const local: Paths = { platform: process.platform, cloud: CLOUD, home: homedir(), state: HOME }

function config(file: string, toml: boolean) {
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  try {
    return toml ? parse(raw) : JSON.parse(raw)
  } catch {
    // Config parsers include the offending line, which can contain credentials.
    throw new Error('Invalid local MCP configuration in ' + file)
  }
}

function usesMachineSettings(
  input: Local,
  paths: Paths,
): input is Local & { harness: 'codex' | 'claude_code' } {
  const { harness, env } = input
  return (
    paths.platform === 'win32' &&
    !paths.cloud &&
    !input.runAs &&
    input.source === 'machine' &&
    ((harness === 'codex' && !env.CODEX_HOME) ||
      (harness === 'claude_code' && !env.CLAUDE_CONFIG_DIR))
  )
}

/**
 * One-shot runs only. Brigade supplies the conversation, numbered memory or title text
 * and applies the parsed result itself. Filtering builtins doesn't stop CLI MCP discovery.
 * Keep the existing policy for other harnesses (ACP does not support builtin filtering).
 */
export function backgroundTools(
  input: Local & { kind: UsageRunKind },
  paths: Paths = local,
): { activeTools?: never[]; mcp: ReturnType<typeof localMcp> } {
  const { kind } = input
  if (
    (kind === 'title' || kind === 'memory' || kind === 'tidy') &&
    usesMachineSettings(input, paths)
  ) {
    if (input.harness === 'claude_code') {
      return { activeTools: [], mcp: { strictMcpConfig: true } }
    }
    // The CLI overlays these fields onto existing user entries. A name missing from the
    // user's config would make a transport-less server and prevent the CLI from starting.
    const file = join(paths.home, '.codex', 'config.toml')
    const servers: Record<string, { enabled?: boolean }> | undefined = existsSync(file)
      ? config(file, true).mcp_servers
      : undefined
    if (servers === undefined) return { activeTools: [], mcp: {} }
    const disabled = Object.entries(servers)
      .filter(([, entry]) => entry.enabled !== false)
      .map(([name]) => [name, { enabled: false }])
    return { activeTools: [], mcp: { mcpServers: Object.fromEntries(disabled) } }
  }
  return { activeTools: input.noTools ? [] : undefined, mcp: localMcp(input, paths) }
}

/** Only the names explicitly selected on this machine, merged above the CLI defaults. */
export function localMcp(
  input: Local,
  paths: Paths = local,
): {
  mcpServers?: Record<string, unknown>
  strictMcpConfig?: boolean
} {
  if (!usesMachineSettings(input, paths)) return {}
  const { harness } = input
  const codex = harness === 'codex'
  const file = join(paths.state, 'lazy-mcp.json')
  if (!existsSync(file)) return {}
  const plan = policy.parse(config(file, false))
  const selected = plan[harness]
  if (!selected.length) return {}
  if (!codex && input.noTools) return { strictMcpConfig: true }

  const settings = config(
    codex ? join(paths.home, '.codex', 'config.toml') : join(paths.home, '.claude.json'),
    codex,
  )
  const servers = settings[codex ? 'mcp_servers' : 'mcpServers']
  const overrides: Record<string, unknown> = {}
  for (const name of new Set(selected)) {
    const entry = servers?.[name]
    if (entry === undefined || entry.enabled === false || entry.disabled === true) continue
    if (codex && input.noTools) {
      overrides[name] = { enabled: false }
      continue
    }
    const parsed = stdio.safeParse(entry)
    if (
      !parsed.success ||
      entry.url ||
      entry.cwd ||
      entry.env_vars ||
      entry.required ||
      entry.enabled_tools ||
      entry.disabled_tools ||
      entry.headers
    ) {
      throw new Error('Unsupported lazy MCP configuration for ' + name)
    }
    const s = parsed.data
    // Only fixed tool catalogs. Never pass credentials or shell fragments into a launcher.
    if (
      Object.keys(s.env ?? {}).some(
        (k) => !['SYSTEMROOT', 'PROGRAMFILES'].includes(k.toUpperCase()),
      )
    )
      throw new Error('Unexpected environment for lazy MCP ' + name)
    const cmd = s.command.toLowerCase()
    const argv =
      cmd === 'cmd' && s.args[0]?.toLowerCase() === '/c' ? s.args.slice(1) : [s.command, ...s.args]
    const program = argv.shift()
    const isNpx = program === 'npx'
    const pkg = packages[name]
    if (isNpx) {
      if (argv[0] === '-y') argv.shift()
      if (!pkg || argv.shift() !== pkg[0] + '@latest')
        throw new Error('Unexpected npx package for ' + name)
      if (
        (name === 'playwright' && argv.length !== 0) ||
        (name === 'obsidian-vault' && (argv.length !== 1 || !isAbsolute(argv[0]!))) ||
        (name === 'chrome-devtools' &&
          (argv.length !== 1 ||
            !/^--browser-url=http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(argv[0]!)))
      )
        throw new Error('Unexpected local MCP arguments for ' + name)
      // Use this installation's exact versions, not one npm resolution per server per turn.
      const root = join(paths.state, 'local-mcp', plan.installation, 'node_modules', pkg[0])
      const meta = config(join(root, 'package.json'), false)
      const bin = meta.bin?.[pkg[1]]
      if (meta.name !== pkg[0] || typeof bin !== 'string' || isAbsolute(bin) || bin.includes('..'))
        throw new Error('Invalid local MCP installation for ' + name)
      argv.unshift(join(root, bin))
    } else if (
      pkg ||
      !program ||
      !/(^|[\\/])node(\.exe)?$/i.test(program) ||
      argv.length !== 1 ||
      !isAbsolute(argv[0]!)
    ) {
      throw new Error('Unexpected local MCP command for ' + name)
    }
    const executable = isNpx || program === 'node' ? process.execPath : program!
    const modified = statSync(argv[0]!).mtimeMs
    // MCPVault's server/discover and tools/list are private with ttlMs=0.
    // Keep the process isolated and always fetch a fresh catalog, without any npm wrapper.
    if (name === 'obsidian-vault') {
      overrides[name] = { command: executable, args: argv }
      continue
    }
    // Invalidate catalogs on settings or program changes.
    const key = createHash('sha256')
      .update(JSON.stringify(['local-mcp-v1', harness, name, entry, argv, modified]))
      .digest('hex')
    // Claude Code loads user-defined stdio servers even with a same-name SDK tool.
    // Override just these names in the CLI's stdio config so only the relay starts.
    // Codex merges command and args into its settings, preserving approvals.
    const source = import.meta.url.endsWith('.ts')
    overrides[name] = {
      ...(!codex && { type: 'stdio' }),
      command: process.execPath,
      ...(!codex && s.env ? { env: s.env } : {}),
      args: [
        ...(source ? ['--import', import.meta.resolve('tsx')] : []),
        fileURLToPath(
          new URL(source ? '../local-mcp-stdio.ts' : '../local-mcp-stdio.js', import.meta.url),
        ),
        join(paths.state, 'local-mcp-catalogs'),
        key,
        executable,
        ...argv,
      ],
    }
  }
  return { mcpServers: overrides }
}
