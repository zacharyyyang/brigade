import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import {
  enterLocalWritingTurn,
  localEngineeringTools,
  runLocalGit,
} from '../src/harness/local-engineering.js'
import type { ThreadSpec } from '@brigade/contracts'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
test('project binding on the installed tool surface: read status, reuse the same branch, checkpoint only the verified Builder files', async (t) => {
  const tmp = await realpath(tmpdir())
  const home = await mkdtemp(join(tmp, 'brigade-role-test-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(home)), tmp)
    assert.match(basename(home), /^brigade-role-test-[a-zA-Z0-9]+$/)
    await rm(home, { recursive: true })
  })
  const repo = join(home, 'product')
  await mkdir(repo)
  const git = (p: string, ...a: string[]) =>
    execFileSync('git', ['--no-optional-locks', '--no-lazy-fetch', '-C', p, ...a], {
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
    }).trim()
  git(repo, 'init', '-qb', 'main')
  git(repo, 'config', 'user.name', 'Local tests')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'commit.gpgsign', 'false')
  git(repo, 'config', 'core.autocrlf', 'false')
  for (const k of ['site', 'docs']) await mkdir(join(repo, k))
  for (const k of ['site/a', 'site/b', 'docs/old', 'docs/new'])
    await writeFile(join(repo, k), 'original\n')
  git(repo, 'add', 'site', 'docs')
  git(repo, 'commit', '-qm', 'original')
  const base = git(repo, 'rev-parse', 'HEAD')
  const entry = {
    repo,
    project: hash('proj'),
    baseBranch: 'main',
    name: 'product',
    existingRoots: [hash('legacy')],
    commitRoots: [],
  }
  await writeFile(
    join(home, 'local-repositories.json'),
    JSON.stringify({ version: 1, repositories: [entry] }),
  )
  const policy = join(home, 'local-checkpoint-roles.json')
  const given = { version: 1, managedCheckpointActors: [hash('assigned')] }
  await writeFile(policy, JSON.stringify(given))
  const spec = {
    sessionId: 'session',
    teammate: { id: 'assigned', name: 'Builder' },
    tree: { rootId: 'root' },
    project: { id: 'proj' },
  } as unknown as ThreadSpec
  const tool = localEngineeringTools(spec, home, home).local_git_workspace!
  const use = tool.execute! as unknown as (op: Record<string, unknown>) => Promise<any>
  const role = (task: string, user: string) =>
    runLocalGit(home, task, 'proj', { action: 'list' }, user)
  assert.deepEqual(await runLocalGit(home, 'root', 'different', { action: 'list' }, 'assigned'), [])
  assert.equal(((await role('future', 'assigned')) as any)[0].allowCommit, true)
  assert.equal(((await role('legacy', 'assigned')) as any)[0].allowCommit, false)
  assert.equal(((await role('root', 'Builder')) as any)[0].allowCommit, false)
  assert.equal((await use({ action: 'status', name: 'product' })).mode, 'available')
  await assert.rejects(use({ action: 'prepare', name: 'product' }), /exact scope/)
  const open = { action: 'prepare', name: 'product', scope: ['site/a', 'site/b', 'docs/old'] }
  const change = { ...open, scope: ['site', 'docs/new'] }
  const first = await use(open)
  const leave = enterLocalWritingTurn(spec)!
  const leaveSibling = enterLocalWritingTurn({ ...spec, sessionId: 'sibling' })!
  try {
    await assert.rejects(use(change), /another active task/)
  } finally {
    leaveSibling()
    leave()
  }
  const next = await use(change)
  assert.equal(first.path, next.path)
  const status = await use({ action: 'status', name: 'product' })
  assert.deepEqual(status.scope, ['docs/new', 'site'])
  assert.equal(status.allowCommit, true)
  assert.equal((await use({ action: 'list' }))[0].mode, 'managed')
  assert.equal((await use({ action: 'list' }))[0].existing, true)
  await writeFile(join(next.path, 'site/a'), 'changed\n')
  await writeFile(join(next.path, 'site/b'), 'keep this edit\n')
  const request = {
    action: 'checkpoint',
    name: 'product',
    files: ['site/a'],
    message: 'verified one file',
  }
  await assert.rejects(use(request), /verification summary/)
  const good = { ...request, verification: 'checked the two-site fixture' }
  await assert.rejects(use({ ...good, files: ['site'] }), /file|directory/)
  await assert.rejects(use({ ...good, files: ['docs/old'] }), /outside authorized scope/)
  await writeFile(policy, JSON.stringify({ ...given, managedCheckpointActors: [hash('other')] }))
  await assert.rejects(use(good), /grant/)
  await writeFile(policy, JSON.stringify(given))
  const result = await use(good)
  assert.equal(result.head, git(next.path, 'rev-parse', 'HEAD'))
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base)
  assert.equal(git(next.path, 'show', 'HEAD:site/a'), 'changed')
  assert.equal(git(next.path, 'show', 'HEAD:site/b'), 'original')
  assert.equal(await readFile(join(next.path, 'site/b'), 'utf8'), 'keep this edit\n')
  assert.equal(git(next.path, 'remote'), '')
  await writeFile(policy, '{}')
  await assert.rejects(use({ action: 'list' }), /managedCheckpointActors|version/)
})
