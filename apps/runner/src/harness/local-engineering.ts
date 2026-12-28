import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { tool, jsonSchema, type Tool } from 'ai'
import { z } from 'zod'
import type { ThreadSpec } from '@brigade/contracts'
import { isReadOnlyRole } from './claude-settings.js'
import { protectBeforeWrite } from './write-protection.js'
import { approvedFileTool } from './approved-file.js'
import { rootRepositories } from './local-governance.js'
import {
  commitLocalWorktree,
  ensureLocalWorktree,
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
    action: z.enum(['list', 'prepare', 'status', 'checkpoint']),
    name: z.string().optional(),
    scope: paths.optional(),
    files: paths.optional(),
    message: z.string().trim().min(1).max(1024).optional(),
  })
  .strict()

export async function runLocalGit(
  home: string,
  root: string,
  project: string,
  input: z.infer<typeof gitInput>,
) {
  const op = gitInput.parse(input)
  const cfg = catalog.parse(
    JSON.parse(await readFile(join(home, 'local-repositories.json'), 'utf8')),
  )
  const { entries } = rootRepositories(cfg, root, project)
  const key = digest(root)
  const allowed = (entry: Entry) => entry.commitRoots.includes(key)
  if (op.action === 'list')
    return entries.map((e) => ({
      name: e.name,
      base: e.baseBranch,
      existing: e.existingRoots.includes(key),
      allowCommit: allowed(e),
    }))
  const match = entries.filter((t) => t.name === op.name)
  if (match.length !== 1 || !match[0] || !op.scope)
    throw new Error('Expected one registered repository and an explicit file scope')
  const e = match[0]
  if (e.existingRoots.includes(key))
    throw new Error(
      'This task already has an external checkout. Reuse its existing working directory.',
    )
  const ctx: LocalWorktreeContext = {
    home,
    rootTaskId: root,
    policy: {
      repo: e.repo,
      baseBranch: e.baseBranch,
      paths: op.scope,
      allowCommit: allowed(e),
    },
  }
  if (op.action === 'prepare') return ensureLocalWorktree(ctx)
  if (op.action === 'status') return statusLocalWorktree(ctx)
  if (!allowed(e) || !op.files || !op.message)
    throw new Error('Checkpoint requires a local task grant, tested files and a commit message')
  return commitLocalWorktree(ctx, { paths: op.files, message: op.message })
}

export function localEngineeringTools(
  spec: LocalSpec,
  home: string,
  cwd: string,
): Record<string, Tool> {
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
  const creation = approvedFileTool(spec, home)
  if (creation) out.local_create_approved_file = creation
  out.local_git_workspace = tool({
    description:
      'Local Git for registered project repos. List before use. Existing means reuse the task checkout. Prepare only for authorized isolated work, using the same scope throughout the task. Status checks it. Checkpoint only tested changes with an explicit task grant. No network, merges or deletion.',
    inputSchema: jsonSchema<z.infer<typeof gitInput>>({
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'prepare', 'status', 'checkpoint'] },
        name: { type: 'string', description: 'Registered name from list.' },
        scope: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description:
            'Exact repository-relative files or directories for this task. No glob or repository root.',
        },
        files: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Tested subset for checkpoint.',
        },
        message: { type: 'string' },
      },
    }),
    execute: (input) => runLocalGit(home, root, project, input),
  })
  return out
}
