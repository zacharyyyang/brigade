import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { claudeSettingsEnv } from '../src/harness/claude-settings.js'
import { readProtectedVersion } from '../src/harness/private-snapshots.js'
import { protectBeforeWrite } from '../src/harness/write-protection.js'
import { protectClaudeTool } from '../src/harness/write-hook.js'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'brigade-before-write-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'synthetic project')
  const store = join(home, 'local archive')
  mkdirSync(cwd)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=' + join(home, 'no-hooks'),
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      { cwd, windowsHide: true, stdio: 'pipe' },
    )
  const protect = (...names: string[]) => protectBeforeWrite(names, cwd, store)
  return { cwd, store, protect, git }
}

test('new paths need no copy, exact Git HEAD coverage ignores staged-only edits', async (t) => {
  const { cwd, store, protect, git } = fixture(t)
  git('init', '-q')
  const name = 'unit [a].txt'
  const file = join(cwd, name)
  writeFileSync(file, 'abc\n')
  git('add', '--', name)
  git('commit', '-qm', 'synthetic')
  writeFileSync(file, 'staged')
  git('add', '--', name)
  writeFileSync(file, 'abc\n')
  const [clean, fresh] = await protect(name, 'new/path.txt')
  assert.equal(clean!.status, 'git-head')
  assert.equal(fresh!.status, 'new')
  assert.equal(existsSync(store), false)
  writeFileSync(file, 'abc\r\n')
  const [diff] = await protect(name)
  assert.equal(diff!.status, 'saved')
  assert.equal(diff!.bytes, 5)
  assert.equal(readFileSync(file, 'utf8'), 'abc\r\n')
})

test('unborn Git, staged changes and untracked byte versions remain recoverable', async (t) => {
  const { cwd, store, protect, git } = fixture(t)
  git('init', '-q')
  const name = 'not-public.txt'
  writeFileSync(join(cwd, name), 'original')
  const [initial] = await protect(name)
  assert.equal(initial!.status, 'saved')
  git('add', name)
  git('commit', '-qm', 'synthetic')
  const value = Buffer.from('synthetic confidential bytes'.repeat(15000))
  writeFileSync(join(cwd, name), value)
  git('add', name)
  const [next, same] = await protect(name, './' + name)
  assert.equal(next!.status, 'saved')
  assert.equal(same!.status, 'reused')
  assert.equal(next!.key, initial!.key)
  assert.notEqual(next!.version, initial!.version)
  assert.equal(next!.version, createHash('sha256').update(value).digest('hex'))
  assert.equal(JSON.stringify(next).includes(name), false)
  const encrypted = readFileSync(join(store, next!.key, next!.version!))
  assert.ok(!encrypted.includes(value.subarray(0, 24)))
  assert.ok(!encrypted.includes(Buffer.from(name)))
  if (process.platform === 'win32') {
    assert.ok(readFileSync(join(store, 'key.dpapi')).length > 32)
    assert.equal(existsSync(join(store, 'key.private')), false)
  }
  assert.deepEqual(await readProtectedVersion(store, next!.key, next!.version!), value)
  assert.equal(readdirSync(join(store, initial!.key)).length, 2)
})

test('concurrent calls publish once per source; equal bytes at another source are independent', async (t) => {
  const { cwd, store, protect } = fixture(t)
  for (const f of ['a', 'b']) writeFileSync(join(cwd, f), '')
  const results = (await Promise.all([protect('a'), protect('a'), protect('a')])).flat()
  assert.equal(results.filter((v) => v.status === 'saved').length, 1)
  assert.equal(results.filter((v) => v.status === 'reused').length, 2)
  const [other] = await protect('b')
  assert.equal(other!.status, 'saved')
  assert.notEqual(other!.key, results[0]!.key)
  assert.deepEqual(readdirSync(join(store, other!.key)), [other!.version!])
  assert.equal((await readProtectedVersion(store, other!.key, other!.version!)).length, 0)
})

test('tampering blocks reuse and restoration; failures do not disclose the path', async (t) => {
  const { cwd, store, protect } = fixture(t)
  writeFileSync(join(cwd, 'private-source'), 'unit test')
  const [saved] = await protect('private-source')
  const { key, version } = saved!
  const path = join(store, key, version!)
  writeFileSync(path, 'corrupted')
  await assert.rejects(
    protect('private-source'),
    (e: Error) =>
      /Write protection stopped/.test(e.message) && !e.message.includes('private-source'),
  )
  await assert.rejects(readProtectedVersion(store, key, version!), /Cannot authenticate/)
  await assert.rejects(protect(path), /cannot edit the snapshot store/)
  await assert.rejects(protect('.'), /regular file/)
  assert.equal(readFileSync(path, 'utf8'), 'corrupted')
})

test('Claude native matcher protects files only and leaves read-only restrictions intact', async (t) => {
  const { cwd, store } = fixture(t)
  const settings = (readOnly: boolean) =>
    JSON.parse(claudeSettingsEnv({ protectWrites: true, readOnly }).BRIGADE_CLAUDE_SETTINGS!)
  assert.equal(settings(true).hooks, undefined)
  const native = settings(false).hooks.PreToolUse[0]
  const matcher = new RegExp(native.matcher)
  for (const name of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.ok(matcher.test(name))
  for (const name of ['Read', 'Bash', 'mcp__custom__Edit']) assert.ok(!matcher.test(name))
  assert.equal(native.hooks[0].onFailure, 'block')
  const event = { hook_event_name: 'PreToolUse', cwd }
  await protectClaudeTool({ ...event, tool_name: 'Read' }, store)
  await protectClaudeTool({ ...event, tool_name: 'Bash' }, store)
  assert.ok(!existsSync(store))
  await assert.rejects(protectClaudeTool({ ...event, tool_name: 'Edit' }, store), /Missing/)
  writeFileSync(join(cwd, 'fixture.ipynb'), '{}')
  await protectClaudeTool(
    {
      ...event,
      tool_name: 'NotebookEdit',
      tool_input: { notebook_path: 'fixture.ipynb' },
    },
    store,
  )
  assert.ok(existsSync(store))
})

test('the installed hook contract denies invalid writes without leaking input', (t) => {
  const { cwd, store } = fixture(t)
  const input = JSON.stringify({
    cwd,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: '.', content: 'synthetic secret' },
  })
  const script = new URL('../src/harness/write-hook.ts', import.meta.url)
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), fileURLToPath(script), '--brigade-guard-file', store],
    { input, cwd, encoding: 'utf8', windowsHide: true },
  )
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Write protection stopped/)
  assert.ok(!result.stderr.includes('synthetic secret'))
  assert.ok(!result.stderr.includes(cwd))
  assert.equal(result.stdout, '')
})

test('removing the user key cannot silently start a fresh archive', async (t) => {
  const { cwd, store, protect } = fixture(t)
  writeFileSync(join(cwd, 'a'), 'one')
  writeFileSync(join(cwd, 'b'), 'two')
  await protect('a')
  const key = join(store, process.platform === 'win32' ? 'key.dpapi' : 'key.private')
  rmSync(key)
  await assert.rejects(protect('b'), /lost its key/)
  assert.equal(existsSync(key), false)
})
