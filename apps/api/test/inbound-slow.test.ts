import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { parseEnv } from 'node:util'

// Vendors' webhook events processed slowly (src/inbound.ts), against the API's development
// database (apps/api/.env), with a source of their own removed at the end; skipped when no
// database answers:
// - the minute's tick starts no new event past its budget, so that it ends within the job's
//   limit, and what it left is processed by the next tick;
// - an event whose tries never came back (each ran past the job's limit, its lease ran out) is
//   given up once it is a day old, without running it again; one never tried yet gets its try.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { prisma } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

describe('slow inbound events', { skip: !database && 'no database answers' }, () => {
  const kind = `slow${randomUUID().slice(0, 8)}`
  /** The events the handler ran, by external id. */
  const ran: string[] = []
  const SLOW_MS = 150

  after(async () => {
    await prisma.inboundEvent.deleteMany({ where: { source: kind } })
  })

  async function handled() {
    const { onInbound } = await import('../src/inbound.js')
    onInbound(kind, async ({ externalId }) => {
      ran.push(externalId)
      await new Promise((resolve) => setTimeout(resolve, SLOW_MS))
      return 'done'
    })
  }

  /** An event kept, due long ago: first in the tick's order, before any the database holds. */
  const kept = (
    externalId: string,
    data: { createdAt?: Date; attempts?: number; nextAt?: Date } = {},
  ) =>
    prisma.inboundEvent.create({
      data: {
        source: kind,
        externalId,
        type: 'test',
        payload: {},
        nextAt: new Date('2000-01-01'),
        ...data,
      },
    })

  test('the tick starts no new event past its budget; the next tick takes the rest', async () => {
    await handled()
    // Due one after the other, so that the tick's order is theirs.
    for (const [i, id] of ['a', 'b', 'c'].entries())
      await kept(id, { nextAt: new Date(Date.UTC(2000, 0, 1, 0, i)) })
    const { processDueInbound } = await import('../src/inbound.js')
    // Each event takes longer than the budget: the tick stops after the first.
    await processDueInbound(SLOW_MS / 2)
    assert.deepEqual(ran, ['a'])
    const status = async () =>
      Object.fromEntries(
        (
          await prisma.inboundEvent.findMany({
            where: { source: kind, externalId: { in: ['a', 'b', 'c'] } },
          })
        ).map((e) => [e.externalId, e.status]),
      )
    assert.deepEqual(await status(), { a: 'done', b: 'pending', c: 'pending' })
    await processDueInbound()
    assert.deepEqual(await status(), { a: 'done', b: 'done', c: 'done' })
    assert.deepEqual(ran, ['a', 'b', 'c'])
  })

  test('an event whose tries never came back is given up after a day, not run again', async () => {
    await handled()
    ran.length = 0
    const event = await kept('stuck', {
      createdAt: new Date(Date.now() - 25 * 60 * 60_000),
      attempts: 140,
    })
    const { processInbound } = await import('../src/inbound.js')
    await processInbound(event.id)
    assert.deepEqual(ran, [], 'not run again')
    const after = await prisma.inboundEvent.findUniqueOrThrow({ where: { id: event.id } })
    assert.equal(after.status, 'failed')
    assert.equal(after.error, 'not through in 24 hours')
  })

  test('an event a day old never tried yet (kept during an outage) still gets its try', async () => {
    await handled()
    ran.length = 0
    const event = await kept('late', { createdAt: new Date(Date.now() - 25 * 60 * 60_000) })
    const { processInbound } = await import('../src/inbound.js')
    await processInbound(event.id)
    assert.deepEqual(ran, ['late'])
    const after = await prisma.inboundEvent.findUniqueOrThrow({ where: { id: event.id } })
    assert.equal(after.status, 'done')
  })
})
