import { BillingCheckout, type BillingResponse } from '@brigade/contracts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { audit } from '../audit.js'
import {
  TRIAL_PAYMENT_DUE,
  billingEnabled,
  entitles,
  hoursOfTier,
  includedOfferAvailable,
  portalConfiguration,
  refreshPlan,
  startCheckout,
  startUpgrade,
  starterUsage,
  stripeClient,
  tierOf,
  workspaceCustomerId,
} from '../billing.js'
import { env } from '../config.js'
import { prisma } from '../db.js'
import { isGuest, requireSavedAccount } from '../guests.js'
import { trialAvailable, trialOf } from '../trial.js'
import { parseBody, requireRole, requireUser, requireWorkspace, type AppEnv } from '../scope.js'

const billingPage = () => `${env.WEB_URL[0]}/app/billing`
const pageOf = { billing: billingPage, onboarding: () => `${env.WEB_URL[0]}/onboarding` }

/** Settings › Billing: the workspace's plan, Checkout to subscribe, Stripe's portal to manage it. */
export const billing = new Hono<AppEnv>()
  .use(requireUser, requireWorkspace)

  .get('/', async (c) => {
    if (!billingEnabled()) return c.json<BillingResponse>({ enabled: false, plan: null })
    const { workspaceId, role } = c.var.scope
    const plan = await refreshPlan(workspaceId)
    const active = !!plan && entitles(plan.status)
    const tier = tierOf(plan?.tier)
    const usage =
      plan && active && hoursOfTier(tier) !== null ? await starterUsage(workspaceId, plan) : null
    const trial = await trialOf(workspaceId)
    const user = await prisma.user.findUniqueOrThrow({ where: { id: c.var.userId } })
    // Only an owner or admin starts it, and not as a guest.
    const trialOpen =
      !active &&
      !trial &&
      (role === 'owner' || role === 'admin') &&
      !(await isGuest(user.id)) &&
      (await trialAvailable(workspaceId, user))
    return c.json<BillingResponse>({
      enabled: true,
      trialAvailable: trialOpen,
      aiIncludedAvailable: !active && (await includedOfferAvailable()),
      ...(trial && {
        trial: {
          status: trial.status,
          endsAt: trial.endsAt?.toISOString() ?? null,
          usedMinutes: trial.usedMinutes,
        },
      }),
      plan: plan && {
        tier,
        hours: usage && {
          used: Math.round(usage.usedHours * 10) / 10,
          included: usage.includedHours,
          resetsAt: usage.resetsAt.toISOString(),
        },
        status: plan.status === TRIAL_PAYMENT_DUE ? 'past_due' : plan.status,
        active,
        // Given by hand, with no Stripe subscription behind it: nothing to manage.
        complimentary: !plan.stripeSubscriptionId,
        periodEnd: plan.periodEnd?.toISOString() ?? null,
        cancelAt: plan.cancelAtPeriodEnd
          ? (plan.periodEnd?.toISOString() ?? null)
          : (plan.cancelAt?.toISOString() ?? null),
      },
    })
  })

  /** Stripe Checkout for the Cloud plan, for this workspace. Its address, to open. */
  .post('/checkout', async (c) => {
    requireRole(c.var.scope, 'owner', 'admin')
    await requireSavedAccount(c.var.userId, 'Brigade Cloud')
    const { from, tier } = await parseBody(c.req.raw, BillingCheckout)
    if (!billingEnabled())
      throw new HTTPException(409, { message: 'Billing is off on this server' })
    const user = await prisma.user.findUniqueOrThrow({ where: { id: c.var.userId } })
    const url = await startCheckout({
      workspaceId: c.var.scope.workspaceId,
      user,
      from,
      tier,
      cancelUrl: pageOf[from](),
    })
    await audit({
      ...c.var.scope,
      actor: { type: 'member', id: c.var.scope.memberId },
      action: 'billing.checkout_started',
      target: { type: 'workspace', id: c.var.scope.workspaceId },
      track: { from, tier },
    })
    return c.json({ url })
  })

  /** A trial is a Starter Checkout. Only Stripe's confirmed subscription grants Cloud. */
  .post('/trial', async (c) => {
    requireRole(c.var.scope, 'owner', 'admin')
    await requireSavedAccount(c.var.userId, 'The free trial')
    if (!billingEnabled())
      throw new HTTPException(409, { message: 'Billing is off on this server' })
    const from = c.req.query('from') === 'billing' ? 'billing' : 'onboarding'
    const user = await prisma.user.findUniqueOrThrow({ where: { id: c.var.userId } })
    const url = await startCheckout({
      workspaceId: c.var.scope.workspaceId,
      user,
      from,
      cancelUrl: pageOf[from](),
      tier: 'starter',
      trial: true,
    })
    return c.json({ url })
  })

  /**
   * From Starter or AI included to Max: Stripe's portal at the confirmation of the new
   * price, for the workspace's own subscription. Its address, to open.
   */
  .post('/upgrade', async (c) => {
    requireRole(c.var.scope, 'owner', 'admin')
    if (!billingEnabled())
      throw new HTTPException(409, { message: 'Billing is off on this server' })
    const url = await startUpgrade(c.var.scope.workspaceId, `${billingPage()}?upgraded=1`)
    await audit({
      ...c.var.scope,
      actor: { type: 'member', id: c.var.scope.memberId },
      action: 'billing.upgrade_started',
      target: { type: 'workspace', id: c.var.scope.workspaceId },
    })
    return c.json({ url })
  })

  /**
   * Stripe's billing portal for the workspace's own customer: its card, invoices, and
   * cancelling its plan. Nothing of another workspace's, whoever paid for it.
   */
  .post('/portal', async (c) => {
    requireRole(c.var.scope, 'owner', 'admin')
    const customer = await workspaceCustomerId(c.var.scope.workspaceId)
    if (!stripeClient || !customer)
      throw new HTTPException(404, { message: 'This workspace has no subscription to manage' })
    const configuration = await portalConfiguration().catch((error: unknown) => {
      console.error('reading the customer portal settings failed', error)
      throw new HTTPException(503, { message: 'Billing management is unavailable for now' })
    })
    const session = await stripeClient.billingPortal.sessions.create({
      customer,
      configuration,
      return_url: billingPage(),
    })
    return c.json({ url: session.url })
  })
