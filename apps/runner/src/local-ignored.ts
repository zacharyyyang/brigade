// A successful Git sparse update can discard ignored build directories. Only
// an explicit request may temporarily put whole, independently verified
// directories outside the checkout. A failure leaves a durable hold, not a
// guessed restoration. No retirement path invokes this operation.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type Git = (args: string[], input?: string) => Promise<string>
const fields = (s: string) => s.split('\0').filter(Boolean)
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Local worktree: unsafe ignored directory or conflicting content')
}
async function dir(path: string, device: number) {
  const st = await lstat(path)
  check(st.dev === device && !st.isSymbolicLink() && st.isDirectory())
}
async function parents(root: string, name: string, device: number, restore = false) {
  let path = root
  await dir(root, device)
  for (const part of name.split('/').slice(0, -1)) {
    check(!(await readdir(path)).some((n) => n.toLowerCase() === part.toLowerCase() && n !== part))
    const present = (await readdir(path)).includes(part)
    path = join(path, part)
    if (!present && restore) await mkdir(path)
    await dir(path, device)
  }
  if (restore)
    check(
      !(await readdir(path)).some((n) => n.toLowerCase() === name.split('/').at(-1)!.toLowerCase()),
    )
}
async function snapshot(path: string, device: number, paths?: string[], name = '') {
  const hash = createHash('sha256')
  async function walk(p: string, rel: string): Promise<void> {
    const st = await lstat(p)
    check(!st.isSymbolicLink() && st.dev === device)
    hash.update(rel + '\0')
    if (st.isDirectory()) {
      paths?.push(rel + '/')
      hash.update('D')
      for (const file of (await readdir(p)).sort()) {
        check(file.toLowerCase() !== '.git' && !/[\\:\x00-\x1f]/.test(file))
        await walk(join(p, file), rel + '/' + file)
      }
    } else {
      check(st.isFile() && st.nlink === 1)
      paths?.push(rel)
      const blob = createHash('sha256')
      for await (const b of createReadStream(p)) blob.update(b)
      hash.update('F').update(blob.digest())
    }
  }
  await walk(path, name)
  return hash.digest('hex')
}
async function ignored(git: Git, paths: string[]) {
  const all = new Set(fields(await git(['ls-files', '-o', '-i', '--exclude-standard', '-z'])))
  check(paths.every((p) => p.endsWith('/') || all.has(p)))
  // A sparse checkout can omit the root .gitignore. Git must use the index
  // to read those rules. The full-tree ignored list above excludes tracked files.
  const matches = fields(await git(['check-ignore', '-z', '--stdin'], paths.join('\0') + '\0'))
  check(paths.length === matches.length && paths.every((s, i) => matches[i] === s))
}
// Sparse entries marked S can leave parents with no currently materialized
// tracked files. Only accept complete chains of known ignored subdirectories.
// Never move the parents: the next scope may materialize tracked siblings.
async function heldParents(path: string, git: Git, names: string[], device: number) {
  const expected = new Map<string, Set<string>>()
  for (const name of names) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/')
      const children = expected.get(parent) ?? new Set<string>()
      children.add(parts[i]!)
      expected.set(parent, children)
    }
  }
  for (const item of fields(await git(['ls-files', '--cached', '-v', '-z']))) {
    check(item.startsWith('S ') || item.startsWith('H '))
    if (item.startsWith('S ')) continue
    const file = item.slice(2)
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1))
      expected.delete(file.slice(0, i))
  }
  const allowed = new Set<string>()
  for (const [parent, children] of expected) {
    const p = join(path, parent)
    await dir(p, device)
    const entries = await readdir(p, { withFileTypes: true })
    check(
      entries.length === children.size &&
        entries.every((d) => d.isDirectory() && !d.isSymbolicLink() && children.has(d.name)),
    )
    allowed.add(parent + '/')
  }
  return allowed
}

export async function preserveOutputs<T>(
  path: string,
  registry: string,
  git: Git,
  head: string,
  target: string,
  rows: string[],
  ready: () => Promise<void>,
  run: (held?: ReadonlySet<string>) => Promise<T>,
) {
  const names = rows
    .filter((x) => x.startsWith('!! '))
    .map((x) => {
      check(x.endsWith('/'))
      const name = x.slice(3, -1)
      check(
        name
          .split('/')
          .every(
            (part) =>
              part &&
              part !== '.' &&
              part !== '..' &&
              part.toLowerCase() !== '.git' &&
              !/[\\:\x00-\x1f]/.test(part),
          ),
      )
      return name
    })
  if (!names.length) return run()
  check(rows.every((s) => s.startsWith('!! ') || s.startsWith(' M ')))
  const folded = names.map((n) => n.toLowerCase())
  const sources = [await git(['ls-files', '--cached', '-z'])]
  for (const rev of new Set([head, target]))
    sources.push(await git(['ls-tree', '-rz', '--name-only', '--full-tree', rev]))
  for (const src of sources)
    for (const file of fields(src)) {
      const f = file.toLowerCase()
      check(!folded.some((n) => n === f || f.startsWith(n + '/') || n.startsWith(f + '/')))
    }
  const device = (await lstat(registry)).dev
  const inventory: string[] = []
  const manifest = []
  for (const name of names) {
    await parents(path, name, device)
    const sha = await snapshot(join(path, name), device, inventory, name)
    manifest.push({ name, sha })
  }
  await ignored(git, inventory)
  check(
    (await git([
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=none',
      '--ignored=matching',
    ])) ===
      rows.join('\0') + '\0',
  )
  const held = await heldParents(path, git, names, device)
  await ready()
  const hold = registry + '.hold'
  await mkdir(hold, { mode: 0o700 })
  try {
    await dir(hold, device)
    const receipt = join(hold, 'manifest.json')
    const body = JSON.stringify({ head, target, manifest })
    await writeFile(receipt, body, { flag: 'wx', mode: 0o600 })
    check((await readFile(receipt, 'utf8')) === body)
    for (const [i, { name, sha }] of manifest.entries()) {
      const slot = join(hold, String(i))
      await parents(path, name, device)
      await rename(join(path, name), slot)
      check((await snapshot(slot, device, undefined, name)) === sha)
    }
    const result = await run(held)
    for (const [i, { name, sha }] of manifest.entries()) {
      const slot = join(hold, String(i))
      check((await snapshot(slot, device, undefined, name)) === sha)
      await parents(path, name, device, true)
      await rename(slot, join(path, name))
      check((await snapshot(join(path, name), device, undefined, name)) === sha)
    }
    await ignored(git, inventory)
    await rename(hold, registry + '.verified-' + randomUUID())
    return result
  } catch (cause) {
    throw new Error(
      'Local worktree: output preservation interrupted. Inspect ' +
        hold +
        ' and manifest.json. ' +
        (cause instanceof Error && cause.message.startsWith('Local worktree:')
          ? cause.message
          : 'Filesystem or Git operation failed.'),
      { cause },
    )
  }
}
