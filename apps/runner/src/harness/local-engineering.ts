import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { tool, jsonSchema, type Tool } from 'ai'
import { z } from 'zod'
import type { ThreadSpec } from '@brigade/contracts'
import { isReadOnlyRole } from './claude-settings.js'
import { protectBeforeWrite } from './write-protection.js'
import { approvedFileTool, approvedRevisionTool } from './approved-file.js'
import { isolatedReviewer, reviewWorkspaceTool } from './local-review.js'
import { rootRepositories } from './local-governance.js'
import {
  commitLocalWorktree,
  prepareLocalWorktree,
  includeLocalWorktree,
  registeredLocalScope,
  statusLocalWorktree,
  localRepositoryCatalog as catalog,
  type LocalWorktreeContext,
} from '../local-worktrees.js'

// Controlled locally, outside task prompts. A project description, ticket text or
// tool input cannot supply a trusted checkout path, branch, or release permission.
const digest = (id: string) => createHash('sha256').update(id).digest('hex')
type Entry = z.infer<typeof catalog>['repositories'][number]
type LocalSpec = Pick<
  ThreadSpec,
  | 'sessionId'
  | 'parent'
  | 'tree'
  | 'project'
  | 'teammate'
  | 'pass'
  | 'side'
  | 'playbook'
  | 'private'
>
const paths = z.array(z.string().trim().min(1)).min(1).max(256)
const gitInput = z
  .object({
    action: z.enum(['list', 'prepare', 'status', 'include', 'checkpoint']),
    name: z.string().optional(),
    scope: paths.optional(),
    files: paths.optional(),
    preserveIgnored: z.boolean().optional(),
    message: z.string().trim().min(1).max(1024).optional(),
    verification: z.string().trim().min(1).max(1024).optional(),
  })
  .strict()

// A policy file is an explicit installation opt-in. No policy means that only
// the existing per-task grants apply. A malformed policy must stop the action.
const rolePolicy = z
  .object({
    version: z.literal(1),
    managedCheckpointActors: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1),
  })
  .strict()
async function canCheckpointAsBuilder(home: string, teammate: string | undefined) {
  if (!teammate) return false
  const path = join(home, 'local-checkpoint-roles.json')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid local checkpoint policy file')
  const roles = rolePolicy.parse(JSON.parse(await readFile(path, 'utf8')))
  return roles.managedCheckpointActors.includes(digest(teammate))
}

// Track the lifetime of each local writing turn, including while its CLI is busy.
// A sibling may still be editing even if Git currently reports no changed files.
const writers = new Map<string, Set<symbol>>()
export function enterLocalWritingTurn(spec: LocalSpec) {
  const root = spec.tree?.rootId
  if (
    !root ||
    !spec.project ||
    spec.private ||
    spec.pass ||
    spec.playbook ||
    spec.side ||
    isReadOnlyRole(spec.teammate.instructions)
  )
    return
  const session = Symbol()
  const active = writers.get(root) ?? new Set<symbol>()
  active.add(session)
  writers.set(root, active)
  return () => {
    active.delete(session)
    if (!active.size && writers.get(root) === active) writers.delete(root)
  }
}
const exclusive = (root: string) => (writers.get(root)?.size ?? 0) <= 1

export async function runLocalGit(
  home: string,
  root: string,
  project: string,
  input: z.infer<typeof gitInput>,
  teammate?: string,
) {
  const op = gitInput.parse(input)
  const source = join(home, 'local-repositories.json')
  const st = lstatSync(source)
  if (!st.isFile() || st.nlink !== 1) throw new Error('Invalid local repository catalog')
  const cfg = catalog.parse(JSON.parse(await readFile(source, 'utf8')))
  const { entries, task } = rootRepositories(cfg, root, project)
  const key = digest(root)
  const projectWriter = !task && (await canCheckpointAsBuilder(home, teammate))
  const external = (e: Entry) => e.existingRoots.includes(key)
  const allowed = (e: Entry) =>
    !task && !external(e) && !e.reuseOnly && (e.commitRoots.includes(key) || projectWriter)
  const inspect = async (e: Entry) => {
    const scope = external(e) ? null : await registeredLocalScope(home, root, e.repo, e.baseBranch)
    const mode = external(e) ? 'external' : scope ? 'managed' : 'available'
    return {
      name: e.name,
      base: e.baseBranch,
      mode,
      existing: mode !== 'available',
      scope,
      allowCommit: allowed(e),
    }
  }
  if (op.action === 'list') return Promise.all(entries.map(inspect))
  if (!op.name) throw new Error('Provide the exact registered repository name from list')
  const matches = entries.filter((e) => e.name === op.name)
  if (matches.length !== 1 || !matches[0])
    throw new Error(
      'Expected one registered repository for this project. Check list. No permissions were requested.',
    )
  const e = matches[0]
  if (external(e)) {
    if (op.action === 'checkpoint')
      throw new Error('External checkout: this tool cannot commit in an external working directory')
    return {
      ...(await inspect(e)),
      prepared: false,
      next: 'reuse_existing_checkout',
      note: 'Use the original task working directory. No new worktree was created. No local commit grant for an external checkout.',
    }
  }
  const ctx = (paths: string[]): LocalWorktreeContext => ({
    home,
    rootTaskId: root,
    policy: {
      repo: e.repo,
      baseBranch: e.baseBranch,
      paths,
      allowCommit: allowed(e),
      preserveIgnored:
        op.preserveIgnored === true && (op.action === 'prepare' || op.action === 'include'),
      filesOnly: !e.commitRoots.includes(key),
    },
  })
  if (op.action === 'include') {
    if (!op.files || op.scope)
      throw new Error(
        'include takes files, not scope. Specify exact tracked read-only dependencies at current HEAD.',
      )
    const result = await includeLocalWorktree(ctx(op.files), () => exclusive(root))
    return { ...result, mode: 'managed', prepared: true, allowCommit: allowed(e) }
  }
  if (op.action === 'prepare') {
    if (!op.scope)
      throw new Error(
        'prepare requires the exact scope for this task. Supply files or directories, not a permission request.',
      )
    const info = await prepareLocalWorktree(ctx(op.scope), () => exclusive(root))
    return { ...info, mode: 'managed', prepared: true, allowCommit: allowed(e) }
  }
  if (op.action === 'status') {
    const current = await inspect(e)
    if (!current.scope) return { ...current, prepared: false, next: 'prepare_with_scope' }
    const status = await statusLocalWorktree(ctx(current.scope))
    return { ...current, ...status, prepared: true }
  }
  if (!allowed(e))
    throw new Error(
      'No local checkpoint grant for this role and task. This does not affect preparation or local review.',
    )
  if (!op.files || !op.message)
    throw new Error('checkpoint requires the exact tested files and a commit message')
  const registered = await registeredLocalScope(home, root, e.repo, e.baseBranch)
  if (!registered) throw new Error('No managed checkout. Prepare this task first.')
  if (op.scope && JSON.stringify([...new Set(op.scope)].sort()) !== JSON.stringify(registered))
    throw new Error(
      'Checkpoint scope differs from the current registration. Read status and verify the tested files.',
    )
  if (!exclusive(root))
    throw new Error(
      'Another writer is active on this task. Finish the sibling turn before checkpointing.',
    )
  if (!e.commitRoots.includes(key) && !op.verification?.trim())
    throw new Error(
      'Builder checkpoint requires the successful verification summary for these files',
    )
  return commitLocalWorktree(ctx(registered), { paths: op.files, message: op.message })
}

export function localEngineeringTools(
  spec: LocalSpec,
  home: string,
  cwd: string,
): Record<string, Tool> {
  if (isolatedReviewer(spec)) return { local_review_workspace: reviewWorkspaceTool(spec) }
  if (spec.pass || spec.playbook || spec.side || isReadOnlyRole(spec.teammate.instructions))
    return {}
  const out: Record<string, Tool> = {
    local_write_baseline: tool({
      description:
        'Protect existing files before an authorized edit, script, shell write or patch. Use exact absolute paths. Returns only status and digests per file. Never copy again for this baseline.',
      inputSchema: jsonSchema<{ paths: string[] }>({
        type: 'object',
        additionalProperties: false,
        required: ['paths'],
        properties: {
          paths: {
            type: 'array',
            minItems: 1,
            maxItems: 256,
            items: { type: 'string', minLength: 1 },
          },
        },
      }),
      execute: async (input) => {
        const files = paths.parse(input.paths)
        if (!files.every((p) => isAbsolute(p))) throw new Error('Use absolute file paths')
        return protectBeforeWrite(files, cwd, join(home, 'write-protection'))
      },
    }),
  }
  const project = spec.project?.id
  const root = spec.tree?.rootId
  if (!project || !root || spec.private) return out
  const access = {
    granted: () => canCheckpointAsBuilder(home, spec.teammate.id),
    exclusive: () => exclusive(root),
  }
  const creation = approvedFileTool(spec, home, access)
  if (creation) out.local_create_approved_file = creation
  const revision = approvedRevisionTool(spec, home, access)
  if (revision) out.local_revise_approved_file = revision
  out.local_git_workspace = tool({
    description:
      'Local Git only. List shows external (reuse original task checkout), managed (registered) or available. Status needs only name and reads the verified current scope. Prepare takes name and the authorized scope, refreshing a clean integrated tree for a new scope. Use include with exact files for same-revision read-only dependencies, preserving existing edits. For prepare or include with existing ignored output directories set preserveIgnored=true to preserve and verify them. Never manually remove outputs. Scope changes and busy checkouts are not permission failures. Checkpoint only authorized, tested files with a verification summary. No network, PR, merge or release.',
    inputSchema: jsonSchema<z.infer<typeof gitInput>>({
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'prepare', 'status', 'include', 'checkpoint'] },
        name: { type: 'string', description: 'Registered name from list.' },
        scope: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description:
            'Exact repository-relative files or directories for this task. No glob or repository root.',
        },
        preserveIgnored: {
          type: 'boolean',
          description:
            'Explicitly preserve existing Git-ignored output directories in place across prepare or include. Ordinary untracked files are never eligible.',
        },
        files: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description:
            'Exact tested files for checkpoint, or exact tracked dependencies for include.',
        },
        message: { type: 'string' },
        verification: {
          type: 'string',
          description:
            'Successful checks for the requested files. Required for a Builder role checkpoint.',
        },
      },
    }),
    execute: (input) => runLocalGit(home, root, project, input, spec.teammate.id),
  })
  return out
}
