// Onboarding on a phone (apps/web/app/onboarding): teammates run on a computer (the person's own,
// or Brigade Cloud), and most sign-ups from a phone stopped at that step. The page offers to mail
// them a link to finish on their computer, and one reminder goes a day after they reach that step,
// unless their teammates can run by then. Neither says what they did in Brigade: a general nudge,
// which they may answer (replies go to support).
import { usableBy } from './account-sharing.js'
import { env } from './config.js'
import { prisma } from './db.js'
import { addressOf } from './mail/names.js'
import { ResendError, resendConfigured, sendEmail } from './mail/resend.js'

/** Hours after the computer step on a phone that the reminder is due. */
export const REMINDER_HOURS = 24
/** Where replies to these mails go. */
const REPLY_TO = 'support@brigade.lol'

export const finishLink = () => `${env.WEB_URL[0]}/onboarding`

export function finishMail(email: string, kind: 'link' | 'reminder') {
  const link = finishLink()
  return {
    from: `Brigade <${addressOf('noreply')}>`,
    to: [email],
    reply_to: [REPLY_TO],
    subject:
      kind === 'link'
        ? 'Finish setting up Brigade on your computer'
        : 'Your Brigade team is almost ready',
    text: (kind === 'link'
      ? [
          'Open this link on your computer to finish setting up Brigade:',
          '',
          link,
          '',
          `Sign in there as ${email}. Your teammates run on that computer for free, with its Claude or ChatGPT login, or on Brigade Cloud.`,
        ]
      : [
          'Your teammates need a computer to work on: your Mac, Windows or Linux computer, for free with its Claude or ChatGPT login, or Brigade Cloud.',
          '',
          'Finish setting up on your computer:',
          '',
          link,
          '',
          `Sign in there as ${email}.`,
        ]
    )
      .concat(['', 'Stuck somewhere? Reply to this email and we will help.'])
      .join('\n'),
  }
}

/** Whether a member's teammates can run: an AI account they may use works, as /me's aiReady. */
export async function teammatesCanRun(organizationId: string, memberId: string) {
  const workspaces = await prisma.workspace.findMany({
    where: { organizationId },
    select: { id: true },
  })
  return (
    (await prisma.account.count({
      where: {
        workspaceId: { in: workspaces.map((w) => w.id) },
        AND: [
          usableBy(memberId),
          {
            OR: [
              { status: { in: ['ready', 'exhausted', 'unverified'] } },
              { sessions: { some: {} } },
            ],
          },
        ],
      },
    })) > 0
  )
}

/**
 * The member reached the computer step on a phone: the reminder is due in REMINDER_HOURS, once
 * (a member reminded already, or with one due, keeps theirs). With `send`, they asked for the link
 * now: it goes at once. Locally and in previews no mail leaves: the link is in the API's log.
 */
export async function finishOnComputer(
  member: { id: string; organizationId: string; email: string },
  options: { send: boolean; now?: Date },
) {
  const now = options.now ?? new Date()
  await prisma.member.updateMany({
    where: { id: member.id, computerReminderAt: null, computerRemindedAt: null },
    data: { computerReminderAt: new Date(now.getTime() + REMINDER_HOURS * 3_600_000) },
  })
  if (!options.send) return
  if (!resendConfigured())
    return console.log(`finish on a computer, ${member.email}: ${finishLink()}`)
  // One a minute at most: tapping twice sends it once.
  const minute = Math.floor(now.getTime() / 60_000)
  await sendEmail(finishMail(member.email, 'link'), `brigade-finish-${member.id}-${minute}`)
}

/** How long a run holds a reminder it took: one that stopped mid-way (a restart) is tried again. */
const LEASE_MS = 30 * 60_000

/**
 * The reminders due, a batch a run. Each is taken first (due again only once its lease is over,
 * so two runs never both send it), then sent unless the member's teammates can run by now, and
 * only then marked done. One not sent for a passing reason (a network error, Resend busy) stays
 * due, and goes on a later run under the same idempotency key, so Resend sends it once.
 */
export async function sendComputerReminders(now = new Date(), batch = 50) {
  const due = await prisma.member.findMany({
    where: { computerReminderAt: { lte: now }, removingAt: null },
    select: {
      id: true,
      organizationId: true,
      computerReminderAt: true,
      user: { select: { email: true, guest: true } },
    },
    orderBy: { computerReminderAt: 'asc' },
    take: batch,
  })
  let sent = 0
  for (const member of due) {
    const lease = new Date(now.getTime() + LEASE_MS)
    const taken = await prisma.member.updateMany({
      where: { id: member.id, computerReminderAt: member.computerReminderAt },
      data: { computerReminderAt: lease },
    })
    if (taken.count === 0) continue
    const done = () =>
      prisma.member.updateMany({
        where: { id: member.id, computerReminderAt: lease },
        data: { computerReminderAt: null, computerRemindedAt: now },
      })
    if (member.user.guest || (await teammatesCanRun(member.organizationId, member.id))) {
      await done()
      continue
    }
    if (!resendConfigured()) {
      console.log(`computer reminder, ${member.user.email}: ${finishLink()}`)
      await done()
      continue
    }
    try {
      await sendEmail(
        finishMail(member.user.email, 'reminder'),
        `brigade-computer-reminder-${member.id}`,
      )
      sent++
      await done()
    } catch (error) {
      // Refused for good (an address Resend will not send to): no use trying again.
      const status = error instanceof ResendError ? error.status : 0
      if (status >= 400 && status < 500 && status !== 429) await done()
      console.warn(`computer reminder for member ${member.id} not sent: ${String(error)}`)
    }
  }
  return sent
}
