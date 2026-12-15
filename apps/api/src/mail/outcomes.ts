// What a thread did with a mail it did not answer, so the Inbox can say it without anyone opening
// the thread: email_no_reply keeps its reason on the conversation's received mails. no_reply puts
// the conversation To do, handled leaves it with the teammate. A turn that ends with a mail of the
// thread neither answered nor accounted for gets asked once what it did with it.
import { Prisma, prisma, scoped, type Scope, type ScopedDb } from '../db.js'
import { hubs } from '../hub.js'
import { fireNow } from '../wakeups.js'

export type MailOutcome = 'no_reply' | 'handled'

/**
 * Routes whose mail a thread took to answer: what it did with it is worth asking. So is a reply
 * to mail it sent (awaited, without a sign-up address); a sign-up's mail (its code) is not.
 */
const ANSWERABLE = ['conversation', 'rule', 'handed', 'read']

/** Keep what a thread did with a conversation's mail, on its mails received so far. */
export async function recordOutcome(
  db: ScopedDb,
  mail: { box: string; conversationId: string },
  outcome: { kind: MailOutcome; note: string },
) {
  await db.mailMessage.updateMany({
    where: {
      box: mail.box,
      conversationId: mail.conversationId,
      direction: 'in',
      receivedAt: { lte: new Date() },
    },
    data: { outcome: outcome.kind, outcomeNote: outcome.note, outcomeAt: new Date() },
  })
}

/** A person asked its thread to reply after all: the conversation is with the teammate again. */
export async function clearOutcome(db: ScopedDb, mail: { box: string; conversationId: string }) {
  await db.mailMessage.updateMany({
    where: { box: mail.box, conversationId: mail.conversationId, direction: 'in' },
    // Should its next turn end without a reply again, it is asked again.
    data: { outcome: null, outcomeNote: null, outcomeAt: null, outcomeAskedAt: null },
  })
}

/**
 * The mails of this thread its turn left without an answer or a word on them: the latest of each
 * conversation, delivered to it, not asked about yet, with nothing sent since, no reply waiting
 * for approval, and no wake-up still to bring it in (it would come in the next turn). In one
 * query, so answered mail, however much, never hides one left unanswered.
 */
export async function unaccounted(db: ScopedDb, sessionId: string) {
  const session = await db.session.findFirst({ where: { id: sessionId }, select: { id: true } })
  if (!session) return []
  const since = new Date(Date.now() - 7 * 86_400_000)
  return prisma.$queryRaw<
    {
      id: string
      box: string
      conversationId: string
      fromAddress: string
      fromName: string
      subject: string
      sourceId: string | null
    }[]
  >`
    select m.id, m.box, m."conversationId", m."fromAddress", m."fromName", m.subject,
      case when m."connectionId" is not null then m."sourceId" end as "sourceId"
    from "MailMessage" m
    where m."sessionId" = ${session.id} and m.direction = 'in'
      and (m."addressId" is not null or m."connectionId" is not null)
      and m.status = 'done'
      and (m.route in (${Prisma.join(ANSWERABLE)}) or (m.route = 'awaited' and m."aliasId" is null))
      and m."doneAt" is null and m.outcome is null and m."outcomeAskedAt" is null
      and m."receivedAt" > ${since}
      and not exists (select 1 from "MailMessage" x
        where x.box = m.box and x."conversationId" = m."conversationId"
          and x."workspaceId" = m."workspaceId"
          and ((x.direction = 'in' and x."receivedAt" > m."receivedAt")
            or (x.direction = 'out' and x.status <> 'cancelled' and x."receivedAt" > m."receivedAt")))
      and not exists (select 1 from "Wakeup" w
        where w."sessionId" = m."sessionId" and w.status = 'pending'
          and w."sourceId" = 'email:' || m.id)
      and not exists (select 1 from "Ticket" t
        where t."sessionId" = m."sessionId" and t.status = 'open' and t.type = 'approval'
          and t.payload->'input'->>'replyTo' = m.id)
    order by m."receivedAt" desc
    limit 20`
}

/** What the thread is told, about the mails it left without a word. */
export function askText(
  mails: {
    id: string
    fromAddress: string
    fromName: string
    subject: string
    sourceId?: string | null
  }[],
) {
  const list = mails
    .map(
      (m) =>
        `- ${m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress}: "${m.subject || '(no subject)'}" ` +
        (m.sourceId ? `(Gmail message id ${m.sourceId})` : `(id ${m.id})`),
    )
    .join('\n')
  const gmail = mails.some((m) => m.sourceId)
  const brigade = mails.some((m) => !m.sourceId)
  return [
    `Your turn ended without a reply to ${mails.length > 1 ? 'these emails' : 'this email'}, nor a word on why:`,
    list,
    'For each, ' +
      [
        ...(brigade
          ? ['reply with email_send (replyTo its id), or call email_no_reply with its id']
          : []),
        ...(gmail
          ? [
              'reply with gmail_send (replyToMessageId its Gmail message id), or call gmail_no_reply with its Gmail message id',
            ]
          : []),
      ].join('; for Gmail, ') +
      ' and one line a person will read in the Inbox: why you did not reply, or what you did instead (handled: true). ' +
      'Do nothing else.',
  ].join('\n\n')
}

/**
 * Once a turn ended with the thread idle: ask it, once per mail, what it did with the mails it
 * left without a reply or a word. Through a wake-up, so it reaches the thread even when its
 * computer is offline now.
 */
export async function askOutcomes(scope: Scope, session: { id: string; teammateId: string }) {
  const db = scoped(scope)
  const found = await unaccounted(db, session.id)
  if (!found.length) return
  // Each mail claimed and its question queued together: two ends of turn at once ask about it
  // once, and a failure between the two loses neither (the wake-up is retried until it fires).
  const wakeupId = await prisma.$transaction(async (tx) => {
    const mails: typeof found = []
    for (const m of found) {
      const claimed = await tx.mailMessage.updateMany({
        where: { id: m.id, workspaceId: scope.workspaceId, outcomeAskedAt: null },
        data: { outcomeAskedAt: new Date() },
      })
      if (claimed.count) mails.push(m)
    }
    if (!mails.length) return null
    const wakeup = await tx.wakeup.create({
      data: {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        sessionId: session.id,
        teammateId: session.teammateId,
        kind: 'reply',
        note: askText(mails),
        wakeAt: new Date(),
        // Asked again after a person asked for a reply (clearOutcome): a new one.
        sourceId: `outcome:${Date.now()}:${mails.map((m) => m.id).join(',')}`.slice(0, 500),
      },
    })
    return wakeup.id
  })
  if (wakeupId) await fireNow(wakeupId)
}

/** Called once a thread's events are kept: a turn that ended with it idle may have left mail. */
export async function noteMailLeft(
  session: { id: string; organizationId: string; workspaceId: string; teammateId: string },
  ended: boolean,
) {
  if (!ended) return
  await closeAnswered(
    { organizationId: session.organizationId, workspaceId: session.workspaceId },
    session.id,
  )
  const holds = await prisma.mailMessage.count({
    where: { sessionId: session.id, direction: 'in', outcome: null, outcomeAskedAt: null },
  })
  if (!holds) return
  await askOutcomes(
    { organizationId: session.organizationId, workspaceId: session.workspaceId },
    session,
  )
}

/**
 * A conversation's head may not have reached its thread yet (head: its latest received mail): a
 * wake-up still to bring it in, or a prompt a cap ticket holds until allowed (src/work.ts), which
 * may be it. Its thread's turn accounts for it once it comes.
 */
const notYetIn = (sessionId: string) => Prisma.sql`(exists (select 1 from "Wakeup" w
    where w."sessionId" = ${sessionId} and w.status = 'pending'
      and w."sourceId" = 'email:' || head.id)
  or exists (select 1 from "Ticket" t
    where t."sessionId" = ${sessionId} and t.status = 'open' and t.type = 'cap'))`

/** Mail out of the thread that answers a conversation: sent, or on its way. */
const ANSWER_STATUSES = ['scheduled', 'sent', 'delivered']

/**
 * Once a turn ended with the thread idle: the conversations it answered (a reply after their
 * latest received mail, sent or on its way), said it handled without a reply, or that are a
 * sign-up's mail it was waiting for (its code or link, used once read) are done, as if a person
 * marked them (a sign-up's only when that latest mail itself came to this thread, and not still
 * on its way to it: one left in the box once it stopped waiting is a person's). A new mail in one, or a person's "Not done", brings it back; so does
 * cancelling the reply before it leaves (src/mail/outbound.ts). doneByMemberId stays empty:
 * Brigade marked it. A latest mail a person marked done or not done is theirs: left as it is.
 */
export async function closeAnswered(scope: Scope, sessionId: string) {
  const closed = await prisma.$executeRaw`
    update "MailMessage" m set "doneAt" = now(), "updatedAt" = now()
    from (
      select distinct on (h.box, h."conversationId") h.id, h.box, h."conversationId",
        h."receivedAt", h.outcome, h."doneAt", h."doneByMemberId", h."aliasId", h."sessionId"
      from "MailMessage" h
      where h."workspaceId" = ${scope.workspaceId} and h.direction = 'in'
        and (h.box, h."conversationId") in (select s.box, s."conversationId" from "MailMessage" s
          where s."workspaceId" = ${scope.workspaceId} and s."sessionId" = ${sessionId}
            and s.direction = 'in')
      order by h.box, h."conversationId", h."receivedAt" desc, h.id desc
    ) head
    where m."workspaceId" = ${scope.workspaceId} and m.direction = 'in'
      and m.box = head.box and m."conversationId" = head."conversationId"
      and m."doneAt" is null and head."doneAt" is null and head."doneByMemberId" is null
      and (coalesce(head.outcome, '') = 'handled'
        or (head."aliasId" is not null and head."sessionId" = ${sessionId}
          and not ${notYetIn(sessionId)})
        or exists (select 1 from "MailMessage" o
        where o."workspaceId" = ${scope.workspaceId} and o.box = head.box
          and o."conversationId" = head."conversationId" and o.direction = 'out'
          and o.status::text in (${Prisma.join(ANSWER_STATUSES)})
          and o."receivedAt" > head."receivedAt"))`
  if (closed) void hubs.get(scope.workspaceId).notifyList('mail.updated')
  return closed
}

/**
 * Its thread is declared done (src/thread-done.ts): the conversations it still has are done too,
 * as if a person marked them, so the Inbox's In progress holds only work under way. Not one it
 * chose not to reply to (a person should look at it: To do), nor one that may still be on its
 * way to it (notYetIn: its turn accounts for it), nor one another thread has since, nor one
 * whose latest mail a person marked done or not done. A new mail brings it back.
 */
export async function closeThreadMail(scope: Scope, sessionId: string) {
  const closed = await prisma.$executeRaw`
    update "MailMessage" m set "doneAt" = now(), "updatedAt" = now()
    from (
      select distinct on (h.box, h."conversationId") h.id, h.box, h."conversationId",
        h."sessionId", h.outcome, h."doneAt", h."doneByMemberId"
      from "MailMessage" h
      where h."workspaceId" = ${scope.workspaceId} and h.direction = 'in'
        and (h.box, h."conversationId") in (select s.box, s."conversationId" from "MailMessage" s
          where s."workspaceId" = ${scope.workspaceId} and s."sessionId" = ${sessionId}
            and s.direction = 'in')
      order by h.box, h."conversationId", h."receivedAt" desc, h.id desc
    ) head
    where m."workspaceId" = ${scope.workspaceId} and m.direction = 'in'
      and m.box = head.box and m."conversationId" = head."conversationId"
      and head."sessionId" = ${sessionId}
      and m."doneAt" is null and head."doneAt" is null and head."doneByMemberId" is null
      and coalesce(head.outcome, '') <> 'no_reply'
      and not ${notYetIn(sessionId)}`
  if (closed) void hubs.get(scope.workspaceId).notifyList('mail.updated')
  return closed
}

/**
 * A thread failed, or came back from failing: the Inbox puts the conversations it has To do, or
 * In progress again (src/inbox.ts), so the lists, the open email and the sidebar's count that
 * show them are told.
 */
export async function noteThreadFailed(session: { id: string; workspaceId: string }) {
  const held = await prisma.mailMessage.count({
    where: {
      workspaceId: session.workspaceId,
      sessionId: session.id,
      direction: 'in',
      doneAt: null,
    },
  })
  if (held) void hubs.get(session.workspaceId).notifyList('mail.updated')
}

/**
 * A reply cancelled before it left, or that bounced or failed: its conversation, which Brigade
 * marked done for it, is the teammate's again (a person's own "Done" stays, and so does one
 * another reply still answers).
 */
export async function reopenUnanswered(
  db: Pick<ScopedDb, 'mailMessage'>,
  mail: { box: string; conversationId: string },
) {
  const conversation = { box: mail.box, conversationId: mail.conversationId }
  const head = await db.mailMessage.findFirst({
    where: { ...conversation, direction: 'in' },
    orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    select: { receivedAt: true, outcome: true, doneAt: true, doneByMemberId: true },
  })
  if (!head?.doneAt || head.doneByMemberId || head.outcome === 'handled') return
  // Another reply still answers it.
  const answered = await db.mailMessage.count({
    where: {
      ...conversation,
      direction: 'out',
      status: { in: ANSWER_STATUSES as never },
      receivedAt: { gt: head.receivedAt },
    },
  })
  if (answered) return
  await db.mailMessage.updateMany({
    where: {
      box: mail.box,
      conversationId: mail.conversationId,
      direction: 'in',
      doneAt: { not: null },
      doneByMemberId: null,
    },
    data: { doneAt: null },
  })
}
