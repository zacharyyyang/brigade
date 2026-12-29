import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  access,
  lstat,
  symlink,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  includeLocalWorktree,
  listOwnedLocalWorktrees,
  removeLocalWorktree,
  commitLocalWorktree,
  ensureLocalWorktree,
  prepareLocalWorktree,
  registeredLocalScope,
  statusLocalWorktree,
  type LocalWorktreeContext,
} from '../src/local-worktrees.js'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    windowsHide: true,
    cwd,
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()

const original = ['docs/old.md', 'site/post.txt', 'site/spec.txt']
const replacement = ['docs/new.md', 'docs/proof.md', 'site', 'docs/approval.md']
async function fixture(t: TestContext) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'brigade-refresh-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp)
    assert.match(basename(root), /^brigade-refresh-[a-zA-Z0-9]+$/)
    await rm(root, { recursive: true })
  })
  const repo = join(root, 'repo'),
    home = join(root, 'home')
  await mkdir(home)
  await mkdir(repo)
  git(repo, 'init', '-b', 'master', '--quiet')
  git(repo, 'config', 'core.autocrlf', 'false')
  git(repo, 'config', 'user.name', 'Testing')
  git(repo, 'config', 'user.email', 'testing@example.invalid')
  git(repo, 'config', 'commit.gpgsign', 'false')
  for (const dir of ['site', 'docs']) await mkdir(join(repo, dir))
  for (const f of [...original, 'docs/new.md', 'docs/proof.md', 'site/other.txt', 'other.txt'])
    await writeFile(join(repo, f), 'first\n')
  await writeFile(join(repo, 'site/.gitignore'), '*.tmp\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'first')
  const task = (paths: string[] = original): LocalWorktreeContext => ({
    home,
    rootTaskId: 'alpha',
    policy: { repo, paths, allowCommit: false, baseBranch: 'master' },
  })
  const read = () => registeredLocalScope(home, 'alpha', repo, 'master')
  const advance = async () => {
    await writeFile(join(repo, 'site/post.txt'), 'second\n')
    await writeFile(join(repo, 'docs/approval.md'), 'approved\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'second')
    git(repo, 'commit', '--allow-empty', '-qm', 'third')
    return git(repo, 'rev-parse', 'HEAD')
  }
  return { task, read, repo, advance, home }
}

test('changed assignment replaces the old three-path scope and fast-forwards the same managed checkout', async (t) => {
  const { task, repo, advance, read } = await fixture(t)
  assert.equal(await read(), null)
  const first = await prepareLocalWorktree(task())
  assert.deepEqual(await read(), original)
  const base = await advance()
  await assert.rejects(
    prepareLocalWorktree(task(replacement), () => false),
    /another active task/,
  )
  assert.equal(git(first.path, 'rev-parse', 'HEAD'), first.head)
  assert.deepEqual(await read(), original)
  const next = await prepareLocalWorktree(task(replacement), () => true)
  assert.equal(next.path, first.path)
  assert.equal(next.branch, first.branch)
  assert.equal(next.reused, true)
  assert.equal(next.head, base)
  assert.equal(git(repo, 'rev-parse', 'master'), base)
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('worktree ').length, 3)
  assert.deepEqual(await read(), [...replacement].sort())
  assert.deepEqual((await statusLocalWorktree(task(replacement))).changes, [])
  assert.equal(await readFile(join(first.path, 'site/post.txt'), 'utf8'), 'second\n')
  assert.equal(await readFile(join(first.path, 'docs/approval.md'), 'utf8'), 'approved\n')
  await assert.rejects(access(join(first.path, 'docs/old.md')), { code: 'ENOENT' })
  await assert.rejects(access(join(first.path, 'other.txt')), { code: 'ENOENT' })
  await assert.rejects(ensureLocalWorktree(task()), /policy/)
})

test('same-scope dirty, ignored and unmerged changes remain intact; rescoping refuses all three', async (t) => {
  const { task, read, advance } = await fixture(t)
  const first = await prepareLocalWorktree(task())
  const p = join(first.path, 'site/post.txt')
  await writeFile(p, 'draft\n')
  await advance()
  assert.equal((await prepareLocalWorktree(task())).head, first.head)
  await assert.rejects(prepareLocalWorktree(task(replacement)), /dirty/)
  assert.equal(await readFile(p, 'utf8'), 'draft\n')
  await writeFile(p, 'first\n')
  const ignored = join(first.path, 'site/still-here.tmp')
  await writeFile(ignored, 'keep\n')
  await assert.rejects(prepareLocalWorktree(task(replacement)), /ignored/)
  assert.equal(await readFile(ignored, 'utf8'), 'keep\n')
  await unlink(ignored)
  git(first.path, 'commit', '--allow-empty', '-qm', 'unique')
  const current = git(first.path, 'rev-parse', 'HEAD')
  await assert.rejects(prepareLocalWorktree(task(replacement)), /outside local base/)
  assert.equal((await prepareLocalWorktree(task())).head, current)
  assert.deepEqual(await read(), original)
})

test('clean checkout can change scope alone or fast-forward alone; a pending refresh is never silently repaired', async (t) => {
  const { task, read, advance } = await fixture(t)
  const first = await prepareLocalWorktree(task())
  assert.equal((await prepareLocalWorktree(task(replacement))).head, first.head)
  const base = await advance()
  assert.equal((await prepareLocalWorktree(task(replacement))).head, base)
  await writeFile(first.path + '.json.refresh', 'pending', { flag: 'wx' })
  await assert.rejects(read(), /incomplete/)
  await assert.rejects(prepareLocalWorktree(task()), /incomplete/)
  assert.equal(await readFile(first.path + '.json.refresh', 'utf8'), 'pending')
})

test('inspection and refresh reject scope drift, unknown directories, unsafe paths, mismatch and Git locks', async (t) => {
  const { task, read, repo, home } = await fixture(t)
  const first = await prepareLocalWorktree(task())
  await assert.rejects(registeredLocalScope(home, 'alpha', repo, 'other'), /changed base/)
  await assert.rejects(prepareLocalWorktree(task(['../x'])), /unsafe/)
  const lock = join(repo, '.git', 'worktrees', basename(first.path), 'index.lock')
  await writeFile(lock, 'lock', { flag: 'wx' })
  await assert.rejects(prepareLocalWorktree(task(replacement)), /in-progress/)
  assert.equal(await readFile(lock, 'utf8'), 'lock')
  await unlink(lock)
  git(first.path, 'sparse-checkout', 'set', '--no-cone', '--', '/site')
  await assert.rejects(read(), /sparse paths changed/)
  await assert.rejects(prepareLocalWorktree(task(replacement)), /sparse paths changed/)
  await unlink(first.path + '.json')
  await assert.rejects(read(), /unregistered/)
  await assert.rejects(prepareLocalWorktree(task()), /unregistered/)
})

test('role-based checkpoints accept only exact files, not directories or deleted subtrees', async (t) => {
  const { task, repo, read } = await fixture(t)
  const ctx = task(['site', 'docs'])
  const info = await prepareLocalWorktree(ctx)
  const root = info.path
  const path = join(root, 'site/post.txt')
  const checkpoint = (paths: string[]) =>
    commitLocalWorktree(
      { ...ctx, policy: { ...ctx.policy, allowCommit: true, filesOnly: true } },
      { paths, message: 'explicit files' },
    )
  await writeFile(path, 'change\n')
  await writeFile(join(root, 'site/other.txt'), 'not in request\n')
  await assert.rejects(checkpoint(['site']), /exact files/)
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '')
  for (const name of ['old.md', 'new.md', 'proof.md']) await unlink(join(root, 'docs', name))
  await rmdir(join(root, 'docs'))
  await assert.rejects(checkpoint(['docs']), /exact files/)
  await assert.rejects(
    checkpoint(['docs', 'docs/old.md', 'docs/new.md', 'docs/proof.md']),
    /exact files/,
  )
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '')
  const files = ['docs/old.md', 'site/post.txt']
  const committed = await checkpoint(files)
  assert.equal(git(root, 'rev-parse', 'HEAD'), committed.head)
  assert.deepEqual(git(root, 'diff', '--name-only', info.head, committed.head).split('\n'), files)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), info.head)
  assert.deepEqual(await read(), ['docs', 'site'])
  assert.match(git(root, 'status', '--porcelain'), /site\/other.txt/)
})

test('include preserves a private commit and the exact uncommitted test repair while adding only requested dependencies', async (t) => {
  const { task, read, repo, advance } = await fixture(t)
  const a = await prepareLocalWorktree(task(['site']))
  const path = a.path
  git(path, 'commit', '--allow-empty', '-qm', 'existing work')
  const head = git(path, 'rev-parse', 'HEAD')
  await advance()
  assert.notEqual(git(repo, 'rev-parse', 'HEAD'), head)
  const repair = Buffer.from('approved\r\n\u4fee\u590d\n')
  const file = join(path, 'site/spec.txt')
  await writeFile(file, repair)
  const status = git(path, 'status', '--porcelain')
  const before = git(path, 'ls-files', '--stage')
  const add = task(['docs/new.md'])
  await assert.rejects(
    includeLocalWorktree(add, () => false),
    /another active task/,
  )
  await assert.rejects(includeLocalWorktree(task(['docs/approval.md'])), /exact ordinary/)
  const result = await includeLocalWorktree(add, () => true)
  assert.deepEqual(result.included, ['docs/new.md'])
  assert.deepEqual(result.scope, ['docs/new.md', 'site'])
  assert.equal(result.path, path)
  assert.equal(result.head, head)
  assert.equal(git(path, 'rev-parse', 'HEAD'), head)
  assert.equal(git(path, 'ls-files', '--stage'), before)
  assert.equal(git(path, 'status', '--porcelain'), status)
  assert.equal(await readFile(join(path, 'docs/new.md'), 'utf8'), 'first\n')
  await assert.rejects(access(join(path, 'docs/proof.md')), { code: 'ENOENT' })
  assert.deepEqual(await readFile(file), repair)
  assert.deepEqual(await read(), result.scope)
  assert.deepEqual((await statusLocalWorktree(task(result.scope))).changes, [' M site/spec.txt'])
  assert.equal((await prepareLocalWorktree(task(result.scope))).head, head)
  const c = task(result.scope)
  await assert.rejects(
    commitLocalWorktree(
      { ...c, policy: { ...c.policy, allowCommit: true } },
      { paths: ['docs/new.md'], message: 'forbidden' },
    ),
    /read-only dependencies/,
  )
  assert.equal(git(path, 'rev-parse', 'HEAD'), head)
  assert.deepEqual(await readFile(file), repair)
})

test('include rejects directories, overlapping scope, staged files, locks, ignored or untracked files and pre-existing targets', async (t) => {
  const { task, read, repo } = await fixture(t)
  const a = await prepareLocalWorktree(task(['site']))
  const add = (paths = ['docs/new.md']) => includeLocalWorktree(task(paths))
  for (const paths of [
    ['docs'],
    ['site/spec.txt'],
    ['docs/new.md', 'docs/new.md'],
    ['docs/unknown'],
    ['docs', 'docs/new.md'],
  ])
    await assert.rejects(add(paths), /exact ordinary|overlap|duplicate/)
  const lock = join(repo, '.git', 'worktrees', basename(a.path), 'index.lock')
  await writeFile(lock, 'locked', { flag: 'wx' })
  await assert.rejects(add(), /in-progress/)
  await unlink(lock)
  for (const rel of ['site/a.tmp', 'site/a.txt']) {
    const dirty = join(a.path, rel)
    await writeFile(dirty, 'keep')
    await assert.rejects(add(), /untracked|ignored|unstaged/)
    assert.equal(await readFile(dirty, 'utf8'), 'keep')
    await unlink(dirty)
  }
  await writeFile(join(a.path, 'site/spec.txt'), 'staged')
  git(a.path, 'add', 'site/spec.txt')
  await assert.rejects(add(), /unstaged/)
  git(a.path, 'restore', '--staged', 'site/spec.txt')
  await mkdir(join(a.path, 'docs'))
  const existing = join(a.path, 'docs/new.md')
  await writeFile(existing, 'manual')
  await assert.rejects(add(), /unexpected index|present|untracked|ignored|unstaged|already exists/)
  assert.equal(await readFile(existing, 'utf8'), 'manual')
  assert.deepEqual(await read(), ['site'])
})

test('read-only dependencies survive an additional include, retirement and reopening, and an explicit clean prepare can drop them', async (t) => {
  const { task, read, home } = await fixture(t)
  await prepareLocalWorktree(task(['site']))
  await includeLocalWorktree(task(['docs/proof.md']))
  const result = await includeLocalWorktree(task(['docs/new.md']))
  assert.deepEqual(await read(), ['docs/new.md', 'docs/proof.md', 'site'])
  const c = task(result.scope)
  assert.equal((await listOwnedLocalWorktrees(home, c.rootTaskId)).length, 1)
  await removeLocalWorktree(c, { finished: true, referenced: false })
  await prepareLocalWorktree(c)
  await assert.rejects(
    commitLocalWorktree(
      { ...c, policy: { ...c.policy, allowCommit: true } },
      { paths: ['docs/proof.md'], message: 'forbidden' },
    ),
    /read-only dependencies/,
  )
  await prepareLocalWorktree(task(['site']))
  assert.deepEqual(await read(), ['site'])
})

test('explicit output preservation restores only ignored directories in prepare and include', async (t) => {
  const { task, repo } = await fixture(t)
  await writeFile(join(repo, 'site/.gitignore'), '*.tmp\ncache/\n')
  git(repo, 'add', 'site/.gitignore')
  git(repo, 'commit', '-qm', 'ignore')
  const first = await prepareLocalWorktree(task(['site']))
  const folder = join(first.path, 'site/cache/nested')
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'output.json')
  await writeFile(file, 'artifact')
  const scope = ['site', 'docs/proof.md']
  const ctx = (paths: string[]) => ({
    ...task(paths),
    policy: { ...task(paths).policy, preserveIgnored: true },
  })
  await assert.rejects(prepareLocalWorktree(task(scope)), /ignored/)
  await prepareLocalWorktree(ctx(scope))
  assert.equal(await readFile(file, 'utf8'), 'artifact')
  await writeFile(join(first.path, 'site/spec.txt'), 'my test')
  await includeLocalWorktree(ctx(['docs/new.md']))
  assert.equal(await readFile(file, 'utf8'), 'artifact')
  assert.equal(await readFile(join(first.path, 'site/spec.txt'), 'utf8'), 'my test')
  const tmp = join(first.path, 'site/test.tmp')
  await writeFile(tmp, 'untouched')
  await assert.rejects(includeLocalWorktree(ctx(['docs/old.md'])), /unsafe ignored/)
  assert.equal(await readFile(tmp, 'utf8'), 'untouched')
  assert.equal(await readFile(file, 'utf8'), 'artifact')
})

test('ignored-only sparse parent chains survive include and materialize tracked siblings on scope growth', async (t) => {
  const { task, repo } = await fixture(t)
  await writeFile(join(repo, 'site/.gitignore'), 'cache/\n')
  await mkdir(join(repo, 'site/tools'))
  for (const name of ['code', 'spec', 'build'])
    await writeFile(join(repo, 'site/tools', name), name)
  git(repo, 'add', 'site')
  git(repo, 'commit', '-qm', 'hidden tracked siblings')
  const initial = await prepareLocalWorktree(task(['site/.gitignore', 'site/spec.txt']))
  const parent = join(initial.path, 'site/tools')
  const dir = join(parent, 'nested', 'cache')
  await mkdir(dir, { recursive: true })
  const output = join(dir, 'checker.json')
  const bytes = Buffer.from([0, 32, 255, 90, 23, 10])
  await writeFile(output, bytes)
  const protectedTask = (paths: string[]) => ({
    ...task(paths),
    policy: { ...task(paths).policy, preserveIgnored: true },
  })
  assert.equal(
    git(initial.path, 'ls-files', '-v')
      .split('\n')
      .filter((x) => x.startsWith('S site/tools/')).length,
    3,
  )
  const before = await lstat(parent)
  const extra = join(parent, 'unrelated')
  await mkdir(extra)
  const dep = protectedTask(['docs/new.md'])
  await assert.rejects(includeLocalWorktree(dep), /unsafe ignored/)
  await assert.rejects(access(initial.path + '.json.hold'), { code: 'ENOENT' })
  assert.deepEqual(await readFile(output), bytes)
  await rmdir(extra)
  await symlink(join(repo, 'docs'), extra, 'junction')
  await assert.rejects(includeLocalWorktree(dep), /unsafe ignored|link|unstaged|untracked/)
  await assert.rejects(access(initial.path + '.json.hold'), { code: 'ENOENT' })
  assert.deepEqual(await readFile(output), bytes)
  await unlink(extra)
  const kept = await includeLocalWorktree(dep)
  assert.deepEqual(await readFile(output), bytes)
  await assert.rejects(access(join(parent, 'code')), { code: 'ENOENT' })
  const candidate = await prepareLocalWorktree(protectedTask(['site']))
  assert.equal(candidate.path, initial.path)
  assert.equal((await lstat(parent)).ino, before.ino)
  assert.deepEqual(await readFile(output), bytes)
  for (const name of ['code', 'spec', 'build'])
    assert.equal(await readFile(join(parent, name), 'utf8'), name)
  assert.ok(kept.scope.includes('docs/new.md'))
  await assert.rejects(
    removeLocalWorktree(protectedTask(['site']), { finished: true, referenced: false }),
    /ignored|untracked/,
  )
})

test('an unmaterialized root .gitignore protects outputs during include and fast-forward', async (t) => {
  const { repo, task } = await fixture(t)
  await writeFile(join(repo, '.gitignore'), 'cache/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-qm', 'sparse ignore rules')
  const initial = await prepareLocalWorktree(task(original))
  await assert.rejects(access(join(initial.path, '.gitignore')), { code: 'ENOENT' })
  const dir = join(initial.path, 'site/tools/cache')
  await mkdir(dir, { recursive: true })
  const artifact = join(dir, 'sample.json')
  await writeFile(artifact, 'preserved')
  const ctx = (paths: string[]) => ({
    ...task(paths),
    policy: { ...task(paths).policy, preserveIgnored: true },
  })
  await includeLocalWorktree(ctx(['docs/new.md']))
  assert.equal(await readFile(artifact, 'utf8'), 'preserved')
  await writeFile(join(repo, 'site/post.txt'), 'next')
  git(repo, 'commit', '-qam', 'next version')
  const next = await prepareLocalWorktree(ctx(replacement))
  assert.equal(next.head, git(repo, 'rev-parse', 'HEAD'))
  assert.equal(await readFile(join(next.path, 'site/post.txt'), 'utf8'), 'next')
  assert.equal(await readFile(artifact, 'utf8'), 'preserved')
  await assert.rejects(access(join(next.path, '.gitignore')), { code: 'ENOENT' })
})
