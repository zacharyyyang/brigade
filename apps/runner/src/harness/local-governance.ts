import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { localRepositoryCatalog } from '../local-worktrees.js'
import { isReadOnlyRole } from './claude-settings.js'

type Catalog = ReturnType<typeof localRepositoryCatalog.parse>
type Entry = Catalog['repositories'][number]
type Context = {
  project?: { id: string } | null
  tree?: { rootId: string } | null
  teammate: { instructions?: string | null }
  private?: boolean
  side?: unknown
  playbook?: unknown
  pass?: unknown
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const normalized = (path: string) =>
  process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)

export function rootRepositories(cfg: Catalog, root: string, project: string | null) {
  const key = digest(root)
  const owner = project === null ? null : digest(project)
  const policy = cfg.tasks?.filter((t) => t.root === key)
  const listed = cfg.repositories.filter(
    (e) => e.project === owner && (!e.reuseOnly || e.existingRoots.includes(key)),
  )
  if (!policy?.length) return { entries: listed }
  const task = policy[0]
  if (policy.length !== 1 || !task || task.project !== owner)
    throw new Error('Local worktree: root assignment changed or ambiguous')
  const entries = listed.filter((e) => e.existingRoots.includes(key))
  if (
    (task.mode === 'materials') !== (entries.length === 0) ||
    entries.length !== task.names.length ||
    new Set(task.names).size !== task.names.length ||
    task.names.some((name) => entries.filter((e) => e.name === name).length !== 1) ||
    entries.some((e) => e.commitRoots.includes(key))
  )
    throw new Error('Local worktree: task bindings or grants changed')
  return { entries, task }
}

function regular(path: string, directory: boolean) {
  const s = lstatSync(path)
  if (s.isSymbolicLink() || !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1))
    throw new Error('Unexpected local Git metadata')
}

function pointer(file: string) {
  regular(file, false)
  const body = readFileSync(file, 'utf8').trimEnd()
  if (!body || /[\r\n\0]/.test(body)) throw new Error('Invalid local Git pointer')
  return body
}

// Examine Git registration records only. Do not invoke hooks, scan task contents,
// include commit IDs in the comparison, or try to repair an external checkout.
function inventory(entries: Entry[], home: string) {
  const records: string[] = []
  for (const e of entries) {
    const repo = normalized(e.repo)
    if (normalized(realpathSync.native(repo)) !== repo || /^(\\\\|\/\/)/.test(e.repo))
      throw new Error('Unexpected repository root')
    const common = join(repo, '.git')
    regular(common, true)
    regular(join(common, 'HEAD'), false)
    const worktrees = join(common, 'worktrees')
    if (!lstatSync(worktrees, { throwIfNoEntry: false })) continue
    regular(worktrees, true)
    for (const id of readdirSync(worktrees)) {
      const admin = join(worktrees, id)
      regular(admin, true)
      const file = pointer(join(admin, 'gitdir'))
      const forward = resolve(admin, file)
      if (normalized(join(dirname(forward), '.git')) !== normalized(forward))
        throw new Error('Invalid checkout name')
      regular(dirname(forward), true)
      const back = pointer(forward)
      if (
        !back.startsWith('gitdir: ') ||
        normalized(resolve(dirname(forward), back.slice(8))) !== normalized(admin)
      )
        throw new Error('Mismatched Git pointers')
      if (/^[0-9a-f]{24}$/.test(id)) {
        const managed = join(home, 'local-worktrees', id)
        if (normalized(dirname(forward)) === normalized(managed)) {
          regular(managed + '.json', false)
          const header = JSON.parse(readFileSync(managed + '.json', 'utf8'))
          if (
            header.id !== id ||
            header.repo !== repo ||
            header.branch !== 'brigade/local-' + id ||
            pointer(join(admin, 'HEAD')) !== 'ref: refs/heads/brigade/local-' + id
          )
            throw new Error('Invalid managed registration')
          continue
        }
      }
      records.push(JSON.stringify([repo, id, normalized(forward)]))
    }
  }
  return digest(JSON.stringify(records.sort()))
}

export function beginLocalGovernance(home: string, spec: Context) {
  if (!spec.tree || spec.private || spec.side || spec.playbook || spec.pass) return
  const file = join(home, 'local-repositories.json')
  const root = spec.tree.rootId
  const project = spec.project ? spec.project.id : null
  const readOnly = isReadOnlyRole(spec.teammate.instructions)
  const load = () => {
    regular(file, false)
    const cfg = localRepositoryCatalog.parse(JSON.parse(readFileSync(file, 'utf8')))
    return rootRepositories(cfg, root, project)
  }
  try {
    const { task, entries } = load()
    if (!task) return
    const snapshot = inventory(entries, home)
    const binding = JSON.stringify([task, entries])
    const scope =
      task.mode === 'materials'
        ? '资料任务。沿用原有交付目录，脚本修改前保护原版，不为资料新建仓库或工作树。'
        : '原任务必须复用已有检出。已核对的仓库为 ' + task.names.join('、') + '。不要另开工作树。'
    const role = readOnly
      ? '对原仓库、候选和业务原件只读，由原项目执行者处理授权内的改动。'
      : '修改旧文件前调用 local_write_baseline。仅改获准路径，不自动提交、推送、合并、发布或回收。'
    return {
      mode: task.mode,
      readOnly,
      count: entries.length,
      note: '【本机 Git v1.1.0 · 工作树 v1.0.0】' + scope + role,
      verify() {
        try {
          const current = load()
          if (
            JSON.stringify([current.task, current.entries]) !== binding ||
            inventory(current.entries, home) !== snapshot
          )
            throw new Error('Local worktree: task checkout changed during the turn')
        } catch {
          throw new Error(
            'Local worktree: binding or Git registration changed. Verify the original checkout before completing.',
          )
        }
      },
    }
  } catch {
    throw new Error(
      'Local worktree: cannot verify task ownership, repository configuration or Git pointers.',
    )
  }
}
