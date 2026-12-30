// Local projects are opt-in. The caller supplies the trusted project policy and
// the root task identity, never a model-provided checkout or cleanup target.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { preserveOutputs } from './local-ignored.js'

export type LocalWorktreePolicy = {
  repo: string
  baseBranch: string
  paths: readonly string[]
  allowCommit: boolean
  /** A role grant may checkpoint only the individual tested files. */
  filesOnly?: boolean
  preserveIgnored?: boolean
}
export type LocalWorktreeContext = { home: string; rootTaskId: string; policy: LocalWorktreePolicy }

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const repository = z
  .object({
    name: z.string().min(1),
    repo: z.string().refine((p) => isAbsolute(p)),
    baseBranch: z.string().min(1),
    project: digest,
    existingRoots: z.array(digest),
    commitRoots: z.array(digest),
    reuseOnly: z.literal(true).optional(),
  })
  .strict()
export const localRepositoryCatalog = z
  .object({
    version: z.literal(1),
    repositories: z.array(repository),
    tasks: z
      .array(
        z
          .object({
            root: digest,
            project: digest.nullable(),
            mode: z.enum(['reuse', 'materials']),
            names: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/)),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()

const exec = promisify(execFile)
const canonical = (p: string) =>
  process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p)
const same = (a: string, b: string) => canonical(a) === canonical(b)
const within = (path: string, roots: readonly string[]) =>
  roots.some((r) => path === r || path.startsWith(r + '/'))
const fields = (s: string) => s.split('\0').filter(Boolean)

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('Local worktree: ' + message)
}

function scope(paths: readonly string[]) {
  check(Array.isArray(paths) && paths.length > 0, 'an explicit sparse path list is required')
  for (const p of paths) {
    check(
      typeof p === 'string' &&
        !/[\\:*?"<>|!#\[\]\x00-\x1f]/.test(p) &&
        p
          .split('/')
          .every(
            (s) =>
              s &&
              s.trim() === s &&
              !s.endsWith('.') &&
              !/^(?:\.git|git~1|(?:aux|prn|con|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(s),
          ),
      'unsafe relative path or sparse pattern',
    )
  }
  return [...new Set(paths)].sort()
}

// Do not inherit a calling shell's GIT_DIR, index, replacement refs or transport
// configuration. Keep the user's local Git identity and normal commit hooks.
const git = (cwd: string, ...args: string[]) => runGit(cwd, args)
async function runGit(cwd: string, args: string[], input?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const job = exec(
    'git',
    [
      '--no-optional-locks',
      // check-ignore --stdin consumes file names directly and rejects pathspec magic.
      ...(args[0] === 'check-ignore' ? [] : ['--literal-pathspecs']),
      '-c',
      'core.fsmonitor=false',
      '-c',
      'submodule.recurse=false',
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      ...args,
    ],
    {
      cwd,
      windowsHide: true,
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120000,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    },
  )
  const [{ stdout }] = await Promise.all([
    job,
    input === undefined ? undefined : pipeline([input], job.child.stdin!),
  ])
  return new TextDecoder('utf-8', { fatal: true }).decode(stdout)
}

async function plain(p: string, kind: 'directory' | 'file') {
  const s = await lstat(p)
  check(
    !s.isSymbolicLink() && (kind === 'directory' ? s.isDirectory() : s.isFile() && s.nlink === 1),
    'unsafe link or unexpected file type',
  )
  return s
}

function localPath(p: string) {
  check(
    isAbsolute(p) && !/^(?:\\\\|\/\/)/.test(p) && !p.split(/[\\/]/).includes('..'),
    'expected an absolute local directory',
  )
}
async function trustedRoot(p: string) {
  localPath(p)
  await plain(p, 'directory')
  const actual = await realpath(p)
  check(same(p, actual), 'redirected directory')
  return actual
}

async function exists(p: string) {
  try {
    await lstat(p)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Do not execute hooks or skip mandatory checks. Repositories with active
// hooks, signed commits or applicable external filters need a separate workflow.
async function checkHooks(cwd: string) {
  const hooks = (
    await git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks')
  ).trimEnd()
  if (await exists(hooks)) {
    await plain(hooks, 'directory')
    check(
      (await readdir(hooks)).every((name) => name.endsWith('.sample')),
      'active Git hooks',
    )
  }
}

async function checkFilters(cwd: string, names: string[], ...options: string[]) {
  if (!names.length) return
  const attrs = fields(
    await runGit(
      cwd,
      ['check-attr', ...options, '--stdin', '-z', 'filter'],
      names.join('\0') + '\0',
    ),
  )
  check(
    attrs.length === 3 * names.length &&
      attrs.every((x, i) => i % 3 !== 2 || x === 'unspecified' || x === 'unset'),
    'external Git filter',
  )
}

function registrationKey(repo: string, rootTaskId: string) {
  return createHash('sha256')
    .update(canonical(repo) + '\0' + rootTaskId)
    .digest('hex')
    .slice(0, 24)
}
function registrationRecord(
  repo: string,
  id: string,
  base: string,
  paths: readonly string[],
  readOnly?: readonly string[],
) {
  return JSON.stringify({
    v: 1,
    repo: canonical(repo),
    id,
    branch: 'brigade/local-' + id,
    base,
    paths,
    ...(readOnly?.length ? { readOnly } : {}),
  })
}

async function identify({ home, rootTaskId, policy }: LocalWorktreeContext) {
  check(
    rootTaskId?.trim() && typeof policy?.allowCommit === 'boolean',
    'missing root task or project policy',
  )
  const paths = scope(policy.paths)
  const repo = await trustedRoot(policy.repo)
  const root = join(await trustedRoot(home), 'local-worktrees')
  const base = policy.baseBranch
  check(base?.trim() && !base.startsWith('-') && !base.includes('@{'), 'invalid base branch')
  await plain(join(repo, '.git'), 'directory')
  for (const rel of [relative(repo, root), relative(root, repo)])
    check(
      isAbsolute(rel) || rel.startsWith('..' + sep),
      'managed directory overlaps source repository',
    )
  await checkHooks(repo)
  const baseRef = 'refs/heads/' + base
  await git(repo, 'check-ref-format', baseRef)
  const top = await git(
    repo,
    'rev-parse',
    '--show-toplevel',
    '--path-format=absolute',
    '--git-common-dir',
  )
  const [tree, common] = top.trimEnd().split(/\r?\n/)
  check(
    tree && common && same(tree, repo) && same(common, join(repo, '.git')),
    'not a primary local repository',
  )
  const id = registrationKey(repo, rootTaskId)
  const path = join(root, id)
  const branch = 'brigade/local-' + id
  const registry = join(root, id + '.json')
  const admin = join(repo, '.git', 'worktrees', id)
  const record = registrationRecord(repo, id, base, paths)
  const retired = path + '.retired'
  return {
    repo,
    root,
    path,
    branch,
    registry,
    retired,
    admin,
    baseRef,
    paths,
    record,
    base,
    id,
    readOnly: [] as string[],
  }
}
type Entry = Awaited<ReturnType<typeof identify>>

// Serialize concurrent siblings in this runner. The exclusive on-disk lock also
// fences other processes. A stale lock is evidence, never automatically broken.
const active = new Map<string, Promise<void>>()
async function locked<T>(ctx: LocalWorktreeContext, create: boolean, fn: (e: Entry) => Promise<T>) {
  const e = await identify(ctx)
  if (create) await mkdir(e.root, { recursive: true, mode: 0o700 })
  await plain(e.root, 'directory')
  const lock = e.registry + '.lock'
  const prior = active.get(lock)
  const pending = Promise.withResolvers<void>()
  active.set(lock, pending.promise)
  try {
    await prior
    const file = await open(lock, 'wx', 0o600)
    try {
      check(!(await exists(e.registry + '.refresh')), 'incomplete worktree refresh')
      await noHold(e.registry)
      return await fn(e)
    } finally {
      await file.close()
      await unlink(lock)
    }
  } finally {
    pending.resolve()
    if (active.get(lock) === pending.promise) active.delete(lock)
  }
}

async function verifyAdmin(e: Entry) {
  const { repo, admin, path, branch } = e
  await plain(path, 'directory')
  await plain(join(repo, '.git', 'worktrees'), 'directory')
  await plain(admin, 'directory')
  for (const file of [
    join(path, '.git'),
    join(admin, 'gitdir'),
    join(admin, 'commondir'),
    join(admin, 'HEAD'),
  ])
    await plain(file, 'file')
  const pointer = (await readFile(join(path, '.git'), 'utf8')).trimEnd()
  check(
    pointer.startsWith('gitdir: ') &&
      same(resolve(path, pointer.slice(8)), admin) &&
      same(
        resolve(admin, (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd()),
        join(path, '.git'),
      ) &&
      same(
        resolve(admin, (await readFile(join(admin, 'commondir'), 'utf8')).trimEnd()),
        join(repo, '.git'),
      ),
    'Git registration mismatch',
  )
  const rows = (await git(repo, 'worktree', 'list', '--porcelain', '-z'))
    .split('\0\0')
    .filter(Boolean)
  let head: string | undefined
  for (const row of rows) {
    const [first, ...data] = fields(row)
    check(first && first.startsWith('worktree '), 'invalid worktree registry')
    const candidate = first.slice(9)
    const ownsBranch = data.includes('branch refs/heads/' + branch)
    if (!same(candidate, path)) {
      check(
        !ownsBranch && !canonical(candidate).startsWith(canonical(path) + sep),
        'conflicting worktree reference',
      )
      continue
    }
    check(
      !head && ownsBranch && !data.some((x) => /^(locked|prunable)\b/.test(x)),
      'unexpected, locked or stale worktree',
    )
    head = data.find((x) => x.startsWith('HEAD '))?.slice(5)
  }
  check(head && /^[a-f0-9]{40,64}$/.test(head), 'missing Git registration')
  return head
}

async function noHold(registry: string) {
  check(
    !(await exists(registry + '.hold')),
    'unfinished output preservation: ' + registry + '.hold',
  )
}

async function verified(e: Entry) {
  check(!(await exists(e.registry + '.refresh')), 'incomplete worktree refresh')
  const live = await readRegisteredPaths(e.repo, e.id, e.base, e.registry)
  if (!e.readOnly.length && live.readOnly.length) bindDependencies(e, live.readOnly)
  check(live.record === e.record, 'policy or ownership changed')
  const head = await verifyAdmin(e)
  await plain(join(e.admin, 'index'), 'file')
  await plain(join(e.admin, 'config.worktree'), 'file')
  await plain(join(e.admin, 'info'), 'directory')
  await plain(join(e.admin, 'info', 'sparse-checkout'), 'file')
  await checkHooks(e.path)
  const patterns = (await git(e.path, 'sparse-checkout', 'list')).replaceAll('\r\n', '\n')
  check(patterns === e.paths.map((p) => '/' + p + '\n').join(''), 'sparse paths changed')
  for (const p of e.paths) await checkCommitPath(e, p, false)
  const names = fields(
    await git(
      e.path,
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ...e.paths,
    ),
  )
  await checkFilters(e.path, names)
  await checkFilters(e.path, names, '--cached')
  return { path: e.path, branch: e.branch, head }
}

// Read all registration headers, but touch only repositories belonging to this
// root task. The root ID and authority to commit are never stored on disk.
export async function listOwnedLocalWorktrees(
  home: string,
  rootTaskId: string,
): Promise<LocalWorktreeContext[]> {
  check(rootTaskId?.trim(), 'missing root task')
  localPath(home)
  if (!(await exists(home))) return []
  const root = join(await trustedRoot(home), 'local-worktrees')
  if (!(await exists(root))) return []
  await plain(root, 'directory')
  const found: LocalWorktreeContext[] = []
  for (const name of (await readdir(root)).sort()) {
    if (!/\.json$/i.test(name)) continue
    check(/^[a-f0-9]{24}\.json$/.test(name), 'invalid registration filename')
    const file = join(root, name)
    await plain(file, 'file')
    const body = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))
    const { repo, base, paths, readOnly } = z
      .object({
        repo: z.string(),
        base: z.string().min(1),
        paths: z.array(z.string()),
        readOnly: z.array(z.string()).optional(),
      })
      .parse(JSON.parse(body))
    localPath(repo)
    const id = name.slice(0, 24)
    check(
      body === registrationRecord(repo, id, base, scope(paths), readOnly && scope(readOnly)) &&
        (!readOnly || readOnly.every((p) => within(p, paths))),
      'invalid worktree registration',
    )
    if (registrationKey(repo, rootTaskId) !== id) continue
    const policy = { repo, baseBranch: base, paths, allowCommit: false }
    const e = await identify({ home, rootTaskId, policy })
    await verified(e)
    found.push({ home, rootTaskId, policy: { ...policy, repo: e.repo } })
  }
  return found
}

async function checkTree(e: Entry, rev: string) {
  const entries = fields(await git(e.repo, 'ls-tree', '-rz', '--full-tree', rev))
  const names: string[] = []
  const folded = e.paths.map((p) => p.toLowerCase())
  for (const item of entries) {
    const name = item.slice(item.indexOf('\t') + 1)
    if (!within(name, e.paths) && !e.paths.some((p) => p.startsWith(name + '/'))) {
      check(
        !within(name.toLowerCase(), folded) &&
          !folded.some((p) => p.startsWith(name.toLowerCase() + '/')),
        'ambiguous path case',
      )
      continue
    }
    check(/^100(?:644|755) /.test(item), 'symlink or submodule in requested checkout')
    scope([name])
    names.push(name)
  }
  await checkFilters(e.repo, names, '--source=' + rev)
}

// Retirement preserves the branch. Only the same task, repository, scope, base
// and exact branch tip may use that branch again. A name alone is insufficient.
function retirementRecord(e: Entry, head: string) {
  const checksum =
    createHash('sha256')
      .update(e.record + '\0' + head)
      .digest('hex') + '\n'
  return e.readOnly.length ? JSON.stringify({ readOnly: e.readOnly, checksum }) : checksum
}

async function retiredHead(e: Entry) {
  await plain(e.retired, 'file')
  const ref = 'refs/heads/' + e.branch
  const row = (
    await git(e.repo, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ref)
  )
    .trimEnd()
    .split('\0')
  const [name, head, target] = row
  check(
    row.length === 3 && name === ref && head && /^[a-f0-9]{40,64}$/.test(head) && target === '',
    'missing or indirect retired checkout branch',
  )
  const receipt = await readFile(e.retired, 'utf8')
  if (receipt.startsWith('{')) {
    const info = z
      .object({ readOnly: z.array(z.string()).min(1), checksum: z.string() })
      .strict()
      .parse(JSON.parse(receipt))
    bindDependencies(e, info.readOnly)
  }
  check(receipt === retirementRecord(e, head), 'retired checkout policy or branch changed')
  await git(e.repo, 'merge-base', '--is-ancestor', head, e.baseRef)
  return head
}

// Existing roots bind the repository and branch, but successive assignments
// may request different files. Never treat a caller's scope as proof of the
// previous assignment: recover that from the exact, verified registration.
async function readRegisteredPaths(repo: string, id: string, base: string, registry: string) {
  await plain(registry, 'file')
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(registry))
  const parsed = z
    .object({ paths: z.array(z.string()), readOnly: z.array(z.string()).optional() })
    .parse(JSON.parse(raw))
  const paths = scope(parsed.paths)
  const readOnly = parsed.readOnly ? scope(parsed.readOnly) : []
  check(
    raw === registrationRecord(repo, id, base, paths, readOnly) &&
      readOnly.every((p) => within(p, paths)),
    'invalid worktree registration or changed base',
  )
  return { record: raw, paths, readOnly }
}

export async function registeredLocalScope(
  home: string,
  rootTaskId: string,
  repo: string,
  baseBranch: string,
): Promise<string[] | null> {
  check(rootTaskId?.trim(), 'missing root task')
  const root = join(await trustedRoot(home), 'local-worktrees')
  const primary = await trustedRoot(repo)
  const id = registrationKey(primary, rootTaskId)
  if (await exists(root)) await plain(root, 'directory')
  const registry = join(root, id + '.json')
  check(!(await exists(registry + '.lock')), 'active worktree operation')
  check(!(await exists(registry + '.refresh')), 'incomplete worktree refresh')
  if (!(await exists(registry))) {
    check(
      !(await exists(join(root, id))) && !(await exists(join(primary, '.git', 'worktrees', id))),
      'unregistered worktree already exists',
    )
    return null
  }
  await noHold(registry)
  const { paths } = await readRegisteredPaths(primary, id, baseBranch, registry)
  const e = await identify({
    home,
    rootTaskId,
    policy: { repo: primary, paths, baseBranch, allowCommit: false },
  })
  await verified(e)
  check(
    !(await exists(registry + '.lock')) && (await readFile(registry, 'utf8')) === e.record,
    'worktree changed during inspection',
  )
  return paths
}

async function setSparse(e: Entry) {
  await git(
    e.path,
    'sparse-checkout',
    'set',
    '--no-cone',
    '--no-sparse-index',
    '--',
    ...e.paths.map((p) => '/' + p),
  )
}

async function withOutputs<T>(
  e: Entry,
  head: string,
  target: string,
  canRefresh: (() => boolean) | undefined,
  run: (held?: ReadonlySet<string>) => Promise<T>,
) {
  return preserveOutputs(
    e.path,
    e.registry,
    (args, input) => runGit(e.path, args, input),
    head,
    target,
    await changes(e, true),
    async () => {
      await idle(e)
      await checkRefLocks(e)
      check(
        (await verified(e)).head === head && (!canRefresh || canRefresh()),
        'busy or changed before preserving outputs',
      )
    },
    run,
  )
}
async function refreshLocalWorktree(e: Entry, canRefresh?: () => boolean, preserveIgnored = false) {
  const old = { ...e, ...(await readRegisteredPaths(e.repo, e.id, e.base, e.registry)) }
  const before = await verified(old)
  await idle(old)
  check(!(await exists(old.retired)), 'conflicting retirement record')
  bindDependencies(
    e,
    old.readOnly.filter((p) => within(p, e.paths)),
  )
  const scopeChanged = e.record !== old.record
  const headOfBase = async () =>
    (await git(e.repo, 'rev-parse', '--verify', e.baseRef + '^{commit}')).trim()
  const target = await headOfBase()
  const advance = before.head !== target
  const kept = { ...before, reused: true as const }
  if (!scopeChanged && !advance) return kept

  // A task may continue using its original in-progress checkout. Changing the
  // file set, or advancing the branch under it, requires a pristine checkout.
  if ((await changes(old, true)).some((x) => !preserveIgnored || !x.startsWith('!! '))) {
    check(!scopeChanged, 'cannot change scope with dirty or ignored files')
    return { ...kept, held: 'dirty' as const }
  }
  if (
    advance &&
    (await git(e.repo, 'rev-list', '--max-count=1', before.head, '--not', target)).trim()
  ) {
    check(!scopeChanged, 'cannot change scope with commits outside local base')
    return { ...kept, held: 'unmerged' as const }
  }
  if (advance) await checkTree(old, target)
  if (scopeChanged) await checkTree(e, target)

  const preflight = async (head: string, held?: ReadonlySet<string>) => {
    await removable(old, held)
    await checkRefLocks(e)
    check(
      (await verified(old)).head === head && (await headOfBase()) === target,
      'branch moved during refresh',
    )
    check(!canRefresh || canRefresh(), 'another active task is using this worktree')
  }

  const run = async (held?: ReadonlySet<string>) => {
    if (advance) {
      await preflight(before.head, held)
      // Only local, already reachable commits. No automatic stash or merge commit.
      await git(
        e.path,
        'merge',
        '--ff-only',
        '--no-autostash',
        '--no-overwrite-ignore',
        '--no-edit',
        target,
      )
      check((await verifyAdmin(old)) === target, 'branch changed during fast-forward')
    }
    if (scopeChanged) {
      await preflight(target, held)
      // A failed/interrupted sparse update leaves an explicit intent, never a
      // silently adopted checkout. The registration changes by one atomic rename.
      const pending = e.registry + '.refresh'
      await writeFile(pending, e.record, { flag: 'wx', mode: 0o600 })
      await plain(pending, 'file')
      check((await readFile(pending, 'utf8')) === e.record, 'invalid scope update')
      await setSparse(e)
      await removable(e, held)
      check(
        (await verifyAdmin(e)) === target && (await readFile(e.registry, 'utf8')) === old.record,
        'worktree changed during scope update',
      )
      await rename(pending, e.registry)
    }
    const result = await verified(e)
    check(result.head === target && (await headOfBase()) === target, 'branch moved during refresh')
    return { ...result, reused: true as const, advanced: advance, scopeChanged }
  }
  return preserveIgnored ? withOutputs(old, before.head, target, canRefresh, run) : run()
}

const guarded = (name: string, roots: readonly string[]) =>
  within(name, roots) || roots.some((p) => p.startsWith(name + '/'))

function bindDependencies(e: Entry, readOnly: readonly string[]) {
  const paths = readOnly.length ? scope(readOnly) : []
  check(
    paths.every((p) => within(p, e.paths)),
    'invalid dependency scope',
  )
  e.readOnly = paths
  e.record = registrationRecord(e.repo, e.id, e.base, e.paths, paths)
}

async function checkRefLocks(e: Entry) {
  const gitDir = join(e.repo, '.git')
  for (const name of [
    'packed-refs.lock',
    'config.lock',
    'refs/heads/' + e.branch + '.lock',
    e.baseRef + '.lock',
  ])
    check(!(await exists(join(gitDir, name))), 'active Git reference lock')
}

// The index and all bytes that were present before adding the dependencies
// must survive. Only the requested skip-worktree flags may move from S to H.
async function inclusionState(
  e: Entry,
  old: Entry,
  additions: readonly string[],
  before: boolean,
  held?: ReadonlySet<string>,
) {
  const info = await verified(e)
  await checkRefLocks(e)
  const rows = await inspectedIndex(e, held)
  const status = await changes(e, true)
  check(
    status.every(
      (s) =>
        s.startsWith(' M ') && within(s.slice(3), old.paths) && !guarded(s.slice(3), old.readOnly),
    ),
    'include requires only unstaged modifications to existing files',
  )
  const wanted = new Set(additions)
  const hash = createHash('sha256')
  const expectedIndex = rows.map((row) => {
    const name = row.slice(row.indexOf('\t') + 1)
    if (wanted.delete(name)) {
      check(row.startsWith(before ? 'S ' : 'H '), 'dependency already present or not materialized')
      return 'H' + row.slice(1)
    }
    return row
  })
  check(wanted.size === 0, 'missing dependency in index')
  // Include every original in-scope tracked file, even unchanged and binary
  // ones. inspectFiles already rejected hardlinks, directory links and extras.
  for (const row of rows) {
    if (!row.startsWith('H ')) continue
    const name = row.slice(row.indexOf('\t') + 1)
    if (!within(name, old.paths)) continue
    const file = join(old.path, name)
    await plain(file, 'file')
    hash.update(name + '\0').update(
      createHash('sha256')
        .update(await readFile(file))
        .digest(),
    )
  }
  return {
    info,
    fingerprint: hash.digest('hex'),
    index: expectedIndex.join('\0'),
    status: status.join('\0'),
  }
}

// Read-only dependencies are an explicit operation. Unlike prepare, this
// never advances the branch or replaces any previously authorized path.
export async function includeLocalWorktree(ctx: LocalWorktreeContext, canRefresh?: () => boolean) {
  return locked(ctx, false, async (e) => {
    check(
      !(await exists(e.retired)) && (await exists(e.registry)),
      'include requires an existing active checkout',
    )
    const old = { ...e, ...(await readRegisteredPaths(e.repo, e.id, e.base, e.registry)) }
    const includes = e.paths
    check(ctx.policy.paths.length === includes.length, 'duplicate dependency path')
    const folded = old.paths.map((p) => p.toLowerCase())
    for (const name of includes) {
      const lower = name.toLowerCase()
      check(!guarded(lower, folded), 'dependency overlaps existing or requested scope')
      folded.push(lower)
    }
    await verified(old)
    await idle(old)
    check(!canRefresh || canRefresh(), 'another active task is using this worktree')
    const head = await verifyAdmin(old)
    const entries = fields(
      await git(e.path, 'ls-tree', '-rz', '--full-tree', head, '--', ...includes),
    )
    check(
      entries.length === includes.length &&
        entries.every(
          (row) =>
            /^100(?:644|755) blob [a-f0-9]+\t/.test(row) &&
            includes.includes(row.slice(row.indexOf('\t') + 1)),
        ),
      'include requires exact ordinary files tracked at HEAD',
    )
    await checkTree(e, head)
    const run = async (held?: ReadonlySet<string>) => {
      const before = await inclusionState(old, old, includes, true, held)
      check(before.info.head === head, 'branch moved before include')
      for (const name of includes) {
        await checkCommitPath(e, name, false)
        check(!(await exists(join(e.path, name))), 'dependency target already exists')
      }
      const next = { ...e, paths: scope([...old.paths, ...includes]) }
      bindDependencies(next, [...old.readOnly, ...includes])
      const pending = e.registry + '.refresh'
      check(!canRefresh || canRefresh(), 'another active task is using this worktree')
      await writeFile(pending, next.record, { flag: 'wx', mode: 0o600 })
      await plain(pending, 'file')
      check((await readFile(pending, 'utf8')) === next.record, 'invalid dependency update')
      check(
        (await verifyAdmin(old)) === head && (await readFile(old.registry, 'utf8')) === old.record,
        'worktree changed before dependency update',
      )
      await idle(old)
      await checkRefLocks(old)
      check(!canRefresh || canRefresh(), 'another active task is using this worktree')
      await setSparse(next)
      const after = await inclusionState({ ...next, registry: pending }, old, includes, false, held)
      check(
        after.info.head === head &&
          before.fingerprint === after.fingerprint &&
          before.status === after.status &&
          before.index === after.index,
        'old files, status, index or HEAD changed during include',
      )
      check(
        (await verifyAdmin(next)) === head &&
          (await readFile(old.registry, 'utf8')) === old.record &&
          (await readFile(pending, 'utf8')) === next.record,
        'worktree changed during dependency update',
      )
      await rename(pending, e.registry)
      return { ...after.info, reused: true as const, scope: next.paths, included: includes }
    }
    return ctx.policy.preserveIgnored === true
      ? withOutputs(old, head, head, canRefresh, run)
      : run()
  })
}

// Only prepare can intentionally replace a live assignment. Existing strict
// ensure, status, checkpoint and retirement paths cannot implicitly retarget it.
export async function prepareLocalWorktree(ctx: LocalWorktreeContext, canRefresh?: () => boolean) {
  return locked(ctx, true, async (e) =>
    (await exists(e.registry))
      ? refreshLocalWorktree(e, canRefresh, ctx.policy.preserveIgnored === true)
      : createLocalWorktree(e),
  )
}

export async function ensureLocalWorktree(ctx: LocalWorktreeContext) {
  return locked(ctx, true, async (e) => {
    if (await exists(e.registry)) return { ...(await verified(e)), reused: true }
    return createLocalWorktree(e)
  })
}

// Fail before materializing a symlink, a gitlink or a file outside the allowlist.
// A failed creation is left visible and unregistered; never adopt a directory.
async function createLocalWorktree(e: Entry) {
  check(!(await exists(e.path)) && !(await exists(e.admin)), 'unregistered worktree already exists')
  const worktrees = join(e.repo, '.git', 'worktrees')
  if (await exists(worktrees)) await plain(worktrees, 'directory')
  const reopening = await exists(e.retired)
  const rev = reopening
    ? await retiredHead(e)
    : (await git(e.repo, 'rev-parse', '--verify', e.baseRef + '^{commit}')).trim()
  await checkTree(e, rev)
  if (reopening) {
    await git(e.repo, 'worktree', 'add', '--no-checkout', '--', e.path, e.branch)
  } else {
    await git(e.repo, 'worktree', 'add', '--no-checkout', '-b', e.branch, e.path, rev)
  }
  check((await verifyAdmin(e)) === rev, 'branch moved during creation')
  await checkHooks(e.path)
  await setSparse(e)
  await git(e.path, 'read-tree', '-mu', 'HEAD')
  await writeFile(e.registry, e.record, { flag: 'wx', mode: 0o600 })
  const info = await verified(e)
  check(info.head === rev, 'branch moved during checkout')
  if (reopening) await unlink(e.retired)
  return { ...info, reused: false }
}

async function changes(e: Entry, ignore: boolean) {
  return fields(
    await git(
      e.path,
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=none',
      ...(ignore ? ['--ignored=matching'] : ['--', ...e.paths]),
    ),
  )
}

export async function statusLocalWorktree(ctx: LocalWorktreeContext) {
  const e = await identify(ctx)
  await plain(e.root, 'directory')
  const info = await verified(e)
  return { ...info, changes: await changes(e, false) }
}

async function inspectFiles(root: string, files?: Set<string>, rel = '') {
  for (const item of await readdir(join(root, rel), { withFileTypes: true })) {
    const path = rel ? rel + '/' + item.name : item.name
    if (path === '.git') continue // link file validated separately
    check(
      !item.isSymbolicLink() && item.name.toLowerCase() !== '.git',
      'unsafe link or nested repository',
    )
    if (item.isDirectory()) {
      if (files) check(files.has(path + '/'), 'untracked directory')
      await inspectFiles(root, files, path)
    } else {
      await plain(join(root, path), 'file')
      if (files) check(files.has(path), 'untracked, ignored or sparse file')
    }
  }
}

async function checkCommitPath(e: Entry, p: string, walk = true) {
  let dir = e.path
  for (const part of p.split('/')) {
    dir = join(dir, part)
    if (!(await exists(dir))) return // a tracked deletion
    const st = await lstat(dir)
    if (st.isDirectory()) {
      await plain(dir, 'directory')
      check(!(await exists(join(dir, '.git'))), 'nested repository')
    } else await plain(dir, 'file')
  }
  if (walk && (await lstat(dir)).isDirectory()) await inspectFiles(e.path, undefined, p)
}

async function idle(e: Entry) {
  for (const name of [
    'locked',
    'index.lock',
    'HEAD.lock',
    'BISECT_LOG',
    'CHERRY_PICK_HEAD',
    'MERGE_HEAD',
    'REVERT_HEAD',
    'REBASE_HEAD',
    'rebase-apply',
    'rebase-merge',
    'sequencer',
  ])
    check(!(await exists(join(e.admin, name))), 'locked or in-progress Git operation')
}

// A registered untracked record may be created, or revised under a separate operator grant.
// The worktree lock spans both the preflight and the exclusive file operation.
export async function withRegisteredRecord<T>(
  ctx: LocalWorktreeContext,
  request: {
    path: string
    head: string
    registration: string
    action: 'inspect' | 'create' | 'revise'
  },
  run: (recheck: () => Promise<void>) => Promise<T>,
) {
  check(ctx.policy.allowCommit && ctx.policy.filesOnly, 'missing Builder grant')
  return locked(ctx, false, async (e) => {
    const rel = relative(e.path, request.path).split(sep).join('/')
    const recheck = async () => {
      const { head } = await verified(e)
      await idle(e)
      await checkRefLocks(e)
      check(
        head === request.head &&
          createHash('sha256').update(e.record).digest('hex') === request.registration,
        'registration or revision changed',
      )
      check(
        request.path === join(e.path, rel) &&
          e.paths.includes(rel) &&
          !guarded(
            rel.toLowerCase(),
            e.readOnly.map((p) => p.toLowerCase()),
          ),
        'expected one registered writable file',
      )
    }
    const onlyRecord = async () => {
      const rows = fields(
        await git(
          e.path,
          'status',
          '--porcelain=v1',
          '-z',
          '--no-renames',
          '--untracked-files=all',
          '--ignore-submodules=none',
        ),
      )
      check(
        rows.length === 1 && rows[0] === '?? ' + rel,
        'expected just the original untracked record',
      )
    }
    const verifyRecord = async () => {
      await recheck()
      if (request.action === 'revise') await onlyRecord()
    }
    await verifyRecord()
    if (request.action !== 'revise') {
      check(!(await exists(request.path)), 'file already exists')
      check(!(await changes(e, false)).length, 'checkout has pending edits')
    }
    const known = fields(await git(e.path, 'ls-files', '--cached', '-z'))
    check(
      !guarded(
        rel.toLowerCase(),
        known.map((n) => n.toLowerCase()),
      ),
      'tracked path',
    )
    await checkFilters(e.path, [rel])
    await checkFilters(e.path, [rel], '--cached')
    const ignored = await runGit(e.path, ['check-ignore', '--stdin', '-z'], rel + '\0').then(
      () => true,
      (error: { code?: number }) => {
        if (error.code === 1) return false // Git: no matching ignore rule
        throw error
      },
    )
    check(!ignored, 'ignored path')
    const result = await run(verifyRecord)
    await verifyRecord()
    const rows = await changes(e, false)
    check(
      request.action !== 'inspect'
        ? rows.length === 1 && rows[0] === '?? ' + rel
        : !rows.length && !(await exists(request.path)),
      'unexpected change during registered file operation',
    )
    return result
  })
}

export async function commitLocalWorktree(
  ctx: LocalWorktreeContext,
  request: { paths: readonly string[]; message: string },
) {
  check(ctx.policy.allowCommit === true, 'local commit not authorized')
  const paths = scope(request.paths)
  check(request.message?.trim() && !request.message.includes('\0'), 'commit message required')
  return locked(ctx, false, async (e) => {
    const before = await verified(e)
    await idle(e)
    const filesOnly = ctx.policy.filesOnly === true
    const selected = new Set(paths)
    const allowed = (name: string) => (filesOnly ? selected.has(name) : within(name, paths))
    for (const path of paths) {
      check(within(path, e.paths), 'outside authorized scope')
      check(
        !guarded(
          path.toLowerCase(),
          e.readOnly.map((p) => p.toLowerCase()),
        ),
        'cannot commit read-only dependencies',
      )
      await checkCommitPath(e, path, !filesOnly)
    }
    if (filesOnly) {
      // A deleted directory still expands to all its tracked descendants in
      // git add. Also reject replacing a tracked file with a parent directory.
      const tracked = new Set(fields(await git(e.path, 'ls-files', '--cached', '-z')))
      const reason = 'role checkpoint requires exact files'
      for (const path of paths) {
        const file = join(e.path, path)
        check((await exists(file)) ? (await lstat(file)).isFile() : tracked.has(path), reason)
        for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
          const prefix = path.slice(0, i)
          check(!tracked.has(prefix) && !selected.has(prefix), reason)
        }
      }
      for (const name of tracked) {
        for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1))
          check(!selected.has(name.slice(0, i)), reason)
      }
    }
    check(
      (
        await git(e.path, 'config', '--bool', '--default=false', '--get', 'commit.gpgsign')
      ).trim() === 'false',
      'signed commits require explicit handling',
    )
    check(
      !(await git(e.path, 'diff', '--cached', '--name-only', '-z')),
      'pre-existing staged changes',
    )
    await git(e.path, 'add', '--all', '--', ...paths)
    const staged = fields(
      await git(e.path, 'diff', '--cached', '--no-renames', '--name-only', '-z'),
    )
    check(staged.length && staged.every(allowed), 'no changes or unexpected staged paths')
    check((await verifyAdmin(e)) === before.head, 'branch moved during staging')
    await git(e.path, 'commit', '--only', '-m', request.message, '--', ...paths)
    const { head } = await verified(e)
    const committed = fields(
      await git(e.path, 'diff', '--name-only', '--no-renames', '-z', before.head, head),
    )
    check(committed.length && committed.every(allowed), 'unexpected committed paths')
    return { head }
  })
}

// A clean status alone is insufficient: Git can hide ignored, assume-unchanged
// and skip-worktree files, and does not report empty untracked directories.
async function inspectedIndex(e: Entry, held?: ReadonlySet<string>) {
  await idle(e)
  // Directory entries only. Each file still requires its own materialized
  // index record. Retirement always calls this check without held parents.
  const files = new Set<string>(held)
  const rows = fields(await git(e.path, 'ls-files', '-v', '--stage', '-z'))
  for (const item of rows) {
    const name = item.slice(item.indexOf('\t') + 1)
    if (item.startsWith('S ') && !within(name, e.paths)) continue
    check(
      /^H 100(?:644|755) [a-f0-9]+ 0\t/.test(item) && within(name, e.paths),
      'unexpected index state',
    )
    files.add(name)
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1))
      files.add(name.slice(0, i + 1))
  }
  await inspectFiles(e.path, files)
  for (const item of await readdir(e.admin, { recursive: true, withFileTypes: true })) {
    check(!item.isSymbolicLink() && !item.name.endsWith('.lock'), 'unsafe admin link or lock')
    if (item.isDirectory()) continue
    const p = join(item.parentPath, item.name)
    await plain(p, 'file')
    check(!relative(e.admin, p).split(sep).includes('refs'), 'worktree has private refs')
  }
  return rows
}

async function removable(e: Entry, held?: ReadonlySet<string>) {
  await inspectedIndex(e, held)
  check(!(await changes(e, true)).length, 'dirty or ignored files')
}

async function verifyRemoval(e: Entry) {
  check(!(await exists(e.retired)), 'conflicting retirement record')
  await noHold(e.registry)
  const info = await verified(e)
  await removable(e)
  await git(e.repo, 'merge-base', '--is-ancestor', info.head, e.baseRef)
  check((await verifyAdmin(e)) === info.head, 'branch moved during cleanup')
  return info.head
}

// Preflight a multi-repository retirement before removing its first checkout.
// The actual mutation repeats these checks inside the per-checkout lock.
export async function checkLocalWorktreeRemoval(ctx: LocalWorktreeContext) {
  const e = await identify(ctx)
  await plain(e.root, 'directory')
  check(!(await exists(e.registry + '.lock')), 'active worktree operation')
  await verifyRemoval(e)
}

export async function removeLocalWorktree(
  ctx: LocalWorktreeContext,
  confirmation: { finished: boolean; referenced: boolean },
) {
  check(
    confirmation.finished === true && confirmation.referenced === false,
    'unfinished or referenced task',
  )
  return locked(ctx, false, async (e) => {
    const head = await verifyRemoval(e)
    await git(e.repo, 'worktree', 'remove', '--', e.path)
    check(!(await exists(e.path)) && !(await exists(e.admin)), 'Git did not finish removal')
    await writeFile(e.retired, retirementRecord(e, head), { flag: 'wx', mode: 0o600 })
    await unlink(e.registry)
    return { removed: true as const, branch: e.branch }
  })
}
