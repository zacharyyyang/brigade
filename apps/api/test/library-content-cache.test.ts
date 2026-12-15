import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { sessionStub } from './session-stub.js'

// A video saved again at the same path keeps its id, so its content URL
// (/api/library/:id/content) stays the same while its bytes change. That URL redirects to the
// bucket's signed URL for the save's own object: the browser may keep that redirect only on a
// URL naming the file's current version (`?v=`), or a replaced video plays its old bytes from
// the browser's cache. Against the API's development database (apps/api/.env), in an
// organization of its own removed at the end; skipped when no database answers. R2 is faked:
// signing a URL needs no network, and nothing here reads the bytes.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
process.env.R2_ACCOUNT_ID = 'test-account'
process.env.R2_ACCESS_KEY_ID = 'test-key'
process.env.R2_SECRET_ACCESS_KEY = 'test-secret'
process.env.R2_BUCKET = 'test-bucket'

const { prisma } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select 1 from "Document" limit 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

const { Hono } = await import('hono')
const { libraryContentVersion } = await import('@brigade/contracts')
const { auth } = await import('../src/auth.js')
const { libraryObjectsPrefix } = await import('../src/bucket.js')
const { library: libraryRoutes } = await import('../src/routes/library.js')

const app = new Hono().route('/api/library', libraryRoutes)
const run = randomUUID().slice(0, 8)
const org = `org-cache-${run}`
const member = `m-cache-${run}`
const user = `u-cache-${run}`
const getSession = auth.api.getSession

describe('a replaced video', { skip: !database && 'no database answers' }, () => {
  let workspaceId: string
  let id: string
  const objectKey = (save: string) =>
    `${libraryObjectsPrefix({ organizationId: org, workspaceId }, id)}${save}`

  before(async () => {
    await prisma.organization.create({ data: { id: org, name: 'Cache', slug: org } })
    await prisma.user.create({ data: { id: user, name: 'Ada', email: `${user}@example.com` } })
    await prisma.member.create({
      data: { id: member, organizationId: org, userId: user, role: 'member' },
    })
    workspaceId = (await prisma.workspace.create({ data: { organizationId: org, name: 'Acme' } }))
      .id
    id = `doc-cache-${run}`
    await prisma.document.create({
      data: {
        id,
        organizationId: org,
        workspaceId,
        kind: 'library',
        path: 'Videos/handoff.mp4',
        contentType: 'video/mp4',
        size: 1000,
        sha256: 'first',
        objectKey: `${libraryObjectsPrefix({ organizationId: org, workspaceId }, id)}first-save`,
      },
    })
    ;(auth.api as { getSession: unknown }).getSession = sessionStub(() => ({
      user: { id: user },
      session: { id: `s-cache-${run}`, activeOrganizationId: org, activeWorkspaceId: workspaceId },
    }))
  })

  after(async () => {
    ;(auth.api as { getSession: unknown }).getSession = getSession
    await prisma.workspace.deleteMany({ where: { organizationId: org } })
    await prisma.auditEntry.deleteMany({ where: { organizationId: org } })
    await prisma.member.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: user } })
  })

  const version = async () => {
    const file = (await (await app.request(`/api/library/${id}`)).json()) as { updatedAt: string }
    return libraryContentVersion(file.updatedAt)
  }
  const content = (query = '') => app.request(`/api/library/${id}/content${query}`)

  test('plays its new bytes once saved again at the same path', async () => {
    const first = await version()

    // Without a version, the redirect is asked again each time.
    const plain = await content()
    assert.equal(plain.status, 302)
    assert.equal(plain.headers.get('cache-control'), 'no-store')
    assert.match(plain.headers.get('location')!, /first-save/)

    // Naming the current version, the browser may keep it while the signed URL works.
    const named = await content(`?v=${first}`)
    assert.equal(named.status, 302)
    assert.match(named.headers.get('cache-control')!, /^private, max-age=\d+$/)
    assert.match(named.headers.get('location')!, /first-save/)

    // Saved again at the same path: same id, an object of its own (as saveLibraryFile commits).
    await new Promise((resolve) => setTimeout(resolve, 5))
    await prisma.document.update({
      where: { id },
      data: { sha256: 'second', size: 2000, objectKey: objectKey('second-save') },
    })
    const second = await version()
    assert.notEqual(second, first, 'a save changes the version the URL names')

    // The URL the browser kept no longer names the current version: never kept again, and it
    // goes to the new bytes.
    const old = await content(`?v=${first}`)
    assert.equal(old.headers.get('cache-control'), 'no-store')
    assert.match(old.headers.get('location')!, /second-save/)
    const fresh = await content(`?v=${second}`)
    assert.match(fresh.headers.get('cache-control')!, /^private, max-age=\d+$/)
    assert.match(fresh.headers.get('location')!, /second-save/)
    assert.match((await content()).headers.get('location')!, /second-save/)
  })
})
