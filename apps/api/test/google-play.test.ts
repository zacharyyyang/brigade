import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APP_FEATURES } from '@brigade/contracts'
import type { ConnectorContext } from '../src/connectors/types.js'

// The Google Play App (src/connectors/google-play.ts): reads and changes go through an edit,
// deleted after a read or a failure, committed after a write; the app list and vitals come from
// the Play Developer Reporting API.
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { googlePlay } = await import('../src/connectors/google-play.js')
const { GOOGLE_SCOPES } = await import('../src/connectors/google-oauth.js')
const { appCatalog, connectors } = await import('../src/connectors/index.js')

type Call = { url: string; method: string; body?: unknown; bytes?: number }

const APP =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.app'
const UPLOAD =
  'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/com.example.app'

/** A context whose fetch answers from `routes` (first match by method and URL prefix). */
function fake(routes: [string, string, (call: Call) => Response][]) {
  const calls: Call[] = []
  const ctx = {
    callId: 'call-1',
    fetch: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      let body: unknown
      let bytes: number | undefined
      if (typeof init?.body === 'string') body = JSON.parse(init.body)
      else if (init?.body instanceof ReadableStream)
        bytes = (await new Response(init.body).arrayBuffer()).byteLength
      const call = { url, method, body, bytes }
      calls.push(call)
      const route = routes.find(([m, prefix]) => m === method && url.startsWith(prefix))
      if (!route) throw new Error(`unexpected ${method} ${url}`)
      return route[2](call)
    },
    openFile: async (id: string) => ({
      name: id,
      contentType: id.endsWith('.png') ? 'image/png' : 'application/octet-stream',
      size: 5,
      open: async () => new Response(new Uint8Array([1, 2, 3, 4, 5])).body!,
    }),
  } as unknown as ConnectorContext
  return { ctx, calls }
}

const ok = (body: unknown) => Response.json(body)
const fail = (status: number, message: string) => Response.json({ error: { message } }, { status })
const run = (name: string, ctx: ConnectorContext, input: unknown) => {
  const operation = googlePlay.operations[name]!
  return operation.run(ctx, operation.input.parse(input))
}
const edit = (): [string, string, (call: Call) => Response] => [
  'POST',
  `${APP}/edits`,
  (c) => (c.url === `${APP}/edits` ? ok({ id: 'e1' }) : ok({})),
]

test('Google Play is a built-in App behind the google_play feature', () => {
  assert.equal(connectors.google_play, googlePlay)
  assert.equal(appCatalog.google_play.name, 'Google Play')
  assert.equal(APP_FEATURES.google_play, 'google_play')
})

test('Google Play asks for the publisher and reporting scopes, and the address', () => {
  assert.deepEqual(GOOGLE_SCOPES.google_play, [
    'https://www.googleapis.com/auth/androidpublisher',
    'https://www.googleapis.com/auth/playdeveloperreporting',
    'https://www.googleapis.com/auth/userinfo.email',
  ])
})

test('releases are read without opening an edit', async () => {
  const { ctx, calls } = fake([
    [
      'GET',
      `${APP}/tracks/production/releases`,
      () => ok({ releases: [{ versionCodes: ['7'], releaseLifecycleState: 'PUBLISHED' }] }),
    ],
  ])
  const result = (await run('play_get_releases', ctx, {
    packageName: 'com.example.app',
    track: 'production',
  })) as { releases: unknown[] }
  assert.equal(result.releases.length, 1)
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.replace(APP, '')}`),
    ['GET /tracks/production/releases'],
  )
})

const track = (releases: unknown[] = []): [string, string, (call: Call) => Response] => [
  'GET',
  `${APP}/edits/e1/tracks/`,
  (c) => ok({ track: c.url.split('/').pop(), releases }),
]

test('a staged rollout sends its fraction and commits without cancelling a review', async () => {
  const { ctx, calls } = fake([
    edit(),
    track(),
    ['PUT', `${APP}/edits/e1/tracks/production`, (c) => ok(c.body)],
  ])
  await run('play_update_release', ctx, {
    packageName: 'com.example.app',
    track: 'production',
    versionCodes: [42],
    status: 'inProgress',
    userFraction: 0.1,
    releaseNotes: [{ language: 'en-US', text: 'Fixes' }],
  })
  const put = calls.find((c) => c.method === 'PUT')!
  assert.deepEqual(put.body, {
    track: 'production',
    releases: [
      {
        versionCodes: ['42'],
        status: 'inProgress',
        userFraction: 0.1,
        releaseNotes: [{ language: 'en-US', text: 'Fixes' }],
      },
    ],
  })
  assert.equal(
    calls.at(-1)!.url,
    `${APP}/edits/e1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`,
  )
})

test('widening a rollout keeps its countries, priority, name and notes', async () => {
  const countryTargeting = { countries: ['FR'], includeRestOfWorld: false }
  const { ctx, calls } = fake([
    edit(),
    track([
      { versionCodes: ['41'], status: 'completed' },
      {
        name: '2.0',
        versionCodes: ['42'],
        status: 'inProgress',
        userFraction: 0.1,
        countryTargeting,
        inAppUpdatePriority: 3,
        releaseNotes: [{ language: 'fr-FR', text: 'Corrections' }],
      },
    ]),
    ['PUT', `${APP}/edits/e1/tracks/production`, (c) => ok(c.body)],
  ])
  await run('play_update_release', ctx, {
    packageName: 'com.example.app',
    track: 'production',
    versionCodes: ['42'],
    status: 'inProgress',
    userFraction: 0.2,
  })
  const put = calls.find((c) => c.method === 'PUT')!
  assert.deepEqual(put.body, {
    track: 'production',
    releases: [
      {
        name: '2.0',
        versionCodes: ['42'],
        status: 'inProgress',
        userFraction: 0.2,
        releaseNotes: [{ language: 'fr-FR', text: 'Corrections' }],
        countryTargeting,
        inAppUpdatePriority: 3,
      },
    ],
  })
})

test('halting or completing a country-targeted rollout leaves its countries out', async () => {
  const { kept } = await import('../src/connectors/google-play.js')
  const current = [
    {
      versionCodes: ['42'],
      status: 'inProgress',
      userFraction: 0.1,
      countryTargeting: { countries: ['FR'] },
    },
  ]
  for (const status of ['halted', 'completed'])
    assert.equal(
      'countryTargeting' in kept({ versionCodes: ['42'], status }, current),
      false,
      status,
    )
})

test('reading a listing opens an edit, so it is a write', () => {
  assert.equal(googlePlay.operations.play_get_listing!.write, true)
})

test('a staged rollout without a fraction is refused before any edit is opened', async () => {
  const { ctx, calls } = fake([])
  await assert.rejects(
    run('play_update_release', ctx, {
      packageName: 'com.example.app',
      track: 'production',
      versionCodes: ['42'],
      status: 'inProgress',
    }),
    /userFraction/,
  )
  assert.equal(calls.length, 0)
})

test('changes kept from review commit with changesNotSentForReview', async () => {
  const { ctx, calls } = fake([
    edit(),
    track(),
    ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
  ])
  await run('play_update_release', ctx, {
    packageName: 'com.example.app',
    track: 'internal',
    versionCodes: ['3'],
    status: 'completed',
    sendForReview: false,
  })
  assert.equal(
    calls.at(-1)!.url,
    `${APP}/edits/e1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW&changesNotSentForReview=true`,
  )
})

test('cancelling a review under way is only on request', async () => {
  const { ctx, calls } = fake([
    edit(),
    track(),
    ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
  ])
  await run('play_update_release', ctx, {
    packageName: 'com.example.app',
    track: 'internal',
    versionCodes: ['3'],
    status: 'completed',
    cancelReview: true,
  })
  assert.equal(
    calls.at(-1)!.url,
    `${APP}/edits/e1:commit?changesInReviewBehavior=CANCEL_IN_REVIEW_AND_SUBMIT`,
  )
})

for (const [refusal, hint] of [
  [
    'Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true.',
    /sendForReview false/,
  ],
  ['The app has changes in review.', /cancelReview true/],
] as const)
  test(`a refused commit says how to go on: ${hint}`, async () => {
    const { ctx, calls } = fake([
      [
        'POST',
        `${APP}/edits`,
        (c) => (c.url === `${APP}/edits` ? ok({ id: 'e1' }) : fail(400, refusal)),
      ],
      track(),
      ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
      ['DELETE', `${APP}/edits/e1`, () => ok({})],
    ])
    await assert.rejects(
      run('play_update_release', ctx, {
        packageName: 'com.example.app',
        track: 'internal',
        versionCodes: ['3'],
        status: 'completed',
      }),
      hint,
    )
    assert.equal(calls.at(-1)!.method, 'DELETE')
  })

test('a bundle streams to the upload endpoint, then goes on the track as a draft', async () => {
  const { ctx, calls } = fake([
    edit(),
    ['POST', `${UPLOAD}/edits/e1/bundles`, () => ok({ versionCode: 57 })],
    ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
  ])
  const result = (await run('play_upload_bundle', ctx, {
    packageName: 'com.example.app',
    file: 'app.aab',
    track: 'internal',
  })) as { versionCode: number }
  assert.equal(result.versionCode, 57)
  const upload = calls.find((c) => c.url.startsWith(UPLOAD))!
  assert.equal(upload.bytes, 5)
  assert.match(upload.url, /uploadType=media/)
  const put = calls.find((c) => c.method === 'PUT')!
  assert.deepEqual(put.body, {
    track: 'internal',
    releases: [{ versionCodes: ['57'], status: 'draft' }],
  })
  assert.equal(
    calls.at(-1)!.url,
    `${APP}/edits/e1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`,
  )
})

test('one-time products come from oneTimeProducts, and vitals take the next page', async () => {
  const { ctx, calls } = fake([
    ['GET', `${APP}/oneTimeProducts`, () => ok({ oneTimeProducts: [{ productId: 'lifetime' }] })],
    [
      'POST',
      'https://playdeveloperreporting.googleapis.com/v1beta1/apps/com.example.app/anrRateMetricSet:query',
      () => ok({ rows: [] }),
    ],
  ])
  assert.deepEqual(
    await run('play_list_products', ctx, { packageName: 'com.example.app', type: 'onetime' }),
    { products: [{ productId: 'lifetime' }] },
  )
  await run('play_vitals', ctx, {
    packageName: 'com.example.app',
    metric: 'anrs',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    pageToken: 'p2',
  })
  assert.equal((calls.at(-1)!.body as { pageToken?: string }).pageToken, 'p2')
})

test('a listing in a new language is made with PUT, an existing one patched', async () => {
  for (const exists of [true, false]) {
    const { ctx, calls } = fake([
      edit(),
      ['GET', `${APP}/edits/e1/listings/fr-FR`, () => (exists ? ok({}) : fail(404, 'Not found'))],
      ['PATCH', `${APP}/edits/e1/listings/fr-FR`, (c) => ok(c.body)],
      ['PUT', `${APP}/edits/e1/listings/fr-FR`, (c) => ok(c.body)],
    ])
    await run('play_update_listing', ctx, {
      packageName: 'com.example.app',
      language: 'fr-FR',
      shortDescription: 'Court',
    })
    const write = calls.find((c) => c.method === 'PATCH' || c.method === 'PUT')!
    assert.equal(write.method, exists ? 'PATCH' : 'PUT')
    assert.deepEqual(write.body, { language: 'fr-FR', shortDescription: 'Court' })
  }
})

test('vitals rows are named by their dimensions and metrics, with the day', async () => {
  const { ctx, calls } = fake([
    [
      'POST',
      'https://playdeveloperreporting.googleapis.com/v1beta1/apps/com.example.app/crashRateMetricSet:query',
      () =>
        ok({
          rows: [
            {
              startTime: { year: 2026, month: 12, day: 1 },
              dimensions: [{ dimension: 'versionCode', int64Value: '42' }],
              metrics: [
                { metric: 'crashRate', decimalValue: { value: '0.0123' } },
                { metric: 'distinctUsers', decimalValue: { value: '800' } },
              ],
            },
          ],
        }),
    ],
  ])
  const result = (await run('play_vitals', ctx, {
    packageName: 'com.example.app',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    dimensions: ['versionCode'],
  })) as { rows: unknown[] }
  assert.deepEqual(result.rows, [
    { date: '2026-12-01', versionCode: '42', crashRate: 0.0123, distinctUsers: 800 },
  ])
  const body = calls[0]!.body as { timelineSpec: { startTime: unknown } }
  assert.deepEqual(body.timelineSpec.startTime, {
    year: 2026,
    month: 12,
    day: 1,
    timeZone: { id: 'America/Los_Angeles' },
  })
})

test('apps are listed from the reporting API, every page', async () => {
  const { ctx } = fake([
    [
      'GET',
      'https://playdeveloperreporting.googleapis.com/v1beta1/apps:search',
      (c) =>
        c.url.includes('pageToken')
          ? ok({ apps: [{ packageName: 'com.b', displayName: 'B' }] })
          : ok({ apps: [{ packageName: 'com.a', displayName: 'A' }], nextPageToken: 'n' }),
    ],
  ])
  assert.deepEqual(await run('play_list_apps', ctx, {}), {
    apps: [
      { packageName: 'com.a', name: 'A' },
      { packageName: 'com.b', name: 'B' },
    ],
  })
})

/** Lease rows in memory, as the unique key and the lease's queries see them. */
function leaseRows() {
  const out = {
    renewals: 'work' as 'work' | 'fail',
    /** Held answers: a renewal or a create waits here until released. */
    hold: null as null | ((release: () => void) => void),
  }
  const rows = new Map<string, { holder: string; until: Date; connectionId: string }>()
  const db = {
    connectorLease: {
      deleteMany: async ({
        where,
      }: {
        where: { key: string; holder?: string; until?: { lt: Date } }
      }) => {
        const row = rows.get(where.key)
        if (
          row &&
          (!where.holder || row.holder === where.holder) &&
          (!where.until || row.until < where.until.lt)
        )
          rows.delete(where.key)
        return { count: 0 }
      },
      create: async ({
        data,
      }: {
        data: { key: string; holder: string; until: Date; connectionId: string }
      }) => {
        if (rows.has(data.key)) throw Object.assign(new Error('unique'), { code: 'P2002' })
        rows.set(data.key, data)
        return data
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { key: string; holder: string }
        data: { until: Date }
      }) => {
        if (out.hold) await new Promise<void>((r) => out.hold!(r))
        if (out.renewals === 'fail') throw new Error('database out of reach')
        const row = rows.get(where.key)
        if (row?.holder !== where.holder) return { count: 0 }
        row.until = data.until
        return { count: 1 }
      },
    },
  } as never
  return Object.assign(out, { rows, db })
}

/** A clock moved by hand, whose timers fire as it passes them. */
function manualClock() {
  let now = Date.parse('2026-12-08T22:00:00Z')
  const timers = new Set<{ every: number; next: number; f: () => void }>()
  return {
    now: () => now,
    every: (ms: number, f: () => void) => {
      const t = { every: ms, next: now + ms, f }
      timers.add(t)
      return () => void timers.delete(t)
    },
    after: (ms: number, f: () => void) => {
      const t = { every: Infinity, next: now + ms, f }
      timers.add(t)
      return () => void timers.delete(t)
    },
    advance(ms: number) {
      const end = now + ms
      for (;;) {
        const due = [...timers].filter((t) => t.next <= end).sort((a, b) => a.next - b.next)[0]
        if (!due) break
        now = due.next
        if (due.every === Infinity) timers.delete(due)
        else due.next += due.every
        due.f()
      }
      now = end
    },
  }
}

const SCOPE = { organizationId: 'org-1', workspaceId: 'ws-1' }
const OTHER = { organizationId: 'org-2', workspaceId: 'ws-2' }

test('a Play app is one lease for every connection: a second change is refused, then goes', async () => {
  const { leases } = await import('../src/connector-leases.js')
  const { rows, db } = leaseRows()
  const clock = manualClock()
  let release!: () => void
  const paused = new Promise<void>((r) => (release = r))
  const { ctx: first } = fake([
    edit(),
    track(),
    ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
  ])
  const firstFetch = first.fetch
  first.fetch = async (url, init) => {
    if (init?.method === 'PUT') await paused
    return firstFetch(url, init)
  }
  first.exclusive = leases(SCOPE, 'conn-1', 'call-1', db, clock)
  // The same Google login connected in another workspace: another connection, the same app.
  const { ctx: second, calls: secondCalls } = fake([])
  second.exclusive = leases(OTHER, 'conn-2', 'call-2', db, clock)
  const input = {
    packageName: 'com.example.app',
    track: 'internal',
    versionCodes: ['3'],
    status: 'completed',
  }
  const running = run('play_update_release', first, input)
  await new Promise((r) => setTimeout(r, 5))
  await assert.rejects(run('play_update_release', second, input), /in progress/)
  assert.equal(secondCalls.length, 0, 'the second call opened no edit')
  release()
  await running
  assert.equal(rows.size, 0, 'the lease is let go once the change is done')
  const { ctx: third } = fake([
    edit(),
    track(),
    ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
  ])
  third.exclusive = leases(OTHER, 'conn-2', 'call-3', db, clock)
  await run('play_update_release', third, input)
})

test('a running change keeps its lease past its first expiry; an abandoned one is taken over', async () => {
  const { leases, LEASE_MS } = await import('../src/connector-leases.js')
  const { rows, db } = leaseRows()
  const clock = manualClock()
  let finish!: () => void
  const running = leases(
    SCOPE,
    'conn-1',
    'call-1',
    db,
    clock,
  )('google_play:com.a', () => new Promise<void>((r) => (finish = r)))
  await new Promise((r) => setTimeout(r, 0))
  // A slow upload, three lease lengths on: still renewed, so another call is refused.
  for (let t = 0; t < 3 * LEASE_MS; t += 60_000) {
    clock.advance(60_000)
    await new Promise((r) => setTimeout(r, 0))
  }
  await assert.rejects(
    leases(OTHER, 'conn-2', 'call-2', db, clock)('google_play:com.a', async () => 'x'),
    /in progress/,
  )
  finish()
  await running
  // A call that died holding it: its row stays, nobody renews it.
  rows.set('google_play:com.b', {
    holder: 'dead',
    connectionId: 'conn-1',
    until: new Date(clock.now() + LEASE_MS),
  })
  await assert.rejects(
    leases(SCOPE, 'conn-1', 'call-3', db, clock)('google_play:com.b', async () => 'x'),
    /in progress/,
  )
  clock.advance(LEASE_MS + 1)
  assert.equal(
    await leases(SCOPE, 'conn-1', 'call-4', db, clock)('google_play:com.b', async () => 'taken'),
    'taken',
  )
})

const tick = () => new Promise((r) => setTimeout(r, 0))

test('a change that cannot renew its hold stops calling Play before another may take it over', async () => {
  const { leases, LEASE_MS, MARGIN_MS } = await import('../src/connector-leases.js')
  const store = leaseRows()
  const clock = manualClock()
  let upload!: (r: Response) => void
  const sent: string[] = []
  const { ctx } = fake([
    edit(),
    track(),
    ['PUT', `${APP}/edits/e1/tracks/internal`, (c) => ok(c.body)],
  ])
  const inner = ctx.fetch
  ctx.fetch = (url, init) => {
    sent.push(`${init?.method ?? 'GET'} ${url.replace(APP, '')}`)
    // The track read hangs, as a slow upload would, until aborted.
    if (url.endsWith('/tracks/internal') && (init?.method ?? 'GET') === 'GET')
      return new Promise<Response>((resolve, reject) => {
        upload = resolve
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    return inner(url, init)
  }
  ctx.exclusive = leases(SCOPE, 'conn-1', 'call-1', store.db, clock)
  const running = run('play_update_release', ctx, {
    packageName: 'com.example.app',
    track: 'internal',
    versionCodes: ['3'],
    status: 'completed',
  })
  const outcome = running.then(
    () => 'finished',
    (e: Error) => e.message,
  )
  await tick()
  store.renewals = 'fail'
  // Short of the margin: still held.
  clock.advance(LEASE_MS - MARGIN_MS - 1)
  await tick()
  assert.equal(typeof upload, 'function')
  // At the margin, before the row's expiry, the call is stopped.
  clock.advance(1)
  assert.match(await outcome, /Stopped before it finished/)
  assert.ok(clock.now() < Date.parse('2026-12-08T22:00:00Z') + LEASE_MS)
  // Nothing went to Play after the stop: no PUT, no commit.
  assert.deepEqual(sent, ['POST /edits', 'GET /edits/e1/tracks/internal'])
})

test('a change whose renewal finds another holder stops at once', async () => {
  const { leases, RENEW_MS } = await import('../src/connector-leases.js')
  const store = leaseRows()
  const clock = manualClock()
  let seen!: AbortSignal
  const running = leases(
    SCOPE,
    'conn-1',
    'call-1',
    store.db,
    clock,
  )(
    'google_play:com.a',
    (signal) =>
      new Promise<string>((resolve, reject) => {
        seen = signal
        signal.addEventListener('abort', () => reject(signal.reason))
        void resolve
      }),
  )
  const outcome = running.then(
    () => 'finished',
    (e: Error) => e.message,
  )
  await tick()
  store.rows.get('google_play:com.a')!.holder = 'someone-else'
  clock.advance(RENEW_MS)
  await tick()
  assert.match(await outcome, /another change took over/)
  assert.equal(seen.aborted, true)
})

test('a slow acquisition stops the call by the expiry the row holds', async () => {
  const { leases, LEASE_MS, MARGIN_MS } = await import('../src/connector-leases.js')
  const store = leaseRows()
  const clock = manualClock()
  const create = store.db as unknown as {
    connectorLease: { create: (a: unknown) => Promise<unknown> }
  }
  const made = create.connectorLease.create
  // The row is written with an expiry from before the create, which answers 45 s later.
  create.connectorLease.create = async (a) => {
    const row = await made(a)
    clock.advance(45_000)
    return row
  }
  store.renewals = 'fail'
  let seen!: AbortSignal
  const start = clock.now()
  const running = leases(
    SCOPE,
    'conn-1',
    'call-1',
    store.db,
    clock,
  )(
    'google_play:com.a',
    (signal) =>
      new Promise<string>((_resolve, reject) => {
        seen = signal
        signal.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  const outcome = running.then(
    () => 'finished',
    (e: Error) => e.message,
  )
  await tick()
  clock.advance(start + LEASE_MS - MARGIN_MS - clock.now())
  assert.equal(seen.aborted, true, 'stopped by the row’s expiry, not 45 s later')
  assert.match(await outcome, /Stopped/)
})

test('a renewal never runs while the last one is unanswered', async () => {
  const { leases, RENEW_MS } = await import('../src/connector-leases.js')
  const store = leaseRows()
  const clock = manualClock()
  const pending: (() => void)[] = []
  let finish!: () => void
  const running = leases(
    SCOPE,
    'conn-1',
    'call-1',
    store.db,
    clock,
  )('google_play:com.a', () => new Promise<void>((r) => (finish = r)))
  await tick()
  store.hold = (release) => pending.push(release)
  // Minute one's renewal hangs; minute two's must not start beside it.
  clock.advance(RENEW_MS)
  clock.advance(RENEW_MS)
  await tick()
  assert.equal(pending.length, 1)
  store.hold = null
  pending[0]!()
  await tick()
  clock.advance(RENEW_MS)
  await tick()
  assert.equal(
    store.rows.get('google_play:com.a')!.until.getTime(),
    clock.now() + 5 * 60_000,
    'the newest renewal holds the latest expiry',
  )
  finish()
  await running
})
