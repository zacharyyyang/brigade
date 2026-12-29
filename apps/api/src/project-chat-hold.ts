import { HTTPException } from 'hono/http-exception'
import { prisma } from './db.js'
import { featuresOfMember } from './features.js'

export const HOLD_MESSAGE =
  'Project chats are paused for this workspace. Your threads are still available.'
export async function workspaceHold(workspaceId: string) {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { projectChatsPaused: true },
  })
  return ws?.projectChatsPaused !== false
}
export async function chatHeld(workspaceId: string, memberId: string) {
  return (
    (await workspaceHold(workspaceId)) ||
    !(await featuresOfMember(memberId, workspaceId)).has('project_chat')
  )
}
export async function checkDecision(thread: {
  chatOfProjectId?: string | null
  chatPause?: string | null
  workspaceId: string
  startedByMemberId: string
}) {
  if (!thread.chatOfProjectId) return
  if (thread.chatPause)
    throw new HTTPException(409, { message: 'Resume this project chat before answering.' })
  await checkChat(thread)
}
export async function checkChat(thread: {
  chatOfProjectId?: string | null
  workspaceId: string
  startedByMemberId: string
}) {
  if (thread.chatOfProjectId && (await chatHeld(thread.workspaceId, thread.startedByMemberId)))
    throw new HTTPException(409, { message: HOLD_MESSAGE })
}
