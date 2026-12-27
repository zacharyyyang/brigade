import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { localMcp } from '../src/harness/local-mcp.js'

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'brigade-local-mcp-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const paths = { home, state: home, platform: 'win32', cloud: false }
  const input = { source: 'machine', harness: 'codex', env: {} }
  const enable = () =>
    writeFileSync(
      join(home, 'lazy-mcp.json'),
      JSON.stringify({
        installation: 'fixture',
        codex: ['playwright', 'obsidian-vault'],
        claude_code: ['browser-bridge'],
      }),
    )
  return { paths, input, home, enable }
}

test('other machines, logins, config roots and tools keep their own configuration', (t) => {
  const { paths, input, enable } = setup(t)
  assert.deepEqual(localMcp(input, paths), {})
  enable()
  const overrides: Partial<Parameters<typeof localMcp>[0]>[] = [
    { source: 'brigade' },
    { runAs: 'teammate' },
    { env: { CODEX_HOME: 'other' } },
    { harness: 'claude_code', env: { CLAUDE_CONFIG_DIR: 'other' } },
    { harness: 'pi' },
  ]
  for (const opts of overrides) {
    assert.deepEqual(localMcp({ ...input, ...opts }, paths), {})
  }
  assert.deepEqual(localMcp(input, { ...paths, platform: 'linux' }), {})
  assert.deepEqual(localMcp(input, { ...paths, cloud: true }), {})
})

test('Claude overrides only the selected stdio server and keeps its catalog key stable', (t) => {
  const { paths, input, home, enable } = setup(t)
  enable()
  const script = join(home, 'test.cjs')
  writeFileSync(script, 'void 0')
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        'browser-bridge': { command: 'cmd', args: ['/c', 'node', script] },
        unrelated: { command: 'unrelated', env: { TOKEN: 'never copy' } },
      },
    }),
  )
  const opts = { ...input, harness: 'claude_code' }
  const cfg = localMcp(opts, paths)
  assert.deepEqual(Object.keys(cfg.mcpServers!), ['browser-bridge'])
  assert.equal(cfg.strictMcpConfig, undefined)
  const server = cfg.mcpServers!['browser-bridge'] as { args: string[]; type: string }
  assert.equal(server.type, 'stdio')
  assert.ok(!('lazy' in server))
  assert.ok(server.args.some((arg) => /local-mcp-stdio\.[jt]s$/.test(arg)))
  assert.deepEqual(server.args.slice(-2), [process.execPath, script])
  assert.match(server.args.at(-3)!, /^[a-f0-9]{64}$/)
  assert.deepEqual(cfg, localMcp(opts, paths))
  assert.deepEqual(localMcp({ ...opts, noTools: true }, paths), { strictMcpConfig: true })
})

test('Codex keeps tool names and policy, skips disabled servers and avoids npx on discovery', (t) => {
  const { paths, input, home, enable } = setup(t)
  enable()
  mkdirSync(join(home, '.codex'))
  writeFileSync(
    join(home, '.codex', 'config.toml'),
    [
      '[mcp_servers.playwright]',
      'command = "npx"',
      'args = ["@playwright/mcp@latest"]',
      '[mcp_servers.playwright.tools.browser_navigate]',
      'approval_mode = "approve"',
      '[mcp_servers.obsidian-vault]',
      'enabled = false',
      'command = "npx"',
      '[mcp_servers.unrelated]',
      'command = "other"',
    ].join('\n'),
  )
  assert.deepEqual(localMcp({ ...input, noTools: true }, paths), {
    mcpServers: { playwright: { enabled: false } },
  })
  const root = join(home, 'local-mcp', 'fixture', 'node_modules', '@playwright', 'mcp')
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: '@playwright/mcp', bin: { 'playwright-mcp': 'cli.js' } }),
  )
  writeFileSync(join(root, 'cli.js'), 'void 0')
  const cfg = localMcp(input, paths)
  assert.deepEqual(Object.keys(cfg.mcpServers!), ['playwright'])
  const server = cfg.mcpServers!.playwright as { command: string; args: string[] }
  assert.deepEqual(Object.keys(server), ['command', 'args'])
  assert.equal(server.command, process.execPath)
  assert.ok(server.args.some((arg) => /local-mcp-stdio\.[jt]s$/.test(arg)))
  assert.equal(server.args.at(-1), join(root, 'cli.js'))
  assert.ok(!server.args.includes('npx'))
})

test('DevTools keeps native stdio roots and MCPVault never reuses a private catalog', (t) => {
  const { paths, input, home } = setup(t)
  writeFileSync(
    join(home, 'lazy-mcp.json'),
    JSON.stringify({
      installation: 'fixture',
      codex: [],
      claude_code: ['chrome-devtools', 'obsidian-vault'],
    }),
  )
  const servers: Record<string, unknown> = {}
  for (const [key, pkg, bin, arg] of [
    [
      'chrome-devtools',
      'chrome-devtools-mcp',
      'chrome-devtools-mcp',
      '--browser-url=http://127.0.0.1:9222',
    ],
    ['obsidian-vault', '@bitbonsai/mcpvault', 'mcpvault', home],
  ] as const) {
    const root = join(home, 'local-mcp', 'fixture', 'node_modules', pkg)
    mkdirSync(root, { recursive: true })
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: pkg, bin: { [bin]: 'cli.js' } }),
    )
    writeFileSync(join(root, 'cli.js'), 'void 0')
    servers[key] = { command: 'cmd', args: ['/c', 'npx', pkg + '@latest', arg] }
  }
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: servers }))
  const config = localMcp({ ...input, harness: 'claude_code' }, paths).mcpServers!
  const chrome = config['chrome-devtools'] as { args: string[] }
  assert.ok(chrome.args.some((arg) => /local-mcp-stdio\.[jt]s$/.test(arg)))
  const vault = config['obsidian-vault'] as { args: string[] }
  assert.equal(vault.args.length, 2)
  assert.equal(vault.args[1], home)
  assert.ok(!('lazy' in vault))
})

test('Playwright and local scripts use native stdio without npm, SDK duplicates or shared keys', (t) => {
  const { paths, input, home } = setup(t)
  const tools = ['playwright', 'browser-bridge', 'liteparse']
  writeFileSync(
    join(home, 'lazy-mcp.json'),
    JSON.stringify({ installation: 'fixture', codex: tools, claude_code: tools }),
  )
  const root = join(home, 'local-mcp', 'fixture', 'node_modules', '@playwright', 'mcp')
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: '@playwright/mcp', bin: { 'playwright-mcp': 'cli.js' } }),
  )
  const cli = join(root, 'cli.js')
  const script = join(home, 'tool with spaces.cjs')
  writeFileSync(cli, 'void 0')
  writeFileSync(script, 'void 0')

  const mcpServers: Record<string, unknown> = {}
  const sections: string[] = []
  const env = { SYSTEMROOT: 'test' }
  for (const name of tools) {
    const [command, ...args] =
      name === 'playwright' ? ['npx', '-y', '@playwright/mcp@latest'] : ['node', script]
    mcpServers[name] = { command: 'cmd', args: ['/c', command, ...args], env }
    sections.push(
      '[mcp_servers.' + name + ']',
      'command = "' + command + '"',
      'args = ' + JSON.stringify(args),
    )
  }
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers }))
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex', 'config.toml'), sections.join('\n'))
  const keys = new Set<string>()
  for (const harness of ['codex', 'claude_code']) {
    const cfg = localMcp({ ...input, harness }, paths)
    assert.equal(cfg.strictMcpConfig, undefined)
    assert.deepEqual(Object.keys(cfg.mcpServers!), tools)
    for (const name of tools) {
      const override = cfg.mcpServers![name] as {
        command: string
        args: string[]
        type?: string
        env?: unknown
      }
      const { command, args } = override
      assert.equal(command, process.execPath)
      assert.ok(!('lazy' in override))
      assert.ok(args.some((arg) => /local-mcp-stdio\.[jt]s$/.test(arg)))
      assert.deepEqual(args.slice(-2), [process.execPath, name === 'playwright' ? cli : script])
      assert.ok(!args.includes('cmd') && !args.includes('npx'))
      assert.equal(override.type, harness === 'codex' ? undefined : 'stdio')
      assert.deepEqual(override.env, harness === 'codex' ? undefined : env)
      keys.add(args.at(-3)!)
    }
  }
  assert.equal(keys.size, tools.length * 2)
})

test('misconfigured transport fails explicitly without exposing configuration', (t) => {
  const { paths, input, home, enable } = setup(t)
  enable()
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        'browser-bridge': { url: 'https://invalid.invalid/secret' },
      },
    }),
  )
  assert.throws(() => localMcp({ ...input, harness: 'claude_code' }, paths), {
    message: 'Unsupported lazy MCP configuration for browser-bridge',
  })
})
