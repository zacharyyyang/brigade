import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, type BigIntStats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { SnapshotError, snapshotWriter } from './private-snapshots.js'

export type WriteProtection = {
  status: 'new' | 'git-head' | 'saved' | 'reused'
  key: string
  version?: string
  bytes?: number
}

class ProtectionError extends Error {}

const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code
const run = promisify(execFile)
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

async function inspect(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (e) {
    if (code(e) === 'ENOENT') return undefined
    throw e
  }
}

function regular(s: BigIntStats) {
  if (!s.isFile()) throw new ProtectionError('expected a regular file, not a link or directory')
}

async function unchanged(path: string, before: BigIntStats) {
  const s = await lstat(path, { bigint: true })
  if (
    !s.isFile() ||
    s.dev !== before.dev ||
    s.ino !== before.ino ||
    s.size !== before.size ||
    s.mtimeNs !== before.mtimeNs ||
    s.ctimeNs !== before.ctimeNs
  ) {
    throw new ProtectionError('file changed during verification')
  }
}

// Do not run clean filters, external diff drivers, or inherited Git directory overrides.
// "git status" can be clean while checkout bytes differ from the committed blob (CRLF, LFS).
async function committedBlob(path: string): Promise<string | undefined> {
  let root = dirname(path)
  while (!(await inspect(join(root, '.git')))) {
    if (dirname(root) === root) return undefined
    root = dirname(root)
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')),
  )
  const git = async (...args: string[]) =>
    (
      await run('git', ['--no-replace-objects', '--literal-pathspecs', '-C', root, ...args], {
        env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
        timeout: 10000,
        windowsHide: true,
      })
    ).stdout
  let head: string
  try {
    head = (await git('rev-parse', '--verify', '--quiet', 'HEAD')).trim()
  } catch (e) {
    // An unborn branch has no committed files. Do not treat a broken repository as unborn.
    if ((e as { code?: number }).code !== 1) throw e
    const branch = (await git('symbolic-ref', 'HEAD')).trim()
    if (!branch.startsWith('refs/heads/')) throw e
    const refs = await git('for-each-ref', '--format=%(refname)', branch)
    if (refs.split('\n').includes(branch)) throw e
    return undefined
  }
  const file = relative(root, path).split(sep).join('/')
  const listing = await git('ls-tree', '-z', head, '--', file)
  if (!listing) return undefined
  const blob = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(listing)
  if (!blob || listing.slice(blob[0].length) !== file + '\0') {
    throw new ProtectionError('unexpected Git tree entry')
  }
  return blob[1]
}

async function fingerprint(path: string, before: BigIntStats, blob?: string) {
  const sha = createHash('sha256')
  const git = blob
    ? createHash(blob.length === 40 ? 'sha1' : 'sha256').update('blob ' + before.size + '\0')
    : undefined
  for await (const chunk of createReadStream(path)) {
    sha.update(chunk)
    git?.update(chunk)
  }
  await unchanged(path, before)
  return { version: sha.digest('hex'), committed: git !== undefined && git.digest('hex') === blob }
}

async function protect(
  file: string,
  cwd: string,
  store: string,
  save: ReturnType<typeof snapshotWriter>,
): Promise<WriteProtection> {
  if (!file || file.includes('\0') || /^~(?:[\\/]|$)/.test(file))
    throw new ProtectionError('invalid file path')
  const target = resolve(cwd, file)
  const before = await inspect(target)
  if (before) regular(before)
  const path = before ? await realpath(target) : target
  const rel = relative(store, path)
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)))
    throw new ProtectionError('cannot edit the snapshot store')
  const key = digest(path)
  if (!before) return { status: 'new', key }
  const blob = await committedBlob(path)
  const { version, committed } = await fingerprint(path, before, blob)
  const status = committed ? 'git-head' : await save(path, key, version)
  await unchanged(target, before)
  return { status, key, version, bytes: Number(before.size) }
}

/** Return only digests and sizes, never raw file names, Git stderr, or contents. */
export async function protectBeforeWrite(
  paths: string[],
  cwd: string,
  store = join(process.env.BRIGADE_HOME ?? join(homedir(), '.brigade'), 'write-protection'),
): Promise<WriteProtection[]> {
  if (!paths.length || !isAbsolute(cwd) || !isAbsolute(store))
    throw new ProtectionError('Write protection requires targets and absolute working directories')
  const result: WriteProtection[] = []
  const save = snapshotWriter(store)
  for (const file of paths) {
    try {
      result.push(await protect(file, cwd, store, save))
    } catch (e) {
      const reason =
        e instanceof ProtectionError || e instanceof SnapshotError
          ? e.message
          : typeof code(e) === 'string' && /^[A-Z0-9_]+$/.test(code(e)!)
            ? code(e)
            : typeof code(e) === 'number'
              ? 'Git exit ' + code(e)
              : 'verification failed'
      throw new ProtectionError(
        'Write protection stopped at item ' + (result.length + 1) + ': ' + reason,
      )
    }
  }
  return result
}
