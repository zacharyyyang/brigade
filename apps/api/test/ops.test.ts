import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, beforeEach, describe, test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import pg from 'pg'

// Operators' alerts (src/ops/): the rules, without a database; raising and resolving, against
// the local database of apps/api/.env, on keys of its own that it removes at the end, with the
// webhook played by a fake fetch. Without a database to reach, those tests are skipped.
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
process.env.OPS_ALERT_WEBHOOK_URL = 'https://hooks.example.test/ops'
process.env.OPS_ALERT_WEBHOOK_SECRET = 'ops-webhook-secret'
delete process.env.OPS_ALERT_EMAILS

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select 1 from "OpsAlert" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { onRaise, REMIND_MS, FLAP_MS, raise, resolve, settle } = await import('../src/ops/alerts.js')
const checks = await import('../src/ops/checks.js')
const { judge, RULES, computerProblem, workerProblems, objectResetProblems, STUCK_MS, OFFLINE_MS } =
  checks
const { noteFailure, failuresOf, summary, clearFailures, seenWritesDone } =
  await import('../src/ops/failures.js')
const { forgetSeen } = await import('../src/ops/last-seen.js')
const { sendNotice, noticeText } = await import('../src/ops/send.js')
const { diagnose, watchdog, STALLED_MS } = await import('../src/ops/watchdog.js')
const { prisma } = await import('../src/db.js')

const MIN = 60_000
const run = promisify(execFile)
const t0 = new Date('2026-10-26T12:00:00Z')
const at = (ms: number) => new Date(t0.getTime() + ms)

/** Fetch played by a list: each call kept, each answered by `answer`. */
const realFetch = globalThis.fetch
let posted: { url: string; headers: Record<string, string>; body: string }[] = []
let answer = () => new Response('ok')
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  posted.push({
    url: String(input),
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body: String(init?.body ?? ''),
  })
  return answer()
}) as typeof fetch
after(() => {
  globalThis.fetch = realFetch
})
beforeEach(() => {
  posted = []
  answer = () => new Response('ok')
  clearFailures()
})

describe('when operators are told', () => {
  const row = (o: Partial<Parameters<typeof onRaise>[0] & object> = {}) => ({
    key: 'api',
    severity: 'warning',
    firstAt: t0,
    notifiedAt: t0,
    notifiedSeverity: 'warning',
    resolvedAt: null,
    ...o,
  })

  test('a new problem is told at once', () => {
    assert.deepEqual(onRaise(null, 'warning', t0), {
      reopen: true,
      firstAt: t0,
      severity: 'warning',
      notify: 'firing',
    })
  })

  test('one that lasts is told again only every few hours', () => {
    assert.equal(onRaise(row(), 'warning', at(10 * MIN)).notify, null)
    assert.equal(onRaise(row(), 'warning', at(REMIND_MS)).notify, 'reminder')
  })

  test('one that was not sent yet is tried again on the next run', () => {
    assert.equal(onRaise(row({ notifiedAt: null }), 'warning', at(MIN)).notify, 'firing')
  })

  test('a warning turning critical is told at once; critical staying critical is not', () => {
    assert.equal(onRaise(row(), 'critical', at(MIN)).notify, 'firing')
    const told = row({ severity: 'critical', notifiedSeverity: 'critical' })
    assert.equal(onRaise(told, 'critical', at(MIN)).notify, null)
  })

  test('critical stays critical while it lasts, and is told until it is', () => {
    // Critical, told only as a warning (its escalation was not sent); the count fell since.
    const untold = row({ severity: 'critical' })
    assert.deepEqual(onRaise(untold, 'warning', at(MIN)), {
      reopen: false,
      firstAt: t0,
      severity: 'critical',
      notify: 'firing',
    })
    const told = row({ severity: 'critical', notifiedSeverity: 'critical' })
    assert.equal(onRaise(told, 'warning', at(MIN)).severity, 'critical')
  })

  test('back soon after it ended, it is the same problem; back later, a new one', () => {
    const ended = row({ resolvedAt: at(MIN) })
    assert.deepEqual(onRaise(ended, 'warning', at(5 * MIN)), {
      reopen: true,
      firstAt: t0,
      severity: 'warning',
      notify: 'reminder',
    })
    const later = at(MIN + FLAP_MS)
    assert.deepEqual(onRaise(ended, 'warning', later), {
      reopen: true,
      firstAt: later,
      severity: 'warning',
      notify: 'firing',
    })
  })
})

describe('rules over failures', () => {
  const api = RULES.find((r) => r.kind === 'api')!
  const turn = RULES.find((r) => r.kind === 'turn')!
  const now = t0.getTime()

  test('a few failed requests are not a problem; ten in five minutes are, fifty critical', () => {
    for (let i = 0; i < 9; i++) noteFailure('api', new Error('boom'), { at: now - i * 1000 })
    assert.equal(judge(api, failuresOf('api', 15 * MIN, now), now), 'keep')
    noteFailure('api', new Error('boom'), { at: now })
    const verdict = judge(api, failuresOf('api', 15 * MIN, now), now)
    assert.ok(typeof verdict === 'object')
    assert.equal(verdict.alert.severity, 'warning')
    assert.match(verdict.alert.detail!, /10× boom/)
    for (let i = 0; i < 40; i++) noteFailure('api', 'boom', { at: now })
    const worse = judge(api, failuresOf('api', 15 * MIN, now), now)
    assert.equal(typeof worse === 'object' && worse.alert.severity, 'critical')
  })

  test('over once none came for its quiet time, as its alert last saw them too', () => {
    noteFailure('api', 'boom', { at: now - 10 * MIN })
    assert.equal(judge(api, failuresOf('api', 15 * MIN, now), now), 'keep')
    assert.equal(judge(api, [], now), 'resolve')
    // Its alert saw one 5 minutes ago, which a restart since forgot: not over yet.
    assert.equal(judge(api, [], now, now - 5 * MIN), 'keep')
    // However recently the API restarted, 15 minutes after the last one it is over.
    assert.equal(judge(api, [], now, now - 15 * MIN), 'resolve')
  })

  test("turns failing in one workspace are its own trouble; in several, Brigade's", () => {
    for (let i = 0; i < 10; i++)
      noteFailure('turn', 'API Error: 500', { at: now, workspaceId: 'w1' })
    assert.equal(judge(turn, failuresOf('turn', 30 * MIN, now), now), 'keep')
    noteFailure('turn', 'API Error: 500', { at: now, workspaceId: 'w2' })
    const verdict = judge(turn, failuresOf('turn', 30 * MIN, now), now)
    assert.ok(typeof verdict === 'object')
    assert.match(verdict.alert.detail!, /11 in the last 15 min in 2 workspaces/)
  })

  test('failures are grouped by kind, a prefix taking every job', () => {
    noteFailure('job:mail', new Error('timeout'), { at: now })
    noteFailure('job:schedules', 'x', { at: now })
    noteFailure('api', 'y', { at: now })
    assert.equal(failuresOf('job:', MIN, now).length, 2)
    assert.equal(failuresOf('job:mail', MIN, now).length, 1)
    assert.equal(summary(failuresOf('job:', MIN, now)), '1× job:mail: timeout\n1× job:schedules: x')
  })
})

describe('cloud computers', () => {
  const now = t0.getTime()
  const computer = (status: string, updatedAgo = 0) => ({
    id: 'c1',
    name: 'Cloud computer',
    status,
    updatedAt: new Date(now - updatedAgo),
    workspace: { name: 'Acme' },
  })

  test('in error: critical', () => {
    const problem = computerProblem(computer('error'), false, 0, now)
    assert.equal(problem?.severity, 'critical')
    assert.equal(problem?.key, 'computer:c1')
  })

  test('starting for too long without its runner: stuck', () => {
    assert.equal(computerProblem(computer('starting', STUCK_MS - MIN), false, 0, now), null)
    assert.match(
      computerProblem(computer('starting', STUCK_MS), false, 0, now)?.title ?? '',
      /stuck starting/,
    )
    assert.equal(computerProblem(computer('creating', STUCK_MS), true, 0, now), null)
  })

  test('running with no runner for minutes: warned', () => {
    assert.equal(computerProblem(computer('running'), false, OFFLINE_MS - 1, now), null)
    assert.equal(computerProblem(computer('running'), false, OFFLINE_MS, now)?.severity, 'warning')
    assert.equal(computerProblem(computer('running'), true, 0, now), null)
  })
})

test("Workers' failed invocations, by Worker, from a few", () => {
  const alerts = workerProblems([
    {
      sum: { requests: 3 },
      dimensions: { scriptName: 'brigade-api', status: 'scriptThrewException' },
    },
    { sum: { requests: 2 }, dimensions: { scriptName: 'brigade-api', status: 'exceededCpu' } },
    {
      sum: { requests: 4 },
      dimensions: { scriptName: 'brigade-collab', status: 'scriptThrewException' },
    },
  ])
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0]!.key, 'worker:brigade-api')
  assert.match(alerts[0]!.detail!, /5 failed invocations.*3 scriptThrewException, 2 exceededCpu/)
})

test('Durable Objects reset past their memory alert, by Worker; others are not ours', () => {
  const names = [
    { dimensions: { scriptName: 'brigade-api', namespaceId: 'ns-api' } },
    { dimensions: { scriptName: 'brigade-api', namespaceId: 'ns-hubs' } },
  ]
  const reset = (namespaceId: string, memory: number, internal = 0) => ({
    sum: { exceededMemoryErrors: memory, exceededCpuErrors: 0, fatalInternalErrors: internal },
    dimensions: { namespaceId },
  })
  const alerts = objectResetProblems(names, [
    reset('ns-api', 3),
    reset('ns-hubs', 1, 1),
    reset('ns-hubs', 0),
    // Another Worker's namespace (not named by Brigade's invocations): not ours to tell.
    reset('ns-funfun', 40),
  ])
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0]!.key, 'worker:brigade-api:resets')
  assert.equal(alerts[0]!.severity, 'critical')
  assert.match(
    alerts[0]!.detail!,
    /5 reset\(s\).*4 past their memory, 0 past their CPU, 1 by an internal error/,
  )
  assert.deepEqual(objectResetProblems(names, [reset('ns-api', 0)]), [])
  assert.equal(objectResetProblems(names, [reset('ns-hubs', 1)])[0]!.severity, 'warning')
})

test('a reset alert names the objects that reset, by name or by id', () => {
  // As on 2026-11-24: the Api object reset twice at 01:56 UTC, with no cause in its logs.
  const names = [
    { dimensions: { scriptName: 'brigade-api', namespaceId: 'ns-api' } },
    { dimensions: { scriptName: 'brigade-api', namespaceId: 'ns-hubs' } },
  ]
  const reset = (namespaceId: string, objectId: string, internal: number, memory = 0) => ({
    sum: { exceededMemoryErrors: memory, exceededCpuErrors: 0, fatalInternalErrors: internal },
    dimensions: { namespaceId, objectId },
  })
  const which = new Map([
    ['id-api', 'the Api object'],
    ['id-hub-a', 'the hub of workspace a'],
  ])
  // Every reset by an internal error is still told: one with no known cause may be ours.
  const [api] = objectResetProblems(names, [reset('ns-api', 'id-api', 2)], which)
  assert.equal(api!.severity, 'warning')
  assert.match(api!.detail!, /2 by an internal error\. Which: the Api object \(2\)\./)

  const [alert, ...rest] = objectResetProblems(
    names,
    [
      reset('ns-hubs', 'id-hub-a', 1, 1),
      reset('ns-hubs', 'f9fbb01929e7f67de6c0a51f', 1),
      reset('ns-api', 'id-api', 1),
      reset('ns-hubs', 'id-quiet', 0),
    ],
    which,
  )
  assert.equal(rest.length, 0)
  assert.match(alert!.detail!, /4 reset\(s\).*: 1 past their memory, 0 past their CPU, 3 by/)
  assert.match(
    alert!.detail!,
    /Which: the hub of workspace a \(2\), object f9fbb01929e7 \(1\), the Api object \(1\)\./,
  )
  assert.doesNotMatch(alert!.detail!, /id-quiet/)
})

describe('sending', () => {
  const notice = {
    kind: 'firing' as const,
    key: 'api',
    severity: 'warning' as const,
    title: 'API requests failing (500)',
    detail: '10 in the last 5 min.',
    firstAt: t0,
    at: t0,
  }

  test('the webhook gets JSON, signed, with an id per notice and text for Slack', async () => {
    await sendNotice({ webhookUrl: 'https://hooks.example.test/x', webhookSecret: 's' }, notice)
    const [call] = posted
    const body = JSON.parse(call!.body)
    assert.equal(body.kind, 'firing')
    assert.equal(body.text, noticeText(notice))
    assert.match(body.id, /^brigade-ops:api:/)
    assert.equal(
      call!.headers['x-brigade-signature'],
      `sha256=${createHmac('sha256', 's').update(call!.body).digest('hex')}`,
    )
  })

  test('email through Resend; it throws only when no destination took it', async () => {
    const to = {
      webhookUrl: 'https://hooks.example.test/x',
      emails: ['ops@example.test'],
      resendKey: 're_x',
      from: 'Brigade alerts <alerts@mails.example.test>',
    }
    answer = () => new Response('down', { status: 500 })
    await assert.rejects(sendNotice(to, notice), /reached no destination/)
    let n = 0
    answer = () => (n++ === 0 ? new Response('down', { status: 500 }) : new Response('{}'))
    await sendNotice(to, notice)
    const mail = posted.find((p) => p.url === 'https://api.resend.com/emails')!
    assert.equal(JSON.parse(mail.body).subject, '[Brigade warning] API requests failing (500)')
    // Marked as a machine's, so a mailbox rule that skips automatic mail leaves it alone.
    assert.equal(JSON.parse(mail.body).headers['Auto-Submitted'], 'auto-generated')
  })
})

describe('the watchdog', () => {
  const now = t0.getTime()

  test('down when the object does not answer, or its checks stopped or never ran', () => {
    assert.match(diagnose(new Error('reset'), now) ?? '', /does not answer: reset/)
    assert.equal(diagnose({ upForMs: 60 * MIN, checksAt: now - MIN }, now), null)
    assert.match(
      diagnose({ upForMs: 60 * MIN, checksAt: now - STALLED_MS - 1 }, now) ?? '',
      /stopped/,
    )
    assert.equal(diagnose({ upForMs: MIN, checksAt: 0 }, now), null)
    assert.match(diagnose({ upForMs: STALLED_MS + 1, checksAt: 0 }, now) ?? '', /never succeeded/)
    assert.match(
      diagnose({ upForMs: 60 * MIN, checksAt: now - STALLED_MS - 1, error: 'db gone' }, now) ?? '',
      /Last failure: db gone/,
    )
  })

  test('checks that cannot reach the database do not count as run', async () => {
    const saved = { alerts: prisma.opsAlert.findMany, computers: prisma.computer.findMany }
    const down = async () => {
      throw new Error('database unavailable')
    }
    Object.assign(prisma.opsAlert, { findMany: down })
    Object.assign(prisma.computer, { findMany: down })
    try {
      const before = checks.lastChecksAt
      await checks.runChecks(now)
      assert.equal(checks.lastChecksAt, before)
      assert.match(checks.lastCheckError ?? '', /database unavailable/)
    } finally {
      Object.assign(prisma.opsAlert, { findMany: saved.alerts })
      Object.assign(prisma.computer, { findMany: saved.computers })
    }
  })

  test('tells once an hour while it lasts, then that it is back', async () => {
    const to = { webhookUrl: 'https://hooks.example.test/x' }
    await watchdog(to, 'down', now)
    await watchdog(to, 'down', now + MIN)
    assert.equal(posted.length, 1)
    await watchdog(to, 'down', now + 61 * MIN)
    assert.equal(posted.length, 2)
    await watchdog(to, null, now + 62 * MIN)
    await watchdog(to, null, now + 63 * MIN)
    assert.deepEqual(
      posted.map((p) => JSON.parse(p.body).kind),
      ['firing', 'firing', 'resolved'],
    )
  })
})

describe('reconnect storms', () => {
  test('a computer whose runner connects again and again is counted once a minute', async () => {
    const { localHub } = await import('../src/hub/memory-host.js')
    const { STORM_CONNECTS } = await import('../src/hub/workspace-hub.js')
    const hub = localHub('storm-workspace')
    const before = failuresOf('runner-reconnects', 60 * MIN).length
    const now = Date.now()
    for (let i = 0; i < STORM_CONNECTS - 1; i++) hub.noteConnect('storming', now + i * 1000)
    assert.equal(failuresOf('runner-reconnects', 60 * MIN).length, before)
    for (let i = 0; i < 5; i++) hub.noteConnect('storming', now + 10_000 + i)
    assert.equal(failuresOf('runner-reconnects', 60 * MIN).length, before + 1, 'once')
    // A computer that reconnects now and then is not counted.
    for (let i = 0; i < STORM_CONNECTS * 2; i++) hub.noteConnect('calm', now + i * 61_000)
    assert.equal(failuresOf('runner-reconnects', 60 * MIN).length, before + 1)
  })
})

describe('alerts in the database', { skip }, () => {
  const prefix = `test-ops-${Date.now()}:`
  after(async () => {
    await prisma.opsAlert.deleteMany({ where: { key: { startsWith: prefix } } })
    await prisma.opsAlert.deleteMany({ where: { key: 'api' } })
  })
  const kinds = () => posted.map((p) => JSON.parse(p.body).kind as string)

  // The checks run each minute in the Api object, which restarts often (an eviction, a deploy,
  // its isolate reset), forgetting the failures it counted: on 2026-11-01 an alert stayed open
  // 10 hours after its last failure, until one start lasted its 15 minutes of quiet.
  describe('failures over restarts, as the checks run in production', () => {
    const told = (key: string) =>
      posted
        .map((p) => JSON.parse(p.body))
        .filter((n) => n.key === key)
        .map((n) => n.kind)
    // Failures, and their writes to an open alert's row (noteSeen), done.
    const fail = async (n: number, when: number, kind = 'api') => {
      for (let i = 0; i < n; i++)
        noteFailure(kind, new Error('Failed to get session'), { at: when })
      await seenWritesDone()
    }
    const resolvedAt = async (key: string) =>
      (await prisma.opsAlert.findUnique({ where: { key } }))?.resolvedAt ?? null
    // A restart: the failures counted are forgotten, and the checks' module starts afresh.
    let restarts = 0
    let running = checks
    const restart = async () => {
      clearFailures()
      forgetSeen()
      running = await import(`../src/ops/checks.js?restart=${++restarts}`)
    }
    beforeEach(async () => {
      await prisma.opsAlert.deleteMany({ where: { key: { in: ['api', 'catalog-size'] } } })
      await restart()
    })
    after(() => prisma.opsAlert.deleteMany({ where: { key: 'catalog-size' } }))

    test('checked each minute, it ends its quiet time after its last failure, not its last check', async () => {
      const start = t0.getTime()
      await fail(10, start)
      for (let minute = 0; minute < 15; minute++) await running.runChecks(start + minute * MIN)
      assert.equal(await resolvedAt('api'), null)
      await running.runChecks(start + 15 * MIN)
      assert.deepEqual(await resolvedAt('api'), at(15 * MIN))
    })

    test('a catalog too large once ends 12 hours after, though raised for 6 of them', async () => {
      const start = t0.getTime()
      await fail(1, start, 'catalog-size')
      for (let minute = 0; minute < 12 * 60; minute++) await running.runChecks(start + minute * MIN)
      assert.equal(await resolvedAt('catalog-size'), null)
      await running.runChecks(start + 12 * 60 * MIN)
      assert.deepEqual(await resolvedAt('catalog-size'), at(12 * 60 * MIN))
    })

    test('a failure is kept as soon as it comes, however soon a restart follows', async () => {
      const start = t0.getTime()
      await fail(10, start)
      await running.runChecks(start)
      for (let minute = 1; minute < 15; minute++) {
        await restart()
        await running.runChecks(start + minute * MIN)
      }
      // A process that just started, as the Api object after an eviction: the failure comes
      // through failures.ts alone (Api.noteFailures), before any check loaded checks.ts.
      const { stdout } = await run(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `const { noteFailure, seenWritesDone } = await import('./src/ops/failures.ts')
          noteFailure('api', new Error('Failed to get session'), { at: ${start + 14.5 * MIN} })
          await seenWritesDone()
          console.log(JSON.stringify({ written: true }))
          const { prisma } = await import('./src/db.ts')
          await prisma.$disconnect()`,
        ],
        { cwd: new URL('..', import.meta.url).pathname, env: process.env },
      )
      assert.match(stdout, /"written":true/)
      await restart()
      await running.runChecks(start + 15 * MIN)
      assert.equal(await resolvedAt('api'), null)
      await restart()
      await running.runChecks(start + 29 * MIN)
      assert.equal(await resolvedAt('api'), null)
      await running.runChecks(start + 30 * MIN)
      assert.deepEqual(await resolvedAt('api'), at(30 * MIN))
    })

    test('a burst writes once a minute, and a failure before the first check after a start too', async () => {
      const start = t0.getTime()
      await fail(10, start)
      await running.runChecks(start)
      await restart()
      // No check yet since this start: the open alerts are read for it.
      await fail(1, start + 2 * MIN)
      const written = async () =>
        (await prisma.opsAlert.findUniqueOrThrow({ where: { key: 'api' } })).lastAt
      assert.deepEqual(await written(), at(2 * MIN))
      await fail(5, start + 2.5 * MIN)
      assert.deepEqual(await written(), at(2 * MIN))
      await fail(1, start + 3 * MIN)
      assert.deepEqual(await written(), at(3 * MIN))
    })

    test('an alert opened again keeps its new incident, whatever fails after', async () => {
      const start = t0.getTime()
      // The last incident: resolved 45 minutes ago, its last failure an hour ago.
      await prisma.opsAlert.create({
        data: {
          key: 'api',
          severity: 'warning',
          title: 'API requests failing (500)',
          firstAt: at(-120 * MIN),
          lastAt: at(-60 * MIN),
          notifiedAt: at(-120 * MIN),
          notifiedSeverity: 'warning',
          resolvedAt: at(-45 * MIN),
        },
      })
      // The next UPDATE of the open 'api' alert fails, as on a connection the database closed.
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "TestFailNext" ("key" text)`)
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_fail_next() RETURNS trigger AS $$
        BEGIN
          IF OLD."resolvedAt" IS NULL AND EXISTS (SELECT 1 FROM "TestFailNext" WHERE "key" = OLD."key") THEN
            DELETE FROM "TestFailNext" WHERE "key" = OLD."key";
            RAISE EXCEPTION 'Connection to the origin database was lost.' USING ERRCODE = '08006';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`)
      await prisma.$executeRawUnsafe(
        `CREATE OR REPLACE TRIGGER test_fail_next BEFORE UPDATE ON "OpsAlert" FOR EACH ROW EXECUTE FUNCTION test_fail_next()`,
      )
      try {
        await prisma.$executeRawUnsafe(`INSERT INTO "TestFailNext" VALUES ('api')`)
        await fail(10, start)
        await running.runChecks(start)
        assert.deepEqual(told('api'), ['firing'])
        await prisma.$executeRawUnsafe(`DELETE FROM "TestFailNext"`)
        await restart()
        await running.runChecks(start + MIN)
        assert.equal(await resolvedAt('api'), null)
        await running.runChecks(start + 14 * MIN)
        assert.equal(await resolvedAt('api'), null)
        await running.runChecks(start + 15 * MIN)
        assert.deepEqual(await resolvedAt('api'), at(15 * MIN))
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_fail_next ON "OpsAlert"`)
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS test_fail_next()`)
        await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "TestFailNext"`)
      }
    })

    test('a reopening that applies late does not undo a newer one', async () => {
      const start = t0.getTime()
      await prisma.opsAlert.create({
        data: {
          key: 'api',
          severity: 'warning',
          title: 'API requests failing (500)',
          firstAt: at(-120 * MIN),
          lastAt: at(-60 * MIN),
          notifiedAt: at(-120 * MIN),
          notifiedSeverity: 'warning',
          resolvedAt: at(-45 * MIN),
        },
      })
      // A statement writing `lastAt` = the held time waits, before it takes the row, for an
      // advisory lock this test holds: as one sent by a process that died, applied later.
      const admin = new pg.Client({ connectionString: process.env.DATABASE_URL })
      await admin.connect()
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "TestHold" ("at" timestamp(3))`)
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_hold() RETURNS trigger AS $$
        BEGIN
          IF NEW."key" = 'api' AND NEW."lastAt" IN (SELECT "at" FROM "TestHold") THEN
            PERFORM pg_advisory_xact_lock(4242);
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`)
      for (const event of ['INSERT', 'UPDATE'])
        await prisma.$executeRawUnsafe(
          `CREATE OR REPLACE TRIGGER test_hold_${event.toLowerCase()} BEFORE ${event} ON "OpsAlert" FOR EACH ROW EXECUTE FUNCTION test_hold()`,
        )
      try {
        await prisma.$executeRaw`INSERT INTO "TestHold" VALUES (${at(0)})`
        await admin.query('SELECT pg_advisory_lock(4242)')
        const alert = {
          key: 'api',
          severity: 'warning' as const,
          title: 'API requests failing (500)',
        }
        // The late one: it read the alert resolved and reopens it from failures at t=0.
        const late = raise(alert, at(4 * MIN), at(0))
        for (let i = 0; ; i++) {
          const { rows } = await admin.query(
            `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
          )
          if (rows[0].n) break
          assert.ok(i < 200, 'the late statement never waited')
          await new Promise((r) => setTimeout(r, 10))
        }
        // Meanwhile its replacement reopens it, and a failure comes.
        await raise(alert, at(4.1 * MIN), at(4.1 * MIN))
        await fail(1, start + 4.2 * MIN)
        await admin.query('SELECT pg_advisory_unlock(4242)')
        await late
        const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key: 'api' } })
        assert.deepEqual(row.lastAt, at(4.2 * MIN))
        assert.equal(row.resolvedAt, null)
        await restart()
        await running.runChecks(start + 15 * MIN)
        assert.equal(await resolvedAt('api'), null)
        await running.runChecks(start + 19 * MIN)
        assert.equal(await resolvedAt('api'), null)
        await running.runChecks(start + 19.2 * MIN)
        assert.deepEqual(await resolvedAt('api'), at(19.2 * MIN))
      } finally {
        await admin.query('SELECT pg_advisory_unlock_all()').catch(() => {})
        await admin.end().catch(() => {})
        for (const event of ['insert', 'update'])
          await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_hold_${event} ON "OpsAlert"`)
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS test_hold()`)
        await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "TestHold"`)
      }
    })

    test('a failure written while a raise tells operators is not undone by the raise', async () => {
      const start = t0.getTime()
      await fail(10, start)
      await running.runChecks(start)
      // A reminder is due: the raise reads the row, then tells operators, held here.
      let release = () => {}
      let asked = () => {}
      const telling = new Promise<void>((r) => (asked = r))
      answer = () => {
        asked()
        return new Promise<Response>((r) => (release = () => r(new Response('ok'))))
      }
      const raising = raise(
        { key: 'api', severity: 'warning', title: 'API requests failing (500)' },
        at(REMIND_MS),
        at(0),
      )
      await telling
      await fail(1, start + REMIND_MS + 1000)
      release()
      await raising
      const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key: 'api' } })
      assert.deepEqual(row.lastAt, at(REMIND_MS + 1000))
    })

    test('an alert ends its quiet time after its last failure, restarts or not', async () => {
      const start = t0.getTime()
      await fail(10, start)
      await running.runChecks(start)
      assert.deepEqual(told('api'), ['firing'])
      for (let minute = 1; minute < 15; minute++) {
        await restart()
        await running.runChecks(start + minute * MIN)
      }
      assert.deepEqual(told('api'), ['firing'])
      await restart()
      await running.runChecks(start + 15 * MIN)
      assert.deepEqual(told('api'), ['firing', 'resolved'])
      const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key: 'api' } })
      assert.deepEqual(row.resolvedAt, at(15 * MIN))
    })

    test('fewer failures than raise it keep it open, past a restart too', async () => {
      const start = t0.getTime()
      await fail(10, start)
      await running.runChecks(start)
      await fail(1, start + 10 * MIN)
      await running.runChecks(start + 10 * MIN)
      await restart()
      await running.runChecks(start + 16 * MIN)
      assert.deepEqual(told('api'), ['firing'])
      await running.runChecks(start + 25 * MIN)
      assert.deepEqual(told('api'), ['firing', 'resolved'])
    })
  })

  test('raised each minute, told once; resolved, told it is over', async () => {
    const key = `${prefix}a`
    await raise({ key, severity: 'warning', title: 'A' }, at(0))
    await raise({ key, severity: 'warning', title: 'A' }, at(MIN))
    await raise({ key, severity: 'warning', title: 'A' }, at(2 * MIN))
    assert.deepEqual(kinds(), ['firing'])
    await resolve(key, at(3 * MIN))
    await resolve(key, at(4 * MIN))
    assert.deepEqual(kinds(), ['firing', 'resolved'])
    const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key } })
    assert.deepEqual(row.resolvedAt, at(3 * MIN))
  })

  test('with a history, raises at once all stay in the open alert, newest first', async () => {
    const key = `${prefix}h`
    const R = '\n\nReport at '
    const report = (n: number) => ({
      key,
      severity: 'critical' as const,
      title: 'H',
      detail: `Head.${R}${n}: ${n} packet(s)`,
      history: R,
    })
    await raise(report(1), at(0))
    // Two reports from two connections of the same runner, raised together.
    await Promise.all([raise(report(2), at(MIN)), raise(report(3), at(MIN))])
    let { detail } = await prisma.opsAlert.findUniqueOrThrow({ where: { key } })
    assert.equal(detail.match(/Head\./g)?.length, 1)
    for (const n of [1, 2, 3]) assert.match(detail, new RegExp(`Report at ${n}: ${n} packet`))
    assert.ok(detail.indexOf('Report at 1:') > detail.indexOf('Report at 2:'))
    assert.ok(detail.indexOf('Report at 1:') > detail.indexOf('Report at 3:'))
    // Once resolved, what came before is over: a new alert starts with its own report.
    await resolve(key, at(2 * MIN))
    await raise(report(4), at(3 * MIN))
    ;({ detail } = await prisma.opsAlert.findUniqueOrThrow({ where: { key } }))
    assert.equal(detail, `Head.${R}4: 4 packet(s)`)
  })

  test('a notice that could not be sent is sent on the next run', async () => {
    const key = `${prefix}b`
    answer = () => new Response('down', { status: 503 })
    await raise({ key, severity: 'critical', title: 'B' }, at(0))
    answer = () => new Response('ok')
    await raise({ key, severity: 'critical', title: 'B' }, at(MIN))
    await raise({ key, severity: 'critical', title: 'B' }, at(2 * MIN))
    assert.equal(posted.length, 2)
    assert.notEqual((await prisma.opsAlert.findUniqueOrThrow({ where: { key } })).notifiedAt, null)
  })

  test('a turn for the worse that could not be sent is sent on the next run', async () => {
    const key = `${prefix}d`
    await raise({ key, severity: 'warning', title: 'D' }, at(0))
    answer = () => new Response('down', { status: 503 })
    await raise({ key, severity: 'critical', title: 'D' }, at(MIN))
    // Critical meanwhile, for GET /health/ops, though operators were not told yet.
    const between = await prisma.opsAlert.findUniqueOrThrow({ where: { key } })
    assert.equal(between.severity, 'critical')
    answer = () => new Response('ok')
    // The count fell back under critical: the escalation is still owed, and sent.
    await raise({ key, severity: 'warning', title: 'D' }, at(2 * MIN))
    await raise({ key, severity: 'warning', title: 'D' }, at(3 * MIN))
    assert.equal(posted.length, 3)
    assert.equal(JSON.parse(posted[2]!.body).severity, 'critical')
    const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key } })
    assert.equal(row.severity, 'critical')
    assert.equal(row.notifiedSeverity, 'critical')
  })

  test('an end that could not be told stays open and is told on the next run', async () => {
    const key = `${prefix}e`
    await raise({ key, severity: 'warning', title: 'E' }, at(0))
    answer = () => new Response('down', { status: 503 })
    await resolve(key, at(MIN))
    assert.equal((await prisma.opsAlert.findUniqueOrThrow({ where: { key } })).resolvedAt, null)
    answer = () => new Response('ok')
    await resolve(key, at(2 * MIN))
    await resolve(key, at(3 * MIN))
    assert.deepEqual(
      posted.map((p) => JSON.parse(p.body).kind),
      ['firing', 'resolved', 'resolved'],
    )
    const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key } })
    assert.deepEqual(row.resolvedAt, at(2 * MIN))
  })

  test('critical stays critical while it lasts', async () => {
    const key = `${prefix}c`
    await raise({ key, severity: 'critical', title: 'C' }, at(0))
    await raise({ key, severity: 'warning', title: 'C' }, at(MIN))
    await raise({ key, severity: 'critical', title: 'C' }, at(2 * MIN))
    assert.deepEqual(kinds(), ['firing'])
  })

  test('settle resolves what a check no longer finds under its prefix', async () => {
    const group = `${prefix}computer:`
    await settle(
      group,
      [
        { key: `${group}1`, severity: 'critical', title: '1' },
        { key: `${group}2`, severity: 'critical', title: '2' },
      ],
      at(0),
    )
    await settle(group, [{ key: `${group}2`, severity: 'critical', title: '2' }], at(MIN))
    const open = await prisma.opsAlert.findMany({
      where: { key: { startsWith: group }, resolvedAt: null },
    })
    assert.deepEqual(
      open.map((r) => r.key),
      [`${group}2`],
    )
    assert.deepEqual(kinds(), ['firing', 'firing', 'resolved'])
  })

  // 2026-11-28: a laptop with one command waiting, online then asleep then online again, sent
  // 10 emails in 2 hours: each run it was not seen ended the alert, the next one opened it again.
  test('settle leaves open what it no longer finds while the check says it still lasts', async () => {
    const group = `${prefix}backlog:`
    const key = `${group}m1`
    const commandAt = at(-46 * MIN)
    const waitingSince = new Map([['m1', commandAt]])
    const held = (alert: { key: string; lastAt: Date }) =>
      checks.backlogHeld({ ...alert, key: alert.key.slice(prefix.length) }, waitingSince)
    const problem = { key, severity: 'warning' as const, title: 'Commands piling up for Mac' }
    // Online, asleep, online, asleep… each minute for two hours, the same command waiting.
    for (let minute = 0; minute < 120; minute++)
      await settle(group, minute % 7 < 3 ? [problem] : [], at(minute * MIN), held)
    assert.deepEqual(kinds(), ['firing'])
    assert.equal((await prisma.opsAlert.findUniqueOrThrow({ where: { key } })).resolvedAt, null)
    // It went through: only a newer command waits, and the next run ends it.
    waitingSince.set('m1', at(119 * MIN + 30_000))
    await settle(group, [], at(120 * MIN), held)
    assert.deepEqual(kinds(), ['firing', 'resolved'])
    // Without a check that holds it, it ends as soon as it is not seen (as before).
    await settle(group, [problem], at(200 * MIN))
    await settle(group, [], at(201 * MIN))
    assert.deepEqual(kinds(), ['firing', 'resolved', 'firing', 'resolved'])
  })

  // Opened again within FLAP_MS, an alert keeps its old firstAt, older than the commands that
  // opened it again: those must hold it all the same, as must the ones that replace them.
  test('an alert opened again soon after it ended holds for the commands that opened it again', async () => {
    const group = `${prefix}backlog-again:`
    const key = `${group}m2`
    const waitingSince = new Map<string, Date>()
    const held = (alert: { key: string; lastAt: Date }) =>
      checks.backlogHeld(
        { ...alert, key: `backlog:${alert.key.slice(group.length)}` },
        waitingSince,
      )
    const problem = { key, severity: 'warning' as const, title: 'Commands piling up for Mac' }
    await settle(group, [problem], at(0), held)
    // Its commands went through: over.
    await settle(group, [], at(5 * MIN), held)
    assert.deepEqual(kinds(), ['firing', 'resolved'])
    // 20 new ones, 10 minutes later: the same incident, told as a reminder, its firstAt kept.
    waitingSince.set('m2', at(14 * MIN))
    await settle(group, [problem], at(15 * MIN), held)
    const row = await prisma.opsAlert.findUniqueOrThrow({ where: { key } })
    assert.deepEqual(row.firstAt, at(0))
    // The laptop asleep or awake, those waiting: it stays open, told nothing more.
    for (let minute = 16; minute < 120; minute++)
      await settle(group, minute % 5 < 2 ? [problem] : [], at(minute * MIN), held)
    // Replaced by newer ones that qualified while it was open: still the same.
    waitingSince.set('m2', at(100 * MIN))
    await settle(group, [], at(121 * MIN), held)
    assert.deepEqual(kinds(), ['firing', 'resolved', 'reminder'])
    assert.equal((await prisma.opsAlert.findUniqueOrThrow({ where: { key } })).resolvedAt, null)
    // All through: over.
    waitingSince.delete('m2')
    await settle(group, [], at(122 * MIN), held)
    assert.deepEqual(kinds(), ['firing', 'resolved', 'reminder', 'resolved'])
  })
})
