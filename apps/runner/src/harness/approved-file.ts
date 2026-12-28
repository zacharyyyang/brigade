import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { jsonSchema, tool, type Tool } from 'ai'
import { z } from 'zod'
import type { ThreadSpec } from '@brigade/contracts'
import { isReadOnlyRole } from './claude-settings.js'
import { beginLocalGovernance } from './local-governance.js'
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

export function approvedFileTool(spec: Scope, home: string): Tool | undefined {
  const key = binding(spec)
  if (!key) return
  const grant = join(home, 'local-file-grants', key + '.json')
  if (!lstatSync(grant, { throwIfNoEntry: false })) return
  return tool({
    description:
      'Inspect or create the single operator-authorized new Python file in the original task directory. Use the exact absolute path. Only for create, include the complete UTF-8 content. No overwrite, edit, execution or publication. Never retry a refusal.',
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
        const id = identity(folder, true)
        const fd = await open(path, 'wx+', 0o600)
        try {
          const verify = async (size: number) => {
            const s = await fd.stat({ bigint: true })
            identity(path, false)
            const t = lstatSync(path, { bigint: true })
            check(s.ino === t.ino && s.dev === t.dev && s.nlink === 1n && s.size === BigInt(size))
            check(id === identity(folder, true))
            authorize(home, spec, key, path)
          }
          await verify(0)
          step = 'writing'
          await fd.writeFile(data)
          await fd.sync()
          step = 'readback'
          await verify(data.length)
          const bytes = Buffer.alloc(data.length)
          check((await fd.read(bytes, 0, data.length, 0)).bytesRead === data.length)
          check(bytes.equals(data))
          await verify(data.length)
          guard.verify()
          return {
            status: 'created',
            bytes: bytes.length,
            sha256: sha(bytes),
            lines: content.split(/\r\n|\r|\n/).length - Number(/[\r\n]$/.test(content)),
          }
        } finally {
          await fd.close()
        }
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
