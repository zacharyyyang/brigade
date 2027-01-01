import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, unlink } from 'node:fs/promises'
import type { ThreadSpec } from '@brigade/contracts'
import {
  enterLocalWritingTurn,
  localEngineeringTools,
  runLocalGit,
} from '../src/harness/local-engineering.js'
import { claudeSettingsEnv } from '../src/harness/claude-settings.js'

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const canonical = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s)

test('a single approved worktree record is bound to the original Builder and verified checkout', async (t) => {
  const temp = await realpath(tmpdir())
  const home = await mkdtemp(join(temp, 'brigade-record-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(home)), temp)
    assert.match(basename(home), /^brigade-record-[a-zA-Z0-9]+$/)
    await rm(home, { recursive: true })
  })
  const repo = join(home, 'product')
  await mkdir(join(repo, 'docs', 'batches'), { recursive: true })
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
    }).trim()
  git(repo, 'init', '-qb', 'main')
  git(repo, 'config', 'user.name', 'Fixture')
  git(repo, 'config', 'user.email', 'fixture@example.invalid')
  git(repo, 'config', 'commit.gpgsign', 'false')
  git(repo, 'config', 'core.autocrlf', 'false')
  const old = 'docs/batches/old.md'
  const rel = 'docs/batches/post-deploy.md'
  const blocked = 'docs/batches/ignored.md'
  await writeFile(join(repo, old), 'stable\n')
  await writeFile(join(repo, '.gitignore'), 'ignored.md\n')
  git(repo, 'add', old, '.gitignore')
  git(repo, 'commit', '-qm', 'base')
  const head = git(repo, 'rev-parse', 'HEAD')
  const entry = {
    repo,
    name: 'site',
    baseBranch: 'main',
    project: sha('p'),
    commitRoots: [],
    existingRoots: [],
  }
  const roles = join(home, 'local-checkpoint-roles.json')
  const catalog = join(home, 'local-repositories.json')
  const nameRole = (actor: string) =>
    writeFile(roles, JSON.stringify({ version: 1, managedCheckpointActors: [sha(actor)] }))
  const configure = (extra: object) =>
    writeFile(catalog, JSON.stringify({ version: 1, repositories: [{ ...entry, ...extra }] }))
  await configure({})
  await nameRole('b')
  const spec = {
    project: { id: 'p' },
    tree: { rootId: 'r' },
    sessionId: 'child',
    parent: { id: 'r' },
    teammate: { id: 'b', kind: 'teammate', instructions: 'Build', harness: 'claude_code' },
  } as ThreadSpec
  const checkout = await runLocalGit(
    home,
    'r',
    'p',
    {
      action: 'prepare',
      name: 'site',
      scope: ['.gitignore', old, rel, blocked],
    },
    'b',
  )
  assert.ok('path' in checkout)
  const dir = checkout.path
  const target = join(dir, rel)
  const folder = dirname(target)
  const st = lstatSync(folder, { bigint: true })
  const grants = join(home, 'local-file-grants')
  await mkdir(grants)
  const binding = sha(JSON.stringify(['p', 'r', 'child', 'b']))
  const grant = join(grants, binding + '.worktree.json')
  const permission = {
    version: 2,
    binding,
    head,
    target: sha(canonical(target)),
    repository: sha('site'),
    folder: sha([canonical(folder), st.dev, st.ino, st.birthtimeNs].join('|')),
    witness: sha(await readFile(dir + '.json')),
    expires: Date.now() + 300000,
  }
  const install = (extra: object) => writeFile(grant, JSON.stringify({ ...permission, ...extra }))
  const get = (s = spec) => localEngineeringTools(s, home, dir).local_create_approved_file
  assert.equal(get(), undefined)
  await install({})
  for (const delta of [
    { private: true },
    { pass: {} },
    { side: {} },
    { playbook: {} },
    { parent: undefined },
    { project: { id: 'other' } },
    { tree: { rootId: 'other' } },
    { sessionId: 'sibling' },
    { teammate: { ...spec.teammate, id: 'other' } },
    { teammate: { ...spec.teammate, kind: 'chief' } },
    { teammate: { ...spec.teammate, instructions: '[role:read-only]' } },
    { teammate: { ...spec.teammate, harness: 'codex' } },
  ])
    assert.equal(get({ ...spec, ...delta } as ThreadSpec), undefined)
  const invoke = get()!.execute! as (input: unknown) => Promise<unknown>
  const inspect = { action: 'inspect', file_path: target }
  const content = '记录\n' + 'A'.repeat(18000) + '\n'
  const create = { action: 'create', file_path: target, content }
  const denied = (op: object) => assert.rejects(invoke(op), /Approved file stopped/)
  const rules = JSON.parse(claudeSettingsEnv({ protectConfig: true }).BRIGADE_CLAUDE_SETTINGS)
  assert.ok(!rules.permissions.deny.includes('Write(~/.brigade/**)'))
  assert.ok(!rules.permissions.deny.includes('Edit(~/.brigade/**)'))
  assert.ok(rules.permissions.deny.includes('Write(~/.codex/**)'))
  for (const path of [
    join(dir, old),
    join(dir, 'docs/batches/other.md'),
    roles,
    join(dir, '.git'),
    join(repo, rel),
    target + ':stream',
    join(folder, 'x') + '/../post-deploy.md',
  ])
    await denied({ ...create, file_path: path })
  await denied({ ...inspect, content })
  await denied({ ...create, config: {} })
  for (const delta of [
    { expires: 1 },
    { folder: sha('wrong') },
    { repository: sha('wrong') },
    { target: sha('wrong') },
    { binding: sha('wrong') },
    { head: '1'.repeat(40) },
    { witness: sha('wrong') },
  ]) {
    await install(delta)
    await denied(create)
  }
  await install({ target: sha(canonical(join(dir, blocked))) })
  await denied({ ...create, file_path: join(dir, blocked) })
  await install({ target: sha(canonical(join(folder, 'not-listed.md'))) })
  await denied({ ...create, file_path: join(folder, 'not-listed.md') })
  await install({})
  await nameRole('other')
  await denied(create)
  await nameRole('b')
  await configure({ existingRoots: [sha('r')] })
  await denied(create)
  await configure({})
  const leave = enterLocalWritingTurn(spec)!
  const leaveOther = enterLocalWritingTurn({ ...spec, sessionId: 'another' })!
  try {
    await denied(create)
  } finally {
    leaveOther()
    leave()
  }
  await writeFile(target, 'keep')
  await denied(create)
  assert.equal(await readFile(target, 'utf8'), 'keep')
  await unlink(target)
  assert.equal(existsSync(grant + '.used'), false)
  assert.equal(git(dir, 'status', '--porcelain'), '')
  assert.deepEqual(await invoke(inspect), { status: 'authorized-new', sha256: permission.target })
  assert.equal(existsSync(target), false)
  assert.equal(existsSync(grant + '.used'), false)
  assert.deepEqual(await invoke(create), {
    status: 'created',
    bytes: Buffer.byteLength(content),
    lines: 2,
    sha256: sha(content),
  })
  assert.equal(await readFile(target, 'utf8'), content)
  assert.equal(await readFile(join(dir, old), 'utf8'), 'stable\n')
  assert.equal(git(dir, 'status', '--porcelain', '-uall'), '?? ' + rel)
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
  assert.equal(git(repo, 'status', '--porcelain'), '')
  assert.equal(get(), undefined)
  await denied(create)
  await unlink(target)
  await denied(create)
  assert.equal(existsSync(target), false)
})
