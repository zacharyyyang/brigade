import type { ChatWork, TaskAnswer, ThreadPrompt } from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import type { ScopedDb } from './db.js'

export async function lockTasks(tx: Pick<ScopedDb, '$executeRaw'>, chatId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'tree:' + chatId}, 0))`
}

/**
 * Called in the same transaction that stores the prompt (or a cap ticket).
 * A transfer takes this lock too. It either wins before this check, or sees
 * a pending command and cannot transfer the task out from under the worker.
 */
export async function claimFollowUp(
  tx: Pick<ScopedDb, '$executeRaw'>,
  threadId: string,
  task: NonNullable<ThreadPrompt['projectTask']>,
) {
  await lockTasks(tx, task.chatId)
  const claimed =
    await tx.$executeRaw`UPDATE "ProjectChatTask" SET version=version+1,"updatedAt"=NOW()
    WHERE id=${task.id} AND "chatId"=${task.chatId} AND "threadId"=${threadId}
    AND version=${task.version} AND state='delegated'`
  if (!claimed)
    throw new HTTPException(409, {
      message:
        'The assignment changed before this message could be sent. Read project_tasks again.',
    })
}

/** The wake-ups of tasks that wait for a date, by their sourceId: `task-wait:<task>:<version>`. */
export const WAIT_SOURCE = 'task-wait:'
/** A goal the lead suggested, and one the person declined: not tasks until the person starts them. */
export const SUGGESTIONS = ['suggested', 'dismissed']
export const QUESTION_CHANGED =
  'This question changed or was answered already. Read the chat, then answer what it asks now.'

/** Close what tasks' waits opened: the person's tickets and the dates to come. Whether a ticket was. */
export async function dropWaits(
  tx: Pick<ScopedDb, 'wakeup' | 'ticket'>,
  chatId: string,
  taskIds: string[],
  memberId?: string,
) {
  if (!taskIds.length) return false
  await tx.wakeup.updateMany({
    where: {
      sessionId: chatId,
      status: 'pending',
      batchId: null,
      OR: taskIds.map((id) => ({ sourceId: { startsWith: `${WAIT_SOURCE}${id}:` } })),
    },
    data: { status: 'cancelled' },
  })
  const { count } = await tx.ticket.updateMany({
    where: {
      sessionId: chatId,
      status: 'open',
      OR: taskIds.map((id) => ({ payload: { path: ['projectTask', 'id'], equals: id } })),
    },
    data: { status: 'resolved', resolvedByMemberId: memberId ?? null, resolvedAt: new Date() },
  })
  return count > 0
}

/** The most of an answer kept in a task's notes. The lead can read the whole message in the chat. */
const ANSWER_KEPT = 4_000
/** A message on its way, and the task it settles. */
export type Settling = TaskAnswer & { text: string }

/** A task once the person's message settled it: ready, with what they said. Null if none waits. */
export function settledRow(row: { state: string; work: unknown }, text: string) {
  const { wait, ...work } = row.work as ChatWork
  const words =
    text.length > ANSWER_KEPT
      ? `${text.slice(0, ANSWER_KEPT)} [excerpt: the rest is in their message in the project chat]`
      : text
  const said =
    row.state === 'suggested'
      ? 'The person started this suggested goal.'
      : row.state === 'paused' && wait?.kind === 'person'
        ? `Asked “${wait.ask}”, the person answered: ${words}`
        : null
  return said ? { state: 'queued', work: { ...work, decisions: [...work.decisions, said] } } : null
}

/**
 * The person's message answers what a task waits for, or starts a suggested goal. Called in the
 * same transaction that stores the message (or a cap ticket): the task is never ready without
 * their words, nor their words kept for a question that is no longer the one they read.
 */
export async function settleTask(
  tx: Pick<ScopedDb, '$executeRaw' | 'projectChatTask' | 'wakeup' | 'ticket'>,
  chatId: string,
  memberId: string,
  { id, ticketId, text }: Settling,
) {
  await lockTasks(tx, chatId)
  const row = await tx.projectChatTask.findFirst({ where: { id, chatId } })
  const after = row && settledRow(row, text)
  if (!after)
    throw new HTTPException(409, {
      message: ticketId ? QUESTION_CHANGED : 'This goal was started or declined already.',
    })
  if (
    row.state === 'paused' &&
    !(await tx.ticket.count({
      where: {
        id: ticketId ?? '',
        sessionId: chatId,
        status: 'open',
        payload: { path: ['projectTask', 'id'], equals: id },
      },
    }))
  )
    throw new HTTPException(409, { message: QUESTION_CHANGED })
  await dropWaits(tx, chatId, [id], memberId)
  await tx.projectChatTask.update({ where: { id }, data: { ...after, version: { increment: 1 } } })
}
