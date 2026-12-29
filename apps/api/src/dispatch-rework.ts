// A reply from a child is information, not a new attempt. Keep only accepted
// handoffs and explicit replanning decisions. The private brief and reports
// already belong to thread history; do not copy them into the workspace audit.
import { createHash } from 'node:crypto'
import { TicketAnswer, type ReworkPlan } from '@brigade/contracts'
import { z } from 'zod'
import type { ScopedDb } from './db.js'

type Handoff = {
  parent: string
  actor: string
  text: string
  plan?: ReworkPlan
  shared?: boolean
  requestIds?: number[]
  task?: { id: string; version: number }
} & (
  | { child: string }
  | { title: string; assignee: string; computer: string; files: string[]; repos?: unknown }
)
type Result = { error: string } | { ok: true; note: string } | { threadId: string }
const sent = 'child.dispatch'
const returned = 'child.replan'
const paused = 'child.pause_repeat'
const record = z.object({ child: z.string(), seq: z.number().int(), attempt: z.string() })
const active = {
  error:
    '[REWORK_ACTIVE] This work is already underway. Do not send it again. End the turn and await its report.',
}

// The issue and method stay stable through a paraphrase. Preserve meaningful
// punctuation and case in evidence (file paths, refs, fixtures, test inputs).
const clean = (s: string) => s.normalize('NFC').trim().replace(/\s+/gu, ' ')
const key = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function identity(h: Handoff) {
  const text = clean(h.text)
  const brief =
    'child' in h
      ? key(h.child, text)
      : key(h.assignee, h.title.trim(), text, h.computer, h.files, h.repos)
  const p = h.plan
  const attempt = p
    ? key('plan', clean(p.issue).toLowerCase(), clean(p.method).toLowerCase(), clean(p.basis))
    : brief
  // Keep pre-upgrade fingerprints for ordinary work. Store only digests,
  // including when ownership or a project task's inputs changed.
  if (!h.shared && !h.requestIds && !h.task) return { brief, attempt }
  const context = [h.shared === true, h.requestIds, h.task]
  return { brief: key(context, brief), attempt: key(context, attempt) }
}

// A system wake has no member. A closed request might be a rejection or a
// request for changes. Only a matching member approval can count as a new
// decision. This does not grant access or reset any billing or review limit.
async function memberInput(db: ScopedDb, sessionId: string, after: number, issue?: string) {
  const related = (text: string) =>
    !issue || clean(text).toLowerCase().includes(clean(issue).toLowerCase())
  const events = await db.sessionEvent.findMany({
    where: { sessionId, seq: { gt: after }, type: { in: ['message.user', 'ticket.answered'] } },
    orderBy: { seq: 'desc' },
    select: { type: true, data: true },
  })
  for (const event of events) {
    const d = event.data as {
      memberId?: string | null
      requestId?: string
      answer?: unknown
      text?: string
    }
    if (!d.memberId) continue
    if (event.type === 'message.user') {
      if (d.text && related(d.text)) return true
      continue
    }
    if (!d.requestId) continue
    const answer = TicketAnswer.parse(d.answer)
    if (answer.action !== 'answered') continue
    const replies = Object.values(answer.replies)
    if (!replies.length || !replies.every((r) => r.type === 'approval' && r.approved)) continue
    const decision = await db.ticket.findFirst({
      where: {
        sessionId,
        type: 'request',
        status: 'resolved',
        resolvedByMemberId: d.memberId,
        resolvedAt: { not: null },
        payload: { path: ['requestId'], equals: d.requestId },
      },
      select: { title: true, payload: true },
    })
    if (!decision) continue
    const { asks } = decision.payload as {
      asks?: { id: string; type: string; title: string; draft: string }[]
    }
    if (
      related(decision.title) ||
      asks?.some(
        (a) =>
          a.type === 'approval' &&
          Object.hasOwn(answer.replies, a.id) &&
          (related(a.title) || related(a.draft)),
      )
    )
      return true
  }
  return false
}

// Each workspace's calls arrive at one hub. Cover the gap between accepting
// a dispatch and recording its result without holding a DB transaction across
// runner I/O. Distinct plans are independent, including in a single turn.
const sending = new Set<string>()

export async function dispatchChild<T extends Result>(
  db: ScopedDb,
  h: Handoff,
  send: () => Promise<T>,
): Promise<T | { error: string }> {
  const { brief, attempt } = identity(h)
  const locks = [key(h.parent, attempt), key(h.parent, brief)]
  const communication = !h.plan && 'child' in h
  if (!communication) {
    if (locks.some((id) => sending.has(id))) return active
    for (const id of locks) sending.add(id)
  }
  try {
    const target = { targetType: 'thread', targetId: h.parent }
    const write = (
      action: string,
      data: { child: string; seq: number; attempt: string; brief: string; continuation: string },
    ) =>
      db.auditEntry.create({
        data: { ...target, actorType: 'teammate', actorId: h.actor, action, data } as never,
        select: { id: true },
      })
    const same = { data: { path: ['attempt'], equals: attempt } }
    // Search all earlier attempts on this issue, not just the most recent.
    // Omitting the plan on a verbatim resend cannot erase an existing attempt.
    const prior = await db.auditEntry.findFirst({
      where: {
        ...target,
        action: { in: [sent, returned, paused] },
        OR: h.plan
          ? [same, { data: { path: ['attempt'], equals: brief } }]
          : [
              same,
              { data: { path: ['brief'], equals: brief } },
              { data: { path: ['continuation'], equals: brief } },
            ],
      },
      orderBy: { id: 'desc' },
      select: { action: true, data: true },
    })
    if (prior) {
      const old = record.parse(prior.data)
      const child = await db.session.findFirst({
        where: { id: old.child, parentId: h.parent },
        select: { status: true, report: true },
      })
      if (child?.status === 'paused')
        return {
          error:
            '[REWORK_HELD] The original dispatch is paused. Resolve its existing hold before retrying. No work was resent.',
        }
      if (child && !child.report && ['starting', 'running', 'waiting'].includes(child.status))
        return active
      if (!(await memberInput(db, h.parent, old.seq, h.plan?.issue))) {
        const rethink = prior.action === sent
        await write(rethink ? returned : paused, {
          ...old,
          brief,
          continuation: key(old.child, clean(h.text)),
        })
        const reference = child ? ' See read_child for ' + old.child + '.' : ''
        return {
          error: rethink
            ? '[REWORK_REPLAN] This attempt already ran.' +
              reference +
              ' Compare the report and earlier attempts. Replan here with a different method or changed input and a concrete check. Do not just rephrase, switch teammate or ask the person to retry.'
            : '[REWORK_PAUSE] The same attempt was returned for replanning and repeated.' +
              reference +
              ' Pause this issue only. Report the attempts, evidence, unresolved point and recommended next step. Do not resend or open a replacement thread.',
        }
      }
    }
    // Notes and questions are not attempts. A verbatim replay of a tracked
    // assignment without its plan was checked above, before the child changes.
    if (communication) return send()
    const { lastSeq: seq } = await db.session.findFirstOrThrow({
      where: { id: h.parent },
      select: { lastSeq: true },
    })
    const result = await send()
    if ('error' in result) return result
    const child = 'threadId' in result ? result.threadId : 'child' in h ? h.child : undefined
    if (!child) throw new Error('Accepted child dispatch has no child id')
    await write(sent, { child, seq, attempt, brief, continuation: key(child, clean(h.text)) })
    return result
  } finally {
    if (!communication) for (const id of locks) sending.delete(id)
  }
}
