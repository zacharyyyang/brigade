// AI included (docs/included-ai.md): the AI included plan's monthly credits, spent by teammates on
// Pi, Claude Code (Claude Haiku) and Codex (GPT-6 Luna) through Brigade's own OpenRouter key, which never leaves
// the API. A cloud computer's runner calls the API's proxy (routes/runner-included-ai.ts) with its
// own token; each call reserves, before it goes out, the most it may cost, under a lock on the
// workspace's period, so calls at once never spend more than is left; it is settled at what
// OpenRouter says it cost once its answer ends.
//
// billing.ts owns the plan: it calls ensureIncludedAI when an AI included plan starts or renews,
// and says which period is paid (includedPeriod). This module owns the rest: the included account
// on the cloud computer, the teammates it runs, the credits and their ledger.
import { randomUUID } from 'node:crypto'
import {
  INCLUDED_AI_CREDIT_USD,
  INCLUDED_AI_WINDOW,
  INCLUDED_DEFAULT_MODEL,
  INCLUDED_MODELS,
  includedModel,
  accountRuns,
  teammateHarness,
  type IncludedAiStatus,
  type IncludedModel,
} from '@brigade/contracts'
import { audit } from './audit.js'
import { env } from './config.js'
import { currentPrisma, prisma, scoped, withPrismaClient, type Prisma } from './db.js'

/** A paid period of the AI included plan, as billing.ts says. */
export type IncludedPeriod = { start: Date; end: Date }

/**
 * What this module reads of the rest of the API, as seams for tests: Brigade's OpenRouter key, and
 * billing.ts's paid period. billing.ts imports this module (ensureIncludedAI), so it is read lazily.
 */
export const includedSource = {
  key: (): string | undefined =>
    env.INCLUDED_OPENROUTER_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || undefined,
  period: async (workspaceId: string): Promise<IncludedPeriod | null> => {
    const { includedPeriod } = await import('./billing.js')
    return includedPeriod(workspaceId)
  },
}

/** Whether this Brigade offers AI included: it has an OpenRouter key to run it on. */
export const includedAvailable = (): boolean => !!includedSource.key()

/** The period's credits, in millionths of a USD (1 USD per million tokens = 1 a token). */
export const CREDIT_MICROS = INCLUDED_AI_CREDIT_USD * 1_000_000
/**
 * A call still unsettled this long after it started ended without its answer being read to the end
 * (its Worker stopped): it is charged what it reserved, and holds nothing from then on.
 */
export const STALE_MS = 20 * 60_000
/** A call that could not write this much is not worth starting: the credits are used up. */
export const MIN_OUTPUT = 1_024
/**
 * The largest context window of the included models: the most input any call may bill. Each call
 * reserves its own model's (IncludedModel.contextTokens), images and tool schemas included.
 */
export const INCLUDED_CONTEXT_TOKENS = Math.max(...INCLUDED_MODELS.map((m) => m.contextTokens))

/** The most a call may cost: its input at the model's highest price, and its output. */
export const callMicros = (model: IncludedModel, input: number, output: number) =>
  Math.ceil(input * model.maxPrice.input + output * model.maxPrice.output)

export type Reservation =
  | { ok: true; callId: string; maxOutput: number; reservedMicros: number; period: IncludedPeriod }
  /** No paid AI included plan now. */
  | { ok: false; reason: 'no_plan' }
  | { ok: false; reason: 'busy' }
  | { ok: false; reason: 'model_limit' }
  /** What is left would not pay for this call: until the period ends. */
  | { ok: false; reason: 'used_up'; resetsAt: Date }

type Tx = Prisma.TransactionClient

/** The workspace's row for the period, made once (two calls at once make one), locked. */
async function lockPeriod(
  tx: Tx,
  workspace: { workspaceId: string; organizationId: string },
  period: IncludedPeriod,
) {
  await tx.$executeRaw`
    INSERT INTO "IncludedAiPeriod"
      ("id", "organizationId", "workspaceId", "start", "end", "creditMicros", "updatedAt")
    VALUES (${randomUUID()}, ${workspace.organizationId}, ${workspace.workspaceId},
      ${period.start}, ${period.end}, ${CREDIT_MICROS}, now())
    ON CONFLICT ("workspaceId", "start") DO NOTHING`
  const [row] = await tx.$queryRaw<
    { id: string; creditMicros: number; spentMicros: number; end: Date; blockedAt: Date | null }[]
  >`
    SELECT "id", "creditMicros", "spentMicros", "end", "blockedAt" FROM "IncludedAiPeriod"
    WHERE "workspaceId" = ${workspace.workspaceId} AND "start" = ${period.start}
    FOR UPDATE`
  return row!
}

/**
 * Charge the period's stale calls what they reserved (STALE_MS), under its lock. What they still
 * held is then spent: it no longer counts as held.
 */
async function settleStale(tx: Tx, periodId: string, now: Date) {
  const stale = await tx.$queryRaw<{ reserved: number }[]>`
    UPDATE "IncludedAiCall" SET "settledAt" = ${now}, "costMicros" = "reservedMicros", "settlement" = 'stale'
    WHERE "periodId" = ${periodId} AND "settledAt" IS NULL
      AND "createdAt" < ${new Date(now.getTime() - STALE_MS)}
    RETURNING "reservedMicros" AS reserved`
  const charged = stale.reduce((sum, s) => sum + s.reserved, 0)
  if (charged)
    await tx.$executeRaw`
      UPDATE "IncludedAiPeriod" SET "spentMicros" = "spentMicros" + ${charged}, "updatedAt" = ${now}
      WHERE "id" = ${periodId}`
  return charged
}

/** What the period's calls under way hold. */
async function heldMicros(tx: Tx, periodId: string) {
  const [row] = await tx.$queryRaw<{ held: bigint | number | null }[]>`
    SELECT COALESCE(SUM("reservedMicros"), 0) AS held FROM "IncludedAiCall"
    WHERE "periodId" = ${periodId} AND "settledAt" IS NULL`
  return Number(row?.held ?? 0)
}

/**
 * Reserve a call: under the lock on the workspace's period, what is left (its credits, less what
 * settled calls cost and calls under way hold) must pay for the call's input and at least
 * MIN_OUTPUT tokens of answer. The call may write as much as the rest pays for, up to what it asked
 * and the model's maximum: `maxOutput`, which the proxy sets on the request. Strict: once reserved,
 * no other call can spend it.
 */
export async function reserveCall(input: {
  workspaceId: string
  organizationId: string
  computerId: string
  model: IncludedModel
  inputTokens: number
  /** What the request asked for (max_tokens), if it said. */
  requestedOutput?: number
  now?: Date
}): Promise<Reservation> {
  const period = await includedSource.period(input.workspaceId)
  if (!period) return { ok: false, reason: 'no_plan' }
  const now = input.now ?? new Date()
  if (period.start > now || period.end <= now) return { ok: false, reason: 'no_plan' }
  return prisma.$transaction(async (tx) => {
    const row = await lockPeriod(tx, input, period)
    if (row.blockedAt) return { ok: false, reason: 'used_up', resetsAt: period.end }
    if (period.end <= (input.now ?? new Date())) return { ok: false, reason: 'no_plan' }
    const stale = await settleStale(tx, row.id, now)
    const balance = row.creditMicros - row.spentMicros - stale
    const left = balance - (await heldMicros(tx, row.id))
    const inputMicros = Math.ceil(input.inputTokens * input.model.maxPrice.input)
    const affordable = Math.floor((left - inputMicros) / input.model.maxPrice.output)
    if (affordable < MIN_OUTPUT) {
      // Only a permanent shortage across all models should pause the shared account.
      if (balance >= inputMicros + Math.ceil(MIN_OUTPUT * input.model.maxPrice.output))
        return { ok: false, reason: 'busy' }
      if (INCLUDED_MODELS.some((m) => balance >= callMicros(m, m.contextTokens, MIN_OUTPUT)))
        return { ok: false, reason: 'model_limit' }
      return { ok: false, reason: 'used_up', resetsAt: period.end }
    }
    const asked =
      input.requestedOutput && input.requestedOutput > 0
        ? input.requestedOutput
        : input.model.maxOutput
    const maxOutput = Math.min(asked, input.model.maxOutput, affordable)
    const reservedMicros = callMicros(input.model, input.inputTokens, maxOutput)
    if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || reservedMicros > left)
      throw new Error('Invalid included AI reservation')
    const call = await tx.includedAiCall.create({
      data: {
        organizationId: input.organizationId,
        workspaceId: input.workspaceId,
        periodId: row.id,
        computerId: input.computerId,
        model: input.model.id,
        reservedMicros,
        createdAt: now,
      },
      select: { id: true },
    })
    return { ok: true, callId: call.id, maxOutput, reservedMicros, period }
  })
}

/** What a call's answer said of it: its cost from OpenRouter, else its tokens, else nothing. */
export type CallResult = {
  /** OpenRouter's `usage.cost`, in USD. */
  costUsd?: number
  inputTokens?: number
  outputTokens?: number
  generationId?: string
  upstreamStatus?: number
  source?: 'generation' | 'refused' | 'transport' | 'upstream' | 'interrupted' | 'unknown'
}

/**
 * What a call cost, in millionths of a USD: OpenRouter's figure; else its tokens at the model's
 * highest price; else everything it reserved (its answer cut before it said, as a stale call).
 */
export function costOf(
  call: { reservedMicros: number },
  model: IncludedModel | undefined,
  result: CallResult,
) {
  if (typeof result.costUsd === 'number' && Number.isFinite(result.costUsd) && result.costUsd >= 0)
    return Math.ceil(result.costUsd * 1_000_000)
  if (model && result.inputTokens !== undefined && result.outputTokens !== undefined)
    return callMicros(model, result.inputTokens, result.outputTokens)
  return call.reservedMicros
}

/**
 * Settle a call at what it cost, once: what it held is let go, and its cost spent. A call settled
 * already (stale, or twice) changes nothing. Under the period's lock first, as reserveCall takes
 * them, so the two never wait on each other the other way round. Then the included account's
 * usage says how much of the period is spent.
 */
export async function settleCall(callId: string, result: CallResult, now = new Date()) {
  const found = await prisma.includedAiCall.findUnique({
    where: { id: callId },
    select: { periodId: true, workspaceId: true },
  })
  if (!found) return null
  const settled = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "IncludedAiPeriod" WHERE "id" = ${found.periodId} FOR UPDATE`
    const [call] = await tx.$queryRaw<{ reservedMicros: number; model: string }[]>`
      SELECT "reservedMicros", "model" FROM "IncludedAiCall"
      WHERE "id" = ${callId} AND "settledAt" IS NULL FOR UPDATE`
    if (!call) return null
    const calculated = costOf(call, includedModel(call.model), result)
    const reported =
      typeof result.costUsd === 'number' && Number.isFinite(result.costUsd) && result.costUsd >= 0
    const overrun = calculated > call.reservedMicros
    const cost = Math.min(calculated, call.reservedMicros)
    const settlement =
      result.source ??
      (reported
        ? 'usage'
        : result.inputTokens !== undefined && result.outputTokens !== undefined
          ? 'tokens'
          : 'unknown')
    if (overrun)
      console.error('included-ai: reservation exceeded', {
        workspaceId: found.workspaceId,
        callId,
        model: call.model,
        reservedMicros: call.reservedMicros,
        calculated,
      })

    await tx.includedAiCall.update({
      where: { id: callId },
      data: {
        settledAt: now,
        costMicros: cost,
        settlement,
        upstreamStatus: result.upstreamStatus,
        providerCostMicros:
          reported && Number.isSafeInteger(calculated) ? BigInt(calculated) : null,
        ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
        ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}),
        ...(result.generationId ? { generationId: result.generationId.slice(0, 200) } : {}),
      },
    })
    return tx.includedAiPeriod.update({
      where: { id: found.periodId },
      data: { spentMicros: { increment: cost }, ...(overrun && { blockedAt: now }) },
      select: { spentMicros: true, creditMicros: true, end: true, blockedAt: true },
    })
  })
  if (settled) await noteUsage(found.workspaceId, settled).catch(() => undefined)
  return settled
}

/**
 * The included account's usage meter (Account.lastUsage), as the accounts page and the usage menu
 * show any account's: the share of the period's credits spent, until its end.
 */
async function noteUsage(
  workspaceId: string,
  period: { spentMicros: number; creditMicros: number; end: Date; blockedAt: Date | null },
) {
  const utilization = period.blockedAt
    ? 1
    : Math.min(1, Math.max(0, period.spentMicros / period.creditMicros))
  await prisma.account.updateMany({
    where: { workspaceId, included: true },
    data: {
      lastUsage: [
        { window: INCLUDED_AI_WINDOW, utilization, resetsAt: period.end.toISOString() },
      ] as Prisma.InputJsonValue,
      lastUsageAt: new Date(),
    },
  })
}

/**
 * Streamed calls still being read, by their request: the API Worker's isolate keeps its database
 * client until each is settled (src/worker.ts), though its response went out long before.
 */
export const callsUnderWay = new WeakMap<Request, Promise<void>>()

/**
 * Run `fn` later on the client of the request that started it: a streamed answer ends after the
 * request's own context (src/worker.ts keeps the client until then).
 */
export function onThisClient() {
  const client = currentPrisma()
  return <T>(fn: () => Promise<T>) => withPrismaClient(client, fn)
}

/** Usd from micros, to the cent's hundredth. */
const usd = (micros: number) => Math.round(micros / 100) / 10_000

/** GET /api/included-ai: the workspace's AI included this period (IncludedAiStatus). */
export async function includedStatus(workspaceId: string, now = new Date()) {
  const [period, account] = await Promise.all([
    includedAvailable() ? includedSource.period(workspaceId) : null,
    prisma.account.findFirst({ where: { workspaceId, included: true }, select: { id: true } }),
  ])
  const base: IncludedAiStatus = {
    available: includedAvailable(),
    active: !!period && period.end > now,
    period: period ? { start: period.start.toISOString(), end: period.end.toISOString() } : null,
    creditUsd: INCLUDED_AI_CREDIT_USD,
    spentUsd: 0,
    reservedUsd: 0,
    remainingUsd: period ? INCLUDED_AI_CREDIT_USD : 0,
    accountId: account?.id ?? null,
    models: INCLUDED_MODELS.map((m) => m.id),
  }
  if (!period) return base
  const row = await prisma.includedAiPeriod.findUnique({
    where: { workspaceId_start: { workspaceId, start: period.start } },
    select: { id: true, creditMicros: true, spentMicros: true, blockedAt: true },
  })
  if (!row) return base
  const calls = await prisma.includedAiCall.findMany({
    where: { periodId: row.id, settledAt: null },
    select: { reservedMicros: true, createdAt: true },
  })
  // A stale call is as good as spent (settleStale charges it at the next call).
  const staleBefore = now.getTime() - STALE_MS
  const stale = calls
    .filter((c) => c.createdAt.getTime() < staleBefore)
    .reduce((s, c) => s + c.reservedMicros, 0)
  const held = calls
    .filter((c) => c.createdAt.getTime() >= staleBefore)
    .reduce((s, c) => s + c.reservedMicros, 0)
  const spent = row.spentMicros + stale
  return {
    ...base,
    creditUsd: usd(row.creditMicros),
    spentUsd: usd(spent),
    reservedUsd: usd(held),
    remainingUsd: row.blockedAt ? 0 : usd(Math.max(0, row.creditMicros - spent - held)),
  }
}

/** Logins whose accounts count as working, as the Chief's (chief-harness.ts). */
const WORKS = ['ready', 'unverified', 'exhausted'] as const

/** The label and line of the included account, as the accounts page lists it. */
export const INCLUDED_LABEL = 'AI included'
const INCLUDED_EMAIL = 'Included with your plan'

/**
 * Provision AI included for a workspace whose AI included plan is paid now (billing.ts calls it
 * when the plan starts and each time it renews; it does nothing otherwise, nor without Brigade's
 * OpenRouter key). Idempotent, and safe to call at once from a webhook and a return from Checkout:
 * - the cloud computer, made if the plan has none yet (createWorkspaceComputer);
 * - the included account on it (Account.included, provider openrouter), the workspace's, shared by
 *   every member as every account of the cloud computer is, added by its owner;
 * - Pi, on API keys, for the workspace (the pi_api_keys feature), which the included models need;
 * - teammates that no account in the workspace runs (a Chief on Claude Code's Default with no
 *   Claude account, say) move to Pi on INCLUDED_DEFAULT_MODEL, so the Chief and the team it proposes run;
 * - the period's credits; on renewal, the account's out-of-usage mark is lifted and the threads it
 *   paused resume.
 */
export async function ensureIncludedAI(workspaceId: string): Promise<void> {
  if (!includedAvailable()) return
  const period = await includedSource.period(workspaceId)
  if (!period || period.end <= new Date()) return
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true, organizationId: true },
  })
  if (!workspace) return
  let computer = await prisma.computer.findFirst({
    where: { workspaceId, kind: 'cloud', status: { not: 'destroyed' } },
    select: { id: true },
  })
  if (!computer) {
    // Not imported above: src/cloud.ts imports billing.ts, which imports this module.
    const { createWorkspaceComputer } = await import('./cloud.js')
    const made = await createWorkspaceComputer(workspace)
    computer = made ? { id: made.id } : null
  }
  if (!computer) return
  const owner = await prisma.member.findFirst({
    where: { organizationId: workspace.organizationId, role: 'owner', removingAt: null },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (!owner) return
  const account = await ensureAccount(workspace, computer.id, owner.id)
  await openPi(workspaceId)
  await provisionTeammates(workspace)
  // The period's row, so that its credits show before its first call.
  await prisma.$transaction((tx) =>
    lockPeriod(tx, { workspaceId, organizationId: workspace.organizationId }, period),
  )
  await renew(workspace, account, owner.id)
}

/** The included account on the cloud computer: made once, under a lock on the workspace. */
async function ensureAccount(
  workspace: { id: string; organizationId: string },
  computerId: string,
  memberId: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`included-ai:${workspace.id}`}, 0))`
    const existing = await tx.account.findFirst({
      where: { workspaceId: workspace.id, included: true },
      select: { id: true, computerId: true, status: true, exhaustedUntil: true },
    })
    if (existing) {
      // A cloud computer replaced since: the account follows the workspace's computer.
      if (existing.computerId !== computerId || existing.status !== 'ready')
        await tx.account.update({
          where: { id: existing.id },
          data: { computerId, status: 'ready', removingAt: null },
        })
      return { ...existing, created: false }
    }
    const hasDefault = await tx.account.count({
      where: { workspaceId: workspace.id, memberId, provider: 'openrouter', isDefault: true },
    })
    const made = await tx.account.create({
      data: {
        organizationId: workspace.organizationId,
        workspaceId: workspace.id,
        memberId,
        computerId,
        provider: 'openrouter',
        source: 'brigade',
        label: INCLUDED_LABEL,
        email: INCLUDED_EMAIL,
        status: 'ready',
        included: true,
        isDefault: hasDefault === 0,
      },
      select: { id: true, computerId: true, status: true, exhaustedUntil: true },
    })
    await audit({
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      actor: { type: 'system', id: 'brigade' },
      action: 'account.added',
      target: { type: 'account', id: made.id },
      data: { provider: 'openrouter', computerId, included: true },
    })
    return { ...made, created: true }
  })
}

/**
 * Pi on API keys for the workspace (FeatureFlag pi_api_keys), which runs the included models: its
 * row gets the workspace, unless it is open to everyone already.
 */
async function openPi(workspaceId: string) {
  await prisma.$executeRaw`
    INSERT INTO "FeatureFlag" ("key", "workspaceIds", "note", "updatedAt")
    VALUES ('pi_api_keys', ARRAY[${workspaceId}]::text[], 'AI included workspaces (src/included-ai.ts)', now())
    ON CONFLICT ("key") DO UPDATE
      SET "workspaceIds" = array_append("FeatureFlag"."workspaceIds", ${workspaceId}), "updatedAt" = now()
      WHERE NOT "FeatureFlag"."everyone" AND NOT (${workspaceId} = ANY("FeatureFlag"."workspaceIds"))`
}

/**
 * The workspace's teammates that no account in it can run (no working account anywhere in the
 * workspace runs their harness and model, accountRuns: a Chief on Claude Code's Default while nobody
 * connected Claude) move to Pi on INCLUDED_DEFAULT_MODEL. A teammate whose login someone has, or
 * whose model AI included runs on its harness (Claude Code on Haiku 5.5), keeps it. Each in one statement,
 * as it was read: a person changing it meanwhile wins. The ids moved.
 */
export async function provisionTeammates(workspace: { id: string; organizationId: string }) {
  const [team, accounts] = await Promise.all([
    prisma.teammate.findMany({
      where: { workspaceId: workspace.id, archivedAt: null },
      select: { id: true, harness: true, model: true },
    }),
    prisma.account.findMany({
      where: { workspaceId: workspace.id, status: { in: [...WORKS] } },
      select: { id: true, provider: true, included: true },
    }),
  ])
  const moved: string[] = []
  for (const t of team) {
    // Its login's account, or AI included's where it runs the teammate's model (accountRuns):
    // Claude Code on Haiku, Codex on GPT-6 Luna or Pi on an included model keeps it.
    const harness = teammateHarness(t.harness)
    if (accounts.some((a) => accountRuns(a, harness, t.model))) continue
    const { count } = await prisma.teammate.updateMany({
      where: { id: t.id, harness: t.harness, model: t.model },
      data: { harness: 'pi', model: INCLUDED_DEFAULT_MODEL },
    })
    if (!count) continue
    moved.push(t.id)
    await audit({
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
      actor: { type: 'system', id: 'brigade' },
      action: 'teammate.updated',
      target: { type: 'teammate', id: t.id },
      data: {
        fields: ['harness', 'model'],
        harness: 'pi',
        model: INCLUDED_DEFAULT_MODEL,
        reason: 'included_ai',
      },
    })
  }
  return moved
}

/**
 * A new period: the account's out-of-usage mark, set when the last one's credits ran out, is
 * lifted, and the threads it paused resume (usage-resume.ts), as when a plan's limit resets.
 */
async function renew(
  workspace: { id: string; organizationId: string },
  account: { id: string; exhaustedUntil: Date | null },
  ownerId: string,
) {
  if (!account.exhaustedUntil) return
  const status = await includedStatus(workspace.id)
  if (status.remainingUsd <= 0) return
  const scope = { organizationId: workspace.organizationId, workspaceId: workspace.id }
  const { resumeUsagePaused } = await import('./usage-resume.js')
  const owner = await prisma.member.findUnique({
    where: { id: ownerId },
    select: { userId: true },
  })
  if (!owner) return
  await resumeUsagePaused(
    scoped(scope),
    { ...scope, memberId: ownerId, userId: owner.userId, role: 'owner' },
    { accountId: account.id },
  ).catch((error: unknown) =>
    console.warn(`included-ai: paused threads not resumed: ${String(error)}`),
  )
}
