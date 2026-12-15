// Turns on the machine's own Codex login run in a Codex home of Brigade's own, so the person's
// ChatGPT and Codex apps, which read ~/.codex, do not list Brigade's threads as theirs.
import assert from 'node:assert/strict'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { codexHomeEnv, hasThread, machineCodexEnv } from '../src/codex-home.js'
import { codexThreadId } from '../src/harness/index.js'

const THREAD = '019ab3c2-1d2e-7f00-8a9b-0123456789ab'

function homes(config?: string) {
  const root = mkdtempSync(join(tmpdir(), 'brigade-codex-home-'))
  const machine = join(root, '.codex')
  const own = join(root, 'brigade', 'codex-home')
  mkdirSync(machine)
  writeFileSync(join(machine, 'auth.json'), '{"tokens":{"access_token":"a"}}')
  if (config !== undefined) writeFileSync(join(machine, 'config.toml'), config)
  return { machine, own, options: { platform: 'darwin' as const, machine, own } }
}

function rollout(home: string, threadId: string, ext = '.jsonl') {
  const day = join(home, 'sessions', '2026', '11', '23')
  mkdirSync(day, { recursive: true })
  writeFileSync(join(day, `rollout-2026-11-23T21-09-59-${threadId}${ext}`), '{}\n')
}

test('a new thread runs in Brigade’s home, linked to the machine’s login and config', async () => {
  const { machine, own, options } = homes('model = "gpt-6"\n')
  assert.equal(await machineCodexEnv(undefined, options), own)
  assert.equal(readlinkSync(join(own, 'auth.json')), join(machine, 'auth.json'))
  assert.equal(readlinkSync(join(own, 'config.toml')), join(machine, 'config.toml'))
  // Nothing the person does not have is linked.
  assert.throws(() => lstatSync(join(own, 'AGENTS.md')))
  // Codex's refresh replaces the link's target (storage_file.rs): both homes see the new login.
  writeFileSync(join(machine, '.auth-new'), '{"tokens":{"access_token":"b"}}')
  renameSync(join(machine, '.auth-new'), join(machine, 'auth.json'))
  assert.match(await readFile(join(own, 'auth.json'), 'utf8'), /"b"/)
  // A file the person adds later is linked on the next turn; the rest stays as it is.
  writeFileSync(join(machine, 'AGENTS.md'), '# mine')
  assert.equal(await machineCodexEnv(undefined, options), own)
  assert.equal(readlinkSync(join(own, 'AGENTS.md')), join(machine, 'AGENTS.md'))
})

test('a copy of the login in Brigade’s home is replaced by the link', async () => {
  const { machine, own, options } = homes()
  mkdirSync(own, { recursive: true })
  writeFileSync(join(own, 'auth.json'), '{"tokens":{"access_token":"stale"}}')
  assert.equal(await machineCodexEnv(undefined, options), own)
  assert.equal(readlinkSync(join(own, 'auth.json')), join(machine, 'auth.json'))
})

test('turns starting together both find the home ready', async () => {
  const { own, options } = homes('')
  const all = await Promise.all([1, 2, 3, 4].map(() => machineCodexEnv(undefined, options)))
  assert.deepEqual(all, [own, own, own, own])
})

test('a thread started in the machine’s home goes on there; one of Brigade’s in its own', async () => {
  const { machine, own, options } = homes()
  rollout(machine, THREAD)
  assert.equal(await machineCodexEnv(THREAD, options), undefined)
  const other = '019ab3c2-1d2e-7f00-8a9b-ffffffffffff'
  assert.equal(await machineCodexEnv(other, options), own)
  rollout(own, other)
  assert.equal(await machineCodexEnv(other, options), own)
})

test('a thread is found in archived sessions too', async () => {
  const { machine } = homes()
  mkdirSync(join(machine, 'archived_sessions'))
  writeFileSync(
    join(machine, 'archived_sessions', `rollout-2026-11-23T21-09-59-${THREAD}.jsonl`),
    '',
  )
  assert.equal(await hasThread(machine, THREAD), true)
  assert.equal(await hasThread(machine, '019ab3c2-0000-7000-8000-000000000000'), false)
})

test('a login Brigade cannot link stays in the machine’s home', async () => {
  // In the keyring: keyed by its home's path, which another home cannot read.
  for (const store of ['keyring', 'auto', 'ephemeral']) {
    const { options } = homes(`cli_auth_credentials_store = "${store}"\n`)
    assert.equal(await machineCodexEnv(undefined, options), undefined, store)
  }
  const { own, options } = homes(`cli_auth_credentials_store = "file"\n`)
  assert.equal(await machineCodexEnv(undefined, options), own)
  // Not signed in: nothing to share.
  const none = mkdtempSync(join(tmpdir(), 'brigade-codex-home-'))
  assert.equal(
    await machineCodexEnv(undefined, {
      platform: 'darwin',
      machine: join(none, '.codex'),
      own: join(none, 'own'),
    }),
    undefined,
  )
  // Windows: a link needs rights the person may not have.
  const win = homes()
  assert.equal(await machineCodexEnv(undefined, { ...win.options, platform: 'win32' }), undefined)
})

test('the Codex thread a saved conversation resumes', () => {
  const resume = {
    type: 'resume-session',
    specificationVersion: 'harness-v1',
    harnessId: 'codex',
    data: { threadId: THREAD },
  }
  assert.equal(codexThreadId(resume), THREAD)
  assert.equal(codexThreadId({ continueFrom: resume }), THREAD)
  assert.equal(codexThreadId(undefined), undefined)
})

test('a thread compressed by Codex (.jsonl.zst) is found where it is', async () => {
  const { machine, options } = homes()
  rollout(machine, THREAD, '.jsonl.zst')
  assert.equal(await hasThread(machine, THREAD), true)
  assert.equal(await machineCodexEnv(THREAD, options), undefined)
})

test('a thread of Brigade’s home stays there when its login can no longer be linked', async () => {
  const { machine, own, options } = homes()
  assert.equal(await machineCodexEnv(undefined, options), own)
  rollout(own, THREAD)
  // The person moves their login to the keyring: new threads stay in the machine's home...
  writeFileSync(join(machine, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n')
  assert.equal(await machineCodexEnv(undefined, options), undefined)
  // ...but this one's conversation is in Brigade's, and goes on there.
  assert.equal(await machineCodexEnv(THREAD, options), own)
  // Even with nothing left to link.
  rmSync(join(machine, 'auth.json'))
  assert.equal(await machineCodexEnv(THREAD, options), own)
})

test('a config that puts the state database elsewhere still runs in Brigade’s home', async () => {
  // Its database stays there all the same: the bridge starts Codex with it (codexHomeEnv).
  const { own, options } = homes('"sqlite_home" = "/Users/someone/.codex"\n')
  assert.equal(await machineCodexEnv(undefined, options), own)
})

test('a turn in Brigade’s home keeps its state database there', () => {
  const own = '/Users/someone/.brigade/codex-home'
  assert.deepEqual(codexHomeEnv(own), {
    CODEX_HOME: own,
    CODEX_SQLITE_HOME: own,
    BRIGADE_CODEX_SQLITE_HOME: own,
  })
  assert.deepEqual(codexHomeEnv(undefined), {})
})
