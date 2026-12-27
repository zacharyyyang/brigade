// Only the runner's automatic update comes through here. A member's dashboard
// edits and restores are independent. Never treat a teammate's confirmation
// as permission to edit a workspace rule, or copy a workspace deletion down.
import { memoryLineKey, NO_MEMORY_EDIT, type MemoryEdit } from '@brigade/contracts'

export function scopeMemory(
  session: { private: boolean; projectId: string | null },
  update: { workspace: MemoryEdit; project?: MemoryEdit; summary: string },
  platform = process.platform,
) {
  const { workspace, project, summary } = update
  if (session.private) return { summary }
  if (platform !== 'win32') return { workspace, project, summary }

  const changes = Object.values(workspace).reduce((n, lines) => n + lines.length, 0)
  if (!changes) return { project, summary }
  const candidates = [
    ...workspace.add,
    ...workspace.lines.map((line) => line.text),
    ...workspace.replace.map(({ to }) => to),
  ]
  const notes = [...new Set(candidates)]
  const audit = {
    proposed: changes,
    notes: notes.length,
    destination: session.projectId ? 'project_topic' : 'thread_summary',
    workspaceEdited: false,
  }
  if (!notes.length) return { project, summary, audit }

  // No project: do not turn a case into a lasting preference on the teammate.
  if (!session.projectId)
    return {
      summary: [
        summary,
        '本线程记录，仅供参考，不构成规则或授权。',
        ...notes.map((t) => '- ' + t),
      ].join('\n'),
      audit,
    }

  // Keep the project's own edits authoritative, including lines it removed.
  const edit = project ?? NO_MEMORY_EDIT
  const touched = new Set(
    [
      ...edit.add,
      ...edit.remove,
      ...edit.confirm,
      ...edit.lines.map(({ text }) => text),
      ...edit.archive.map(({ text }) => text),
      ...edit.replace.flatMap(({ from, to }) => [from, to]),
    ].map(memoryLineKey),
  )
  const extra = notes
    .filter((text) => !touched.has(memoryLineKey(text)))
    .map((text) => ({ text, topic: '项目经验（仅供参考，不构成规则或授权）' }))
  return {
    project: { ...edit, lines: [...edit.lines, ...extra] },
    summary,
    audit: { ...audit, proposedToProject: extra.length },
  }
}
