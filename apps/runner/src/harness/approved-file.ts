import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readProtectedVersion } from './private-snapshots.js'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { jsonSchema, tool, type Tool } from 'ai'
import { z } from 'zod'
import type { ThreadSpec } from '@brigade/contracts'
import { isReadOnlyRole } from './claude-settings.js'
import { beginLocalGovernance, rootRepositories } from './local-governance.js'
import {
  localRepositoryCatalog,
  registeredLocalScope,
  withRegisteredRecord,
} from '../local-worktrees.js'
import { protectBeforeWrite } from './write-protection.js'

// A local operator can authorize one named new source file in an existing, attested
// task folder. This is a separate Runner capability. CLI config denials never change.
type Scope = Pick<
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
const permission = z
  .object({
    version: z.literal(1),
    binding: digest,
    target: digest,
    folder: digest,
    witness: digest,
  })
  .strict()
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('inspect'), file_path: z.string().min(1) }).strict(),
  z
    .object({
      action: z.literal('create'),
      file_path: z.string().min(1),
      content: z.string().min(1).max(1048576),
    })
    .strict(),
])
const canonical = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s)

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('File creation denied')
}

function binding(spec: Scope) {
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

function identity(path: string, directory: boolean) {
  const st = lstatSync(path, { bigint: true })
  check(!st.isSymbolicLink() && canonical(realpathSync.native(path)) === canonical(path))
  check(directory ? st.isDirectory() : st.isFile() && st.nlink === 1n)
  return sha([canonical(path), st.dev, st.ino, st.birthtimeNs].join('|'))
}

function authorize(home: string, spec: Scope, key: string, path: string) {
  check(binding(spec) === key && isAbsolute(home) && resolve(home) === home)
  const store = join(home, 'local-file-grants')
  const file = join(store, key + '.json')
  identity(home, true)
  identity(store, true)
  identity(file, false)
  const grant = permission.parse(JSON.parse(readFileSync(file, 'utf8')))
  check(grant.binding === key && grant.target === sha(canonical(path)))
  check(isAbsolute(path) && normalize(path) === path && !/[\0\r\n]/.test(path))
  const parts = relative(home, path).split(sep)
  check(parts.length === 7 && parts[0] === 'teammates' && parts[2] === 'threads')
  check(parts.slice(0, 6).every((v) => /^[a-zA-Z0-9_-]{1,100}$/.test(v)))
  check(/^[a-zA-Z0-9_-]{1,80}\.py$/.test(parts[6]!))
  check(parts.every((v) => !/^(con|aux|prn|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(v)))
  check(join(home, ...parts) === path)
  let folder = home
  for (const segment of parts.slice(0, 5)) {
    folder = join(folder, segment)
    identity(folder, true)
  }
  check(folder === dirname(dirname(path)) && grant.folder === identity(folder, true))
  const docs = readdirSync(folder).filter((name) => /^[a-zA-Z0-9_-]{1,80}\.json$/.test(name))
  check(docs.length === 1)
  const witness = join(folder, docs[0]!)
  identity(witness, false)
  check(grant.witness === sha(readFileSync(witness)))
  const guard = beginLocalGovernance(home, spec)
  check(guard && guard.mode === 'reuse' && !guard.readOnly && guard.count === 1)
  return guard
}

async function createVerified(
  path: string,
  data: Buffer,
  content: string,
  verifyGrant: () => Promise<void>,
  stage: (name: string) => void,
) {
  const folder = dirname(path)
  const id = identity(folder, true)
  const fd = await open(path, 'wx+', 0o600)
  try {
    const verify = async (size: number) => {
      const s = await fd.stat({ bigint: true })
      identity(path, false)
      const t = lstatSync(path, { bigint: true })
      check(s.ino === t.ino && s.dev === t.dev && s.nlink === 1n && s.size === BigInt(size))
      check(id === identity(folder, true))
      await verifyGrant()
    }
    await verify(0)
    stage('writing')
    await fd.writeFile(data)
    await fd.sync()
    stage('readback')
    await verify(data.length)
    const bytes = Buffer.alloc(data.length)
    check((await fd.read(bytes, 0, data.length, 0)).bytesRead === data.length)
    check(bytes.equals(data))
    await verify(data.length)
    return {
      status: 'created',
      bytes: bytes.length,
      sha256: sha(bytes),
      lines: content.split(/\r\n|\r|\n/).length - Number(/[\r\n]$/.test(content)),
    }
  } finally {
    await fd.close()
  }
}

type BuilderAccess = { granted: () => Promise<boolean>; exclusive: () => boolean }
const managedPermission = permission.extend({
  version: z.literal(2),
  repository: digest,
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  expires: z.number().int().positive(),
})

// The grant is installed by the local operator, never supplied by a thread.
// Bind the assignment, registration, parent directory and exact new document.
async function managedDocument(
  spec: Scope,
  home: string,
  key: string,
  access: BuilderAccess,
  op: z.infer<typeof input>,
  stage: (name: string) => void,
) {
  const root = spec.tree!.rootId
  const project = spec.project!.id
  const path = op.file_path
  const store = join(home, 'local-file-grants')
  const file = join(store, key + '.worktree.json')
  const used = file + '.used'
  check(spec.teammate.kind === 'teammate' && binding(spec) === key && resolve(home) === home)
  check(isAbsolute(path) && normalize(path) === path && !/[\0\r\n]/.test(path))
  if (process.platform === 'win32') check(/^C:\\/i.test(home))
  const parts = relative(home, path).split(sep)
  check(
    parts.length === 5 &&
      parts[0] === 'local-worktrees' &&
      /^[0-9a-f]{24}$/.test(parts[1]!) &&
      parts[2] === 'docs' &&
      parts[3] === 'batches' &&
      /^[a-zA-Z0-9_-]{1,180}\.md$/.test(parts[4]!) &&
      path === join(home, ...parts),
  )
  const readGrant = () => {
    identity(home, true)
    identity(store, true)
    identity(file, false)
    const g = managedPermission.parse(JSON.parse(readFileSync(file, 'utf8')))
    check(g.binding === key && g.target === sha(canonical(path)) && Date.now() < g.expires)
    let parent = home
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      identity(parent, true)
    }
    check(identity(parent, true) === g.folder)
    return g
  }
  const grant = readGrant()
  const lookup = () => {
    const catalog = join(home, 'local-repositories.json')
    identity(catalog, false)
    const cfg = localRepositoryCatalog.parse(JSON.parse(readFileSync(catalog, 'utf8')))
    const { entries, task } = rootRepositories(cfg, root, project)
    const matches = entries.filter((e) => sha(e.name) === grant.repository)
    const entry = matches[0]
    check(!task && matches.length === 1 && entry && !entry.reuseOnly)
    check(!entry.existingRoots.includes(sha(root)))
    if (process.platform === 'win32') check(/^C:\\/i.test(entry.repo))
    return entry
  }
  const entry = lookup()
  let consumed = false
  const authorizeNow = async () => {
    check(await access.granted())
    check(access.exclusive() && binding(spec) === key && spec.teammate.kind === 'teammate')
    check(JSON.stringify(readGrant()) === JSON.stringify(grant))
    check(JSON.stringify(lookup()) === JSON.stringify(entry))
    check(!lstatSync(join(store, key + '.json'), { throwIfNoEntry: false }))
    if (!consumed) check(!lstatSync(used, { throwIfNoEntry: false }))
    else {
      identity(used, false)
      check(readFileSync(used, 'utf8') === grant.target + '\n')
    }
  }
  await authorizeNow()
  stage('registration')
  const { repo, baseBranch } = entry
  const paths = await registeredLocalScope(home, root, repo, baseBranch)
  check(paths)
  return withRegisteredRecord(
    {
      home,
      rootTaskId: root,
      policy: { repo, baseBranch, paths, allowCommit: true, filesOnly: true },
    },
    { path, head: grant.head, registration: grant.witness, action: op.action },
    async (recheck) => {
      stage('write protection')
      const [proof] = await protectBeforeWrite([path], home, join(home, 'write-protection'))
      check(proof?.status === 'new')
      await authorizeNow()
      if (op.action === 'inspect') return { status: 'authorized-new', sha256: grant.target }
      const data = Buffer.from(op.content, 'utf8')
      check(data.toString('utf8') === op.content && !op.content.includes('\0'))
      stage('exclusive creation')
      await recheck()
      await authorizeNow()
      // Consume once, even if the Builder later removes the document before a checkpoint.
      writeFileSync(used, grant.target + '\n', { flag: 'wx', mode: 0o600 })
      consumed = true
      await authorizeNow()
      return createVerified(path, data, op.content, authorizeNow, stage)
    },
  )
}

// A writer has no ambient access to settings or other sessions. The local
// operator pins the batch, its original helper pair and every new document.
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
const draftReceipt = (file: string, target: string) => file + '.' + target + '.used'

function readDraft(file: string, home: string, key: string) {
  identity(home, true)
  identity(dirname(file), true)
  identity(file, false)
  const g = draftPermission.parse(JSON.parse(readFileSync(file, 'utf8')))
  check(g.binding === key && new Set(g.entries.map((e) => e.target)).size === g.entries.length)
  return g
}

async function draftDocument(
  spec: Scope,
  home: string,
  key: string,
  file: string,
  op: z.infer<typeof input>,
  stage: (name: string) => void,
) {
  const path = op.file_path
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
  const task = join(home, ...parts.slice(0, 6))
  const target = sha(canonical(path))
  const receipt = draftReceipt(file, target)
  const grant = readDraft(file, home, key)
  const entry = grant.entries.find((e) => e.target === target)
  check(entry)
  const guard = beginLocalGovernance(home, spec)
  check(guard && guard.mode === 'reuse' && guard.count === 1 && !guard.readOnly)
  let consumed = false
  const verify = async () => {
    check(spec.teammate.kind === 'teammate' && binding(spec) === key)
    check(
      Date.now() < grant.expires &&
        JSON.stringify(readDraft(file, home, key)) === JSON.stringify(grant),
    )
    for (const suffix of ['.json', '.worktree.json'])
      check(!present(join(dirname(file), key + suffix)))
    const catalog = join(home, 'local-repositories.json')
    identity(catalog, false)
    const cfg = localRepositoryCatalog.parse(JSON.parse(readFileSync(catalog, 'utf8')))
    const route = rootRepositories(cfg, spec.tree!.rootId, spec.project!.id)
    check(sha(JSON.stringify([route.task, route.entries])) === grant.registration)
    guard.verify()
    let parent = home
    for (const v of parts.slice(0, -1)) {
      parent = join(parent, v)
      identity(parent, true)
    }
    check(identity(task, true) === grant.task && identity(parent, true) === entry.folder)
    const build = join(task, '_build')
    const folderId = identity(build, true)
    const files = readdirSync(build).sort()
    check(
      files.length === 2 &&
        files.some((f) => f.endsWith('.py')) &&
        files.some((f) => f.endsWith('.json')),
    )
    const original = files.map((f) => {
      const helper = join(build, f)
      return [identity(helper, false), sha(readFileSync(helper))]
    })
    check(sha(JSON.stringify([folderId, original])) === grant.witness)
    if (!consumed) check(!present(receipt))
    else {
      identity(receipt, false)
      check(readFileSync(receipt, 'utf8') === target + '\n')
    }
  }
  await verify()
  stage('write protection')
  check(!present(path))
  const [proof] = await protectBeforeWrite([path], home, join(home, 'write-protection'))
  check(proof?.status === 'new' && !present(path))
  await verify()
  if (op.action === 'inspect') return { status: 'authorized-new', sha256: target }
  stage('draft content')
  const body = op.content.replace(/^\ufeff/u, '')
  check(body.trim() && !body.includes('\0') && !body.startsWith('\ufeff'))
  if (leaf.endsWith('.json')) {
    const value: unknown = JSON.parse(body)
    check(value !== null && typeof value === 'object')
  }
  const content = leaf.endsWith('.csv') ? '\ufeff' + body : op.content
  const data = Buffer.from(content, 'utf8')
  check(data.toString('utf8') === content && data.length <= 1048576)
  stage('exclusive creation')
  await verify()
  check(!present(path))
  writeFileSync(receipt, target + '\n', { flag: 'wx', mode: 0o600 })
  consumed = true
  await verify()
  return createVerified(path, data, content, verify, stage)
}

export function approvedFileTool(
  spec: Scope,
  home: string,
  access?: BuilderAccess,
): Tool | undefined {
  const key = binding(spec)
  if (!key) return
  const grant = join(home, 'local-file-grants', key + '.json')
  const document = join(home, 'local-file-grants', key + '.worktree.json')
  const managed = !!lstatSync(document, { throwIfNoEntry: false })
  const source = !!lstatSync(grant, { throwIfNoEntry: false })
  const draft = join(home, 'local-file-grants', key + '.draft.json')
  const writing = present(draft)
  if (Number(managed) + Number(source) + Number(writing) !== 1) return
  if (writing) {
    if (spec.teammate.kind !== 'teammate') return
    const g = readDraft(draft, home, key)
    if (Date.now() >= g.expires || g.entries.every((e) => present(draftReceipt(draft, e.target))))
      return
  }
  if (
    managed &&
    (!access ||
      spec.teammate.kind !== 'teammate' ||
      lstatSync(document + '.used', { throwIfNoEntry: false }))
  )
    return
  return tool({
    description: writing
      ? 'Create only the operator-listed new documents in your own batch. Use the exact absolute file_path. Inspect each first, then create once with complete UTF-8 content. CSV is written with one UTF-8 BOM. Existing files are never edited.'
      : managed
        ? 'For this Builder only, inspect or create the single approved new Markdown record in the registered worktree. Use the exact absolute file_path. Inspect first. Create once with the full UTF-8 content. No directory rights, overwrite, automatic commit or publication. Stop on refusal.'
        : 'Inspect or create the single operator-authorized new Python file in the original task directory. Use the exact absolute path. Only for create, include the complete UTF-8 content. No overwrite, edit, execution or publication. Never retry a refusal.',
    inputSchema: jsonSchema<z.infer<typeof input>>({
      type: 'object',
      additionalProperties: false,
      required: ['action', 'file_path'],
      properties: {
        action: { type: 'string', enum: ['inspect', 'create'] },
        file_path: { type: 'string', minLength: 1 },
        content: { type: 'string', minLength: 1, maxLength: 1048576 },
      },
    }),
    execute: async (value) => {
      let step = 'authorization'
      try {
        const op = input.parse(value)
        const stage = (name: string) => {
          step = name
        }
        if (writing) return await draftDocument(spec, home, key, draft, op, stage)
        check(!present(draft))
        if (managed) {
          check(access)
          return await managedDocument(spec, home, key, access, op, stage)
        }
        const path = op.file_path
        const guard = authorize(home, spec, key, path)
        const folder = dirname(path)
        step = 'new directory'
        check(!lstatSync(folder, { throwIfNoEntry: false }))
        step = 'write protection'
        const [proof] = await protectBeforeWrite([path], home, join(home, 'write-protection'))
        check(proof?.status === 'new')
        authorize(home, spec, key, path)
        if (op.action === 'inspect') {
          guard.verify()
          return { status: 'authorized-new', sha256: sha(canonical(path)) }
        }
        const content = op.content
        const data = Buffer.from(content, 'utf8')
        check(data.toString('utf8') === content && !content.includes('\0'))
        step = 'exclusive creation'
        // A fresh, nonrecursive parent consumes this grant. Never open a pre-existing file.
        mkdirSync(folder, { mode: 0o700 })
        const result = await createVerified(
          path,
          data,
          content,
          async () => {
            authorize(home, spec, key, path)
          },
          stage,
        )
        guard.verify()
        return result
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        const reason = typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? ' ' + code : ''
        throw new Error(
          'Approved file stopped at ' + step + reason + '. Inspect before proceeding.',
        )
      }
    },
  })
}
// The operator authorizes a specific before/after pair, never a general edit.
// No text, command, glob, replacement path or additional file can be submitted.
const correction = z
  .object({
    version: z.literal(4),
    binding: digest,
    creation: digest,
    file: digest,
    before: digest,
    after: digest,
    expires: z.number().int().positive(),
    redactions: z
      .array(
        z
          .object({
            type: z.enum(['basename', 'profile']),
            line: z.number().int().positive(),
            start: z.number().int().nonnegative(),
            end: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1)
      .max(2),
    wrap: z
      .array(
        z
          .object({
            line: z.number().int().positive(),
            cuts: z.array(z.number().int().positive()).min(1).max(8),
          })
          .strict(),
      )
      .min(1)
      .max(6),
  })
  .strict()

const revisionInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('inspect'), file_path: z.string().min(1) }).strict(),
  z
    .object({
      action: z.literal('revise'),
      file_path: z.string().min(1),
      before: digest,
      after: digest,
    })
    .strict(),
])
type Correction = z.infer<typeof correction>

function reviseBytes(data: Buffer, g: Correction) {
  check(data.length <= 1048576 && sha(data) === g.before && g.before !== g.after)
  const input = data.toString('utf8')
  check(Buffer.from(input, 'utf8').equals(data) && !input.includes('\0') && !input.includes('\r'))
  const rows = input.split('\n')
  const changed = new Set<number>()
  for (const { type, line, start, end } of g.redactions) {
    check(!changed.has(line))
    changed.add(line)
    const prev = rows[line - 1]
    check(prev !== undefined && start < end && end < prev.length)
    const prefix = prev.slice(start, end)
    check(/^C:\\Users\\[^\\/:*?"<>|\r\n]+\\(?:[^\\/:*?"<>|\r\n]+\\)*$/i.test(prefix))
    check(!prefix.split('\\').some((part) => part === '.' || part === '..'))
    if (type === 'profile')
      check(
        prefix.split('\\').length === 4 &&
          prev.slice(end).startsWith('.brigade\\local-worktrees\\'),
      )
    rows[line - 1] =
      prev.slice(0, start) + (type === 'profile' ? '%USERPROFILE%\\' : '') + prev.slice(end)
  }
  for (const item of g.wrap) {
    const row = rows[item.line - 1]
    check(row && row.length > 300 && !changed.has(item.line))
    changed.add(item.line)
    let pos = 0
    const pieces: string[] = []
    for (const cut of item.cuts) {
      check(cut > pos && cut < row.length && /[，。；、]/u.test(row[cut - 1]!))
      pieces.push(row.slice(pos, cut))
      pos = cut
    }
    pieces.push(row.slice(pos))
    check(pieces.every((piece) => piece.trim() && piece.length + 2 <= 300))
    rows[item.line - 1] = pieces.join('\n  ')
  }
  const out = Buffer.from(rows.join('\n'), 'utf8')
  check(sha(out) === g.after)
  return out
}

// ReplaceFile keeps the destination's security descriptor on Windows. The
// immutable program receives only literal paths and digests over stdin. Keep
// the old handle open without FILE_SHARE_WRITE while comparing and replacing.
const swapProgram = [
  "$ErrorActionPreference = 'Stop'",
  '$p = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$share = [IO.FileShare]::Read -bor [IO.FileShare]::Delete',
  '$h = [Security.Cryptography.SHA256]::Create()',
  "function Confirm-RecordStream($f,$digest) { if ([BitConverter]::ToString($h.ComputeHash($f)).Replace('-','') -ine $digest) { throw 'Unexpected record bytes' } }",
  '$old = [IO.File]::Open($p.file, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)',
  'try {',
  '  Confirm-RecordStream $old $p.before',
  '  $next = [IO.File]::Open($p.pending, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)',
  '  try { Confirm-RecordStream $next $p.after } finally { $next.Dispose() }',
  // Windows PowerShell 5.1 coerces $null to an invalid empty backup path.
  '  [IO.File]::Replace($p.pending, $p.file, [NullString]::Value)',
  '} finally { $old.Dispose(); $h.Dispose() }',
].join('\n')

function replaceChecked(file: string, pending: string, g: Correction) {
  check(process.platform === 'win32' && /^C:\\/i.test(file) && /^C:\\/i.test(pending))
  const shell = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(
    shell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', swapProgram],
    {
      windowsHide: true,
      timeout: 20000,
      stdio: ['pipe', 'ignore', 'ignore'],
      input: JSON.stringify({ file, pending, before: g.before, after: g.after }).replace(
        /[^\x20-\x7e]/g,
        (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
      ),
    },
  )
  check(!result.error && result.status === 0)
}

export function approvedRevisionTool(
  spec: Scope,
  home: string,
  access: BuilderAccess,
): Tool | undefined {
  const key = binding(spec)
  if (!key || spec.teammate.kind !== 'teammate' || process.platform !== 'win32') return
  const store = join(home, 'local-file-grants')
  const prior = join(store, key + '.worktree.json')
  const grant = join(store, key + '.revision.json')
  const receipt = grant + '.used'
  const pending = grant + '.pending'
  if (!present(grant) || present(receipt) || !present(prior + '.used')) return
  return tool({
    description:
      'Only the original Builder can correct this already-created record. Inspect the exact absolute file_path. Check the approved line numbers, old and new digests. To apply the pinned path redaction and line wraps once, pass action revise, file_path, before and after from inspect. No free-form changes.',
    inputSchema: jsonSchema<z.infer<typeof revisionInput>>({
      type: 'object',
      required: ['action', 'file_path'],
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['inspect', 'revise'] },
        file_path: { type: 'string', minLength: 1 },
        before: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        after: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      },
    }),
    execute: async (value) => {
      let step = 'authorization'
      try {
        const op = revisionInput.parse(value)
        const path = op.file_path
        check(
          resolve(home) === home &&
            /^C:\\/i.test(home) &&
            normalize(path) === path &&
            isAbsolute(path),
        )
        const parts = relative(home, path).split(sep)
        check(
          parts.length === 5 &&
            parts[0] === 'local-worktrees' &&
            /^[0-9a-f]{24}$/.test(parts[1]!) &&
            parts[2] === 'docs' &&
            parts[3] === 'batches' &&
            /^[a-zA-Z0-9_-]{1,180}\.md$/.test(parts[4]!) &&
            path === join(home, ...parts),
        )
        const scope = () => {
          identity(home, true)
          identity(store, true)
          for (const f of [prior, prior + '.used', grant]) identity(f, false)
          check(!present(join(store, key + '.json')) && !present(join(store, key + '.draft.json')))
          const raw = readFileSync(prior)
          const old = managedPermission.parse(JSON.parse(raw.toString('utf8')))
          const g = correction.parse(JSON.parse(readFileSync(grant, 'utf8')))
          check(
            g.binding === key &&
              old.binding === key &&
              g.creation === sha(raw) &&
              Date.now() < g.expires,
          )
          check(
            old.target === sha(canonical(path)) &&
              readFileSync(prior + '.used', 'utf8') === old.target + '\n',
          )
          let dir = home
          for (const p of parts.slice(0, -1)) {
            dir = join(dir, p)
            identity(dir, true)
          }
          check(identity(dir, true) === old.folder)
          const file = join(home, 'local-repositories.json')
          identity(file, false)
          const cfg = localRepositoryCatalog.parse(JSON.parse(readFileSync(file, 'utf8')))
          const { entries, task } = rootRepositories(cfg, spec.tree!.rootId, spec.project!.id)
          const matches = entries.filter((e) => sha(e.name) === old.repository)
          const e = matches[0]
          check(
            !task &&
              matches.length === 1 &&
              e &&
              !e.reuseOnly &&
              /^C:\\/i.test(e.repo) &&
              !e.existingRoots.includes(sha(spec.tree!.rootId)),
          )
          return { old, g, entry: e }
        }
        const saved = scope()
        const { old, g, entry } = saved
        const checkBefore = async () => {
          check(await access.granted())
          check(binding(spec) === key && spec.teammate.kind === 'teammate' && access.exclusive())
          check(JSON.stringify(scope()) === JSON.stringify(saved) && !present(receipt))
          check(identity(path, false) === g.file && sha(readFileSync(path)) === g.before)
        }
        check(!present(pending))
        if (op.action === 'revise') check(g.before === op.before && g.after === op.after)
        await checkBefore()
        step = 'registration'
        const { repo, baseBranch } = entry
        const paths = await registeredLocalScope(home, spec.tree!.rootId, repo, baseBranch)
        check(paths)
        return await withRegisteredRecord(
          {
            home,
            rootTaskId: spec.tree!.rootId,
            policy: { repo, baseBranch, paths, allowCommit: true, filesOnly: true },
          },
          { path, head: old.head, registration: old.witness, action: 'revise' },
          async (recheck) => {
            await checkBefore()
            step = 'protected original'
            const vault = join(home, 'write-protection')
            const [proof] = await protectBeforeWrite([path], home, vault)
            check(
              proof &&
                (proof.status === 'saved' || proof.status === 'reused') &&
                proof.version === g.before,
            )
            const original = await readProtectedVersion(vault, proof.key, g.before)
            check(original.equals(readFileSync(path)))
            step = 'approved changes'
            const data = reviseBytes(original, g)
            const plan = {
              before: g.before,
              after: g.after,
              redact: g.redactions.map((r) => r.line),
              wrap: g.wrap,
              bytes: data.length,
              lines: data.toString('utf8').split('\n').length - Number(data.at(-1) === 10),
            }
            await recheck()
            await checkBefore()
            if (op.action === 'inspect') return { status: 'authorized-revision', ...plan }
            step = 'staging'
            writeFileSync(pending, data, { flag: 'wx', mode: 0o600, flush: true })
            const stageId = identity(pending, false)
            check(readFileSync(pending).equals(data))
            await recheck()
            await checkBefore()
            check(identity(pending, false) === stageId)
            step = 'single use'
            writeFileSync(receipt, g.before + '\n' + g.after + '\n', {
              flag: 'wx',
              mode: 0o600,
              flush: true,
            })
            check(
              identity(receipt, false) &&
                readFileSync(receipt, 'utf8') === g.before + '\n' + g.after + '\n',
            )
            check(
              access.exclusive() &&
                JSON.stringify(scope()) === JSON.stringify(saved) &&
                identity(path, false) === g.file,
            )
            step = 'conditional replace'
            replaceChecked(path, pending, g)
            step = 'readback'
            check(!present(pending) && identity(path, false) && readFileSync(path).equals(data))
            check((await readProtectedVersion(vault, proof.key, g.before)).equals(original))
            return { status: 'revised', sha256: g.after, ...plan }
          },
        )
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        throw new Error(
          'Approved revision stopped at ' +
            step +
            (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? ' ' + code : '') +
            '. Verify the file and protected original.',
        )
      }
    },
  })
}
