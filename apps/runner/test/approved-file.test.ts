import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import type { ThreadSpec } from '@brigade/contracts'
import { localEngineeringTools } from '../src/harness/local-engineering.js'
import { claudeSettingsEnv } from '../src/harness/claude-settings.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const canonical = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)

async function fixture(t: TestContext) {
  const top = await realpath(await mkdtemp(join(tmpdir(), 'approved-task-')))
  t.after(() => rm(top, { force: true, recursive: true }))
  const home = join(top, 'home')
  const cwd = join(home, 'teammates', 'operator', 'threads', 'worker')
  const repo = join(top, 'repo')
  const folder = join(home, 'teammates', 'owner', 'threads', 'sibling', 'task_13')
  const path = join(folder, 'sources', 'make_task.py')
  const witness = join(folder, 'check.json')
  const spec = {
    sessionId: 'worker',
    teammate: { id: 'operator', harness: 'claude_code', instructions: 'developer' },
    parent: { id: 'root' },
    project: { id: 'project' },
    tree: { rootId: 'root' },
  } as ThreadSpec
  await mkdir(folder, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(join(repo, '.git'), { recursive: true })
  await writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(witness, '{}')
  const root = sha('root')
  const project = sha('project')
  const catalog = join(home, 'local-repositories.json')
  await writeFile(
    catalog,
    JSON.stringify({
      version: 1,
      tasks: [{ root, project, mode: 'reuse', names: ['test'] }],
      repositories: [
        {
          name: 'test',
          baseBranch: 'main',
          repo,
          project,
          existingRoots: [root],
          commitRoots: [],
        },
      ],
    }),
  )
  const binding = sha(JSON.stringify(['project', 'root', 'worker', 'operator']))
  const st = lstatSync(folder, { bigint: true })
  const grant = join(home, 'local-file-grants', binding + '.json')
  await mkdir(dirname(grant))
  await writeFile(
    grant,
    JSON.stringify({
      version: 1,
      binding,
      target: sha(canonical(path)),
      witness: sha('{}'),
      folder: sha([canonical(folder), st.dev, st.ino, st.birthtimeNs].join('|')),
    }),
  )
  const get = (s = spec) => localEngineeringTools(s, home, cwd).local_create_approved_file
  const create = get()!.execute as unknown as (value: unknown) => Promise<unknown>
  const input = { action: 'create', file_path: path, content: '# 新文件\npass\n' }
  return { home, folder, path, get, grant, witness, input, spec, create, catalog, top }
}

test('the original executor in the registered child can create the single file once', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(await f.create({ action: 'inspect', file_path: f.path }), {
    status: 'authorized-new',
    sha256: sha(canonical(f.path)),
  })
  assert.equal(existsSync(dirname(f.path)), false)
  await assert.rejects(f.create({ ...f.input, action: 'inspect' }), /authorization/)
  const out = await f.create(f.input)
  assert.deepEqual(out, {
    status: 'created',
    bytes: Buffer.byteLength(f.input.content),
    sha256: sha(f.input.content),
    lines: 2,
  })
  await assert.rejects(f.create({ ...f.input, content: 'change' }), /new directory/)
  assert.equal(await readFile(f.path, 'utf8'), f.input.content)
  assert.equal(await readFile(f.witness, 'utf8'), '{}')
  assert.deepEqual(await readdir(dirname(f.path)), ['make_task.py'])
  const settings = JSON.parse(
    claudeSettingsEnv({ protectConfig: true, protectWrites: true }).BRIGADE_CLAUDE_SETTINGS!,
  )
  for (const op of ['Edit', 'Write'])
    assert.ok(settings.permissions.deny.includes(op + '(~/.brigade/**)'))
  assert.ok(
    settings.hooks.PreToolUse.some((v: { matcher: string }) => new RegExp(v.matcher).test('Write')),
  )
})

test('role and session boundaries do not expose the capability', async (t) => {
  const { spec, get, grant } = await fixture(t)
  for (const patch of [
    { private: true },
    { pass: {} },
    { side: true },
    { playbook: {} },
    { project: { id: 'other' } },
    { tree: { rootId: 'other' } },
    { parent: undefined },
    { sessionId: 'sibling' },
    { parent: { id: 'other' } },
    { teammate: { ...spec.teammate, instructions: '[role:read-only]' } },
    { teammate: { ...spec.teammate, id: 'owner' } },
    { teammate: { ...spec.teammate, harness: 'codex' } },
  ])
    assert.equal(get({ ...spec, ...patch } as ThreadSpec), undefined)
  await rename(grant, grant + '.revoked')
  assert.equal(get(), undefined)
})

test('a different path, configuration, malformed body and target replacement all stop', async (t) => {
  const f = await fixture(t)
  for (const file_path of [
    f.witness,
    f.grant,
    f.catalog,
    f.path + '.py',
    f.path + ':ads',
    f.path + '.',
    'make_task.py',
    join(f.home, 'config.json'),
    join(f.folder, 'test', 'make_task.py'),
  ])
    await assert.rejects(f.create({ ...f.input, file_path }), /authorization/)
  await assert.rejects(f.create({ ...f.input, overwrite: true }), /authorization/)
  await assert.rejects(f.create({ ...f.input, content: '' }), /authorization/)
  await rename(f.folder, f.folder + '-old')
  await mkdir(f.folder)
  await writeFile(f.witness, '{}')
  await assert.rejects(f.create(f.input), /authorization/)
  assert.equal(existsSync(dirname(f.path)), false)
})

test('a revoked, changed or unregistered grant is rechecked on use', async (t) => {
  for (const field of ['grant', 'witness', 'catalog'] as const) {
    const f = await fixture(t)
    await writeFile(f[field], '{"unexpected":1}')
    await assert.rejects(f.create(f.input), /authorization/)
    assert.equal(existsSync(dirname(f.path)), false)
  }
})

test('an existing parent, a directory link and an existing file are never reused', async (t) => {
  const f = await fixture(t)
  const other = join(f.top, 'other')
  await mkdir(other)
  await symlink(other, dirname(f.path), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(f.create(f.input), /new directory/)
  assert.deepEqual(await readdir(other), [])
  await rm(dirname(f.path))
  await mkdir(dirname(f.path))
  await writeFile(f.path, 'keep')
  await assert.rejects(f.create(f.input), /new directory/)
  assert.equal(await readFile(f.path, 'utf8'), 'keep')
})

test('concurrent use has one winner and a complete verified result', async (t) => {
  const f = await fixture(t)
  const results = await Promise.allSettled([f.create(f.input), f.create(f.input)])
  assert.equal(results.filter((z) => z.status === 'fulfilled').length, 1)
  assert.equal(results.filter((z) => z.status === 'rejected').length, 1)
  assert.equal(await readFile(f.path, 'utf8'), f.input.content)
})
