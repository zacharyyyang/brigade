// Local operator enrollment and a single, exact message_thread handoff. The writer
// cannot mint a batch. No path, authority or folder is inferred from a chat.
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ThreadSpec } from '@brigade/contracts'
import { z } from 'zod'
import { isReadOnlyRole } from './claude-settings.js'
import { beginLocalGovernance, rootRepositories } from './local-governance.js'
import { localRepositoryCatalog } from '../local-worktrees.js'

export type Scope = Pick<
  ThreadSpec,
  | 'sessionId'
  | 'parent'
  | 'tree'
  | 'teammate'
  | 'project'
  | 'private'
  | 'pass'
  | 'side'
  | 'playbook'
>
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const canonical = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s)

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('File creation denied')
}

export function binding(spec: Scope) {
  const root = spec.tree?.rootId
  if (
    !root ||
    !spec.project?.id ||
    !spec.sessionId ||
    spec.parent?.id !== root ||
    !spec.teammate.id ||
    spec.teammate.harness !== 'claude_code' ||
    spec.private ||
    spec.side ||
    spec.playbook ||
    spec.pass ||
    isReadOnlyRole(spec.teammate.instructions)
  )
    return
  return sha(JSON.stringify([spec.project.id, root, spec.sessionId, spec.teammate.id]))
}

export function identity(path: string, directory: boolean) {
  const st = lstatSync(path, { bigint: true })
  check(!st.isSymbolicLink() && canonical(realpathSync.native(path)) === canonical(path))
  check(directory ? st.isDirectory() : st.isFile() && st.nlink === 1n)
  return sha([canonical(path), st.dev, st.ino, st.birthtimeNs].join('|'))
}

const draftPermission = z
  .object({
    version: z.literal(3),
    binding: digest,
    task: digest,
    witness: digest,
    registration: digest,
    expires: z.number().int().positive(),
    entries: z
      .array(z.object({ target: digest, folder: digest }).strict())
      .min(1)
      .max(32),
  })
  .strict()

const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })
export const draftReceipt = (file: string, target: string) => file + '.' + target + '.used'

// v3 is still pinned to its original helper pair. A fresh batch never accepts helpers.
const fresh = draftPermission
  .extend({
    version: z.literal(5),
    policy: digest,
    dispatch: digest,
    dirs: z.array(digest).min(1).max(65),
  })
  .strict()
const allDrafts = z.discriminatedUnion('version', [draftPermission, fresh])

const policySchema = z
  .object({
    version: z.literal(1),
    owner: digest,
    author: digest,
    thread: digest,
    binding: digest,
    registration: digest,
    workspace: digest,
    family: z.string().regex(/^[a-z][a-z0-9-]{2,48}$/),
    first: z.number().int().min(1).max(99),
    initial: digest,
    maximum: z.number().int().min(1).max(32),
  })
  .strict()
const batchSchema = z
  .object({
    folder: z.string().regex(/^[a-z][a-z0-9-]{2,48}-\d\d-\d{4}-\d\d-\d\d$/),
    files: z.array(z.string().min(1).max(224)).min(1).max(32),
  })
  .strict()
export type DraftBatch = z.infer<typeof batchSchema>
type Enrollment = z.infer<typeof policySchema>
const offerSchema = z
  .object({
    version: z.literal(1),
    policy: digest,
    binding: digest,
    dispatch: digest,
    expires: z.number().int().positive(),
  })
  .strict()
const marker = '[Brigade draft delivery v1] '
const lifetime = 6 * 60 * 60 * 1000
const reserved = /^(con|aux|prn|nul|com[1-9]|lpt[1-9])(\.|$)/i
const privateName =
  /^(?:agents|claude|gemini|instructions|settings|config|skills?|mcp|memory|system|policy|rules|secrets?|credentials|auth)(?:[._-]|$)/i

export function draftParts(home: string, spec: Scope, path: string) {
  check(isAbsolute(home) && resolve(home) === home && isAbsolute(path))
  if (process.platform === 'win32') check(/^C:\\/i.test(home))
  const parts = relative(home, path).split(sep)
  const leaf = parts.at(-1)!
  check(parts.length >= 7 && parts.length <= 9 && join(home, ...parts) === path)
  check(
    parts[0] === 'teammates' &&
      parts[1] === spec.teammate.id &&
      parts[2] === 'threads' &&
      parts[3] === spec.sessionId &&
      parts[4] === 'work',
  )
  check(parts.slice(0, -1).every((v) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(v)))
  check(parts.every((v) => !/^(con|aux|prn|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(v)))
  check(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.(?:md|csv)$/.test(leaf) ||
      (parts.length === 7 &&
        (leaf === 'manifest.sha256' ||
          /^[a-zA-Z][a-zA-Z0-9_-]{0,100}-[a-z]{2}-\d{2}\.(?:yaml|json)$/.test(leaf))),
  )
  check(
    !/^(?:agents|claude|gemini|instructions|settings|config|skills?|mcp|memory|system|policy|rules|secrets?|credentials|auth)(?:[._-]|$)/i.test(
      leaf,
    ),
  )
  return { parts, leaf }
}

function regularJSON(file: string) {
  identity(file, false)
  return JSON.parse(readFileSync(file, 'utf8')) as unknown
}
function publish(file: string, contents: unknown) {
  const data = JSON.stringify(contents) + '\n'
  writeFileSync(file, data, { flag: 'wx', mode: 0o600 })
  identity(file, false)
  check(readFileSync(file, 'utf8') === data)
}
function storage(home: string) {
  check(
    isAbsolute(home) &&
      resolve(home) === home &&
      (process.platform !== 'win32' || /^C:\\/i.test(home)),
  )
  identity(home, true)
  const store = join(home, 'local-file-grants')
  identity(store, true)
  return store
}
function registration(home: string, spec: Scope) {
  const cfg = localRepositoryCatalog.parse(regularJSON(join(home, 'local-repositories.json')))
  const route = rootRepositories(cfg, spec.tree!.rootId, spec.project!.id)
  check(route.task?.mode === 'reuse' && route.entries.length === 1)
  return sha(JSON.stringify([route.task, route.entries]))
}
function policy(home: string, spec: Scope) {
  if (!spec.tree || !spec.project?.id || spec.private || spec.pass || spec.playbook || spec.side)
    return
  const file = join(
    home,
    'local-file-grants',
    sha(JSON.stringify([spec.project.id, spec.tree.rootId])) + '.writer.json',
  )
  if (!present(file)) return
  const store = storage(home)
  const p = policySchema.parse(regularJSON(file))
  return { p, store, seal: sha(JSON.stringify([identity(file, false), p])) }
}
function forWriter(home: string, spec: Scope) {
  const key = binding(spec)
  if (!key || spec.teammate.kind !== 'teammate' || spec.tree?.level !== 1) return
  const e = policy(home, spec)
  if (!e || e.p.binding !== key) return
  check(e.p.thread === sha(spec.sessionId) && e.p.author === sha(spec.teammate.id))
  return e
}
function forChief(home: string, spec: Scope) {
  if (
    spec.teammate.kind !== 'chief' ||
    spec.teammate.harness !== 'codex' ||
    !isReadOnlyRole(spec.teammate.instructions) ||
    spec.parent ||
    !spec.tree ||
    spec.tree.level !== 0 ||
    spec.sessionId !== spec.tree.rootId
  )
    return
  const e = policy(home, spec)
  if (e && e.p.owner === sha(spec.teammate.id)) return e
}
function checkBatch(p: Enrollment, raw: unknown) {
  const b = batchSchema.parse(raw)
  const suffix = b.folder.slice(p.family.length + 1)
  const n = Number(suffix.slice(0, 2)),
    date = suffix.slice(3)
  check(b.folder === p.family + '-' + suffix && /^\d\d-\d{4}-\d\d-\d\d$/.test(suffix))
  check(new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date)
  check(n >= p.first && (n !== p.first || sha(JSON.stringify([b.folder, b.files])) === p.initial))
  check(
    b.files.length <= p.maximum &&
      new Set(b.files.map((v) => v.toLowerCase())).size === b.files.length,
  )
  for (const s of b.files) {
    const parts = s.split('/')
    const leaf = parts.at(-1)!
    check(parts.length <= 3 && !parts.some((v) => reserved.test(v) || privateName.test(v)))
    check(parts.slice(0, -1).every((v) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(v)))
    check(
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.(md|csv)$/.test(leaf) ||
        (parts.length === 1 &&
          (leaf === 'manifest.sha256' ||
            (/^[a-zA-Z][a-zA-Z0-9_-]{0,100}-[a-z]{2}-\d\d\.(yaml|json)$/.test(leaf) &&
              leaf
                .split('.')
                .at(0)!
                .endsWith('-' + suffix.slice(0, 2))))),
    )
  }
  return b
}
export function readDraft(file: string, home: string, key: string) {
  check(dirname(file) === storage(home))
  const g = allDrafts.parse(regularJSON(file))
  check(g.binding === key && new Set(g.entries.map((e) => e.target)).size === g.entries.length)
  check(
    g.version === 3
      ? file === join(dirname(file), key + '.draft.json')
      : file === join(dirname(file), key + '.batch-' + g.dispatch + '.json'),
  )
  return g
}
function spent(file: string, g: z.infer<typeof allDrafts>) {
  return g.entries.every((e) => {
    const r = draftReceipt(file, e.target)
    if (!present(r)) return false
    identity(r, false)
    check(readFileSync(r, 'utf8') === e.target + '\n')
    return true
  })
}
function compatible(store: string, key: string) {
  for (const suffix of ['.json', '.worktree.json', '.revision.json'])
    check(!present(join(store, key + suffix)))
  const old = join(store, key + '.draft.json')
  if (present(old)) check(spent(old, readDraft(old, dirname(store), key)))
}
export function activeBatch(home: string, spec: Scope) {
  const e = forWriter(home, spec)
  if (!e) return
  const key = e.p.binding
  const files = readdirSync(e.store).filter(
    (s) => s.startsWith(key + '.batch-') && s.endsWith('.json'),
  )
  let active: string | undefined
  for (const f of files) {
    const file = join(e.store, f)
    const g = readDraft(file, home, key)
    if (Date.now() >= g.expires || spent(file, g)) continue
    check(g.version === 5 && !active && g.policy === e.seal)
    compatible(e.store, key)
    active = file
  }
  return active
}
export function draftTurnKey(home: string, spec: Scope) {
  const c = forChief(home, spec)
  if (c) return c.seal
  const e = forWriter(home, spec)
  if (!e) return
  const file = activeBatch(home, spec)
  return file
    ? sha(JSON.stringify([e.seal, identity(file, false), sha(readFileSync(file))]))
    : e.seal
}

// The ordinary message transport remains authoritative. Preparing a dispatch neither
// creates the workspace nor gives the recipient a tool. The delivered manifest must
// match its host receipt, its sender's enrollment and the actual recipient.
export function draftDispatch(home: string, spec: Scope) {
  const enrolled = forChief(home, spec)
  if (!enrolled) return
  return (threadId: string, text: string, request: unknown) => {
    const e = forChief(home, spec)
    check(e && e.seal === enrolled.seal && sha(threadId) === e.p.thread)
    check(text.trim() && !text.includes(marker))
    check(e.p.registration === registration(home, spec))
    const guard = beginLocalGovernance(home, spec)
    check(guard?.mode === 'reuse' && guard.readOnly && guard.count === 1)
    const batch = checkBatch(e.p, request)
    const envelope = JSON.stringify({ serial: randomUUID(), batch })
    const dispatch = sha(envelope)
    const offer = {
      version: 1,
      policy: e.seal,
      binding: e.p.binding,
      dispatch,
      expires: Date.now() + lifetime,
    }
    guard.verify()
    publish(join(e.store, dispatch + '.offer.json'), offer)
    return text + '\n\n' + marker + envelope + '\n'
  }
}

function workspace(home: string, spec: Scope, e: Enrollment) {
  const dirs = ['teammates', spec.teammate.id, 'threads', spec.sessionId, 'work']
  let path = home
  for (const dir of dirs) {
    check(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(dir) && !reserved.test(dir))
    path = join(path, dir)
    identity(path, true)
  }
  check(identity(path, true) === e.workspace)
  return path
}
function offer(home: string, spec: Scope, dispatch: string) {
  const e = forWriter(home, spec)
  check(e && /^[a-f0-9]{64}$/.test(dispatch))
  const file = join(e.store, dispatch + '.offer.json')
  const o = offerSchema.parse(regularJSON(file))
  check(o.policy === e.seal && o.dispatch === dispatch && o.binding === e.p.binding)
  check(Date.now() < o.expires && o.expires <= Date.now() + lifetime)
  return { e, o, witness: sha(JSON.stringify([identity(file, false), o])) }
}
export function verifyFresh(home: string, spec: Scope, g: z.infer<typeof fresh>, path: string) {
  const { e, o, witness } = offer(home, spec, g.dispatch)
  check(
    g.policy === e.seal &&
      g.expires === o.expires &&
      g.witness === witness &&
      g.registration === e.p.registration,
  )
  compatible(e.store, g.binding)
  const work = workspace(home, spec, e.p)
  let dir = work
  for (const part of relative(work, dirname(path)).split(sep)) {
    dir = join(dir, part)
    check(g.dirs.includes(identity(dir, true)))
  }
}
export function receiveDraft(home: string, spec: Scope, text: string) {
  if (!text.includes(marker)) return
  const e = forWriter(home, spec)
  if (!e) return
  const chunks = text.split(marker)
  check(chunks.length === 2)
  const envelope = chunks[1]!.split(/\r?\n/, 1)[0]!
  const dispatch = sha(envelope)
  const { o, witness } = offer(home, spec, dispatch)
  const parsed = z
    .object({ serial: z.string().uuid(), batch: batchSchema })
    .strict()
    .parse(JSON.parse(envelope))
  const b = checkBatch(e.p, parsed.batch)
  const key = e.p.binding
  const guard = beginLocalGovernance(home, spec)
  check(guard?.mode === 'reuse' && guard.count === 1 && !guard.readOnly)
  const verify = () => {
    check(witness === offer(home, spec, dispatch).witness)
    check(e.p.registration === registration(home, spec))
    compatible(e.store, key)
    guard.verify()
    return workspace(home, spec, e.p)
  }
  const work = verify()
  const task = join(work, b.folder)
  const targets = b.files.map((rel) => {
    const path = join(task, ...rel.split('/'))
    draftParts(home, spec, path)
    return path
  })
  const file = join(e.store, key + '.batch-' + dispatch + '.json')
  // Exclusive publication per binding. No stale lock is ever silently cleared.
  const lock = join(e.store, key + '.issuing')
  const fd = openSync(lock, 'wx', 0o600)
  try {
    if (present(file)) {
      const g = readDraft(file, home, key)
      check(
        g.version === 5 &&
          g.witness === witness &&
          g.policy === e.seal &&
          g.task === identity(task, true),
      )
      check(!spent(file, g) && activeBatch(home, spec) === file)
      check(
        g.entries.length === targets.length &&
          g.entries.every(
            (row, i) =>
              row.target === sha(canonical(targets[i]!)) &&
              row.folder === identity(dirname(targets[i]!), true),
          ),
      )
      for (const path of targets) verifyFresh(home, spec, g, path)
      return g.entries.length
    }
    check(!activeBatch(home, spec) && !present(task))
    const folders = new Set<string>([task])
    for (const path of targets) {
      let folder = dirname(path)
      while (folder !== task) {
        folders.add(folder)
        folder = dirname(folder)
      }
    }
    const pinned = new Map<string, string>([[work, e.p.workspace]])
    for (const dir of [...folders].sort((a, b) => a.length - b.length)) {
      check(
        verify() === work &&
          identity(dirname(dir), true) === pinned.get(dirname(dir)) &&
          !present(dir),
      )
      mkdirSync(dir, { mode: 0o700 })
      pinned.set(dir, identity(dir, true))
    }
    check(verify() === work && targets.every((path) => !present(path)))
    for (const [folder, seal] of pinned) check(identity(folder, true) === seal)
    const entries = targets.map((path) => ({
      target: sha(canonical(path)),
      folder: pinned.get(dirname(path))!,
    }))
    const grant = fresh.parse({
      version: 5,
      binding: key,
      dispatch,
      policy: e.seal,
      registration: e.p.registration,
      witness,
      expires: o.expires,
      task: pinned.get(task),
      dirs: [...folders].map((v) => pinned.get(v)),
      entries,
    })
    publish(file, grant)
    check(activeBatch(home, spec) === file)
    return entries.length
  } finally {
    closeSync(fd)
    unlinkSync(lock)
  }
}

export function draftNote(home: string, spec: Scope) {
  const c = forChief(home, spec)
  if (c)
    return '已登记的原作者在原线程继续同系列已授权新稿时，用 message_thread 的 draftBatch 随派单传入新批目录名和逐项相对路径。只用本次明确批准的清单，禁止推测、跨任务或用于覆盖。由本机在原作者收到后校验；以逐项预检和创建回执为准，不能用行动工单的完成回复替代授权。'
  if (activeBatch(home, spec))
    return '当前批次已绑定本机受管新建工具 local_create_approved_file。只对原清单中的绝对路径先 inspect 再 create。每件一次，按回执核对。禁止另建辅助文件、覆盖或改配置。任何拒绝立即停止并报告。'
}
