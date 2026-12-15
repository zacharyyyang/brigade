import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'brigade-agy-usage-'))
process.env.BRIGADE_ANTIGRAVITY_DIR = join(root, 'cli')
process.env.BRIGADE_ACCOUNTS_DIR = join(root, 'accounts')
process.env.BRIGADE_HOME = join(root, 'brigade-home')
process.env.BRIGADE_ANTIGRAVITY_REMOVED = join(root, 'removed')

const agy = await import('../src/harness/antigravity.js')
const { accountDir } = await import('../src/accounts.js')
const { USAGE_HOME_DIR, antigravityLimits, readAntigravityLimits } =
  await import('../src/antigravity-usage.js')

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const REPLY = {
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.4327886402606964,
              reset_time: '2026-12-08T06:54:52Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0,
              reset_time: '2026-12-02T20:37:12Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.1,
              reset_time: '2026-12-08T06:54:52Z',
            },
          ],
        },
      ],
    },
  },
}

const login = (refresh: string) =>
  JSON.stringify({
    token: {
      access_token: 'ya29.test',
      token_type: 'Bearer',
      refresh_token: refresh,
      expiry: '2026-12-03T15:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: 'ada@example.com',
  })

function fakeAgy(name: string, body: string) {
  const bin = join(root, name)
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  return bin
}

function makeAccount(id: string, refresh: string) {
  const account = { id, provider: 'antigravity' as const, source: 'brigade' as const }
  const dir = accountDir(account)!
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, agy.AGY_TOKEN_FILE), login(refresh), { mode: 0o600 })
  return { account, dir }
}

test('parses Gemini 5-hour and weekly buckets under five_hour and seven_day, ignoring 3p', () => {
  const limits = antigravityLimits(REPLY)
  assert.equal(limits.length, 2)
  assert.deepEqual(limits[0], {
    window: 'five_hour',
    utilization: 1,
    resetsAt: '2026-12-02T20:37:12.000Z',
  })
  assert.equal(limits[1]!.window, 'seven_day')
  assert.ok(Math.abs(limits[1]!.utilization - (1 - 0.4327886402606964)) < 1e-9)
  assert.equal(limits[1]!.resetsAt, '2026-12-08T06:54:52.000Z')
})

test('drops Unix epoch resets on unused buckets, clamps fractions, and ignores malformed replies', () => {
  assert.deepEqual(
    antigravityLimits({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 1.5,
                  reset_time: '1970-01-01T00:00:00Z',
                },
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: -0.2,
                  reset_time: 'not-a-date',
                },
                {
                  id: 'gemini-bad',
                  window: '1d',
                  remaining_fraction: Number.NaN,
                },
              ],
            },
          ],
        },
      },
    }),
    [
      { window: 'five_hour', utilization: 0, resetsAt: null },
      { window: 'seven_day', utilization: 1, resetsAt: null },
    ],
  )
  assert.deepEqual(antigravityLimits({ status: 'ERROR', command: { name: 'usage', data: {} } }), [])
  assert.deepEqual(
    antigravityLimits({ status: 'SUCCESS', command: { name: 'other', data: {} } }),
    [],
  )
  assert.deepEqual(antigravityLimits(null), [])
})

test('runs agy usage --json in a private HOME with the account token and throttles per account', async (t) => {
  if (process.platform === 'win32')
    return t.skip('Antigravity CLI fixtures require Unix shell scripts')
  const { account, dir } = makeAccount('acct-u1', 'refresh-u1')
  const seenEnv = join(root, 'seen-env.txt')
  const bin = fakeAgy(
    'agy-u1',
    `[ "$1 $2" = "usage --json" ] || exit 9
printf '%s\\n%s\\n%s\\n%s\\n%s' "$HOME" "$AGY_CLI_DISABLE_AUTO_UPDATE" "\${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-unset}" "\${GEMINI_HOME:-unset}" "\${GEMINI_DIR:-unset}" > ${JSON.stringify(seenEnv)}
cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" > ${JSON.stringify(join(root, 'seen-token.json'))}
printf '%s' ${JSON.stringify(JSON.stringify(REPLY))}`,
  )
  const prevGeminiHome = process.env.GEMINI_HOME
  const prevGeminiDir = process.env.GEMINI_DIR
  process.env.GEMINI_HOME = '/tmp/should-not-leak'
  process.env.GEMINI_DIR = '/tmp/should-not-leak'
  try {
    const [first, together] = await Promise.all([
      readAntigravityLimits(account, { bin }),
      readAntigravityLimits(account, { bin }),
    ])
    assert.equal(first?.length, 2)
    assert.equal(first?.[0]?.window, 'five_hour')
    assert.equal(first?.[0]?.utilization, 1)
    assert.equal(together, null)
    // Immediate repeat is throttled.
    assert.equal(await readAntigravityLimits(account, { bin }), null)
    // Non-antigravity accounts are skipped.
    assert.equal(
      await readAntigravityLimits(
        { id: 'c1', provider: 'claude_code', source: 'brigade' },
        { bin },
      ),
      null,
    )

    const [usedHome, disableAutoUpdate, forceFileStorage, geminiHome, geminiDir] = readFileSync(
      seenEnv,
      'utf8',
    ).split('\n')
    const usageHome = join(dir, USAGE_HOME_DIR)
    assert.equal(usedHome, usageHome)
    assert.equal(disableAutoUpdate, '1')
    assert.equal(forceFileStorage, '1')
    assert.equal(geminiHome, 'unset')
    assert.equal(geminiDir, 'unset')
    assert.equal(statSync(usageHome).mode & 0o777, 0o700)
    const tokenCopy = agy.agyTokenIn(join(usageHome, '.gemini'))
    assert.equal(statSync(tokenCopy).mode & 0o777, 0o600)
    assert.equal(
      agy.refreshTokenOf(readFileSync(join(root, 'seen-token.json'), 'utf8')),
      'refresh-u1',
    )

    // Re-signing in with a new login replaces the token copy and reads without waiting for the throttle.
    writeFileSync(join(dir, agy.AGY_TOKEN_FILE), login('refresh-u1-new'), { mode: 0o600 })
    const afterReSignIn = await readAntigravityLimits(account, { bin })
    assert.equal(afterReSignIn?.length, 2)
    assert.equal(
      agy.refreshTokenOf(readFileSync(join(root, 'seen-token.json'), 'utf8')),
      'refresh-u1-new',
    )
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME
    else process.env.GEMINI_HOME = prevGeminiHome
    if (prevGeminiDir === undefined) delete process.env.GEMINI_DIR
    else process.env.GEMINI_DIR = prevGeminiDir
  }
})

test('returns null without running agy when token or binary is missing, or when CLI fails', async () => {
  const ran = join(root, 'should-not-run')
  const bin = fakeAgy('agy-never', `touch ${JSON.stringify(ran)}; exit 0`)
  const missing = {
    id: 'acct-missing',
    provider: 'antigravity' as const,
    source: 'brigade' as const,
  }
  assert.equal(await readAntigravityLimits(missing, { bin }), null)
  assert.equal(existsSync(ran), false)

  const { account } = makeAccount('acct-nobin', 'refresh-nobin')
  assert.equal(await readAntigravityLimits(account, { bin: join(root, 'does-not-exist') }), null)

  const failBin = fakeAgy('agy-fail', 'echo "Error: Please sign in" >&2; exit 1')
  const { account: failAccount } = makeAccount('acct-fail', 'refresh-fail')
  assert.equal(await readAntigravityLimits(failAccount, { bin: failBin }), null)

  const badJsonBin = fakeAgy('agy-badjson', 'echo "not json"')
  const { account: badJsonAccount } = makeAccount('acct-badjson', 'refresh-badjson')
  assert.equal(await readAntigravityLimits(badJsonAccount, { bin: badJsonBin }), null)
})

test('a machine account runs in the machine home without creating a private usage home', async (t) => {
  if (process.platform === 'win32')
    return t.skip('Antigravity CLI fixtures require Unix shell scripts')
  const seenEnv = join(root, 'machine-home.txt')
  const bin = fakeAgy(
    'agy-machine',
    `printf '%s\\n%s' "$HOME" "\${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-unset}" > ${JSON.stringify(seenEnv)}
printf '%s' ${JSON.stringify(JSON.stringify(REPLY))}`,
  )
  const limits = await readAntigravityLimits(
    { id: 'acct-machine', provider: 'antigravity', source: 'machine' },
    { bin },
  )
  assert.equal(limits?.length, 2)
  assert.deepEqual(readFileSync(seenEnv, 'utf8').split('\n'), [process.env.HOME, 'unset'])
})

test('holds the account while reading and aborts cleanly if the account is removed mid-read', async (t) => {
  if (process.platform === 'win32')
    return t.skip('Antigravity CLI fixtures require Unix shell scripts')
  const { account, dir } = makeAccount('acct-rm', 'refresh-rm')
  const started = join(root, 'rm-started')
  const bin = fakeAgy('agy-slow', `touch ${JSON.stringify(started)}\nexec sleep 10`)
  const reading = readAntigravityLimits(account, { bin, timeoutMs: 10_000 })
  for (let i = 0; i < 100 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(existsSync(started), true)

  await agy.fenceRemoved(account.id)
  const [limits] = await Promise.all([
    reading,
    agy.cleanRemoved({ accountsDir: process.env.BRIGADE_ACCOUNTS_DIR!, copies: false }),
  ])
  assert.equal(limits, null)
  assert.equal(existsSync(dir), false)
})

test('serializes concurrent reads across different accounts', async (t) => {
  if (process.platform === 'win32')
    return t.skip('Antigravity CLI fixtures require Unix shell scripts')
  const { account: a1 } = makeAccount('acct-ser-1', 'refresh-s1')
  const { account: a2 } = makeAccount('acct-ser-2', 'refresh-s2')
  const logFile = join(root, 'serial.log')
  const bin = fakeAgy(
    'agy-serial',
    `echo "start" >> ${JSON.stringify(logFile)}
sleep 0.15
echo "end" >> ${JSON.stringify(logFile)}
printf '%s' ${JSON.stringify(JSON.stringify(REPLY))}`,
  )
  const [r1, r2] = await Promise.all([
    readAntigravityLimits(a1, { bin }),
    readAntigravityLimits(a2, { bin }),
  ])
  assert.equal(r1?.length, 2)
  assert.equal(r2?.length, 2)
  assert.deepEqual(readFileSync(logFile, 'utf8').trim().split('\n'), [
    'start',
    'end',
    'start',
    'end',
  ])
})
