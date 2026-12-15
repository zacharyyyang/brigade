import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import pg from 'pg'

// What Google's CASA audit (assessment #73, passed 30 Nov 2026) needed only for the lab's scanner
// is gone: its login aliases (/api/auth/login, /api/v1/auth/login, /auth/login, #816) answer as
// paths that do not exist (404, or 401 under /api/, where an anonymous request stops before any
// route) and sign nobody in, and a session token sent as `Authorization: Bearer` (#822) signs nobody in: only the session
// cookie does. The aliases are checked on the API itself, without a database; the bearer on the
// real auth against apps/api/.env's database, skipped without one.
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
process.env.DATABASE_URL ??= fromEnvFile() ?? 'postgresql://test@127.0.0.1:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
process.env.PASSWORD_SIGN_IN = 'true'
process.env.RESEND_API_KEY = ''
process.env.POSTHOG_KEY = ''
delete process.env.TURNSTILE_SECRET_KEY

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select 1 from "User" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skip = (await reachable()) ? false : 'no database answers (apps/api/.env DATABASE_URL)'

const { env } = await import('../src/config.js')
const { app } = await import('../src/app.js')

const origin = () => env.WEB_URL[0]!
const email = `casa-${randomUUID().slice(0, 8)}@example.com`
const password = `pw-${randomUUID()}`
after(async () => {
  if (skip) return
  const { prisma } = await import('../src/db.js')
  await prisma.user.deleteMany({ where: { email } })
})

test("the scanner's login aliases are gone: they answer as unknown paths, and sign nobody in", async () => {
  const send = (path: string, body: string, type: string) =>
    app.request(`${env.API_URL}${path}`, {
      method: 'POST',
      headers: { 'content-type': type, origin: origin() },
      body,
    })
  for (const [path, unknown] of [
    ['/api/auth/login', '/api/auth/no-such-route'],
    ['/api/v1/auth/login', '/api/v1/no-such-route'],
    ['/auth/login', '/no-such-route'],
  ] as const) {
    const expected = (await send(unknown, '{}', 'application/json')).status
    assert.ok([401, 404].includes(expected), `${unknown} answers ${expected}`)
    for (const [body, type] of [
      [JSON.stringify({ email, password }), 'application/json'],
      [
        new URLSearchParams({ username: email, password }).toString(),
        'application/x-www-form-urlencoded',
      ],
    ] as const) {
      const response = await send(path, body, type)
      assert.equal(response.status, expected, `${path} (${type}) answers as ${unknown}`)
      assert.equal(
        response.headers.getSetCookie().find((c) => c.includes('session_token=')),
        undefined,
        `${path} (${type}) sets no session`,
      )
    }
  }
})

test('a session token sent as a bearer signs nobody in; the cookie does', { skip }, async () => {
  const post = (path: string, body: unknown) =>
    app.request(`${env.API_URL}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: origin() },
      body: JSON.stringify(body),
    })
  const made = await post('/api/auth/sign-up/email', { email, password, name: 'CASA' })
  assert.equal(made.status, 200, await made.clone().text())
  const signedIn = await post('/api/auth/sign-in/email', { email, password })
  assert.equal(signedIn.status, 200)
  const cookie = signedIn.headers
    .getSetCookie()
    .find((c) => c.includes('session_token='))!
    .split(';')[0]!
  // The token as the portal kept it (the sign-in's body) and as it is in the cookie (before its
  // signature): neither works as a bearer any more.
  const { token } = (await signedIn.json()) as { token?: string }
  const fromCookie = decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!
  const me = (headers: Record<string, string>) =>
    app.request(`${env.API_URL}/api/me`, { headers: { origin: origin(), ...headers } })

  assert.equal((await me({ cookie })).status, 200, 'the session cookie still signs in')
  for (const bearer of new Set([token, fromCookie].filter(Boolean) as string[]))
    assert.equal((await me({ authorization: `Bearer ${bearer}` })).status, 401)
  assert.equal((await me({})).status, 401)
})
