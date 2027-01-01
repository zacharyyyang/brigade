import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { join, dirname, basename, sep } from 'node:path'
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
import { execFileSync } from 'node:child_process'
import { readProtectedVersion } from '../src/harness/private-snapshots.js'
import {
  enterLocalWritingTurn,
  localEngineeringTools,
  runLocalGit,
} from '../src/harness/local-engineering.js'
import { localRepositoryCatalog } from '../src/local-worktrees.js'
import { draftDispatch, draftNote, draftTurnKey, receiveDraft } from '../src/harness/draft-batch.js'
import { startedThreadTools } from '../src/harness/tools.js'
import { reviewRule } from '../src/harness/local-review.js'
import { rootRepositories } from '../src/harness/local-governance.js'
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
  for (const op of ['Edit', 'Write']) {
    assert.ok(!settings.permissions.deny.includes(op + '(~/.brigade/**)'))
    assert.ok(settings.permissions.deny.includes(op + '(~/.codex/**)'))
  }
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

async function draftFixture(
  t: TestContext,
  rel = ['articles/body.md', 'category/facts/card.md', 'checks.csv', 'verification-au-05.json'],
) {
  const f = await fixture(t)
  await rename(f.grant, f.grant + '.disabled')
  const task = join(f.home, 'teammates', 'operator', 'threads', 'worker', 'work', 'batch_01')
  const aux = join(task, '_build')
  await mkdir(aux, { recursive: true })
  const originals = [join(aux, 'check.py'), join(aux, 'sources.json')]
  await writeFile(originals[0]!, '# fixture\n')
  await writeFile(originals[1]!, '{}')
  const identity = (p: string) => {
    const s = lstatSync(p, { bigint: true })
    return sha([canonical(p), s.dev, s.ino, s.birthtimeNs].join('|'))
  }
  const paths = rel.map((s) => join(task, s))
  for (const p of paths) await mkdir(dirname(p), { recursive: true })
  const spec = {
    ...f.spec,
    teammate: { ...f.spec.teammate, kind: 'teammate', instructions: 'author' },
  } as ThreadSpec
  const get = (s = spec) => f.get(s)
  const binding = sha(JSON.stringify(['project', 'root', 'worker', 'operator']))
  const store = dirname(f.grant)
  const grant = join(store, binding + '.draft.json')
  const cfg = localRepositoryCatalog.parse(JSON.parse(await readFile(f.catalog, 'utf8')))
  const route = rootRepositories(cfg, 'root', 'project')
  const record = {
    version: 3,
    binding,
    expires: Date.now() + 600000,
    task: identity(task),
    registration: sha(JSON.stringify([route.task, route.entries])),
    witness: sha(
      JSON.stringify([
        identity(aux),
        await Promise.all(
          originals.map(async (p) => [identity(p), sha(await readFile(p, 'utf8'))]),
        ),
      ]),
    ),
    entries: paths.map((p) => ({ target: sha(canonical(p)), folder: identity(dirname(p)) })),
  }
  await writeFile(grant, JSON.stringify(record))
  const call = get()!.execute as unknown as (v: unknown) => Promise<unknown>
  const inspect = (file_path: string) => call({ action: 'inspect', file_path })
  const create = (file_path: string, content: string) =>
    call({ action: 'create', file_path, content })
  return { ...f, spec, grant, record, task, paths, get, originals, inspect, create }
}

test('a draft grant exposes only the named author documents and retires after the final receipt', async (t) => {
  const f = await draftFixture(t)
  const bodies = ['# draft\n', 'fact\n', '列,值\r\na,1\r\n', '{"count":1}\n']
  for (const [i, p] of f.paths.entries()) {
    assert.deepEqual(await f.inspect(p), { status: 'authorized-new', sha256: sha(canonical(p)) })
    assert.equal(existsSync(p), false)
    const text = bodies[i]!
    const written = p.endsWith('.csv') ? '\ufeff' + text : text
    assert.deepEqual(await f.create(p, text), {
      status: 'created',
      sha256: sha(written),
      bytes: Buffer.byteLength(written),
      lines: i === 2 ? 2 : 1,
    })
    assert.equal(await readFile(p, 'utf8'), written)
    await assert.rejects(f.create(p, text), /authorization/)
    assert.equal(!!f.get(), i !== f.paths.length - 1)
  }
  assert.deepEqual(await Promise.all(f.originals.map((p) => readFile(p, 'utf8'))), [
    '# fixture\n',
    '{}',
  ])
})

test('a draft grant is bound to a direct non-reviewer in the original project and thread', async (t) => {
  const f = await draftFixture(t)
  const s = f.spec
  for (const change of [
    { parent: { id: 'unrelated' } },
    { tree: { rootId: 'other' } },
    { project: { id: 'other' } },
    { sessionId: 'other' },
    { teammate: { ...s.teammate, id: 'other' } },
    { teammate: { ...s.teammate, instructions: '[role:read-only]' } },
    { teammate: { ...s.teammate, kind: 'chief' } },
    { teammate: { ...s.teammate, harness: 'codex' } },
    { side: true },
    { private: true },
    { pass: true },
    { playbook: true },
  ])
    assert.equal(f.get({ ...s, ...change } as ThreadSpec), undefined)
  const path = f.paths[0]!
  for (const alt of [
    join(f.task, 'other.md'),
    join(f.task, 'articles', 'another.md'),
    f.originals[0]!,
    f.grant,
    path.replace('worker', 'elsewhere'),
    path.replace('body.md', '..' + sep + 'articles' + sep + 'body.md'),
    path + '\n',
  ])
    await assert.rejects(f.create(alt, 'x'), /authorization/)
  assert.equal(existsSync(path), false)
})

test('even a configured draft cannot target configuration, scripts or a sibling', async (t) => {
  const f = await draftFixture(t, [
    'AGENTS.md',
    '_build/README.md',
    'settings.json',
    'article.py',
    'config.csv',
    '../outside.md',
    'foo/.claude.md',
    'articles/test.exe',
  ])
  for (const name of f.paths) {
    await assert.rejects(f.create(name, '{}'), /authorization/)
    assert.equal(existsSync(name), false)
  }
})

test('draft authorization rechecks expiry, competing grants and the helper pair at each call', async (t) => {
  const f = await draftFixture(t)
  const p = f.paths[0]!
  await f.inspect(p)
  await writeFile(f.grant, JSON.stringify({ ...f.record, expires: 1 }))
  assert.equal(f.get(), undefined)
  await assert.rejects(f.create(p, 'x'), /authorization/)
  await writeFile(f.grant, JSON.stringify(f.record))
  const conflicting = join(dirname(f.grant), f.record.binding + '.worktree.json')
  await writeFile(conflicting, '{}')
  assert.equal(f.get(), undefined)
  await assert.rejects(f.create(p, 'x'), /authorization/)
  await rename(conflicting, conflicting + '.disabled')
  await writeFile(f.originals[1]!, '{"changed":true}')
  await assert.rejects(f.create(p, 'x'), /authorization/)
  assert.equal(existsSync(p), false)
})

test('a moved or redirected draft parent fails even when the path and content have not changed', async (t) => {
  const f = await draftFixture(t)
  const p = f.paths[0]!,
    dir = dirname(p),
    old = dir + '-prior'
  await f.inspect(p)
  await rename(dir, old)
  await mkdir(dir)
  await assert.rejects(f.create(p, 'draft'), /authorization/)
  await rename(dir, dir + '-unused')
  await symlink(old, dir, 'junction')
  await assert.rejects(f.create(p, 'draft'), /authorization/)
  assert.equal(existsSync(p), false)
})

test('a changed project registration or removed grant cannot be reused by a cached tool', async (t) => {
  const f = await draftFixture(t)
  const p = f.paths[0]!
  await f.inspect(p)
  await writeFile(f.catalog, (await readFile(f.catalog, 'utf8')).replaceAll('"test"', '"changed"'))
  await assert.rejects(f.create(p, 'draft'), /authorization/)
  await rename(f.grant, f.grant + '.disabled')
  await assert.rejects(f.create(p, 'draft'), /authorization/)
  assert.equal(existsSync(p), false)
})

test('draft data validation does not consume an authorization or overwrite original material', async (t) => {
  const f = await draftFixture(t)
  const csv = f.paths[2]!,
    data = f.paths[3]!
  for (const v of ['\0', '  ', '\ufeff\ufeffa,b', '\ud800', '中'.repeat(360000)])
    await assert.rejects(f.create(csv, v), /draft content/)
  for (const v of ['{', 'null', 'true']) await assert.rejects(f.create(data, v), /draft content/)
  await f.create(csv, '\ufeffa,b\r\n')
  assert.equal((await readFile(csv)).toString('hex'), 'efbbbf612c620d0a')
  await writeFile(data, 'original')
  await assert.rejects(f.create(data, '{}'), /write protection/)
  assert.equal(await readFile(data, 'utf8'), 'original')
})

test('draft creation stays single-use after a concurrent request and removal of the first file', async (t) => {
  const f = await draftFixture(t)
  const p = f.paths[0]!
  const r = await Promise.allSettled([f.create(p, 'one'), f.create(p, 'two')])
  assert.equal(r.filter((e) => e.status === 'fulfilled').length, 1)
  assert.ok(['one', 'two'].includes(await readFile(p, 'utf8')))
  await rename(p, p + '.saved')
  await assert.rejects(f.create(p, 'again'), /authorization/)
  assert.equal(existsSync(p), false)
})

test('the writer can create a named batch data file and the checksum, never arbitrary configuration', async (t) => {
  const f = await draftFixture(t, [
    'manifest.sha256',
    'questions-au-05.yaml',
    'settings-au-05.yaml',
    'config.json',
    'other.sha256',
    'file.yaml',
    'articles/manifest.sha256',
  ])
  const rows = [sha('sheet') + '  manifest.csv\n', 'questions: []\n']
  for (const [i, name] of f.paths.entries()) {
    if (i < 2) {
      await f.inspect(name)
      await f.create(name, rows[i]!)
      assert.equal(await readFile(name, 'utf8'), rows[i])
    } else {
      await assert.rejects(f.create(name, 'invalid'), /authorization/)
      assert.equal(existsSync(name), false)
    }
  }
})

test('all 29 exact paths remain independent while receipts accumulate', async (t) => {
  const files = [
    'articles/story.md',
    ...Array.from({ length: 10 }, (_, i) => 'category/facts/card_' + i + '.md'),
    'manifest.csv',
    'manifest.sha256',
    'verification.csv',
    'README.md',
    'brief-au-05.md',
    'questions-au-05.yaml',
    'material-au-05.yaml',
    'evidence-au-05.json',
    ...Array.from({ length: 10 }, (_, i) => 'report_' + i + '.csv'),
  ]
  const f = await draftFixture(t, files)
  const contents = (v: string) =>
    v.endsWith('.json')
      ? '{}\n'
      : v.endsWith('.yaml')
        ? 'items: []\n'
        : v.endsWith('.sha256')
          ? sha('sample') + '\n'
          : v.endsWith('.csv')
            ? 'header\nsample\n'
            : 'sample\n'
  assert.equal(f.paths.length, 29)
  for (const path of f.paths) await f.inspect(path)
  for (const path of f.paths) await f.create(path, contents(path))
  for (const path of f.paths)
    assert.equal(
      await readFile(path, 'utf8'),
      (path.endsWith('.csv') ? '\ufeff' : '') + contents(path),
    )
  assert.equal(f.get(), undefined)
})

test(
  'the original Builder can inspect and apply exactly one protected correction to the same new batch record',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const temp = await realpath(tmpdir())
    const home = await mkdtemp(join(temp, 'brigade-approved-revise-'))
    t.after(async () => {
      assert.equal(dirname(await realpath(home)), temp)
      assert.match(basename(home), /^brigade-approved-revise-[a-zA-Z0-9]+$/)
      await rm(home, { recursive: true })
    })
    const repo = join(home, 'product')
    const git = (dir: string, ...args: string[]) =>
      execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
      }).trim()
    const old = 'docs/batches/old.md'
    const rel = 'docs/batches/new-record.md'
    await mkdir(dirname(join(repo, old)), { recursive: true })
    git(repo, 'init', '-qb', 'main')
    git(repo, 'config', 'user.name', 'Fixture')
    git(repo, 'config', 'user.email', 'fixture@example.invalid')
    git(repo, 'config', 'commit.gpgsign', 'false')
    git(repo, 'config', 'core.autocrlf', 'false')
    await writeFile(join(repo, old), 'stable\n')
    git(repo, 'add', old)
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
    const setRole = (actor: string) =>
      writeFile(roles, JSON.stringify({ version: 1, managedCheckpointActors: [sha(actor)] }))
    await setRole('b')
    await writeFile(
      join(home, 'local-repositories.json'),
      JSON.stringify({ version: 1, repositories: [entry] }),
    )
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
      { action: 'prepare', name: 'site', scope: [old, rel] },
      'b',
    )
    assert.ok('path' in checkout)
    const dir = checkout.path
    const file_path = join(dir, rel)
    const grants = join(home, 'local-file-grants')
    await mkdir(grants)
    const id = (s: string) => {
      const st = lstatSync(s, { bigint: true })
      return sha([canonical(s), st.dev, st.ino, st.birthtimeNs].join('|'))
    }
    const binding = sha(JSON.stringify(['p', 'r', 'child', 'b']))
    const createName = join(grants, binding + '.worktree.json')
    const grant = join(grants, binding + '.revision.json')
    const original = JSON.stringify({
      version: 2,
      binding,
      head,
      target: sha(canonical(file_path)),
      repository: sha('site'),
      folder: id(dirname(file_path)),
      witness: sha(await readFile(dir + '.json', 'utf8')),
      expires: Date.now() + 300000,
    })
    await writeFile(createName, original)
    const profile = 'C:\\Users\\Fixture\\'
    const tree = '.brigade\\local-worktrees\\' + '0'.repeat(24)
    const prefix = profile + 'documents\\evidence\\'
    const part = 'a'.repeat(160) + '，'
    const tail = 'b'.repeat(160)
    const beforeRows = [
      '- ' + profile + tree,
      '- ' + prefix + 'check.txt',
      part + part + tail,
      'unchanged',
    ]
    const afterRows = [
      '- %USERPROFILE%\\' + tree,
      '- check.txt',
      part + '\n  ' + part + '\n  ' + tail,
      'unchanged',
    ]
    const content = beforeRows.join('\n')
    const wanted = afterRows.join('\n')
    const tools = (s = spec) => localEngineeringTools(s, home, dir)
    const get = (s = spec) => tools(s).local_revise_approved_file
    const create = tools().local_create_approved_file!.execute! as (
      op: unknown,
    ) => Promise<{ status: string }>
    assert.equal(get(), undefined)
    assert.equal((await create({ action: 'create', file_path, content })).status, 'created')
    assert.equal(get(), undefined)
    const before = sha(content),
      after = sha(wanted)
    const authorized = {
      version: 4,
      binding,
      creation: sha(original),
      file: id(file_path),
      before,
      after,
      expires: Date.now() + 300000,
      redactions: [
        { type: 'profile', line: 1, start: 2, end: 2 + profile.length },
        { type: 'basename', line: 2, start: 2, end: 2 + prefix.length },
      ],
      wrap: [{ line: 3, cuts: [part.length, part.length * 2] }],
    }
    const set = (extra: object) => writeFile(grant, JSON.stringify({ ...authorized, ...extra }))
    await set({})
    for (const delta of [
      { private: true },
      { pass: {} },
      { side: {} },
      { playbook: {} },
      { parent: undefined },
      { project: { id: 'another' } },
      { tree: { rootId: 'another' } },
      { sessionId: 'sibling' },
      { teammate: { ...spec.teammate, id: 'another' } },
      { teammate: { ...spec.teammate, kind: 'chief' } },
      { teammate: { ...spec.teammate, instructions: '[role:read-only]' } },
      { teammate: { ...spec.teammate, harness: 'codex' } },
    ])
      assert.equal(get({ ...spec, ...delta } as ThreadSpec), undefined)
    const call = get()!.execute! as (op: unknown) => Promise<unknown>
    const inspect = { action: 'inspect', file_path }
    const revise = { action: 'revise', file_path, before, after }
    const deny = (op: object) => assert.rejects(call(op), /Approved revision stopped/)
    for (const delta of [
      { file_path: join(dir, old) },
      { file_path: join(dir, 'docs', 'batches', 'other.md') },
      { before: after },
      { after: before },
      { content },
      { action: 'create' },
    ])
      await deny({ ...revise, ...delta })
    for (const delta of [
      { expires: Date.now() - 1000 },
      { binding: sha('another') },
      { file: sha('different') },
      { creation: sha('different') },
      { before: after },
      { after: sha('arbitrary') },
      { unrelated: true },
    ]) {
      await set(delta)
      await deny(inspect)
    }
    await set({})
    await setRole('another')
    await deny(revise)
    await setRole('b')
    const leave = enterLocalWritingTurn(spec)!
    const other = enterLocalWritingTurn({ ...spec, sessionId: 'other' })!
    try {
      await deny(revise)
    } finally {
      other()
      leave()
    }
    await writeFile(join(dir, old), 'changed\n')
    await deny(revise)
    await writeFile(join(dir, old), 'stable\n')
    await writeFile(file_path, content + '!')
    await deny(revise)
    await writeFile(file_path, content)
    await set({ wrap: [{ line: 3, cuts: [50] }] })
    await deny(inspect)
    await set({})
    assert.equal(existsSync(grant + '.used'), false)
    assert.equal(existsSync(grant + '.pending'), false)
    const protect = tools().local_write_baseline!.execute! as (
      op: unknown,
    ) => Promise<{ key: string; version: string }[]>
    const [proof] = await protect({ paths: [file_path] })
    assert.ok(proof && proof.version === before)
    const plan = {
      before,
      after,
      redact: [1, 2],
      wrap: authorized.wrap,
      bytes: Buffer.byteLength(wanted),
      lines: 6,
    }
    assert.deepEqual(await call(inspect), { status: 'authorized-revision', ...plan })
    assert.equal(await readFile(file_path, 'utf8'), content)
    assert.equal(existsSync(grant + '.used'), false)
    assert.deepEqual(await call(revise), { status: 'revised', sha256: after, ...plan })
    assert.equal(await readFile(file_path, 'utf8'), wanted)
    assert.equal(
      (await readProtectedVersion(join(home, 'write-protection'), proof.key, before)).toString(
        'utf8',
      ),
      content,
    )
    assert.equal(await readFile(grant + '.used', 'utf8'), before + '\n' + after + '\n')
    assert.equal(existsSync(grant + '.pending'), false)
    assert.equal(get(), undefined)
    await deny(revise)
    assert.equal(git(dir, 'status', '--porcelain', '-uall'), '?? ' + rel)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(git(repo, 'status', '--porcelain'), '')
    assert.equal(await readFile(join(dir, old), 'utf8'), 'stable\n')
  },
)

async function enrolled(t: TestContext) {
  const f = await fixture(t)
  await rename(f.grant, f.grant + '.disabled')
  const store = dirname(f.grant)
  const work = join(f.home, 'teammates', 'operator', 'threads', 'worker', 'work')
  await mkdir(work)
  const writer = {
    ...f.spec,
    tree: { rootId: 'root', level: 1 },
    teammate: { ...f.spec.teammate, kind: 'teammate', instructions: 'original writer' },
  } as ThreadSpec
  const chief = {
    ...writer,
    sessionId: 'root',
    parent: undefined,
    tree: { rootId: 'root', level: 0 },
    teammate: { id: 'manager', kind: 'chief', harness: 'codex', instructions: '[role:read-only]' },
  } as unknown as ThreadSpec
  const batch = {
    folder: 'abc-report-06-2026-12-30',
    files: [
      'articles/body.md',
      'catalog/facts/card.md',
      'items.csv',
      'checks-au-06.json',
      'trace-au-06.yaml',
      'manifest.sha256',
    ],
  }
  const cfg = localRepositoryCatalog.parse(JSON.parse(await readFile(f.catalog, 'utf8')))
  const route = rootRepositories(cfg, 'root', 'project')
  const st = lstatSync(work, { bigint: true })
  const key = sha(JSON.stringify(['project', 'root', 'worker', 'operator']))
  const policy = join(store, sha(JSON.stringify(['project', 'root'])) + '.writer.json')
  const record = {
    version: 1,
    owner: sha('manager'),
    author: sha('operator'),
    thread: sha('worker'),
    binding: key,
    workspace: sha([canonical(work), st.dev, st.ino, st.birthtimeNs].join('|')),
    family: 'abc-report',
    first: 6,
    maximum: 6,
    initial: sha(JSON.stringify([batch.folder, batch.files])),
    registration: sha(JSON.stringify([route.task, route.entries])),
  }
  await writeFile(policy, JSON.stringify(record))
  const dispatch = draftDispatch(f.home, chief)!
  const deliver = (text: string) =>
    receiveDraft(f.home, writer, 'From the parent\n' + text + '\nOriginal task instructions')
  const prepare = (b = batch) => dispatch('worker', 'Write only the approved items.', b)
  const get = () => f.get(writer)
  const paths = batch.files.map((p) => join(work, batch.folder, p))
  const issue = () => deliver(prepare())
  const invoke = (op: unknown) =>
    (get()!.execute as unknown as (v: unknown) => Promise<unknown>)(op)
  const inspect = (file_path: string) => invoke({ action: 'inspect', file_path })
  const create = (file_path: string, content: string) =>
    invoke({ action: 'create', file_path, content })
  return {
    ...f,
    writer,
    chief,
    store,
    key,
    batch,
    prepare,
    deliver,
    get,
    issue,
    paths,
    policy,
    record,
    work,
    inspect,
    create,
  }
}

test('new drafts use a matched dispatch and refresh the writer tool without a helper pair', async (t) => {
  const f = await enrolled(t)
  const before = draftTurnKey(f.home, f.writer)
  const text = f.prepare()
  assert.equal(f.get(), undefined)
  assert.deepEqual(await readdir(f.work), [])
  assert.equal(f.deliver(text), 6)
  assert.equal(f.deliver(text), 6)
  const issued = draftTurnKey(f.home, f.writer)
  assert.notEqual(issued, before)
  assert.ok(draftNote(f.home, f.chief)?.includes('draftBatch'))
  assert.ok(draftNote(f.home, f.writer)?.includes('local_create_approved_file'))
  const saved = f.get()!.execute as unknown as (v: unknown) => Promise<unknown>
  for (const p of f.paths) {
    assert.equal(((await f.inspect(p)) as { status: string }).status, 'authorized-new')
    assert.ok(!existsSync(p))
  }
  const data = ['# One\n', 'card', '\ufeffx,y\r\n', '{"x":1}', 'a: 1\n', sha('x') + '  body.md']
  for (const [i, p] of f.paths.entries()) {
    const b = data[i]!
    const result = (await f.create(p, b)) as { bytes: number; sha256: string }
    assert.equal(result.bytes, Buffer.byteLength(b))
    assert.equal(result.sha256, sha(b))
    assert.equal(await readFile(p, 'utf8'), b)
  }
  assert.equal(before, draftTurnKey(f.home, f.writer))
  assert.equal(f.get(), undefined)
  assert.throws(() => f.deliver(text))
  await assert.rejects(saved({ action: 'create', file_path: f.paths[0], content: 'oops' }))
  assert.equal(await readFile(f.paths[0]!, 'utf8'), '# One\n')
  assert.ok(!existsSync(join(f.work, f.batch.folder, '_build')))
  const next = { folder: 'abc-report-07-2026-12-31', files: ['articles/body.md', 'new-au-07.yaml'] }
  assert.equal(f.deliver(f.prepare(next)), 2)
  assert.notEqual(draftTurnKey(f.home, f.writer), issued)
  await assert.rejects(f.inspect(f.paths[0]!))
  const path = join(f.work, next.folder, next.files[0]!)
  await assert.rejects(saved({ action: 'inspect', file_path: path }))
  await f.create(path, 'next')
  assert.equal(await readFile(path, 'utf8'), 'next')
})

test('a Chief on Claude Code dispatches the same draft batch as one on Codex', async (t) => {
  const f = await enrolled(t)
  const claude = {
    ...f.chief,
    teammate: { ...f.chief.teammate, harness: 'claude_code' },
  } as ThreadSpec
  assert.ok(draftNote(f.home, claude)?.includes('draftBatch'))
  const dispatch = draftDispatch(f.home, claude)
  assert.ok(dispatch)
  const text = dispatch('worker', 'Write only the approved items.', f.batch)
  assert.equal(f.deliver(text), 6)
  assert.ok(f.get())
})

test('a normal message and a completed action grant nothing; only a named handoff is delivered', async (t) => {
  const f = await enrolled(t)
  let delivered = ''
  const call = async ({ operation }: Parameters<Parameters<typeof startedThreadTools>[0]>[0]) => {
    assert.equal(operation.name, 'message_thread')
    if (operation.name === 'message_thread') delivered = operation.text
    return { sent: true }
  }
  const tools = (enrolled: boolean) =>
    startedThreadTools(call, {
      playbook: false,
      top: false,
      draft: enrolled ? draftDispatch(f.home, f.chief) : undefined,
    })
  const send = (enabled: boolean, extra: object) =>
    (
      tools(enabled).message_thread!.execute as unknown as (
        v: unknown,
        j: unknown,
      ) => Promise<unknown>
    )({ threadId: 'worker', text: 'Approved assignment', ...extra }, { toolCallId: 'case' })
  await send(false, {})
  assert.equal(f.deliver(delivered), undefined)
  assert.equal(f.deliver('{"done":true}'), undefined)
  assert.throws(() => send(false, { draftBatch: f.batch }))
  assert.throws(() => send(true, { draftBatch: f.batch, threadId: 'sibling' }))
  await send(true, { draftBatch: f.batch })
  assert.ok(delivered.includes(f.batch.folder))
  assert.ok(!f.get())
  assert.throws(() => f.deliver(delivered.replace('items.csv', 'other.csv')))
  assert.throws(() => f.deliver(delivered + delivered))
  assert.ok(!f.get())
  assert.equal(f.deliver(delivered), 6)
  assert.ok(f.get())
})

test('the operator pins the first entire list, project, root, both roles, and original thread', async (t) => {
  const f = await enrolled(t)
  const text = f.prepare()
  for (const s of [
    f.writer,
    { ...f.chief, private: true },
    { ...f.chief, parent: { id: 'root' } },
    { ...f.chief, teammate: { ...f.chief.teammate, id: 'other' } },
    { ...f.chief, teammate: { ...f.chief.teammate, instructions: 'author' } },
    { ...f.chief, teammate: { ...f.chief.teammate, kind: 'teammate' } },
  ])
    assert.equal(draftDispatch(f.home, s as ThreadSpec), undefined)
  for (const s of [
    f.chief,
    { ...f.writer, sessionId: 'other' },
    { ...f.writer, side: {} },
    { ...f.writer, pass: {} },
    { ...f.writer, project: { id: 'unrelated' } },
    { ...f.writer, private: true },
    { ...f.writer, playbook: {} },
    { ...f.writer, tree: { level: 2, rootId: 'root' } },
    { ...f.writer, parent: { id: 'other' } },
    { ...f.writer, teammate: { ...f.writer.teammate, id: 'different' } },
    { ...f.writer, teammate: { ...f.writer.teammate, instructions: '[role:read-only]' } },
  ]) {
    assert.equal(receiveDraft(f.home, s as ThreadSpec, text), undefined)
  }
  assert.throws(() => f.prepare({ ...f.batch, files: f.batch.files.slice(1) }))
  assert.throws(() => f.prepare({ ...f.batch, folder: 'abc-report-05-2026-12-30' }))
  assert.throws(() => f.prepare({ ...f.batch, folder: 'other-report-07-2026-12-30' }))
  assert.throws(() => f.prepare({ ...f.batch, folder: 'abc-report-07-2026-02-30' }))
  assert.deepEqual(await readdir(f.work), [])
})

test('author batches bar traversal, reserved/config names, helpers, duplicates and bad formats', async (t) => {
  const f = await enrolled(t)
  const folder = 'abc-report-07-2026-12-31'
  for (const files of [
    [],
    ['a.md', 'A.MD'],
    ['Ab.md', 'ab.md'],
    ['../bad.md'],
    ['x/../../bad.md'],
    ['C:\\x.md'],
    ['E:/x.md'],
    ['CON.md'],
    ['setup.py'],
    ['x/config.md'],
    ['_build/key.json'],
    ['settings/fact.md'],
    ['a.md:alternate'],
    ['a/b/c/d.md'],
    ['x/manifest.sha256'],
    ['other-au-06.json'],
    ['none.json'],
    ['.hidden.md'],
    ['r.md\n'],
    Array.from({ length: 7 }, (_, i) => i + '.md'),
  ])
    assert.throws(() => f.prepare({ folder, files }))
  assert.deepEqual(await readdir(f.work), [])
})

test('v3 proof is retained and must be completely spent before another batch is issued', async (t) => {
  const f = await enrolled(t)
  const v3 = join(f.store, f.key + '.draft.json')
  const target = sha('old')
  const record = JSON.stringify({
    version: 3,
    binding: f.key,
    task: sha('task'),
    registration: f.record.registration,
    witness: sha('proof'),
    expires: Date.now() - 1,
    entries: [{ target, folder: sha('folder') }],
  })
  await writeFile(v3, record)
  const msg = f.prepare()
  assert.throws(() => f.deliver(msg))
  const receipt = v3 + '.' + target + '.used'
  await writeFile(receipt, target + '\n', { flag: 'wx' })
  assert.equal(f.deliver(msg), 6)
  assert.equal(await readFile(v3, 'utf8'), record)
  assert.equal(await readFile(receipt, 'utf8'), target + '\n')
  assert.throws(() => f.issue())
  assert.throws(() =>
    f.deliver(f.prepare({ folder: 'abc-report-07-2026-12-31', files: ['one.md'] })),
  )
  const p = f.paths[0]!
  const old = f.get()!.execute as unknown as (op: unknown) => Promise<unknown>
  await rename(receipt, receipt + '.retained')
  await assert.rejects(old({ action: 'inspect', file_path: p }))
  assert.ok(!existsSync(p))
})

test('an existing batch or changed workspace fails before authoring', async (t) => {
  const f = await enrolled(t)
  const msg = f.prepare()
  const dest = join(f.work, f.batch.folder)
  await mkdir(dest)
  assert.throws(() => f.deliver(msg))
  assert.deepEqual(await readdir(dest), [])
  await rename(f.work, f.work + '-saved')
  await mkdir(f.work)
  assert.throws(() => f.deliver(msg))
  assert.deepEqual(await readdir(f.work), [])
})

test('a moved intermediate, changed enrollment, or changed route stops the live tool', async (t) => {
  const f = await enrolled(t)
  f.issue()
  const cmd = f.get()!.execute as unknown as (v: unknown) => Promise<unknown>
  const path = f.paths[1]!
  const folder = dirname(path),
    middle = dirname(folder)
  await rename(middle, middle + '.original')
  await mkdir(middle)
  await rename(join(middle + '.original', 'facts'), folder)
  await assert.rejects(cmd({ action: 'inspect', file_path: path }))
  assert.ok(!existsSync(path))
  await rename(f.policy, f.policy + '.original')
  await assert.rejects(cmd({ action: 'inspect', file_path: f.paths[0] }))
  assert.ok(!f.get())
  await rename(f.policy + '.original', f.policy)
  await writeFile(f.catalog, (await readFile(f.catalog, 'utf8')).replaceAll('"test"', '"changed"'))
  await assert.rejects(cmd({ action: 'inspect', file_path: f.paths[0] }))
})

test('a damaged or expired delivery receipt cannot be used to issue a batch', async (t) => {
  const f = await enrolled(t)
  const msg = f.prepare()
  const name = (await readdir(f.store)).find((s) => s.endsWith('.offer.json'))!
  const path = join(f.store, name)
  const receipt = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...receipt, expires: Date.now() - 10 }))
  assert.throws(() => f.deliver(msg))
  await writeFile(path, JSON.stringify({ ...receipt, policy: sha('bad') }))
  assert.throws(() => f.deliver(msg))
  assert.deepEqual(await readdir(f.work), [])
})

test('only the assigned new files work and two requests cannot replace each other', async (t) => {
  const f = await enrolled(t)
  f.issue()
  const dest = join(f.work, f.batch.folder)
  for (const other of [
    join(dest, 'extra.md'),
    join(dest, 'AGENTS.md'),
    join(dest, '_build', 'seed.py'),
    join(f.work, 'other', 'items.csv'),
  ])
    await assert.rejects(f.create(other, 'x'))
  await writeFile(f.paths[1]!, 'original', { flag: 'wx' })
  await assert.rejects(f.create(f.paths[1]!, 'replacement'))
  assert.equal(await readFile(f.paths[1]!, 'utf8'), 'original')
  const p = f.paths[2]!
  const rows = await Promise.allSettled([f.create(p, 'one'), f.create(p, 'two')])
  assert.equal(rows.filter((v) => v.status === 'fulfilled').length, 1)
  assert.ok(['\ufeffone', '\ufefftwo'].includes(await readFile(p, 'utf8')))
  await assert.rejects(f.create(f.paths[3]!, 'not json'))
  assert.ok(!existsSync(f.paths[3]!))
})

test('review rule keeps the read-only workspace rules without web-verification limits', () => {
  assert.doesNotMatch(reviewRule, /document\.hasFocus|主 Edge 桥接|抢前台|全程失焦|前台窗口/)
  assert.match(reviewRule, /工程复验规则 1\.1/)
  assert.match(reviewRule, /不得写 E 盘/)
})
