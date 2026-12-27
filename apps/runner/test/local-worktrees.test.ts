import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ensureLocalWorktree,
  commitLocalWorktree,
  removeLocalWorktree,
  statusLocalWorktree,
  listOwnedLocalWorktrees,
  type LocalWorktreeContext,
} from '../src/local-worktrees.js'

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_ALLOW_PROTOCOL: '',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
const done = { finished: true, referenced: false }

async function fixture(t: TestContext): Promise<LocalWorktreeContext> {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'brigade-local-git-'))
  t.after(async () => {
    assert.equal(dirname(root), resolve(temp))
    await rm(root, { recursive: true })
  })
  const repo = join(root, 'project'),
    home = join(root, 'runner')
  await mkdir(home)
  await mkdir(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'core.autocrlf', 'false')
  git(repo, 'config', 'commit.gpgsign', 'false')
  git(repo, 'remote', 'add', 'origin', 'https://example.invalid/no-network.git')
  git(repo, 'config', 'user.name', 'Test Runner')
  git(repo, 'config', 'user.email', 'runner@example.invalid')
  await mkdir(join(repo, 'app'))
  await writeFile(join(repo, 'app', 'sample.txt'), 'published\n')
  await writeFile(join(repo, 'app', 'other.txt'), 'stable\n')
  await writeFile(join(repo, 'app', '.gitignore'), '*.cache\n')
  await writeFile(join(repo, 'outside.txt'), 'unchanged\n')
  await writeFile(join(repo, '\u4e2d\u6587.md'), 'included\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'start')
  return {
    home,
    rootTaskId: 'task-one',
    policy: { repo, baseBranch: 'main', paths: ['app', '\u4e2d\u6587.md'], allowCommit: true },
  }
}

test('one checkout per root and repo, sparse from first materialization; never reset changes', async (t) => {
  const ctx = await fixture(t)
  const [a, b] = await Promise.all([ensureLocalWorktree(ctx), ensureLocalWorktree(ctx)])
  assert.equal(a.path, b.path)
  assert.notEqual(a.reused, b.reused)
  assert.equal(git(a.path, 'sparse-checkout', 'list'), '/app\n/\u4e2d\u6587.md')
  await assert.rejects(access(join(a.path, 'outside.txt')), { code: 'ENOENT' })
  await access(join(a.path, '\u4e2d\u6587.md'))
  await writeFile(join(a.path, 'app', 'sample.txt'), 'draft')
  assert.deepEqual((await statusLocalWorktree(ctx)).changes, [' M app/sample.txt'])
  assert.equal((await ensureLocalWorktree(ctx)).reused, true)
  assert.equal(await readFile(join(a.path, 'app', 'sample.txt'), 'utf8'), 'draft')
  const c = await ensureLocalWorktree({ ...ctx, rootTaskId: 'task-two' })
  assert.notEqual(c.path, a.path)
  assert.equal(await readFile(join(c.path, 'app', 'sample.txt'), 'utf8'), 'published\n')
  await assert.rejects(
    ensureLocalWorktree({ ...ctx, policy: { ...ctx.policy, paths: ['outside.txt'] } }),
    /policy/,
  )
})

test('reopening a retired task uses its own branch without resetting it to newer main', async (t) => {
  const ctx = await fixture(t)
  const a = await ensureLocalWorktree(ctx)
  const { repo } = ctx.policy
  await removeLocalWorktree(ctx, done)
  assert.deepEqual(await listOwnedLocalWorktrees(ctx.home, ctx.rootTaskId), [])
  git(repo, 'commit', '--allow-empty', '-qm', 'new base')
  const base = git(repo, 'rev-parse', 'main')
  assert.notEqual(base, a.head)
  const [b, c] = await Promise.all([ensureLocalWorktree(ctx), ensureLocalWorktree(ctx)])
  assert.equal(b.path, a.path)
  assert.equal(c.path, b.path)
  assert.notEqual(b.reused, c.reused)
  assert.equal(b.branch, a.branch)
  assert.equal(c.head, a.head)
  assert.equal(git(repo, 'rev-parse', 'main'), base)
  assert.equal(await readFile(join(b.path, 'app', 'sample.txt'), 'utf8'), 'published\n')
  await assert.rejects(access(join(b.path, 'outside.txt')), { code: 'ENOENT' })
  await removeLocalWorktree(ctx, done)
  assert.equal(git(repo, 'rev-parse', a.branch), a.head)
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('worktree ').length, 2)
})

test('a retired checkout refuses a different scope or a moved branch, even if merged', async (t) => {
  const ctx = await fixture(t)
  const a = await ensureLocalWorktree(ctx)
  await removeLocalWorktree(ctx, done)
  await assert.rejects(
    ensureLocalWorktree({ ...ctx, policy: { ...ctx.policy, paths: ['outside.txt'] } }),
    /retired checkout/,
  )
  const { repo } = ctx.policy
  git(repo, 'commit', '--allow-empty', '-qm', 'later delivery')
  const base = git(repo, 'rev-parse', 'main')
  git(repo, 'update-ref', 'refs/heads/' + a.branch, base, a.head)
  await assert.rejects(ensureLocalWorktree(ctx), /retired checkout/)
  assert.equal(git(repo, 'rev-parse', a.branch), base)
  await assert.rejects(access(a.path), { code: 'ENOENT' })
  assert.deepEqual(await listOwnedLocalWorktrees(ctx.home, ctx.rootTaskId), [])
})

test('a same-named branch is not proof of a retired task checkout', async (t) => {
  const ctx = await fixture(t)
  const a = await ensureLocalWorktree(ctx)
  await removeLocalWorktree(ctx, done)
  const receipt = a.path + '.retired'
  assert.match(await readFile(receipt, 'utf8'), /^[a-f0-9]{64}\n$/)
  await writeFile(receipt, 'different\n')
  await assert.rejects(ensureLocalWorktree(ctx), /retired checkout/)
  await unlink(receipt)
  await assert.rejects(ensureLocalWorktree(ctx), /already exists|without a retirement record/)
  await assert.rejects(access(a.path), { code: 'ENOENT' })
  assert.equal(git(ctx.policy.repo, 'rev-parse', a.branch), a.head)
})

test('sparse policy rejects full, traversal, wildcard, alternate streams and redirection', async (t) => {
  const ctx = await fixture(t)
  for (const paths of [
    [],
    ['.'],
    ['..'],
    ['/'],
    [':!app'],
    ['app/*'],
    ['../app'],
    ['app\\..\\other'],
    ['app/.GIT'],
    ['app/file:stream'],
    ['app/'],
  ])
    await assert.rejects(
      ensureLocalWorktree({ ...ctx, policy: { ...ctx.policy, paths } }),
      /sparse/,
    )
  const alias = join(ctx.home, 'project-link')
  await symlink(ctx.policy.repo, alias, 'junction')
  await assert.rejects(
    ensureLocalWorktree({ ...ctx, policy: { ...ctx.policy, repo: alias } }),
    /unsafe/,
  )
  assert.equal(git(ctx.policy.repo, 'worktree', 'list', '--porcelain').split('worktree ').length, 2)
})

test('commits require policy and exact paths; unmerged branch and unrelated edits survive', async (t) => {
  const ctx = await fixture(t)
  const { path, branch, head } = await ensureLocalWorktree(ctx)
  const request = { paths: ['app/sample.txt'], message: 'fix sample' }
  await writeFile(join(path, 'app', 'sample.txt'), 'changed')
  await writeFile(join(path, 'app', 'other.txt'), 'keep')
  await assert.rejects(
    commitLocalWorktree({ ...ctx, policy: { ...ctx.policy, allowCommit: false } }, request),
    /not authorized/,
  )
  await assert.rejects(commitLocalWorktree(ctx, { ...request, paths: ['outside.txt'] }), /scope/)
  git(path, 'add', 'app/other.txt')
  await assert.rejects(commitLocalWorktree(ctx, request), /staged/)
  git(path, 'restore', '--staged', 'app/other.txt')
  const result = await commitLocalWorktree(ctx, request)
  assert.notEqual(result.head, head)
  assert.equal(git(path, 'diff', '--name-only', head, result.head), 'app/sample.txt')
  assert.equal(git(ctx.policy.repo, 'rev-parse', 'HEAD'), head)
  assert.equal(await readFile(join(path, 'app', 'other.txt'), 'utf8'), 'keep')
  await assert.rejects(removeLocalWorktree(ctx, done), /dirty/)
  git(path, 'restore', 'app/other.txt')
  await assert.rejects(removeLocalWorktree(ctx, done), /merge-base/)
  git(ctx.policy.repo, 'merge', '-q', '--ff-only', branch)
  assert.deepEqual(await removeLocalWorktree(ctx, done), { removed: true, branch })
  await assert.rejects(access(path), { code: 'ENOENT' })
  assert.equal(git(ctx.policy.repo, 'rev-parse', branch), result.head)
})

test('a private task, ignored or hidden edits, external refs and worktree locks prevent recycling', async (t) => {
  const ctx = await fixture(t)
  const { path } = await ensureLocalWorktree(ctx)
  await assert.rejects(removeLocalWorktree(ctx, { ...done, finished: false }), /unfinished/)
  await assert.rejects(removeLocalWorktree(ctx, { ...done, referenced: true }), /referenced/)
  git(ctx.policy.repo, 'worktree', 'lock', path)
  await assert.rejects(removeLocalWorktree(ctx, done), /locked/)
  git(ctx.policy.repo, 'worktree', 'unlock', path)
  const ignored = join(path, 'app', 'work.cache')
  await writeFile(ignored, 'belongs to user')
  await assert.rejects(removeLocalWorktree(ctx, done), /ignored|untracked/)
  await unlink(ignored)
  git(path, 'update-index', '--assume-unchanged', 'app/sample.txt')
  await assert.rejects(removeLocalWorktree(ctx, done), /index/)
  git(path, 'update-index', '--no-assume-unchanged', 'app/sample.txt')
  const admin = git(path, 'rev-parse', '--absolute-git-dir')
  const lock = join(admin, 'index.lock')
  await writeFile(lock, '')
  await assert.rejects(removeLocalWorktree(ctx, done), /locked/)
  await unlink(lock)
  git(path, 'update-ref', 'refs/worktree/keep', 'HEAD')
  await assert.rejects(removeLocalWorktree(ctx, done), /private refs/)
  await access(path)
})

test('refuse unregistered, redirected and hardlinked trees without modifying targets', async (t) => {
  const ctx = await fixture(t)
  const { path } = await ensureLocalWorktree(ctx)
  const file = join(path, 'app', 'sample.txt')
  const second = join(ctx.home, 'hold.txt')
  await link(file, second)
  await assert.rejects(removeLocalWorktree(ctx, done), /unsafe/)
  await assert.rejects(commitLocalWorktree(ctx, { paths: ['app'], message: 'fix' }), /unsafe/)
  await unlink(second)
  const junction = join(path, 'app', 'foreign')
  await symlink(ctx.policy.repo, junction, 'junction')
  await assert.rejects(
    commitLocalWorktree(ctx, { paths: ['app/foreign/outside.txt'], message: 'fix' }),
    /unsafe/,
  )
  await assert.rejects(removeLocalWorktree(ctx, done))
  await unlink(junction)
  await unlink(path + '.json')
  await assert.rejects(removeLocalWorktree(ctx, done), { code: 'ENOENT' })
  await assert.rejects(ensureLocalWorktree(ctx), /unregistered/)
  assert.equal(await readFile(file, 'utf8'), 'published\n')
})

test('selected symlinks rejected before worktree creation, even on hosts without symlink checkout', async (t) => {
  const ctx = await fixture(t)
  const repo = ctx.policy.repo
  const blob = git(repo, 'rev-parse', 'HEAD:outside.txt')
  git(repo, 'update-index', '--add', '--cacheinfo', '120000,' + blob + ',app/link')
  git(repo, 'commit', '-qm', 'test link')
  await assert.rejects(ensureLocalWorktree(ctx), /symlink/)
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('worktree ').length, 2)
})

test('active hooks and selected filters are refused, never executed or bypassed', async (t) => {
  const ctx = await fixture(t)
  const repo = ctx.policy.repo
  const hooks = join(repo, '.git', 'active-hooks')
  await mkdir(hooks)
  const hook = join(hooks, 'post-checkout')
  await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  git(repo, 'config', 'core.hooksPath', hooks)
  await assert.rejects(ensureLocalWorktree(ctx), /active Git hooks/)
  await unlink(hook)
  await writeFile(join(repo, '.gitattributes'), 'app/sample.txt filter=custom\n')
  git(repo, 'add', '.gitattributes')
  git(repo, 'commit', '-qm', 'attribute')
  await assert.rejects(ensureLocalWorktree(ctx), /external Git filter/)
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('worktree ').length, 2)
})

test('read-only listing is root-scoped, strips commit rights and rejects malformed records', async (t) => {
  const ctx = await fixture(t)
  const { home, rootTaskId } = ctx
  assert.deepEqual(await listOwnedLocalWorktrees(join(home, 'absent'), rootTaskId), [])
  assert.deepEqual(await listOwnedLocalWorktrees(home, rootTaskId), [])
  assert.deepEqual(await readdir(home), [])
  const a = await ensureLocalWorktree(ctx)
  await ensureLocalWorktree({ ...ctx, rootTaskId: 'different' })
  assert.equal((await readFile(a.path + '.json', 'utf8')).includes(rootTaskId), false)
  const found = await listOwnedLocalWorktrees(home, rootTaskId)
  assert.equal(found.length, 1)
  assert.equal(found[0]?.policy.allowCommit, false)
  assert.equal((await statusLocalWorktree(found[0]!)).path, a.path)
  assert.deepEqual(await listOwnedLocalWorktrees(home, 'another'), [])
  git(ctx.policy.repo, 'worktree', 'lock', a.path)
  await assert.rejects(listOwnedLocalWorktrees(home, rootTaskId), /locked/)
  git(ctx.policy.repo, 'worktree', 'unlock', a.path)
  await writeFile(a.path + '.json', '{')
  await assert.rejects(listOwnedLocalWorktrees(home, rootTaskId), SyntaxError)
})

test('internal retirement CLI checks current home, grant, ownership and state; leaves branch and unrelated worktrees', async (t) => {
  const ctx = await fixture(t)
  const { home, rootTaskId } = ctx
  const projectId = 'project-test'
  const request = { home, rootTaskId, projectId }
  const cli = fileURLToPath(new URL('../src/retire-local-worktrees.ts', import.meta.url))
  const call = (data = request) =>
    spawnSync(process.execPath, ['--import', 'tsx', cli], {
      input: JSON.stringify(data),
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, BRIGADE_HOME: home },
    })
  const refused = (stage: string, data = request) => {
    const result = call(data)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, stage + '\n')
  }
  const success = (n: number) => {
    const result = call()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, JSON.stringify({ removed: n }) + '\n')
  }
  success(0)
  const current = await ensureLocalWorktree(ctx)
  const unrelated = await ensureLocalWorktree({ ...ctx, rootTaskId: 'other' })
  const catalogFile = join(home, 'local-repositories.json')
  const record = {
    name: 'project',
    repo: ctx.policy.repo,
    baseBranch: 'main',
    project: createHash('sha256').update(projectId).digest('hex'),
    existingRoots: [] as string[],
    commitRoots: [],
  }
  const grant = (entry: typeof record) =>
    writeFile(catalogFile, JSON.stringify({ version: 1, repositories: [entry] }))
  refused('home_mismatch', { ...request, home: ctx.policy.repo })
  refused('invalid_catalog')
  await grant({ ...record, baseBranch: 'other' })
  refused('registration_denied')
  await grant({ ...record, existingRoots: [createHash('sha256').update(rootTaskId).digest('hex')] })
  refused('registration_denied')
  await grant(record)
  refused('registration_denied', { ...request, projectId: 'wrong' })
  const ignored = join(current.path, 'app', 'test.cache')
  await writeFile(ignored, 'keep')
  refused('removal_refused')
  assert.equal(await readFile(ignored, 'utf8'), 'keep')
  await unlink(ignored)
  success(1)
  await assert.rejects(access(current.path), { code: 'ENOENT' })
  await access(unrelated.path)
  assert.equal(git(ctx.policy.repo, 'rev-parse', current.branch), current.head)
  success(0)
})
