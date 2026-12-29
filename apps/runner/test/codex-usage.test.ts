import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  codexIdentity,
  codexLimits,
  readCodexIdentity,
  readCodexLimits,
  refreshCodexLogin,
} from '../src/codex-usage.js'
import { bootstrapDir } from '../src/vendor-cli.js'
import { fakeNativeProgram } from './fixtures/native-program.js'

// The shape of codex-cli 0.163's reply to account/rateLimits/read (GetAccountRateLimitsResponse).
const REPLY = {
  rateLimits: {
    limitId: 'codex',
    planType: 'plus',
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1792420000 },
    secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1792900000 },
  },
  rateLimitsByLimitId: null,
}

test('reads the 5-hour and weekly windows under the names Claude uses', () => {
  assert.deepEqual(codexLimits(REPLY), [
    { window: 'five_hour', utilization: 0.42, resetsAt: new Date(1792420000_000).toISOString() },
    { window: 'seven_day', utilization: 0.07, resetsAt: new Date(1792900000_000).toISOString() },
  ])
})

test('other windows by their length, and none when Codex gives none', () => {
  assert.deepEqual(
    codexLimits({ rateLimits: { primary: { usedPercent: 130, windowDurationMins: 1440 } } }),
    [{ window: '1_day', utilization: 1, resetsAt: null }],
  )
  assert.deepEqual(codexLimits({ rateLimits: { primary: null, secondary: null } }), [])
  assert.deepEqual(codexLimits(null), [])
})

/** A stand-in `codex` on PATH that answers app-server's JSON-RPC as the real one does. */
// The Windows runner resolves the bundled JS entry under the user's home.
// Never look up or overwrite a real user's CLI when testing account queries.
async function installFixture(t: TestContext, dir: string, script: string) {
  if (process.platform === 'win32') {
    const original = process.env.USERPROFILE
    t.after(() => {
      if (original === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = original
    })
    process.env.USERPROFILE = dir
    assert.equal(homedir(), dir)
    const bin = join(bootstrapDir('codex'), 'node_modules', '@openai', 'codex', 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'codex.js'), script, { flag: 'wx' })
    // The CLI is only considered installed alongside its platform package.
    await writeFile(join(bin, '..', 'package.json'), '{"name":"@openai/codex"}', { flag: 'wx' })
    await fakeNativeProgram(bootstrapDir('codex'), '@openai/codex')
    return
  }
  const original = process.env.PATH
  t.after(() => {
    if (original === undefined) delete process.env.PATH
    else process.env.PATH = original
  })
  await writeFile(join(dir, 'codex'), script, { flag: 'wx' })
  await chmod(join(dir, 'codex'), 0o755)
  process.env.PATH = `${dir}${delimiter}${original}`
}

async function fakeCodex(t: TestContext, answer: string) {
  const dir = await mkdtemp(join(tmpdir(), 'fake-codex-'))
  const script = `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: 'fake' } }))
  if (m.id === 2) console.log(${JSON.stringify(answer)})
})
`
  await installFixture(t, dir, script)
}

test('asks codex app-server, once a minute at most per account', async (t) => {
  await fakeCodex(t, JSON.stringify({ id: 2, result: REPLY }))
  const account = { id: 'acct1', provider: 'codex', source: 'machine' } as const
  const [first, together] = await Promise.all([readCodexLimits(account), readCodexLimits(account)])
  assert.equal(first?.[0]?.utilization, 0.42)
  assert.equal(together, null)
  assert.equal(await readCodexLimits(account), null)
  // Claude accounts report their own.
  assert.equal(await readCodexLimits({ ...account, id: 'c', provider: 'claude_code' }), null)
})

test('null when Codex cannot say, such as signed out', async (t) => {
  await fakeCodex(
    t,
    JSON.stringify({
      id: 2,
      error: { code: -32600, message: 'codex account authentication required to read rate limits' },
    }),
  )
  assert.equal(await readCodexLimits({ id: 'acct2', provider: 'codex', source: 'machine' }), null)
})

test('a ChatGPT login is refreshed by Codex itself: account/read with refreshToken (Pi)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fake-codex-'))
  const asked = join(dir, 'asked.jsonl')
  // Keeps what it was asked, and answers as codex-cli 0.169 does (GetAccountResponse).
  const script = `#!/usr/bin/env node
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(asked)}, line + '\\n')
  const m = JSON.parse(line)
  if (m.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: 'fake' } }))
  if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true } }))
})
`
  await installFixture(t, dir, script)
  const account = { id: 'acct3', provider: 'codex', source: 'machine' } as const
  // Turns that need it together share one refresh.
  await Promise.all([refreshCodexLogin(account), refreshCodexLogin(account)])
  const lines = (await readFile(asked, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  const reads = lines.filter((m) => m.method === 'account/read')
  assert.deepEqual(reads, [{ id: 2, method: 'account/read', params: { refreshToken: true } }])
})

// The shape of codex-cli 0.171's reply to account/read (GetAccountResponse), its values made up.
const ACCOUNT = {
  account: { type: 'chatgpt', email: 'ada@example.com', planType: 'plus', workspaceName: null },
  userId: 'user-abc',
  requiresOpenaiAuth: true,
  workspaceRouting: {
    chatgptAccountId: 'acct-123',
    backendOrigin: 'https://chatgpt.com',
    accountRoutingOverride: 'NO_CONSTRAINT',
  },
}

test('who a ChatGPT login is: its email, plan and the ChatGPT account its limits count on', () => {
  assert.deepEqual(codexIdentity(ACCOUNT), {
    email: 'ada@example.com',
    plan: 'plus',
    org: 'chatgpt:acct-123',
  })
  // A Codex too old to name the account: its organization stays unknown.
  const { workspaceRouting: _, ...older } = ACCOUNT
  assert.deepEqual(codexIdentity(older), { email: 'ada@example.com', plan: 'plus' })
})

test('no one for an API key, a signed-out login or a reply it cannot read', () => {
  assert.deepEqual(codexIdentity({ account: { type: 'apiKey' }, requiresOpenaiAuth: true }), {})
  assert.deepEqual(codexIdentity({ account: null, requiresOpenaiAuth: true }), {})
  assert.deepEqual(codexIdentity(null), {})
})

test('reads who it is from codex app-server without refreshing its login', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fake-codex-'))
  // Refuses account/read without its params, as codex-cli 0.171 does.
  const script = `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: 'fake' } }))
  if (m.id === 2 && !m.params) console.log(JSON.stringify({ id: 2, error: { code: -32600, message: 'missing field params' } }))
  else if (m.id === 2 && m.params.refreshToken === false) console.log(${JSON.stringify(JSON.stringify({ id: 2, result: ACCOUNT }))})
})
`
  await installFixture(t, dir, script)
  const found = await readCodexIdentity({ id: 'acct4', provider: 'codex', source: 'machine' })
  assert.equal(found.org, 'chatgpt:acct-123')
})
