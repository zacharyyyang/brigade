import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, afterEach, test } from 'node:test'
import pg from 'pg'

// Product analytics (src/analytics.ts, src/analytics-events.ts, src/signup-source.ts): where a
// sign-up came from, which audit entries send which events and with nothing but enums and
// counts, nothing sent without POSTHOG_KEY, and the sign-up's origin kept once. PostHog is a
// stub of fetch here. The parts on the database skip without one to reach.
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
process.env.PASSWORD_SIGN_IN = 'false'
process.env.RESEND_API_KEY = ''
process.env.MAIL_CODES_IN_LOG = 'true'
process.env.POSTHOG_KEY = ''
process.env.POSTHOG_INTERNAL_EMAIL_DOMAINS = 'brigade.lol, @team.example, Founder@Gmail.com'
delete process.env.TURNSTILE_SECRET_KEY

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select "userId" from "AnalyticsFirst" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { parseSignupSource, channelOfReferrer, signupProperties } =
  await import('../src/signup-source.js')
const { AUDIT_EVENTS, emissionsOf, ENUM_VALUE, SAFE_KEYS, safeProps } =
  await import('../src/analytics-events.js')
const analytics = await import('../src/analytics.js')
const { env } = await import('../src/config.js')
const { auth } = await import('../src/auth.js')
const { prisma } = await import('../src/db.js')

// ---------------------------------------------------------------------------
// PostHog, stubbed

type Sent = { url: string; body: { api_key: string; batch: Record<string, any>[] } }
const sent: Sent[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.includes('posthog')) return realFetch(input, init)
  sent.push({ url, body: JSON.parse(String(init?.body)) })
  return new Response('{}', { status: 200 })
}) as typeof fetch

const events = () => sent.flatMap((s) => s.body.batch)
const withKey = () => {
  env.POSTHOG_KEY = 'phc_test_key'
}
afterEach(async () => {
  await analytics.flushAnalytics()
  env.POSTHOG_KEY = undefined
  sent.length = 0
})

const run = randomUUID().slice(0, 8)
const emails: string[] = []
after(async () => {
  globalThis.fetch = realFetch
  if (!skip) await prisma.user.deleteMany({ where: { email: { in: emails } } })
  if (!skip) await prisma.verification.deleteMany({ where: { identifier: { contains: run } } })
  await prisma.$disconnect()
})

// ---------------------------------------------------------------------------
// Where a sign-up came from

test("each referrer's channel, as the tracking plan's table has it", () => {
  const cases: [string, string][] = [
    ['x.com', 'twitter'],
    ['t.co', 'twitter'],
    ['twitter.com', 'twitter'],
    ['google.com', 'google_organic'],
    ['google.co.uk', 'google_organic'],
    ['news.ycombinator.com', 'hacker_news'],
    ['producthunt.com', 'product_hunt'],
    ['github.com', 'github'],
    ['old.reddit.com', 'reddit'],
    ['linkedin.com', 'linkedin'],
    ['chatgpt.com', 'ai_search'],
    ['perplexity.ai', 'ai_search'],
    ['claude.ai', 'ai_search'],
    ['gemini.google.com', 'ai_search'],
    ['bing.com', 'other_search'],
    ['duckduckgo.com', 'other_search'],
    ['example.org', 'other'],
  ]
  for (const [host, channel] of cases) assert.equal(channelOfReferrer(host), channel, host)
  assert.equal(channelOfReferrer('google.com', true), 'other', 'a paid click is not organic')
})

test('utm_source names the channel before the referrer; nothing at all is direct', () => {
  assert.equal(parseSignupSource({}).channel, 'direct')
  assert.equal(parseSignupSource(null).channel, 'direct')
  assert.equal(
    parseSignupSource({ utm_source: 'hn', utm_medium: 'social', ref: 'x.com' }).channel,
    'hacker_news',
  )
  assert.equal(parseSignupSource({ utm_source: 'x' }).channel, 'twitter')
  assert.equal(parseSignupSource({ utm_source: 'Product Hunt' }).channel, 'product_hunt')
  assert.equal(parseSignupSource({ utm_source: 'acme', utm_medium: 'email' }).channel, 'newsletter')
  assert.equal(parseSignupSource({ utm_source: 'somewhere' }).channel, 'other')
  assert.equal(parseSignupSource({ ref: 'www.google.fr' }).channel, 'google_organic')
  assert.equal(parseSignupSource({ ref: 'www.google.fr', paid: '1' }).channel, 'other')
})

test("what the browser sends is checked: a host, a path, short utm values, no URL's query", () => {
  const source = parseSignupSource({
    utm_source: 'hn',
    utm_medium: 'social',
    utm_campaign: 'launch<script>',
    ref: 'https://news.ycombinator.com/item?id=1',
    lp: '/how-it-works?email=ada@example.com',
    email: 'ada@example.com',
  })
  assert.deepEqual(source, {
    channel: 'hacker_news',
    source: 'hn',
    medium: 'social',
    campaign: 'launchscript',
    referrer: 'news.ycombinator.com',
    landingPage: '/how-it-works',
  })
  assert.equal(parseSignupSource({ ref: 'not a host' }).referrer, undefined)
  assert.equal(parseSignupSource({ lp: '//evil.example/x' }).landingPage, undefined)
  assert.equal(parseSignupSource({ utm_source: 'x'.repeat(500) }).source!.length, 80)
  assert.deepEqual(signupProperties(source, 'google'), {
    signup_channel: 'hacker_news',
    signup_method: 'google',
    signup_source: 'hn',
    signup_medium: 'social',
    signup_campaign: 'launchscript',
    signup_referrer: 'news.ycombinator.com',
    signup_landing_page: '/how-it-works',
  })
})

// ---------------------------------------------------------------------------
// Audit entries → events

const CONTENT = 'Secret plan for ada@example.com'
/** Data as the audit log has it, full of what must never leave: names, titles, paths, mail. */
const contentful = {
  name: CONTENT,
  title: CONTENT,
  path: '/Projects/Secret/plan.md',
  email: 'ada@example.com',
  to: ['bob@example.com'],
  subject: CONTENT,
  repository: 'acme/secret',
  account: 'ada@example.com',
  text: CONTENT,
  repositories: ['acme/secret', 'acme/other'],
  joined: ['t1'],
  attachmentIds: ['a', 'b', 'c'],
  fields: ['name', 'instructions'],
  harness: 'claude_code',
  provider: 'claude',
  platform: 'darwin-arm64',
  kind: 'github',
  role: 'admin',
  method: 'squash',
  event: 'gmail.email_received',
  eventType: 'github.pull_request',
  outcome: 'started',
  playbookKey: 'support',
  options: { query: CONTENT },
}

test('every mapped audit action sends only safe keys, and never any content', () => {
  for (const action of Object.keys(AUDIT_EVENTS))
    for (const actorType of ['member', 'teammate', 'system'] as const) {
      const out = emissionsOf({
        action,
        actorType,
        data: contentful,
        track: { origin: 'member', from: 'onboarding', kind: 'mac', note: CONTENT } as never,
      })
      assert.ok(out.length > 0, action)
      for (const emission of out) {
        assert.match(emission.event, /^[a-z]+(_[a-z]+)+$/, `${action}: object_verb`)
        assert.ok(emission.feature, `${action}: a feature`)
        assert.equal(emission.properties.feature, emission.feature)
        for (const [key, value] of Object.entries(emission.properties)) {
          assert.ok(SAFE_KEYS.has(key), `${action}: ${key} is not a safe key`)
          if (typeof value === 'string') assert.match(value, ENUM_VALUE, `${action}.${key}`)
          assert.ok(!String(value).includes('@'), `${action}.${key}: an address`)
          assert.ok(!String(value).includes('secret'), `${action}.${key}: content`)
          assert.ok(!String(value).includes('Secret'), `${action}.${key}: content`)
        }
      }
    }
})

test('the funnel and feature events carry what the plan names', () => {
  const one = (action: string, data: object, actorType = 'member' as const, track?: object) =>
    emissionsOf({ action, actorType, data, ...(track && { track: track as never }) })
  assert.deepEqual(one('teammate.created', { name: 'Ada', harness: 'codex' }), [
    {
      event: 'teammate_created',
      feature: 'teammates',
      properties: { harness: 'codex', feature: 'teammates' },
    },
  ])
  assert.deepEqual(
    one('thread.started', {}, 'member', { origin: 'member', harness: 'claude_code' }).map((e) => [
      e.event,
      e.properties.origin,
    ]),
    [
      ['thread_started', 'member'],
      ['message_sent', 'member'],
    ],
  )
  assert.deepEqual(
    one('thread.started', {}, 'system', { origin: 'schedule' }).map((e) => e.event),
    ['thread_started'],
    "a schedule's thread is no message sent",
  )
  assert.deepEqual(one('computer.linked', { platform: 'darwin-arm64' })[0]!.properties, {
    kind: 'own_machine',
    os: 'mac',
    feature: 'onboarding',
  })
  assert.equal(
    one('computer.linked', { platform: 'linux x64' }, 'system' as never)[0]!.properties.kind,
    'cloud',
  )
  assert.deepEqual(
    one('billing.checkout_started', {}, 'member', { from: 'onboarding' }).map((e) => [
      e.event,
      e.properties,
    ]),
    [
      ['checkout_started', { from: 'onboarding', feature: 'billing' }],
      ['computer_chosen', { kind: 'cloud', feature: 'onboarding' }],
    ],
  )
  assert.equal(one('pull_request.merged', { method: 'squash' })[0]!.properties.by, 'button')
  assert.equal(one('project.created', { repositories: ['a', 'b'] })[0]!.properties.repo_count, 2)
  assert.deepEqual(
    one('account.added', { provider: 'claude_code' }),
    [],
    'adding an account in signing_in is not connected yet',
  )
  assert.deepEqual(one('thread.renamed', { title: 'x' }), [], 'an action not mapped sends nothing')
})

test('safeProps keeps numbers, booleans and short words of known keys only', () => {
  assert.deepEqual(
    safeProps({
      kind: 'cloud',
      count: 3,
      first: true,
      title: 'Hello',
      origin: 'Has Spaces',
      app: '',
      amount: Number.NaN,
      provider: { nested: 1 },
    }),
    { kind: 'cloud', count: 3, first: true },
  )
})

test('internal people are matched by their domain, the address never sent', () => {
  assert.equal(analytics.isInternalEmail('georges@brigade.lol'), true)
  assert.equal(analytics.isInternalEmail('x@eu.team.example'), true)
  assert.equal(analytics.isInternalEmail('x@notbrigade.lol'), false)
  // A whole address takes only itself, not its domain.
  assert.equal(analytics.isInternalEmail('founder@gmail.com'), true)
  assert.equal(analytics.isInternalEmail('someone@gmail.com'), false)
  assert.equal(analytics.isInternalEmail('founder@gmail.com.evil.example'), false)
  assert.equal(analytics.signupMethod('/sign-in/email-otp'), 'email_code')
  assert.equal(analytics.signupMethod('/callback/:id'), 'google')
})

// ---------------------------------------------------------------------------
// Sending

test('without POSTHOG_KEY, nothing is sent', async () => {
  analytics.track('signed_up', { distinctId: 'u1', properties: { channel: 'direct' } })
  analytics.trackAudit({
    organizationId: 'o',
    workspaceId: 'w',
    actor: { type: 'member', id: 'm' },
    action: 'teammate.created',
    target: { type: 'teammate', id: 't' },
    data: { harness: 'codex' },
  })
  analytics.identifyWorkspace('w')
  await analytics.flushAnalytics()
  assert.equal(sent.length, 0)
})

test('with a key, events go together to the EU host, with the workspace group', async () => {
  withKey()
  analytics.track('cta_clicked', { distinctId: 'u1', workspaceId: 'w1', properties: { kind: 'x' } })
  analytics.track('thread_started', {
    distinctId: 'workspace:w1',
    workspaceId: 'w1',
    organizationId: 'o1',
    personless: true,
    properties: { origin: 'trigger', title: 'never' } as never,
  })
  await analytics.flushAnalytics()
  assert.equal(sent.length, 1, 'one request')
  assert.equal(sent[0]!.url, 'https://eu.i.posthog.com/batch/')
  assert.equal(sent[0]!.body.api_key, 'phc_test_key')
  const [a, b] = sent[0]!.body.batch
  assert.deepEqual(a!.properties.$groups, { workspace: 'w1' })
  assert.equal(b!.properties.$process_person_profile, false)
  assert.equal(b!.properties.organization_id, 'o1')
  assert.equal(b!.properties.title, undefined, 'only safe properties')
})

test("a person's internal flag rides on each event too, for the test-account filter", async () => {
  withKey()
  await analytics.trackFor({ userId: 'u1', internal: true }, 'thread_interrupted', {
    organizationId: 'o',
  })
  await analytics.trackFor({ userId: 'u2', internal: false }, 'thread_interrupted', {
    organizationId: 'o',
  })
  await analytics.trackFor(null, 'trigger_received', { organizationId: 'o', workspaceId: 'w' })
  await analytics.flushAnalytics()
  const [mine, theirs, nobody] = sent.flatMap((r) => r.body.batch)
  assert.equal(mine!.properties.internal, true)
  assert.equal(mine!.properties.$set.internal, true)
  assert.equal(theirs!.properties.internal, false)
  assert.equal(nobody!.properties.internal, undefined, 'no person, no flag')
})

test('a failing PostHog never throws into the caller', async () => {
  withKey()
  const stub = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error('down')
  }) as typeof fetch
  const warn = console.warn
  console.warn = () => {}
  try {
    analytics.track('message_sent', { distinctId: 'u1' })
    await analytics.flushAnalytics()
  } finally {
    globalThis.fetch = stub
    console.warn = warn
  }
})

// ---------------------------------------------------------------------------
// Sign-up, against the real auth

function call(path: string, body: unknown) {
  return auth.handler(
    new Request(`${env.API_URL}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: env.WEB_URL[0]! },
      body: JSON.stringify(body),
    }),
  )
}

async function signUp(email: string, extra: object) {
  emails.push(email)
  const logged: string[] = []
  const log = console.log
  console.log = (...args: unknown[]) => void logged.push(args.join(' '))
  try {
    const sentCode = await call('/email-otp/send-verification-otp', { email, type: 'sign-in' })
    assert.equal(sentCode.status, 200, await sentCode.clone().text())
  } finally {
    console.log = log
  }
  const otp = logged.find((l) => l.startsWith(`sign-in code for ${email}: `))!.split(': ')[1]!
  const response = await call('/sign-in/email-otp', { email, otp, ...extra })
  assert.equal(response.status, 200, await response.clone().text())
  return prisma.user.findUniqueOrThrow({ where: { email } })
}

test(
  "a code's sign-up keeps where it came from, once, and sends signed_up without the address",
  { skip },
  async () => {
    withKey()
    const email = `signup-${run}@brigade.lol`
    const user = await signUp(email, {
      signupSource: {
        utm_source: 'hn',
        utm_campaign: 'launch',
        ref: 'news.ycombinator.com',
        lp: '/how-it-works',
      },
    })
    assert.deepEqual(user.attribution, {
      channel: 'hacker_news',
      source: 'hn',
      campaign: 'launch',
      referrer: 'news.ycombinator.com',
      landingPage: '/how-it-works',
      method: 'email_code',
    })
    await analytics.flushAnalytics()
    const signedUp = events().find((e) => e.event === 'signed_up')
    assert.ok(signedUp, 'signed_up sent')
    assert.equal(signedUp.distinct_id, user.id)
    assert.equal(signedUp.properties.$set_once.signup_channel, 'hacker_news')
    assert.equal(signedUp.properties.$set_once.signup_method, 'email_code')
    assert.equal(signedUp.properties.$set.internal, true)
    assert.equal(signedUp.properties.internal, true, 'on the event too')
    assert.ok(!JSON.stringify(sent).includes(email), 'the address is never sent')

    // Set once: a later record keeps the first, and sends nothing.
    sent.length = 0
    await analytics.recordSignup(user, {
      path: '/sign-in/email-otp',
      body: { signupSource: { utm_source: 'x' } },
    })
    const again = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
    assert.equal((again.attribution as { channel: string }).channel, 'hacker_news')
    await analytics.flushAnalytics()
    assert.equal(events().filter((e) => e.event === 'signed_up').length, 0)
  },
)

test(
  "a Google ad's sign-up keeps its click id for Google Ads, and PostHog never sees it",
  { skip },
  async () => {
    withKey()
    sent.length = 0
    const email = `ad-${run}@example.com`
    const user = await signUp(email, {
      signupSource: {
        utm_source: 'google',
        ref: 'www.google.com',
        lp: '/',
        paid: '1',
        gclid: 'Cj0KCQ-ad_1',
      },
    })
    assert.deepEqual(user.attribution, {
      channel: 'google_ads',
      source: 'google',
      referrer: 'google.com',
      landingPage: '/',
      adClick: { gclid: 'Cj0KCQ-ad_1' },
      method: 'email_code',
    })
    const rows = await prisma.adConversion.findMany({ where: { userId: user.id } })
    assert.deepEqual(
      rows.map((r) => r.kind),
      ['sign_up'],
      'its sign-up is waiting for Google Ads',
    )
    await analytics.flushAnalytics()
    const signedUp = events().find((e) => e.event === 'signed_up')
    assert.equal(signedUp?.properties.$set_once.signup_channel, 'google_ads')
    assert.ok(!JSON.stringify(sent).includes('Cj0KCQ-ad_1'), 'the click id never goes to PostHog')
  },
)

test(
  "a Google ad's sign-up whose conversion cannot be written is recovered by the job",
  { skip },
  async () => {
    const { sendAdConversions } = await import('../src/google-ads.js')
    const email = `ad-recovered-${run}@example.com`
    // The conversion's write fails during the real sign-up: the sign-up still succeeds.
    await prisma.$executeRawUnsafe('ALTER TABLE "AdConversion" RENAME TO "AdConversionAway"')
    let user
    try {
      user = await signUp(email, { signupSource: { gclid: 'g-recovered', lp: '/' } })
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "AdConversionAway" RENAME TO "AdConversion"')
    }
    assert.deepEqual((user.attribution as { adClick: object }).adClick, { gclid: 'g-recovered' })
    assert.equal(await prisma.adConversion.count({ where: { userId: user.id } }), 0)
    // The job's next run writes it, at the sign-up's time, even before Google Ads is set up.
    const result = await sendAdConversions(new Date(), null)
    assert.ok(result.recovered >= 1)
    const row = await prisma.adConversion.findFirstOrThrow({ where: { userId: user.id } })
    assert.equal(row.kind, 'sign_up')
    assert.equal(row.at.getTime(), user.createdAt.getTime())
    assert.equal(row.sendAfter.getTime(), user.createdAt.getTime() + 6 * 60 * 60_000)
    // Once only.
    await sendAdConversions(new Date(), null)
    assert.equal(await prisma.adConversion.count({ where: { userId: user.id } }), 1)
  },
)

test(
  'a sign-up with nothing to say is direct; signing in again changes nothing',
  { skip },
  async () => {
    const email = `direct-${run}@example.com`
    const user = await signUp(email, {})
    assert.equal((user.attribution as { channel: string }).channel, 'direct')
    assert.equal(await prisma.adConversion.count({ where: { userId: user.id } }), 0)
    const second = await signUp(email, { signupSource: { utm_source: 'x' } })
    assert.equal((second.attribution as { channel: string }).channel, 'direct')
  },
)

test("a person's first event of a kind says first, the next ones do not", { skip }, async () => {
  withKey()
  const email = `first-${run}@example.com`
  const user = await signUp(email, {})
  const person = { userId: user.id, internal: false }
  const scope = { organizationId: 'o', workspaceId: 'w' }
  await analytics.trackFor(person, 'turn_completed', scope, { outcome: 'done' })
  await analytics.trackFor(person, 'turn_completed', scope, { outcome: 'done' })
  await analytics.trackFor(person, 'thread_interrupted', scope)
  await analytics.flushAnalytics()
  const turns = events().filter((e) => e.event === 'turn_completed')
  assert.deepEqual(
    turns.map((e) => e.properties.first),
    [true, false],
  )
  assert.equal(events().find((e) => e.event === 'thread_interrupted')!.properties.first, undefined)
})

test(
  "a guest of Brigade.app takes the source of the site's download from the same address",
  { skip },
  async () => {
    const { rememberDownload, visitorOf } = await import('../src/download-source.js')
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`
    // A visit that says nothing is not kept; one from a directory is, by a hash of its address.
    assert.equal(await rememberDownload(ip, { lp: '/' }), false)
    assert.equal(await rememberDownload(ip, { utm_source: 'macaiapps', lp: '/' }), true)
    const row = await prisma.downloadSource.findUniqueOrThrow({
      where: { visitor: visitorOf(ip)! },
    })
    assert.ok(!row.visitor.includes(ip), 'the address itself is never kept')

    const email = `guest-${run}@guest.brigade.invalid`
    emails.push(email)
    const user = await prisma.user.create({
      data: { id: randomUUID(), email, name: 'Guest', guest: true },
    })
    await analytics.recordSignup(user, {
      path: '/guest',
      body: {},
      headers: new Headers({ 'cf-connecting-ip': ip }),
    })
    const saved = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
    assert.deepEqual(saved.attribution, {
      channel: 'other',
      source: 'macaiapps',
      landingPage: '/',
      fromDownload: true,
      method: 'guest',
    })
    // Taken once: the next guest from that address is direct.
    assert.equal(await prisma.downloadSource.count({ where: { visitor: visitorOf(ip)! } }), 0)
  },
)

test(
  "a sign-up in the browser tab Brigade.app opens takes the download's source, not one that has its own",
  { skip },
  async () => {
    const { rememberDownload, visitorOf } = await import('../src/download-source.js')
    const ip = `192.0.2.${Math.floor(Math.random() * 200) + 1}`
    await rememberDownload(ip, { utm_source: 'macaiapps', lp: '/' })
    const headers = new Headers({ 'cf-connecting-ip': ip })

    // A sign-up from its own campaign keeps it, and leaves the download for the next one.
    const own = { id: randomUUID(), email: `own-${run}@example.com` }
    emails.push(own.email)
    await prisma.user.create({ data: { ...own, name: 'Own' } })
    await analytics.recordSignup(own, {
      path: '/sign-in/email-otp',
      body: { signupSource: { utm_source: 'reddit', lp: '/' } },
      headers,
    })
    const kept = await prisma.user.findUniqueOrThrow({ where: { id: own.id } })
    assert.equal((kept.attribution as { source?: string }).source, 'reddit')
    assert.equal(await prisma.downloadSource.count({ where: { visitor: visitorOf(ip)! } }), 1)

    // One with nothing to say (the app's tab), with a code or Google, takes the download's.
    const app = { id: randomUUID(), email: `app-${run}@example.com` }
    emails.push(app.email)
    await prisma.user.create({ data: { ...app, name: 'App' } })
    await analytics.recordSignup(app, { path: '/callback/google', body: {}, headers })
    const saved = await prisma.user.findUniqueOrThrow({ where: { id: app.id } })
    assert.deepEqual(saved.attribution, {
      channel: 'other',
      source: 'macaiapps',
      landingPage: '/',
      fromDownload: true,
      method: 'google',
    })
    assert.equal(await prisma.downloadSource.count({ where: { visitor: visitorOf(ip)! } }), 0)
  },
)

test(
  'a direct download clears an earlier source, and two guests at once take a download once',
  { skip },
  async () => {
    const { rememberDownload, takeDownloadSource, visitorOf } =
      await import('../src/download-source.js')
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`
    const count = () => prisma.downloadSource.count({ where: { visitor: visitorOf(ip)! } })
    // Someone else on the address downloads later, from nowhere in particular: no campaign then.
    await rememberDownload(ip, { utm_source: 'macaiapps', lp: '/' })
    await rememberDownload(ip, { lp: '/' })
    assert.equal(await count(), 0)
    assert.equal(await takeDownloadSource(ip), undefined)

    // An unreadable beacon leaves what was kept.
    await rememberDownload(ip, { utm_source: 'macaiapps', lp: '/' })
    await rememberDownload(ip, null)
    assert.equal(await count(), 1)

    // Two guests at the same moment: one takes it, the other nothing.
    await rememberDownload(ip, { utm_source: 'macaiapps', lp: '/' })
    const taken = await Promise.all([takeDownloadSource(ip), takeDownloadSource(ip)])
    assert.equal(taken.filter(Boolean).length, 1)
    assert.equal(taken.find(Boolean)?.source, 'macaiapps')
    assert.equal(await count(), 0)
  },
)

test(
  'a failed sign-in says why, the step it reached, its computer and how long it ran, never its error',
  { skip },
  async () => {
    withKey()
    const organizationId = `org-signin-${run}`
    const user = await prisma.user.create({
      data: { id: `u-signin-${run}`, name: 'x', email: `signin-${run}@example.com` },
    })
    emails.push(user.email)
    await prisma.organization.create({
      data: { id: organizationId, name: organizationId, slug: organizationId },
    })
    try {
      const workspace = await prisma.workspace.create({ data: { organizationId, name: 'w' } })
      const member = await prisma.member.create({
        data: { id: `m-signin-${run}`, organizationId, userId: user.id, role: 'owner' },
      })
      const computer = await prisma.computer.create({
        data: {
          organizationId,
          workspaceId: workspace.id,
          memberId: member.id,
          kind: 'member_machine',
          name: 'PC',
          status: 'running',
        },
      })
      await prisma.runner.create({
        data: {
          organizationId,
          workspaceId: workspace.id,
          computerId: computer.id,
          tokenHash: `hash-${run}`,
          platform: 'win32-x64',
        },
      })
      analytics.trackSignInStarted({
        memberId: member.id,
        computerId: computer.id,
        account: { provider: 'codex' },
      })
      analytics.trackSignInFailed(
        {
          memberId: member.id,
          computerId: computer.id,
          account: { provider: 'codex' },
          last: { state: 'installing' },
          startedAt: Date.now() - 42_000,
        },
        'removed',
      )
      analytics.trackAccountConnected(
        {
          memberId: member.id,
          computerId: computer.id,
          account: { provider: 'codex' },
          startedAt: Date.now() - 15_000,
        },
        'sign_in',
      )
      await analytics.flushAnalytics()
      const started = events().find((e) => e.event === 'ai_sign_in_started')!
      assert.equal(started.distinct_id, user.id)
      assert.equal(started.properties.provider, 'codex')
      assert.equal(started.properties.kind, 'own_machine')
      assert.equal(started.properties.os, 'windows')
      assert.deepEqual(started.properties.$groups, { workspace: workspace.id })

      const failed = events().find((e) => e.event === 'ai_sign_in_failed')!
      assert.equal(failed.distinct_id, user.id)
      assert.equal(failed.properties.provider, 'codex')
      assert.equal(failed.properties.reason, 'removed')
      assert.equal(failed.properties.step, 'installing')
      assert.equal(failed.properties.kind, 'own_machine')
      assert.equal(failed.properties.os, 'windows')
      assert.ok(Math.abs(Number(failed.properties.duration_s) - 42) <= 2)
      assert.deepEqual(failed.properties.$groups, { workspace: workspace.id })

      const connected = events().find((e) => e.event === 'ai_account_connected')!
      assert.equal(connected.distinct_id, user.id)
      assert.equal(connected.properties.provider, 'codex')
      assert.equal(connected.properties.method, 'sign_in')
      assert.equal(connected.properties.kind, 'own_machine')
      assert.equal(connected.properties.os, 'windows')
      assert.equal(connected.properties.first, true)
      assert.ok(Math.abs(Number(connected.properties.duration_s) - 15) <= 2)
      assert.deepEqual(connected.properties.$groups, { workspace: workspace.id })

      // Machine logins discovered by the runner emit ai_account_connected on creation and when
      // returning from needs_sign_in, never on a routine reconnect while already ready.
      sent.length = 0
      const { inHub } = await import('../src/hub/context.js')
      const { syncMachineLogins } = await import('../src/hub/thread-events.js')
      const hubMaps = new Map<string, Map<string, unknown>>()
      const hub = {
        workspaceId: workspace.id,
        durable: (key: string) => {
          if (!hubMaps.has(key)) hubMaps.set(key, new Map())
          return hubMaps.get(key)!
        },
      } as never
      await inHub(hub, async () => {
        await syncMachineLogins(computer, member.id, [{ provider: 'claude_code', loggedIn: true }])
        await analytics.flushAnalytics()
        const firstMachine = events().filter((e) => e.event === 'ai_account_connected')
        assert.equal(firstMachine.length, 1)
        assert.equal(firstMachine[0]!.properties.provider, 'claude_code')
        assert.equal(firstMachine[0]!.properties.method, 'machine')
        assert.equal(firstMachine[0]!.properties.first, false)
        assert.equal(firstMachine[0]!.properties.duration_s, undefined)

        sent.length = 0
        await syncMachineLogins(computer, member.id, [{ provider: 'claude_code', loggedIn: true }])
        await analytics.flushAnalytics()
        assert.equal(
          events().filter((e) => e.event === 'ai_account_connected').length,
          0,
          'routine reconnect emits nothing',
        )

        await syncMachineLogins(computer, member.id, [{ provider: 'claude_code', loggedIn: false }])
        await syncMachineLogins(computer, member.id, [{ provider: 'claude_code', loggedIn: true }])
        await analytics.flushAnalytics()
        const back = events().filter((e) => e.event === 'ai_account_connected')
        assert.equal(back.length, 1, 'signing back in on the machine emits once')
        assert.equal(back[0]!.properties.method, 'machine')

        // Dropped socket during a machine Claude sign-in: hello announces loggedIn: true alongside
        // the kept sign-in, then the runner replays account.login.done. Coordinated to emit once
        // as sign_in (never both machine and sign_in).
        const { beginLogin, cancelLogin, loginsLost, startLogin } = await import('../src/logins.js')
        const { noteLogin } = await import('../src/hub/runner-messages.js')
        const { WorkspaceHub } = await import('../src/hub/workspace-hub.js')
        const { PROTOCOL_VERSION } = await import('@brigade/contracts')
        const machineClaude = await prisma.account.findFirstOrThrow({
          where: { computerId: computer.id, provider: 'claude_code', source: 'machine' },
        })
        await prisma.account.update({
          where: { id: machineClaude.id },
          data: { status: 'signing_in' },
        })
        const replayMaps = new Map<string, Map<string, unknown>>()
        const replayHub = {
          workspaceId: workspace.id,
          durable: (key: string) => {
            if (!replayMaps.has(key)) replayMaps.set(key, new Map())
            return replayMaps.get(key)!
          },
          sendToMember: () => undefined,
          notifyList: () => undefined,
        } as never
        const replayConn = {
          id: 'conn-replay',
          computerId: computer.id,
          organizationId,
          workspaceId: workspace.id,
        } as never
        await inHub(replayHub, async () => {
          const active = beginLogin({
            accountId: machineClaude.id,
            memberId: member.id,
            computerId: computer.id,
            account: { id: machineClaude.id, provider: 'claude_code', source: 'machine' } as never,
          })
          sent.length = 0
          await syncMachineLogins(
            computer,
            member.id,
            [{ provider: 'claude_code', loggedIn: true }],
            new Set([active.loginId]),
          )
          await analytics.flushAnalytics()
          assert.equal(
            events().filter((e) => e.event === 'ai_account_connected').length,
            0,
            'hello with a kept sign-in leaves the transition to finishLogin',
          )
          await noteLogin(replayHub, replayConn, {
            type: 'account.login.done',
            loginId: active.loginId,
            ok: true,
          })
          await analytics.flushAnalytics()
          const replayed = events().filter((e) => e.event === 'ai_account_connected')
          assert.equal(replayed.length, 1, 'replayed result counts once')
          assert.equal(replayed[0]!.properties.method, 'sign_in')

          // Even when syncMachineLogins wins without keptSignIns (e.g. machine.logins beats
          // account.login.done), finishLogin still writes identity without emitting a second event.
          await prisma.account.update({
            where: { id: machineClaude.id },
            data: { status: 'signing_in', email: null },
          })
          const raced = beginLogin({
            accountId: machineClaude.id,
            memberId: member.id,
            computerId: computer.id,
            account: { id: machineClaude.id, provider: 'claude_code', source: 'machine' } as never,
          })
          sent.length = 0
          await syncMachineLogins(computer, member.id, [
            { provider: 'claude_code', loggedIn: true },
          ])
          await noteLogin(replayHub, replayConn, {
            type: 'account.login.done',
            loginId: raced.loginId,
            ok: true,
            email: 'replayed@example.com',
          })
          await analytics.flushAnalytics()
          const racedEvents = events().filter((e) => e.event === 'ai_account_connected')
          assert.equal(racedEvents.length, 1, 'at most one event even when sync wins the race')
          assert.equal(racedEvents[0]!.properties.method, 'machine')
          assert.equal(
            (await prisma.account.findUniqueOrThrow({ where: { id: machineClaude.id } })).email,
            'replayed@example.com',
          )
        })

        // Overlapping hellos discovering a new machine login create one row and emit once.
        sent.length = 0
        await Promise.all([
          syncMachineLogins(computer, member.id, [{ provider: 'antigravity', loggedIn: true }]),
          syncMachineLogins(computer, member.id, [{ provider: 'antigravity', loggedIn: true }]),
        ])
        await analytics.flushAnalytics()
        assert.equal(
          await prisma.account.count({
            where: { computerId: computer.id, provider: 'antigravity', source: 'machine' },
          }),
          1,
        )
        assert.equal(events().filter((e) => e.event === 'ai_account_connected').length, 1)

        // Queued cloud sign-in: emits ai_sign_in_started only when flushQueue actually sends it,
        // never while merely queued or if cancelled before the runner connects.
        const cloud = await prisma.computer.create({
          data: {
            organizationId,
            workspaceId: workspace.id,
            kind: 'cloud',
            name: 'Cloud',
            status: 'stopped',
          },
        })
        await prisma.runner.create({
          data: {
            organizationId,
            workspaceId: workspace.id,
            computerId: cloud.id,
            tokenHash: `hash-cloud-${run}`,
            platform: 'linux x64',
          },
        })
        const wsHub = new WorkspaceHub(workspace.id, {
          hibernates: false,
          schedule() {},
          cancel() {},
          load: () => undefined,
          save() {},
          persist() {},
        })
        wsHub.sendToMember = () => undefined
        // Mark restarting so dispatch queues without waking a cloud provider in tests.
        ;(wsHub as unknown as { restarting: Map<string, { until: number }> }).restarting.set(
          cloud.id,
          { until: Date.now() + 60_000 },
        )
        const sentToRunner: string[] = []
        await inHub(wsHub, async () => {
          sent.length = 0
          await startLogin(
            {
              accountId: `acct-cloud-${run}`,
              memberId: member.id,
              computerId: cloud.id,
              account: { id: `acct-cloud-${run}`, provider: 'claude_code', source: 'brigade' },
            },
            cloud,
          )
          await analytics.flushAnalytics()
          assert.equal(
            events().filter((e) => e.event === 'ai_sign_in_started').length,
            0,
            'queued cloud start emits nothing until delivered to a runner',
          )
          const queuedIds = wsHub.queuedLoginIds(cloud.id)
          assert.equal(queuedIds.length, 1)
          assert.equal(loginsLost(cloud.id, queuedIds).length, 0)

          // A second login queued and cancelled before the runner arrives never emits or sends.
          await startLogin(
            {
              accountId: `acct-cloud-cancel-${run}`,
              memberId: member.id,
              computerId: cloud.id,
              account: {
                id: `acct-cloud-cancel-${run}`,
                provider: 'codex',
                source: 'brigade',
              },
            },
            cloud,
          )
          cancelLogin(`acct-cloud-cancel-${run}`)
          await analytics.flushAnalytics()

          ;(wsHub as unknown as { restarting: Map<string, unknown> }).restarting.delete(cloud.id)
          const cloudConn = {
            kind: 'runner' as const,
            id: 'conn-cloud',
            runnerId: 'runner-cloud',
            computerId: cloud.id,
            organizationId,
            workspaceId: workspace.id,
            connectedAt: Date.now(),
            protocolVersion: PROTOCOL_VERSION,
            socket: { send: (text: string) => void sentToRunner.push(text), close() {} } as never,
            heardAt: Date.now(),
            queue: Promise.resolve(),
            retries: new Map(),
            warnedInline: false,
          }
          wsHub.runners.set(cloud.id, cloudConn)
          sent.length = 0
          await wsHub.flushQueue(cloud.id, cloudConn)
          await analytics.flushAnalytics()
          const delivered = events().filter((e) => e.event === 'ai_sign_in_started')
          assert.equal(delivered.length, 1, 'delivered queued start emits once')
          assert.equal(delivered[0]!.properties.provider, 'claude_code')
          assert.equal(delivered[0]!.properties.kind, 'cloud')
          assert.equal(delivered[0]!.properties.os, 'linux')
          assert.equal(
            sentToRunner.filter((t) => t.includes('account.login.start')).length,
            1,
            'cancelled queued start was not sent',
          )
        })
      })

      // A first meeting shown: its kind alone.
      analytics.trackLater(
        analytics.personOfMember(member.id),
        'first_meeting_viewed',
        { organizationId, workspaceId: workspace.id },
        { feature: 'onboarding', kind: 'setup' },
      )
      await analytics.flushAnalytics()
      const viewed = events().find((e) => e.event === 'first_meeting_viewed')!
      assert.equal(viewed.distinct_id, user.id)
      assert.equal(viewed.properties.kind, 'setup')
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } })
    }
  },
)
