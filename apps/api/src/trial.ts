// Stripe trials reserve eligibility only. Legacy trials without a card were reserved
// from onboarding. The workspace’s cloud computer was made so a Claude
// or ChatGPT account can be connected on it. That connection starts the clock: 7 days or 10
// hours of the computer, whichever ends first. Then the computer sleeps, and the work sent to it
// waits, until the workspace subscribes to a plan.
//
// Its state is worked out from the row and the computer's runs (src/vm-costs.ts) each time it is
// read, the clock started or the trial ended on the way, so it ends on time even while the
// computer works: the minute's check (src/cloud.ts enforcePlans) reads it for every computer up,
// and stops one whose trial is over.
//
// Against abuse, one trial ever per workspace, organization, person, email address (normalized,
// so aliases count as one) and AI account: rows outlive their workspace. The phase before the
// clock starts (pending) is short: past PENDING_MS, or PENDING_HOURS of the computer, it ends.
import { createHash } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { computerHours, entitles } from './billing.js'
import { prisma, type Prisma } from './db.js'

export const TRIAL = {
  /** How long it lasts once a Claude or ChatGPT account is connected. */
  days: 7,
  /** Of the cloud computer's running time, from its reservation on. */
  hours: 10,
  /** How long it may stay pending (no AI account connected yet) before it ends. */
  pendingMs: 48 * 60 * 60_000,
  /** How much of the computer a pending trial may use before it ends. */
  pendingHours: 2,
} as const

const DAY_MS = 24 * 60 * 60_000

/** The harness logins whose connection starts the clock: Claude and ChatGPT (Codex). */
const AI_PROVIDERS = ['claude_code', 'codex'] as const

export type TrialStatus = 'pending' | 'active' | 'expired'

export type TrialState = {
  status: TrialStatus
  /** Once active: when it ends at the latest. */
  endsAt: Date | null
  /** The cloud computer's running time since it was reserved. */
  usedMinutes: number
  endReason: string | null
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

/**
 * An email address as one mailbox: lowercased, without a +tag, and for Gmail without dots
 * (googlemail.com is gmail.com), so `a.b+x@gmail.com` and `ab@googlemail.com` are one person.
 */
export function emailKey(email: string) {
  const [rawLocal = '', rawDomain = ''] = email
    .trim()
    .toLowerCase()
    .split(/@(?=[^@]*$)/)
  let local = rawLocal.split('+')[0]!
  let domain = rawDomain
  if (domain === 'googlemail.com') domain = 'gmail.com'
  if (domain === 'gmail.com') local = local.replaceAll('.', '')
  return `${local}@${domain}`
}

/** The cloud computer's running time in [since, until), in minutes. */
async function usedMinutes(workspaceId: string, since: Date, until: Date) {
  return (await computerHours(workspaceId, since, until)) * 60
}

type Row = NonNullable<Awaited<ReturnType<typeof prisma.billingTrial.findUnique>>>

/** Ends the trial with `reason`, unless it ended meanwhile. */
async function end(row: Row, reason: string, at: Date) {
  await prisma.billingTrial.updateMany({
    where: { id: row.id, endedAt: null },
    data: { endedAt: at, endReason: reason },
  })
  return prisma.billingTrial.findUniqueOrThrow({ where: { id: row.id } })
}

/**
 * The AI account connected on the workspace's cloud computer, if any: the first one ready.
 * Its identity (email, else its vendor organization) as a hash.
 */
async function connectedAi(workspaceId: string) {
  const account = await prisma.account.findFirst({
    where: {
      workspaceId,
      status: 'ready',
      provider: { in: [...AI_PROVIDERS] },
      computer: { kind: 'cloud' },
    },
    orderBy: { createdAt: 'asc' },
    select: { email: true, vendorOrg: true, provider: true },
  })
  if (!account) return null
  const identity = account.email
    ? `email:${emailKey(account.email)}`
    : account.vendorOrg
      ? `org:${account.provider}:${account.vendorOrg}`
      : null
  return { aiHash: identity ? sha256(identity) : null }
}

/**
 * Starts the clock of a pending trial once an AI account is connected on its cloud computer.
 * An AI account that already ran another workspace's trial ends this one at once.
 */
async function startClock(row: Row, now: Date) {
  const ai = await connectedAi(row.workspaceId)
  if (!ai) return row
  return prisma.$transaction(async (tx) => {
    // Serialize the identity claim across workspaces. Never publish a duplicate as active.
    const { aiHash } = ai
    if (aiHash)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'trial-ai:' + aiHash}))`
    const reused =
      aiHash &&
      (await tx.billingTrial.findFirst({
        where: { aiHash, id: { not: row.id }, startedAt: { not: null } },
        select: { id: true },
      }))
    await tx.billingTrial.updateMany({
      where: { id: row.id, startedAt: null, endedAt: null },
      data: reused ? { endedAt: now, endReason: 'ai_reused' } : { startedAt: now, aiHash },
    })
    return tx.billingTrial.findUniqueOrThrow({ where: { id: row.id } })
  })
}

/**
 * The workspace's trial as it stands at `now`, or null before one was reserved. Starts its clock
 * once an AI account is connected, and ends it once its time, its hours or its pending phase is
 * over: both are written, so it reads the same afterwards.
 */
export async function trialOf(workspaceId: string, now = new Date()): Promise<TrialState | null> {
  let row = await prisma.billingTrial.findUnique({ where: { workspaceId } })
  if (!row || row.endReason === 'checkout') return null
  if (!row.endedAt) {
    const minutes = await usedMinutes(workspaceId, row.createdAt, now)
    // Pending past its limits: over, whatever is connected since.
    if (
      !row.startedAt &&
      (now.getTime() - row.createdAt.getTime() >= TRIAL.pendingMs ||
        minutes >= TRIAL.pendingHours * 60)
    )
      row = await end(row, 'pending', now)
    else if (!row.startedAt) row = await startClock(row, now)
    if (row.startedAt && !row.endedAt) {
      const endsAt = row.startedAt.getTime() + TRIAL.days * DAY_MS
      if (now.getTime() >= endsAt) row = await end(row, 'time', new Date(endsAt))
      else if (minutes >= TRIAL.hours * 60) row = await end(row, 'hours', now)
    }
    if (!row.endedAt)
      return {
        status: row.startedAt ? 'active' : 'pending',
        endsAt: row.startedAt ? new Date(row.startedAt.getTime() + TRIAL.days * DAY_MS) : null,
        usedMinutes: Math.round(minutes),
        endReason: null,
      }
  }
  const until = row.endedAt! < now ? row.endedAt! : now
  return {
    status: 'expired',
    endsAt: row.startedAt ? new Date(row.startedAt.getTime() + TRIAL.days * DAY_MS) : null,
    usedMinutes: Math.round(await usedMinutes(workspaceId, row.createdAt, until)),
    endReason: row.endReason,
  }
}

/** Whether the workspace's trial lets its cloud computer run now. */
export async function trialRunning(workspaceId: string, now = new Date()) {
  const trial = await trialOf(workspaceId, now)
  return !!trial && trial.status !== 'expired'
}

/**
 * From a connected AI account (src/hub): starts the trial's clock at once, if it is pending and
 * still within its limits.
 */
export async function noteAiConnected(workspaceId: string) {
  await trialOf(workspaceId)
}

/** Once a plan starts: the trial, if any, is over (a plan ended later does not bring it back). */
export async function endTrialForPlan(tx: Prisma.TransactionClient, workspaceId: string) {
  await tx.billingTrial.updateMany({
    where: { workspaceId, endedAt: null },
    data: { endedAt: new Date(), endReason: 'subscribed' },
  })
}

type Person = { id: string; email: string }

/**
 * Why the workspace may not start a trial as this person, or null if it may. Never twice for the
 * same workspace, organization, person or email address; never once the workspace has had a
 * paid plan, or has one now.
 */
async function refusal(
  db: Prisma.TransactionClient | typeof prisma,
  workspace: { id: string; organizationId: string },
  user: Person,
) {
  const plans = await db.billingSubscription.findMany({
    where: { workspaceId: workspace.id },
    select: { status: true, stripeSubscriptionId: true },
  })
  if (plans.some((plan) => entitles(plan.status) || plan.stripeSubscriptionId))
    return 'This workspace already has, or had, a Brigade Cloud plan'
  const own = await db.billingTrial.findUnique({ where: { workspaceId: workspace.id } })
  if (
    own &&
    !(own.userId === user.id && !own.startedAt && (!own.endedAt || own.endReason === 'checkout'))
  )
    return 'The free trial was already used'
  const used = await db.billingTrial.findFirst({
    where: {
      workspaceId: { not: workspace.id },
      OR: [
        { organizationId: workspace.organizationId },
        { userId: user.id },
        { emailHash: sha256(emailKey(user.email)) },
      ],
    },
    select: { id: true },
  })
  return used ? 'The free trial was already used' : null
}

/** Whether this person may start the workspace's trial now (BillingResponse.trialAvailable). */
export async function trialAvailable(workspaceId: string, user: Person) {
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true, organizationId: true },
  })
  if (!workspace) return false
  const existing = await prisma.billingTrial.findUnique({ where: { workspaceId } })
  if (existing && existing.endReason !== 'checkout') return false
  return !(await refusal(prisma, workspace, user))
}

/** Under the workspace billing lock. A retry can replace its own abandoned Checkout.
 * Mark the reservation closed to the legacy clock so it never grants access by itself. */
export async function reserveCheckout(
  tx: Prisma.TransactionClient,
  workspace: { id: string; organizationId: string },
  user: Person,
) {
  const emailHash = sha256(emailKey(user.email))
  await lockIdentity(tx, user.id, emailHash, workspace.organizationId)
  const refused = await refusal(tx, workspace, user)
  if (refused) throw new HTTPException(409, { message: refused })
  const data = { endedAt: new Date(), endReason: 'checkout', emailHash }
  await tx.billingTrial.upsert({
    where: { workspaceId: workspace.id },
    create: {
      workspaceId: workspace.id,
      organizationId: workspace.organizationId,
      userId: user.id,
      ...data,
    },
    update: data,
  })
}

async function lockIdentity(
  tx: Prisma.TransactionClient,
  userId: string,
  emailHash: string,
  organizationId: string,
) {
  const keys = [
    `trial:user:${userId}`,
    `trial:email:${emailHash}`,
    `trial:org:${organizationId}`,
  ].sort()
  for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`
}

/**
 * Reserves the workspace's trial for this person: pending until an AI account is connected on
 * its cloud computer, which the caller then makes (src/billing.ts applyPlan). Again on a trial
 * still pending or active: nothing new, so its computer is made again if it is missing. Under
 * locks on the person, their email and the organization, so two at once (two tabs, two
 * workspaces) make one. 409 when refused.
 */
export async function reserveTrial(workspaceId: string, user: Person) {
  const existing = await trialOf(workspaceId)
  if (existing) {
    if (existing.status === 'expired')
      throw new HTTPException(409, { message: 'The free trial of this workspace is over' })
    return
  }
  const workspace = await prisma.workspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: { id: true, organizationId: true },
  })
  const emailHash = sha256(emailKey(user.email))
  await prisma.$transaction(async (tx) => {
    await lockIdentity(tx, user.id, emailHash, workspace.organizationId)
    if (await tx.billingTrial.findUnique({ where: { workspaceId } })) return
    const refused = await refusal(tx, workspace, user)
    if (refused) throw new HTTPException(409, { message: refused })
    await tx.billingTrial.create({
      data: {
        workspaceId,
        organizationId: workspace.organizationId,
        userId: user.id,
        emailHash,
      },
    })
  })
}

export const TRIAL_OVER =
  'The free trial of Brigade Cloud is over: the cloud computer sleeps until an owner or admin subscribes in Settings › Billing'
