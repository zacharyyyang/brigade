// Operator-only report. Use a read-only DATABASE_URL. Never fetch prompts, emails or credentials.
import pg from 'pg'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({
  options: {
    workspace: { type: 'string' },
    customer: { type: 'string' },
    period: { type: 'string' },
    calls: { type: 'boolean' },
  },
})
if (!process.env.DATABASE_URL || Number(!!args.workspace) + Number(!!args.customer) !== 1) {
  console.error(
    'Set DATABASE_URL and specify --workspace ID or --customer STRIPE_CUSTOMER_ID [--period PERIOD_ID] [--calls]',
  )
  process.exit(1)
}
const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
})
try {
  await db.connect()
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await db.query("SET LOCAL statement_timeout = '15s'")
  await db.query("SET LOCAL TIME ZONE 'UTC'")
  const { rows: workspaces } = await db.query(
    'SELECT id FROM "Workspace" WHERE id=$1 OR "stripeCustomerId"=$2 LIMIT 2',
    [args.workspace ?? null, args.customer ?? null],
  )
  if (workspaces.length !== 1) throw new Error('workspace')
  const workspaceId = workspaces[0].id
  const { rows: periods } = await db.query(
    `
    SELECT id, "start", "end", "creditMicros", "spentMicros", "blockedAt"
    FROM "IncludedAiPeriod" WHERE "workspaceId"=$1 AND ($2::text IS NULL OR id=$2)
    ORDER BY "start" DESC LIMIT 12`,
    [workspaceId, args.period ?? null],
  )
  if (args.period && !periods.length) throw new Error('period')
  for (const period of periods) {
    const params = [workspaceId, period.id]
    const { rows: breakdown } = await db.query(
      `
      SELECT "createdAt"::date::text AS day, model,
        COALESCE(settlement, CASE WHEN "settledAt" IS NOT NULL THEN 'legacy'
          WHEN "createdAt"< now()-interval '20 minutes' THEN 'stale_hold' ELSE 'pending' END) AS evidence,
        count(*) FILTER (WHERE "providerCostMicros" IS NULL)::int AS "unconfirmedCalls",
        count(*)::int AS calls, sum("inputTokens")::float8 AS "inputTokens",
        sum("outputTokens")::float8 AS "outputTokens",
        sum("providerCostMicros")::float8 AS "knownProviderMicros",
        coalesce(sum("costMicros"),0)::float8 AS "debitedMicros",
        coalesce(sum("reservedMicros") FILTER (WHERE "settledAt" IS NULL),0)::float8 AS "heldMicros",
        count(*) FILTER (WHERE "providerCostMicros" > "reservedMicros")::int AS overruns
      FROM "IncludedAiCall" WHERE "workspaceId"=$1 AND "periodId"=$2
      GROUP BY 1,2,3 ORDER BY 1,2,3`,
      params,
    )
    const total = (field) => breakdown.reduce((sum, row) => sum + (row[field] ?? 0), 0)
    period.heldMicros = total('heldMicros')
    period.knownProviderMicros = total('knownProviderMicros')
    period.unconfirmedCalls = total('unconfirmedCalls')
    period.overruns = total('overruns')
    period.remainingMicros = period.blockedAt
      ? 0
      : Math.max(0, period.creditMicros - period.spentMicros - period.heldMicros)
    period.ledgerDifferenceMicros = period.spentMicros - total('debitedMicros')
    period.breakdown = breakdown
    if (args.calls) {
      period.latestCalls = (
        await db.query(
          `
        SELECT id, "createdAt", "settledAt", model, "computerId", "generationId",
          "inputTokens", "outputTokens", "reservedMicros", "costMicros", "providerCostMicros"::float8 AS "providerCostMicros",
          "upstreamStatus", settlement
        FROM "IncludedAiCall" WHERE "workspaceId"=$1 AND "periodId"=$2
        ORDER BY "createdAt" DESC,id LIMIT 100`,
          params,
        )
      ).rows
    }
  }
  await db.query('COMMIT')
  console.log(JSON.stringify({ workspaceId, microsPerUsd: 1000000, periods }, null, 2))
} catch (error) {
  console.error(
    ['workspace', 'period'].includes(error.message)
      ? 'No unique matching workspace or period.'
      : 'Usage report failed. Check database access and migrations.',
  )
  process.exitCode = 1
} finally {
  await db.end()
}
