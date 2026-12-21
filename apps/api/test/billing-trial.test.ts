import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { after, before, test, type TestContext } from 'node:test'
import { Hono } from 'hono'
import pg from 'pg'

// The free trial of the cloud computer (src/trial.ts) and AI included (src/billing.ts PLANS,
// includedPeriod, grantIncludedAI). The trial: reserved without a card, pending until an AI
// account is connected on its cloud computer, then 7 days or 10 hours; its end stops a computer
// that works, and the work sent to it waits for a plan. One trial per workspace, organization,
// person, email and AI account. AI included: its price, its hours, its AI given once per paid
// period. boat's API and Stripe are faked; the database is the local one of apps/api/.env, in
// organizations of their own removed at the end. Without a database to reach, skipped.
const fromEnvFile = () => {
  try {
    const line = readFileSync(new URL('../.env', import.meta.url), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('DATABASE_URL='))
    return line?.slice('DATABASE_URL='.length).replace(/^"|"$/g, '') || undefined
  } catch {
    return undefined
  }
}
process.env.DATABASE_URL ??= fromEnvFile() ?? 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
process.env.STRIPE_SECRET_KEY = 'sk_test_never_called'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_billing_trial_test'
process.env.BOAT_API_KEY = 'test'
process.env.POSTHOG_KEY = ''
process.env.POSTHOG_HOST = 'https://posthog.test'
process.env.OPENROUTER_API_KEY = ''
process.env.INCLUDED_OPENROUTER_API_KEY = ''

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select "id" from "BillingTrial" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

// boat, faked: what Brigade asked of it.
const { BoatApi } = createRequire(
  new URL('../../../packages/providers/package.json', import.meta.url),
)('@boatdev/sdk') as typeof import('@boatdev/sdk')
const boat = { stops: [] as string[], created: 0 }
Object.assign(BoatApi.prototype, {
  create: async () => {
    boat.created++
    return { sandbox: { id: `sb-${randomUUID().slice(0, 8)}` } }
  },
  update: async () => ({}),
  get: async () => ({ sandbox: { state: 'ready' } }),
  deleteSandbox: async () => ({}),
  stop: async ({ sandboxId }: { sandboxId: string }) => {
    boat.stops.push(sandboxId)
    return {}
  },
  resume: async () => ({}),
  command: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
})

const { prisma } = await import('../src/db.js')
const billing = await import('../src/billing.js')
const trial = await import('../src/trial.js')
const cloud = await import('../src/cloud.js')
const { HTTPException } = await import('hono/http-exception')
const { auth } = await import('../src/auth.js')
const { billing: billingRoutes } = await import('../src/routes/billing.js')
const { sessionStub } = await import('./session-stub.js')

// --- Stripe, faked -------------------------------------------------------------------------

const stripe = billing.stripeClient!
const nowS = Math.floor(Date.now() / 1000)
const prices = {
  cloud: { id: 'price_cloud', lookup_key: 'brigade_cloud_monthly' },
  starter: { id: 'price_starter', lookup_key: 'brigade_cloud_starter_monthly' },
  included: { id: 'price_included', lookup_key: 'brigade_cloud_included_monthly' },
}
type Fake = Record<string, any>
const fake = {
  subscriptions: new Map<string, Fake>(),
  sessions: [] as Fake[],
  looked: [] as string[],
}
stripe.subscriptions.retrieve = (async (subscriptionId: string) =>
  structuredClone(fake.subscriptions.get(subscriptionId))) as never
stripe.subscriptions.list = ((params: { customer: string }) =>
  (async function* () {
    for (const subscription of fake.subscriptions.values())
      if (subscription.customer === params.customer) yield structuredClone(subscription)
  })()) as never
stripe.customers.create = (async (params: Fake) => ({
  id: `cus_${randomUUID().slice(0, 8)}`,
  ...params,
})) as never
stripe.prices.list = (async (params: { lookup_keys: string[] }) => {
  fake.looked.push(...params.lookup_keys)
  return {
    data: Object.values(prices).filter((p) => params.lookup_keys.includes(p.lookup_key)),
  }
}) as never
stripe.checkout.sessions.list = ((params: { customer: string; status: string }) =>
  (async function* () {
    for (const session of fake.sessions)
      if (session.customer === params.customer && session.status === params.status) yield session
  })()) as never
stripe.checkout.sessions.create = (async (params: Fake) => {
  const id = `cs_${randomUUID().slice(0, 8)}`
  const session = { id, ...params, status: 'open', url: `https://checkout.test/${id}` }
  fake.sessions.push(session)
  return session
}) as never

/** A Stripe subscription of the workspace on `price`, its period [start, end) in seconds. */
const subscription = (
  workspaceId: string,
  price: Fake,
  period: { start: number; end: number } = { start: nowS - 86400, end: nowS + 29 * 86400 },
): Fake => ({
  id: `sub_${randomUUID().slice(0, 8)}`,
  object: 'subscription',
  status: 'active',
  customer: `cus_${workspaceId}`,
  cancel_at_period_end: false,
  cancel_at: null,
  canceled_at: null,
  ended_at: null,
  start_date: nowS,
  metadata: { workspaceId },
  items: {
    data: [
      {
        id: `si_${randomUUID().slice(0, 8)}`,
        quantity: 1,
        current_period_start: period.start,
        current_period_end: period.end,
        price,
      },
    ],
  },
})

// --- Fixtures ------------------------------------------------------------------------------

const id = randomUUID().slice(0, 8)
const HOUR = 3_600_000
const DAY = 24 * HOUR
const orgs: string[] = []
const users: string[] = []

/** A person of their own. */
async function person(email = `trial-${randomUUID().slice(0, 8)}-${id}@example.com`) {
  const user = await prisma.user.create({
    data: { id: `user-trial-${randomUUID().slice(0, 8)}`, name: 'Trial', email },
  })
  users.push(user.id)
  return user
}

/** An organization of its own with one workspace, `user` its owner. */
async function workspaceOf(user?: { id: string }) {
  const organizationId = `org-trial-${randomUUID().slice(0, 8)}`
  orgs.push(organizationId)
  await prisma.organization.create({
    data: { id: organizationId, name: organizationId, slug: organizationId },
  })
  const workspace = await prisma.workspace.create({ data: { organizationId, name: 'Trial' } })
  if (user)
    await prisma.member.create({
      data: {
        id: `member-${randomUUID().slice(0, 8)}`,
        organizationId,
        userId: user.id,
        role: 'owner',
      },
    })
  return workspace
}

/** A run of the workspace's cloud computer from `from`, `hours` long (null: still running). */
const run = (workspace: { id: string; organizationId: string }, from: Date, hours: number | null) =>
  prisma.vmRun.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      kind: 'computer',
      size: '4x8',
      start: 'resume',
      status: hours === null ? 'open' : 'closed',
      startedAt: from,
      stoppedAt: hours === null ? null : new Date(from.getTime() + hours * HOUR),
    },
  })

/** The workspace's cloud computer, running at boat. */
async function cloudComputer(workspace: { id: string; organizationId: string }) {
  const computer = await prisma.computer.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      kind: 'cloud',
      name: 'Cloud computer',
      status: 'running',
      providerRef: { provider: 'boat', id: `sb-${workspace.id}` },
    },
  })
  await prisma.runner.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      computerId: computer.id,
      tokenHash: randomUUID(),
    },
  })
  return computer
}

/** A Claude account signed in on the computer, as a sign-in leaves it. */
async function connectAi(
  workspace: { id: string; organizationId: string },
  computerId: string,
  userId: string,
  email: string | null = `claude-${randomUUID().slice(0, 8)}@example.com`,
) {
  const memberId =
    (await prisma.member.findFirst({ where: { organizationId: workspace.organizationId, userId } }))
      ?.id ??
    (
      await prisma.member.create({
        data: {
          id: `member-${randomUUID().slice(0, 8)}`,
          organizationId: workspace.organizationId,
          userId,
          role: 'owner',
        },
      })
    ).id
  return prisma.account.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      memberId,
      computerId,
      provider: 'claude_code',
      label: 'Claude',
      email,
      status: 'ready',
    },
  })
}

/** Moves the trial's dates back by `ms`, as if it had been reserved (and started) that long ago. */
async function age(workspaceId: string, ms: number) {
  const row = await prisma.billingTrial.findUniqueOrThrow({ where: { workspaceId } })
  await prisma.billingTrial.update({
    where: { workspaceId },
    data: {
      createdAt: new Date(row.createdAt.getTime() - ms),
      ...(row.startedAt && { startedAt: new Date(row.startedAt.getTime() - ms) }),
    },
  })
}

const conflict = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof HTTPException, String(error))
  assert.equal(error.status, 409)
  assert.match(error.message, pattern)
  return true
}

before(() => {
  if (skip) return
})

after(async () => {
  if (skip) return
  // Computers a plan made are installed in the background: done before their rows go.
  for (
    let i = 0;
    i < 250 &&
    (await prisma.computer.count({
      where: { organizationId: { in: orgs }, status: 'creating' },
    }));
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 20))
  await prisma.billingTrial.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.user.deleteMany({ where: { id: { in: users } } })
  await prisma.$disconnect()
})

// --- Tests: the trial ----------------------------------------------------------------------
test(
  'Starter trial requires a card, grants nothing before Stripe and pauses after ten hours',
  { skip },
  async () => {
    const user = await person()
    const workspace = await workspaceOf(user)
    const workspaceId = workspace.id
    const start = () =>
      billing.startCheckout({
        workspaceId,
        user,
        from: 'onboarding',
        cancelUrl: 'http://localhost:3000/onboarding',
        tier: 'starter',
        trial: true,
      })
    await trial.reserveTrial(workspaceId, user)
    await start()
    const first = fake.sessions.at(-1)!
    assert.equal(first.payment_method_collection, 'always')
    assert.deepEqual(first.payment_method_types, ['card'])
    assert.deepEqual(first.line_items, [{ price: 'price_starter', quantity: 1 }])
    assert.equal(first.subscription_data.trial_period_days, 7)
    assert.equal(
      first.subscription_data.trial_settings.end_behavior.missing_payment_method,
      'cancel',
    )
    assert.equal(await billing.cloudEntitled(workspaceId), false)
    assert.equal(await trial.trialAvailable(workspaceId, user), true)
    first.status = 'expired'
    await start()
    const other = await workspaceOf(user)
    assert.equal(await trial.trialAvailable(other.id, user), false)
    const session = fake.sessions.at(-1)!
    const sub = subscription(workspaceId, prices.starter, {
      start: nowS - 86400,
      end: nowS + 6 * 86400,
    })
    Object.assign(sub, {
      status: 'trialing',
      customer: session.customer,
      metadata: session.metadata,
    })
    fake.subscriptions.set(sub.id, sub)
    const sync = () =>
      billing.reconcile({ workspaceId, subscriptionId: sub.id, rowId: session.metadata.rowId })
    await sync()
    assert.equal(await trial.trialAvailable(workspaceId, user), false)
    assert.equal(await billing.cloudEntitled(workspaceId), true)
    assert.equal(await billing.planEntitled(workspaceId), false)
    await run(workspace, new Date((nowS - 86400) * 1000), 10)
    const access = await billing.cloudAccess(workspaceId)
    assert.equal(!access.ok && access.reason, 'hours')
    assert.equal(
      (await billing.cloudAccess(workspaceId, new Date((nowS + 8 * 86400) * 1000))).ok,
      false,
    )
    sub.status = 'past_due'
    sub.trial_end = nowS
    sub.items.data[0].current_period_start = nowS
    sub.items.data[0].current_period_end = nowS + 30 * 86400
    for (let retry = 0; retry < 2; retry++) {
      await sync()
      assert.equal(await billing.cloudEntitled(workspaceId), false)
      assert.equal(await billing.planEntitled(workspaceId), false)
    }
    sub.status = 'active'
    await sync()
    assert.equal(await billing.cloudEntitled(workspaceId), true)
    const usage = await billing.starterUsage(
      workspaceId,
      (await billing.workspacePlan(workspaceId))!,
      new Date(nowS * 1000),
    )
    assert.equal(usage.includedHours, 100)
    assert.equal(usage.usedHours, 0)
    // An established subscriber keeps the normal grace period for later renewals.
    sub.status = 'past_due'
    await sync()
    assert.equal(await billing.cloudEntitled(workspaceId), true)
  },
)

test('emails are one mailbox whatever their dots, case or +tag', () => {
  assert.equal(trial.emailKey('A.Da+trial@Gmail.com'), 'ada@gmail.com')
  assert.equal(trial.emailKey('ada@googlemail.com'), 'ada@gmail.com')
  assert.equal(trial.emailKey('a.da+x@example.com'), 'a.da@example.com')
  assert.equal(trial.TRIAL.days, 7)
  assert.equal(trial.TRIAL.hours, 10)
})

test(
  'a reserved trial runs the cloud computer, pending, and nothing else of a plan',
  { skip },
  async () => {
    const user = await person()
    const workspace = await workspaceOf(user)
    assert.equal(await trial.trialAvailable(workspace.id, user), true)
    assert.equal(await billing.cloudEntitled(workspace.id), false)
    await trial.reserveTrial(workspace.id, user)
    const state = await trial.trialOf(workspace.id)
    assert.equal(state?.status, 'pending')
    assert.equal(state?.endsAt, null)
    assert.deepEqual(await billing.cloudAccess(workspace.id), { ok: true })
    // Email and dictation, which cost per use, and threads' own machines are not in it.
    assert.equal(await billing.planEntitled(workspace.id), false)
    assert.equal(await billing.threadMachinesAllowed(workspace.id), false)
    // Again: nothing new.
    await trial.reserveTrial(workspace.id, user)
    assert.equal(await prisma.billingTrial.count({ where: { workspaceId: workspace.id } }), 1)
    assert.equal(await trial.trialAvailable(workspace.id, user), false)
  },
)

test('the pending phase is short: 48 hours, or 2 hours of the computer', { skip }, async () => {
  const user = await person()
  const lapsed = await workspaceOf(user)
  await trial.reserveTrial(lapsed.id, user)
  await age(lapsed.id, 48 * HOUR + 60_000)
  const state = await trial.trialOf(lapsed.id)
  assert.equal(state?.status, 'expired')
  assert.equal(state?.endReason, 'pending')
  const access = await billing.cloudAccess(lapsed.id)
  assert.equal(!access.ok && access.reason, 'trial')
  await assert.rejects(billing.requireCloudPlan(lapsed.id), (error: unknown) => {
    assert.ok(error instanceof HTTPException)
    assert.equal(error.status, 402)
    assert.match(error.message, /free trial of Brigade Cloud is over/)
    return true
  })
  // An AI account connected after that does not bring it back.
  await connectAi(lapsed, (await cloudComputer(lapsed)).id, user.id)
  assert.equal((await trial.trialOf(lapsed.id))?.status, 'expired')
  // Expired, it cannot be reserved again.
  await assert.rejects(trial.reserveTrial(lapsed.id, user), conflict(/is over/))

  const other = await person()
  const busy = await workspaceOf(other)
  await trial.reserveTrial(busy.id, other)
  await age(busy.id, 3 * HOUR)
  // The computer has run 2 hours and a half, no AI account connected yet.
  await run(busy, new Date(Date.now() - 2.5 * HOUR), null)
  assert.equal((await trial.trialOf(busy.id))?.status, 'expired')
  assert.equal(await billing.cloudEntitled(busy.id), false)
})

test('connecting an AI account starts the clock: 7 days from then', { skip }, async () => {
  const user = await person()
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  // Hours of pending count, and do not start the clock.
  await age(workspace.id, 20 * HOUR)
  assert.equal((await trial.trialOf(workspace.id))?.status, 'pending')
  const computer = await cloudComputer(workspace)
  const before = Date.now()
  await connectAi(workspace, computer.id, user.id)
  await trial.noteAiConnected(workspace.id)
  const state = await trial.trialOf(workspace.id)
  assert.equal(state?.status, 'active')
  const endsAt = state!.endsAt!.getTime()
  assert.ok(endsAt >= before + 7 * DAY && endsAt <= Date.now() + 7 * DAY, 'ends 7 days after')
  assert.deepEqual(await billing.cloudAccess(workspace.id), { ok: true })
})

test('the clock also starts when only read: no hook needed', { skip }, async () => {
  const user = await person()
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  const computer = await cloudComputer(workspace)
  await connectAi(workspace, computer.id, user.id)
  assert.equal((await trial.trialOf(workspace.id))?.status, 'active')
})

test('an AI account on a personal computer does not start it', { skip }, async () => {
  const user = await person()
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  const own = await prisma.computer.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      kind: 'member_machine',
      name: 'Mac',
      status: 'running',
    } as never,
  })
  await connectAi(workspace, own.id, user.id)
  assert.equal((await trial.trialOf(workspace.id))?.status, 'pending')
})

test('the trial ends on time, and its computer stops even while it works', { skip }, async () => {
  boat.stops.length = 0
  const user = await person()
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  const computer = await cloudComputer(workspace)
  await connectAi(workspace, computer.id, user.id)
  assert.equal((await trial.trialOf(workspace.id))?.status, 'active')
  // Working right now: a run still open, an hour in.
  await run(workspace, new Date(Date.now() - HOUR), null)
  await cloud.enforcePlans(workspace.id)
  assert.deepEqual(boat.stops, [], 'not stopped while the trial lasts')
  // Seven days later (its dates moved back).
  await age(workspace.id, 7 * DAY)
  const state = await trial.trialOf(workspace.id)
  assert.equal(state?.status, 'expired')
  assert.equal(state?.endReason, 'time')
  await cloud.enforcePlans(workspace.id)
  assert.deepEqual(boat.stops, [`sb-${workspace.id}`])
  assert.equal(
    (await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })).status,
    'stopped',
  )
})

test(
  'the trial ends at 10 hours of the computer, counted from its reservation',
  { skip },
  async () => {
    const user = await person()
    const workspace = await workspaceOf(user)
    await trial.reserveTrial(workspace.id, user)
    await age(workspace.id, 40 * HOUR)
    // 1.5 hours while pending (under its 2), then 8 hours once started: 9.5.
    await run(workspace, new Date(Date.now() - 39 * HOUR), 1.5)
    const computer = await cloudComputer(workspace)
    await connectAi(workspace, computer.id, user.id)
    assert.equal((await trial.trialOf(workspace.id))?.status, 'active')
    await run(workspace, new Date(Date.now() - 20 * HOUR), 8)
    let state = await trial.trialOf(workspace.id)
    assert.equal(state?.status, 'active')
    assert.equal(state?.usedMinutes, 570)
    // Running now, past the tenth hour.
    await run(workspace, new Date(Date.now() - 40 * 60_000), null)
    state = await trial.trialOf(workspace.id)
    assert.equal(state?.status, 'expired')
    assert.equal(state?.endReason, 'hours')
    assert.equal(await billing.cloudEntitled(workspace.id), false)
  },
)

test('one trial per organization, person and email address', { skip }, async () => {
  const user = await person(`a.da+one-${id}@gmail.com`)
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  // Another workspace of the same organization, by another person.
  const second = await prisma.workspace.create({
    data: { organizationId: workspace.organizationId, name: 'Second' },
  })
  const colleague = await person()
  await assert.rejects(trial.reserveTrial(second.id, colleague), conflict(/already used/))
  // The same person, in an organization of their own.
  const elsewhere = await workspaceOf(user)
  assert.equal(await trial.trialAvailable(elsewhere.id, user), false)
  await assert.rejects(trial.reserveTrial(elsewhere.id, user), conflict(/already used/))
  // Another account on the same mailbox, written another way.
  const alias = await person(`ADA+two-${id}@googlemail.com`.replace('ADA', 'a.d.a'))
  assert.equal(trial.emailKey(alias.email), trial.emailKey(user.email))
  const aliasWorkspace = await workspaceOf(alias)
  await assert.rejects(trial.reserveTrial(aliasWorkspace.id, alias), conflict(/already used/))
  // Its rows outlive the workspace: deleted, it gives no new trial.
  await prisma.workspace.delete({ where: { id: workspace.id } })
  const fresh = await workspaceOf(user)
  await assert.rejects(trial.reserveTrial(fresh.id, user), conflict(/already used/))
})

test('no trial for a workspace that has, or had, a paid plan', { skip }, async () => {
  const user = await person()
  const workspace = await workspaceOf(user)
  await prisma.billingSubscription.create({
    data: {
      workspaceId: workspace.id,
      plan: 'cloud',
      tier: 'starter',
      status: 'canceled',
      stripeSubscriptionId: `sub_old_${id}`,
    },
  })
  assert.equal(await trial.trialAvailable(workspace.id, user), false)
  await assert.rejects(trial.reserveTrial(workspace.id, user), conflict(/Brigade Cloud plan/))
})

test('two reservations at once, by one person in two workspaces: one trial', { skip }, async () => {
  const user = await person()
  const a = await workspaceOf(user)
  const b = await workspaceOf(user)
  const results = await Promise.allSettled([
    trial.reserveTrial(a.id, user),
    trial.reserveTrial(b.id, user),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(await prisma.billingTrial.count({ where: { userId: user.id } }), 1)
})

test(
  'concurrent activations with one AI identity leave exactly one active trial',
  { skip },
  async () => {
    const identity = `shared-${randomUUID()}@example.com`
    const ids: string[] = []
    for (let i = 0; i < 2; i++) {
      const user = await person()
      const workspace = await workspaceOf(user)
      await trial.reserveTrial(workspace.id, user)
      await connectAi(workspace, (await cloudComputer(workspace)).id, user.id, identity)
      ids.push(workspace.id)
    }
    const states = await Promise.all(ids.map((id) => trial.trialOf(id)))
    assert.deepEqual(states.map((s) => s?.status).sort(), ['active', 'expired'])
    assert.equal(states.find((s) => s?.status === 'expired')?.endReason, 'ai_reused')
  },
)

test('an AI account that ran another trial ends this one at once', { skip }, async () => {
  const shared = `Shared.Claude+${id}@gmail.com`
  const first = await person()
  const one = await workspaceOf(first)
  await trial.reserveTrial(one.id, first)
  await connectAi(one, (await cloudComputer(one)).id, first.id, shared)
  assert.equal((await trial.trialOf(one.id))?.status, 'active')
  const second = await person()
  const two = await workspaceOf(second)
  await trial.reserveTrial(two.id, second)
  await connectAi(
    two,
    (await cloudComputer(two)).id,
    second.id,
    `sharedclaude+other@gmail.com`.replace('other', id),
  )
  const state = await trial.trialOf(two.id)
  assert.equal(state?.status, 'expired')
  assert.equal(state?.endReason, 'ai_reused')
  // The first one goes on.
  assert.equal((await trial.trialOf(one.id))?.status, 'active')
})

test('a plan ends the trial for good: canceled, it does not bring it back', { skip }, async () => {
  const user = await person()
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  const subscribed = subscription(workspace.id, prices.starter)
  fake.subscriptions.set(subscribed.id, subscribed)
  await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
  const row = await prisma.billingTrial.findUniqueOrThrow({ where: { workspaceId: workspace.id } })
  assert.equal(row.endReason, 'subscribed')
  assert.equal((await billing.planOf(workspace.id)).tier, 'starter')
  Object.assign(subscribed, { status: 'canceled', ended_at: nowS })
  await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
  const access = await billing.cloudAccess(workspace.id)
  assert.equal(!access.ok && access.reason, 'trial')
})

test('work sent while the trial is over waits for a plan rather than fail', { skip }, async () => {
  const { giveUp } = await import('../src/runner-commands.js')
  const user = await person()
  const workspace = await workspaceOf(user)
  await trial.reserveTrial(workspace.id, user)
  const computer = await cloudComputer(workspace)
  await connectAi(workspace, computer.id, user.id)
  assert.equal((await trial.trialOf(workspace.id))?.status, 'active')
  await age(workspace.id, 8 * DAY)
  const member = await prisma.member.findFirstOrThrow({
    where: { organizationId: workspace.organizationId, userId: user.id },
  })
  const teammate = await prisma.teammate.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      name: 'Riley',
    } as never,
  })
  const session = await prisma.session.create({
    data: {
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      teammateId: teammate.id,
      startedByMemberId: member.id,
      computerId: computer.id,
      title: 'A thread',
      status: 'idle',
      lastSeq: 0,
    } as never,
  })
  const command = await prisma.runnerCommand.create({
    data: {
      id: randomUUID(),
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      computerId: computer.id,
      sessionId: session.id,
      type: 'thread.prompt',
      message: { type: 'thread.prompt', text: 'Go on', memberId: null } as never,
      createdAt: new Date(Date.now() - 30 * HOUR),
    },
  })
  await giveUp(Date.now())
  const kept = await prisma.runnerCommand.findUniqueOrThrow({ where: { id: command.id } })
  assert.equal(kept.status, 'pending')
  assert.ok((await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })).hoursHeldAt)
})

// --- Tests: the routes ---------------------------------------------------------------------

test(
  'a shared key only advertises AI included once Stripe has an active price',
  { skip },
  async ({ mock }) => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const user = await person()
    const workspace = await workspaceOf(user)
    const { env } = await import('../src/config.js')
    const getSession = auth.api.getSession
    const list = stripe.prices.list
    const key = env.OPENROUTER_API_KEY
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: user.id },
      session: {
        id: `session-${id}`,
        activeOrganizationId: workspace.organizationId,
        activeWorkspaceId: workspace.id,
      },
    }))
    const app = new Hono().route('/api/billing', billingRoutes)
    const offered = async () => {
      const response = await app.request('/api/billing')
      assert.equal(response.status, 200)
      return ((await response.json()) as Fake).aiIncludedAvailable
    }
    try {
      env.OPENROUTER_API_KEY = 'test-shared'
      stripe.prices.list = (async () => ({ data: [] })) as never
      assert.equal(await offered(), false)
      mock.timers.tick(61_000)
      stripe.prices.list = (async () => {
        throw new Error('Stripe unavailable')
      }) as never
      assert.equal(await offered(), false)
      stripe.prices.list = (async (params: Fake) => {
        assert.equal(params.active, true)
        assert.equal(params.type, 'recurring')
        assert.deepEqual(params.lookup_keys, [prices.included.lookup_key])
        return { data: [prices.included] }
      }) as never
      assert.equal(await offered(), true)
      stripe.prices.list = (async () => ({ data: [] })) as never
      await assert.rejects(
        billing.startCheckout({
          workspaceId: workspace.id,
          user,
          from: 'onboarding',
          cancelUrl: 'http://localhost:3000/onboarding',
          tier: 'included',
        }),
        conflict(/not available/),
      )
      assert.equal(await offered(), false)
    } finally {
      stripe.prices.list = list
      env.OPENROUTER_API_KEY = key
      ;(auth.api as { getSession: unknown }).getSession = getSession
    }
  },
)

async function captureBillingEvents(t: TestContext) {
  const { env } = await import('../src/config.js')
  const { flushAnalytics } = await import('../src/analytics.js')
  const events: Fake[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://posthog.test/batch/')
    events.push(...JSON.parse(String(init.body)).batch)
    return new Response('{}')
  })
  env.POSTHOG_KEY = 'test'
  t.after(() => {
    env.POSTHOG_KEY = undefined
  })
  return async () => {
    await flushAnalytics()
    return events
      .splice(0)
      .filter((event) =>
        ['checkout_started', 'computer_chosen', 'trial_started', 'subscription_started'].includes(
          event.event,
        ),
      )
  }
}

test('checkout analytics distinguish trial attempts from paid Starter', { skip }, async (t) => {
  const captured = await captureBillingEvents(t)
  const user = await person()
  const workspace = await workspaceOf(user)
  const getSession = auth.api.getSession
  ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
    user: { id: user.id },
    session: {
      id: `session-${id}`,
      activeOrganizationId: workspace.organizationId,
      activeWorkspaceId: workspace.id,
    },
  }))
  const app = new Hono().route('/api/billing', billingRoutes)
  try {
    for (const [path, from, trial, first] of [
      ['trial', 'onboarding', true, true],
      ['trial?from=billing', 'billing', true, false],
      ['checkout', 'billing', false, false],
    ] as const) {
      const res = await app.request(`/api/billing/${path}`, {
        method: 'POST',
        ...(!trial && {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ from, tier: 'starter' }),
        }),
      })
      assert.equal(res.status, 200)
      const events = await captured()
      const session = fake.sessions.at(-1)!
      session.status = 'expired'
      assert.equal(JSON.stringify(events).includes(session.url), false)
      assert.deepEqual(
        events.map((e) => e.event),
        from === 'onboarding' ? ['checkout_started', 'computer_chosen'] : ['checkout_started'],
      )
      const checkout = events[0]!
      assert.equal(checkout.distinct_id, user.id)
      assert.equal(checkout.properties.$groups.workspace, workspace.id)
      assert.equal(checkout.properties.tier, 'starter')
      assert.equal(checkout.properties.trial, trial)
      assert.equal(checkout.properties.from, from)
      assert.equal(checkout.properties.first, first)
      if (from === 'onboarding') assert.equal(events[1]!.properties.kind, 'cloud')
    }
  } finally {
    ;(auth.api as { getSession: unknown }).getSession = getSession
  }
})

test(
  'POST /trial opens Stripe and only a confirmed trial makes the cloud computer',
  { skip },
  async (t) => {
    const captured = await captureBillingEvents(t)
    const user = await person()
    const workspace = await workspaceOf(user)
    const getSession = auth.api.getSession
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: user.id },
      session: {
        id: `session-${id}`,
        activeOrganizationId: workspace.organizationId,
        activeWorkspaceId: workspace.id,
      },
    }))
    try {
      const app = new Hono().route('/api/billing', billingRoutes)
      let res = await app.request('/api/billing')
      assert.equal(res.status, 200)
      let body = (await res.json()) as Fake
      assert.equal(body.trialAvailable, true)
      assert.equal(body.aiIncludedAvailable, false)
      assert.equal(body.trial, undefined)

      const createdBefore = boat.created
      res = await app.request('/api/billing/trial', { method: 'POST' })
      assert.equal(res.status, 200, await res.clone().text())
      const session = fake.sessions.at(-1)!
      assert.deepEqual(await res.json(), { url: session.url })
      assert.equal(boat.created, createdBefore)
      assert.equal(
        await prisma.computer.count({ where: { workspaceId: workspace.id, kind: 'cloud' } }),
        0,
      )
      assert.deepEqual(
        (await captured()).map((e) => e.event),
        ['checkout_started', 'computer_chosen'],
      )
      const sub = subscription(workspace.id, prices.starter, { start: nowS, end: nowS + 7 * 86400 })
      Object.assign(sub, {
        status: 'trialing',
        customer: session.customer,
        metadata: session.metadata,
      })
      fake.subscriptions.set(sub.id, sub)
      await billing.reconcile({
        workspaceId: workspace.id,
        subscriptionId: sub.id,
        rowId: session.metadata.rowId,
      })
      const computer = await prisma.computer.findFirst({
        where: { workspaceId: workspace.id, kind: 'cloud' },
      })
      assert.ok(computer, 'its cloud computer is made')
      for (let i = 0; i < 100 && boat.created === createdBefore; i++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(boat.created, createdBefore + 1)
      // Its making, in the background, done before the test's rows go.
      for (
        let i = 0;
        i < 200 &&
        (await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } })).status ===
          'creating';
        i++
      )
        await new Promise((resolve) => setTimeout(resolve, 20))

      res = await app.request('/api/billing')
      body = (await res.json()) as Fake
      assert.equal(body.trialAvailable, false)
      assert.equal(body.trial, undefined)
      assert.equal(body.plan.status, 'trialing')
      assert.equal(body.plan.hours.included, 10)
      res = await app.request('/api/billing/trial', { method: 'POST' })
      assert.equal(res.status, 409)
      const confirmed = await captured()
      assert.deepEqual(
        confirmed.map((e) => e.event),
        ['trial_started'],
        'one confirmation, no extra checkout on rejection',
      )
      assert.equal(confirmed[0]!.distinct_id, user.id)
      assert.equal(confirmed[0]!.properties.tier, 'starter')
    } finally {
      ;(auth.api as { getSession: unknown }).getSession = getSession
    }
  },
)

// --- Tests: AI included --------------------------------------------------------------------

test('AI included: its price, its hours and its upgrade to Max', { skip }, async () => {
  assert.equal(billing.tierOfPrice('brigade_cloud_included_monthly'), 'included')
  assert.equal(billing.hoursOfTier('included'), 100)
  assert.equal(billing.hoursOfTier('cloud'), null)
  const workspace = await workspaceOf()
  await prisma.billingSubscription.create({
    data: {
      workspaceId: workspace.id,
      plan: 'cloud',
      tier: 'included',
      status: 'active',
      periodStart: new Date(Date.now() - 10 * DAY),
      periodEnd: new Date(Date.now() + 20 * DAY),
    },
  })
  assert.equal(await billing.planEntitled(workspace.id), true)
  assert.equal(await billing.threadMachinesAllowed(workspace.id), false)
  assert.deepEqual(await billing.cloudAccess(workspace.id), { ok: true })
  await run(workspace, new Date(Date.now() - 5 * DAY), 101)
  await assert.rejects(billing.requireCloudPlan(workspace.id), (error: unknown) => {
    assert.ok(error instanceof HTTPException)
    assert.equal(error.status, 402)
    assert.match(error.message, /100 cloud computer hours of AI included are used up/)
    return true
  })
})

test(
  "AI included's Checkout only while its AI can be sold, on its own price",
  { skip },
  async () => {
    const user = await person()
    const workspace = await workspaceOf(user)
    const start = () =>
      billing.startCheckout({
        workspaceId: workspace.id,
        user,
        from: 'onboarding',
        cancelUrl: 'http://localhost:3000/onboarding',
        tier: 'included',
      })
    await assert.rejects(start(), conflict(/not available/))
    const available = billing.includedHooks.available
    billing.includedHooks.available = () => true
    try {
      fake.looked.length = 0
      assert.match(await start(), /^https:\/\/checkout\.test\//)
      assert.deepEqual(fake.looked, ['brigade_cloud_included_monthly'])
      assert.deepEqual(fake.sessions.at(-1)!.line_items, [{ price: 'price_included', quantity: 1 }])
      assert.equal(fake.sessions.at(-1)!.subscription_data.trial_period_days, undefined)
    } finally {
      billing.includedHooks.available = available
    }
  },
)

test(
  "AI included's AI is given once per paid period: at its start and each renewal",
  { skip },
  async () => {
    const workspace = await workspaceOf()
    const granted: string[] = []
    const ensure = billing.includedHooks.ensure
    let fail = 0
    billing.includedHooks.ensure = async (workspaceId: string) => {
      if (fail > 0) {
        fail--
        throw new Error('AI engine unreachable')
      }
      granted.push(workspaceId)
    }
    try {
      const subscribed = subscription(workspace.id, prices.included)
      subscribed.status = 'incomplete'
      fake.subscriptions.set(subscribed.id, subscribed)
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      assert.equal(await billing.includedPeriod(workspace.id), null, 'not paid yet')
      assert.deepEqual(granted, [])

      // Paid: its first period, given once, whatever the events that follow.
      subscribed.status = 'active'
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      const period = await billing.includedPeriod(workspace.id)
      assert.equal(period?.start.getTime(), subscribed.items.data[0].current_period_start * 1000)
      assert.equal(period?.end.getTime(), subscribed.items.data[0].current_period_end * 1000)
      assert.deepEqual(granted, [workspace.id])

      // Renewed, and the AI engine fails once: the webhook is answered 503, and its retry gives it.
      subscribed.items.data[0].current_period_start = nowS - 60
      subscribed.items.data[0].current_period_end = nowS + 30 * 86400
      fail = 1
      await assert.rejects(
        billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id }),
        /AI engine unreachable/,
      )
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      assert.deepEqual(granted, [workspace.id, workspace.id])

      // A payment being retried: no paid period.
      subscribed.status = 'past_due'
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      assert.equal(await billing.includedPeriod(workspace.id), null)
      // Moved to Starter: none either.
      subscribed.status = 'active'
      subscribed.items.data[0].price = prices.starter
      await billing.reconcile({ workspaceId: workspace.id, subscriptionId: subscribed.id })
      assert.equal(await billing.includedPeriod(workspace.id), null)
      assert.deepEqual(granted, [workspace.id, workspace.id])
    } finally {
      billing.includedHooks.ensure = ensure
    }
  },
)

test('a plan given by hand on AI included has no paid period', { skip }, async () => {
  const workspace = await workspaceOf()
  await prisma.billingSubscription.create({
    data: {
      workspaceId: workspace.id,
      plan: 'cloud',
      tier: 'included',
      status: 'active',
      periodStart: new Date(Date.now() - DAY),
      periodEnd: new Date(Date.now() + DAY),
    },
  })
  assert.equal(await billing.includedPeriod(workspace.id), null)
})
