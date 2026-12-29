import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { beginLocalGovernance, rootRepositories } from '../src/harness/local-governance.js'
import { localEngineeringTools, runLocalGit } from '../src/harness/local-engineering.js'
import { claudeSettingsEnv } from '../src/harness/claude-settings.js'
import { checkWorktreeShell } from '../src/harness/write-hook.js'
import { localRepositoryCatalog } from '../src/local-worktrees.js'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const role = {
  teammate: { instructions: '[role:read-only]' },
  project: { id: 'p' },
  tree: { rootId: 'root' },
}
function sample(t: TestContext) {
  const parent = realpathSync(tmpdir())
  const box = mkdtempSync(join(parent, 'brigade-local-policy-'))
  const ino = lstatSync(box).ino
  t.after(() => {
    assert.equal(dirname(box), parent)
    assert.equal(realpathSync(box), box)
    assert.equal(lstatSync(box).ino, ino)
    rmSync(box, { recursive: true, force: true })
  })
  const repo = join(box, 'source repo')
  const home = join(box, 'state')
  mkdirSync(repo)
  mkdirSync(home)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=' + join(box, 'no-hooks'),
        ...args,
      ],
      { cwd: repo, stdio: 'pipe', windowsHide: true, encoding: 'utf8' },
    )
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'file.txt'), 'verified\n')
  git('add', '--', 'file.txt')
  git('commit', '-qm', 'fixture')
  const cfg = {
    version: 1,
    repositories: [
      {
        project: hash('p'),
        name: 'source',
        baseBranch: 'main',
        repo,
        existingRoots: [hash('root')],
        commitRoots: [],
        reuseOnly: true,
      },
    ],
    tasks: [
      { root: hash('root'), project: hash('p'), mode: 'reuse', names: ['source'] },
      { root: hash('docs'), project: null, mode: 'materials', names: [] },
    ],
  }
  const spec = () => beginLocalGovernance(home, role)
  const file = join(home, 'local-repositories.json')
  writeFileSync(file, JSON.stringify(cfg), { flag: 'wx' })
  return { git, home, repo, box, spec, cfg, file }
}

test('a pinned owner and its workers reuse the same checkout without a new grant', async (t) => {
  const { git, home, spec, box } = sample(t)
  git('worktree', 'add', '-q', '--detach', join(box, 'old copy'))
  const owner = spec()!
  const worker = beginLocalGovernance(home, { ...role, teammate: { instructions: '' } })!
  assert.ok(owner.note.includes('只读') && worker.note.includes('local_write_baseline'))
  assert.equal(worker.count, 1)
  assert.equal(worker.mode, 'reuse')
  assert.deepEqual(await runLocalGit(home, 'root', 'p', { action: 'list' }), [
    {
      name: 'source',
      base: 'main',
      existing: true,
      allowCommit: false,
      mode: 'external',
      scope: null,
    },
  ])
  const reuse = await runLocalGit(home, 'root', 'p', {
    action: 'prepare',
    name: 'source',
    scope: ['file.txt'],
  })
  assert.ok('next' in reuse && reuse.next === 'reuse_existing_checkout')
  assert.ok('prepared' in reuse && !reuse.prepared)
  await assert.rejects(
    runLocalGit(home, 'root', 'p', {
      action: 'checkpoint',
      name: 'source',
      files: ['file.txt'],
      message: 'test',
    }),
    /external working directory/,
  )
  assert.deepEqual(await runLocalGit(home, 'other', 'p', { action: 'list' }), [])
  await assert.rejects(
    runLocalGit(home, 'other', 'p', { action: 'prepare', name: 'source', scope: ['file.txt'] }),
    /registered repository/,
  )
  owner.verify()
  worker.verify()
})

test('unmanaged checkout created by another program prevents clean completion without deleting files', (t) => {
  const { box, git, spec } = sample(t)
  const guard = spec()!
  const p = join(box, 'new checkout')
  git('worktree', 'add', '-q', '--detach', p)
  assert.throws(() => guard.verify(), /registration changed/)
  assert.equal(readFileSync(join(p, 'file.txt'), 'utf8'), 'verified\n')
  assert.equal(git('branch', '--show-current').trim(), 'main')
})

test('an external checkout removed in a turn is detected', (t) => {
  const { box, git, spec } = sample(t)
  const p = join(box, 'old-checkout')
  git('worktree', 'add', '-q', '--detach', p)
  const before = spec()!
  git('worktree', 'remove', '--', p)
  assert.throws(() => before.verify(), /registration changed/)
})

test('an inconsistent backlink fails before work starts', (t) => {
  const { box, git, spec } = sample(t)
  const p = join(box, 'external')
  git('worktree', 'add', '-q', '--detach', p)
  renameSync(join(p, '.git'), join(p, 'retained-pointer'))
  assert.throws(spec, /cannot verify/)
})

test('a changed rule, shifted project or duplicate task cannot confer repo access', (t) => {
  const { spec, cfg, home } = sample(t)
  assert.throws(
    () => beginLocalGovernance(home, { ...role, project: { id: 'another' } }),
    /cannot verify/,
  )
  cfg.tasks.push(cfg.tasks[0]!)
  assert.throws(() => rootRepositories(localRepositoryCatalog.parse(cfg), 'root', 'p'), /ambiguous/)
  cfg.tasks.pop()
  cfg.repositories[0]!.existingRoots = []
  assert.throws(() => rootRepositories(localRepositoryCatalog.parse(cfg), 'root', 'p'), /bindings/)
  assert.ok(spec())
})

test('material-only and non-project tasks do not create checkouts or receive repo grants', (t) => {
  const { home } = sample(t)
  const context = beginLocalGovernance(home, { ...role, project: null, tree: { rootId: 'docs' } })!
  assert.equal(context.count, 0)
  assert.equal(context.mode, 'materials')
  assert.match(context.note, /不为资料新建/)
  context.verify()
  assert.equal(beginLocalGovernance(home, { ...role, side: {} }), undefined)
  assert.equal(beginLocalGovernance(home, { ...role, private: true }), undefined)
  assert.equal(beginLocalGovernance(home, { ...role, tree: { rootId: 'ordinary' } }), undefined)
  assert.deepEqual(
    localEngineeringTools(
      { ...role, sessionId: 'r', private: false } as Parameters<typeof localEngineeringTools>[0],
      home,
      home,
    ),
    {},
  )
})

test('native shell guard is additive for owners and workers and allows inspection', () => {
  const check = (command: string) =>
    checkWorktreeShell({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    })
  for (const c of [
    'git worktree list --porcelain',
    'git status',
    'echo git worktree add',
    'git branch --show-current',
  ])
    check(c)
  for (const c of [
    'git worktree add x',
    'git -C "D:/a b" worktree remove -- x',
    'cd repo && git worktree prune',
    'git.exe --no-optional-locks worktree lock checkout',
    'git worktree move a b',
    'git worktree repair',
  ])
    assert.throws(() => check(c), /managed project tool/)
  for (const readOnly of [true, false]) {
    const settings = JSON.parse(
      claudeSettingsEnv({ protectWrites: true, protectWorktrees: true, readOnly })
        .BRIGADE_CLAUDE_SETTINGS!,
    )
    const matches = (name: string) =>
      settings.hooks.PreToolUse.some((x: { matcher: string }) => new RegExp(x.matcher).test(name))
    assert.equal(matches('Bash'), true)
    assert.equal(matches('PowerShell'), true)
    assert.equal(matches('Write'), !readOnly)
  }
})

test('native hook rejects direct mutations before execution with no command text in error', (t) => {
  const { home } = sample(t)
  const path = fileURLToPath(new URL('../src/harness/write-hook.ts', import.meta.url))
  for (const [command, code] of [
    ['git worktree add no-new-dir', 2],
    ['git worktree list', 0],
  ] as const) {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path, '--brigade-guard-file', home], {
      windowsHide: true,
      encoding: 'utf8',
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command },
        hook_event_name: 'PreToolUse',
      }),
    })
    assert.equal(r.status, code)
    assert.ok(!r.stderr.includes('no-new-dir'))
  }
})
