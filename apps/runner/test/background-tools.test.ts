import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { backgroundTools, localMcp } from '../src/harness/local-mcp.js'
import { parseTitle } from '../src/title.js'
import { bridgeTurn } from './fixtures/claude-bridge.js'
import { codexBridgeTurn } from './fixtures/codex-bridge.js'

const input = { harness: 'codex', source: 'machine', env: {}, kind: 'memory' as const }
const disabled = { enabled: false }
const expected = { playwright: disabled, 'other-plugin': disabled, remote: disabled }

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'brigade-background-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const paths = { platform: 'win32', cloud: false, home, state: home }
  mkdirSync(join(home, '.codex'))
  const file = join(home, '.codex', 'config.toml')
  return { paths, file }
}

const config = [
  '[mcp_servers.playwright]',
  'command = "npx"',
  'args = ["@playwright/mcp@latest"]',
  '[mcp_servers.other-plugin]',
  'command = "other"',
  'env = { EXAMPLE = "never copy" }',
  '[mcp_servers.remote]',
  'url = "https://example.invalid/mcp"',
  '[mcp_servers.already-off]',
  'command = "unused"',
  'enabled = false',
].join('\n')

test('text runs disable only existing, enabled server names without carrying user settings', (t) => {
  const { paths, file } = setup(t)
  writeFileSync(file, config)
  for (const kind of ['title', 'memory', 'tidy'] as const) {
    assert.deepEqual(backgroundTools({ ...input, kind }, paths), {
      activeTools: [],
      mcp: { mcpServers: expected },
    })
    assert.deepEqual(backgroundTools({ ...input, harness: 'claude_code', kind }, paths), {
      activeTools: [],
      mcp: { strictMcpConfig: true },
    })
  }
  assert.equal(readFileSync(file, 'utf8'), config)
  assert.deepEqual(localMcp(input, paths), {})
})

test('no CLI servers are invented for a machine without user MCP settings', (t) => {
  const { paths, file } = setup(t)
  const nothing = { activeTools: [], mcp: {} }
  assert.deepEqual(backgroundTools(input, paths), nothing)
  writeFileSync(file, 'model = "test"')
  assert.deepEqual(backgroundTools(input, paths), nothing)
})

test('other logins, harnesses and run kinds retain their tool policy', (t) => {
  const { paths, file } = setup(t)
  writeFileSync(file, config)
  const original = { activeTools: undefined, mcp: {} }
  for (const scope of [
    { runAs: 'worker' },
    { source: 'brigade' },
    { env: { CODEX_HOME: 'other' } },
    { harness: 'claude_code', env: { CLAUDE_CONFIG_DIR: 'other' } },
    { harness: 'antigravity' },
    { harness: 'pi' },
    { kind: 'side' },
    { kind: 'image' },
  ] as const) {
    assert.deepEqual(backgroundTools({ ...input, ...scope }, paths), original)
  }
  assert.deepEqual(backgroundTools(input, { ...paths, cloud: true }), original)
  assert.deepEqual(backgroundTools(input, { ...paths, platform: 'darwin' }), original)
  assert.deepEqual(backgroundTools({ ...input, kind: 'brief', noTools: true }, paths), {
    activeTools: [],
    mcp: {},
  })
})

test('a malformed CLI file fails without echoing settings', (t) => {
  const { paths, file } = setup(t)
  writeFileSync(file, 'test = "never copy')
  assert.throws(() => backgroundTools(input, paths), {
    message: 'Invalid local MCP configuration in ' + file,
  })
})

test('the Codex bridge receives the text response with native tools off and server overrides', async (t) => {
  const { paths, file } = setup(t)
  writeFileSync(file, config)
  const { activeTools, mcp } = backgroundTools({ ...input, kind: 'title' }, paths)
  const { requests, text } = await codexBridgeTurn({
    env: { FAKE_CODEX_REPLY: 'New thread title' },
    activeTools,
    ...mcp,
  })
  const start = requests.find((r) => r.method === 'thread/start')!.params
  assert.deepEqual(start.config.mcp_servers, expected)
  assert.equal(start.config.features.shell_tool, false)
  assert.equal(start.config.features.view_image, false)
  assert.equal(start.config.web_search, 'disabled')
  assert.equal(parseTitle(text), 'New thread title')
})

const SDK = `import { appendFileSync } from 'node:fs'
export function query({ prompt, options }) {
  appendFileSync(process.env.FAKE_SDK_RECORD, JSON.stringify({
    strict: options.strictMcpConfig, servers: Object.keys(options.mcpServers), tools: options.tools,
  }) + '\\n')
  async function* run() {
    const first = await prompt[Symbol.asyncIterator]().next()
    yield { type: 'system', subtype: 'init', session_id: 'fake-session' }
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done',
      user_message_uuid: first.value.uuid, session_id: 'fake-session', usage: { input_tokens: 1, output_tokens: 1 } }
  }
  const messages = run()
  messages.interrupt = async () => {}
  return messages
}`

test('Claude Code receives an empty native tool list and uses strict MCP configuration', async (t) => {
  const { paths } = setup(t)
  const { activeTools, mcp } = backgroundTools(
    { ...input, harness: 'claude_code', kind: 'tidy' },
    paths,
  )
  const { record } = await bridgeTurn(SDK, {
    permissionMode: 'allow-reads',
    env: {},
    activeTools,
    ...mcp,
  })
  assert.deepEqual(record, [{ strict: true, servers: [], tools: [] }])
})
