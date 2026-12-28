// Internal runner entry point only. The API caller must first verify that the
// root has closed and all references have ended. Never register as a model tool.
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { json } from 'node:stream/consumers'
import { z } from 'zod'
import {
  checkLocalWorktreeRemoval,
  listOwnedLocalWorktrees,
  localRepositoryCatalog,
  removeLocalWorktree,
} from './local-worktrees.js'

const input = z
  .object({
    home: z.string().refine(isAbsolute),
    rootTaskId: z.string().refine((id) => !!id.trim()),
    projectId: z.string().refine((id) => !!id.trim()),
  })
  .strict()
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

let phase = 'invalid_input'
async function retire() {
  const { home, rootTaskId, projectId } = input.parse(await json(process.stdin))
  phase = 'home_mismatch'
  const expected = process.env.BRIGADE_HOME ?? join(homedir(), '.brigade')
  if (!isAbsolute(expected) || relative(expected, home) !== '') throw new Error(phase)

  phase = 'invalid_registry'
  const contexts = await listOwnedLocalWorktrees(home, rootTaskId)
  if (!contexts.length) return 0
  phase = 'invalid_catalog'
  const file = join(home, 'local-repositories.json')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(phase)
  const catalog = localRepositoryCatalog.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))),
  )
  phase = 'registration_denied'
  const entries = catalog.repositories.filter(
    (e) => !e.reuseOnly && e.project === digest(projectId),
  )
  if (catalog.tasks?.some((t) => t.root === digest(rootTaskId))) throw new Error(phase)
  for (const { policy } of contexts) {
    const matches = entries.filter(
      (e) => !e.repo.split(/[\\/]/).includes('..') && relative(e.repo, policy.repo) === '',
    )
    const [match] = matches
    if (
      matches.length !== 1 ||
      !match ||
      match.baseBranch !== policy.baseBranch ||
      match.existingRoots.includes(digest(rootTaskId))
    )
      throw new Error(phase)
  }
  phase = 'removal_refused'
  if (contexts.length > 1) for (const ctx of contexts) await checkLocalWorktreeRemoval(ctx)
  for (const ctx of contexts) await removeLocalWorktree(ctx, { finished: true, referenced: false })
  return contexts.length
}

try {
  const removed = await retire()
  process.stdout.write(JSON.stringify({ removed }) + '\n')
} catch {
  // Never print a raw Git/validation exception; it can contain paths or IDs.
  process.stderr.write(phase + '\n')
  process.exitCode = 1
}
