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
