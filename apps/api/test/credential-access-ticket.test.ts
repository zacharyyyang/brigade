import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { fakeRunner } from './in-hub.js'

// A credential a person gives from a teammate's access ticket (src/decide.ts): the teammate that
// asked, and the teammates the ask names, may use it from then on in any thread without asking
// again, when the person may decide who uses it (its creator, an admin). Against the API's
// development database; skipped when no database answers.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL || undefined
process.env.DATABASE_URL ??= 'postgresql://brigade:brigade@localhost:5433/brigade'
process.env.ENCRYPTION_KEY ??= '0'.repeat(64)
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { prisma, scoped } = await import('../src/db.js')
const { answerTicket } = await import('../src/decide.js')
const { handleCredentialRequest } = await import('../src/credentials.js')
const { sealSecret } = await import('../src/vault.js')
const { ticketAsks } = await import('../../runner/src/harness/events.js')
const { localHub } = await import('../src/hub/memory-host.js')
const { noteEvents } = await import('../src/hub/thread-events.js')
type TicketAnswer = Parameters<typeof answerTicket>[2]

const database = await prisma.$queryRaw`SELECT 1`.then(
  () => true,
  () => false,
)

describe(
  'credentials given from an access ticket',
  { skip: !database && 'no database answers' },
  () => {
    const suffix = randomUUID().slice(0, 8)
    const ids = { org: '', ada: '', carol: '', computer: '', chief: '', pace: '', other: '' }
    let scope: { organizationId: string; workspaceId: string }
    let db: ReturnType<typeof scoped>

    before(async () => {
      const org = await prisma.organization.create({
        data: { id: `org-cred-${suffix}`, name: `Cred ${suffix}`, slug: `cred-${suffix}` },
      })
      const workspace = await prisma.workspace.create({
        data: { organizationId: org.id, name: 'Main' },
      })
      const user = (name: string) =>
        prisma.user.create({
          data: { id: `${name}-${suffix}`, name, email: `${name}-${suffix}@example.test` },
        })
      const [adaUser, carolUser] = await Promise.all([user('ada'), user('carol')])
      const [ada, carol] = await Promise.all([
        prisma.member.create({
          data: {
            id: `m-ada-${suffix}`,
            organizationId: org.id,
            userId: adaUser.id,
            role: 'owner',
          },
        }),
        prisma.member.create({
          data: {
            id: `m-carol-${suffix}`,
            organizationId: org.id,
            userId: carolUser.id,
            role: 'member',
          },
        }),
      ])
      scope = { organizationId: org.id, workspaceId: workspace.id }
      db = scoped(scope)
      const computer = await db.computer.create({
        data: { name: 'Cloud', kind: 'cloud', status: 'running' } as never,
      })
      const teammate = (name: string) => db.teammate.create({ data: { name } as never })
      const [chief, pace, other] = await Promise.all([
        teammate('Chief'),
        teammate('Pace'),
        teammate('Other'),
      ])
      await db.account.create({
        data: {
          memberId: ada.id,
          computerId: computer.id,
          provider: 'claude_code',
          label: 'Claude',
          status: 'ready',
          isDefault: true,
        } as never,
      })
      Object.assign(ids, {
        org: org.id,
        ada: ada.id,
        carol: carol.id,
        computer: computer.id,
        chief: chief.id,
        pace: pace.id,
        other: other.id,
      })
    })

    after(async () => {
      if (!ids.org) return
      await prisma.organization.delete({ where: { id: ids.org } }).catch(() => {})
      await prisma.user.deleteMany({ where: { id: { in: [`ada-${suffix}`, `carol-${suffix}`] } } })
    })

    /** A thread of Carol's with this teammate. */
    async function thread(teammateId: string, computerId = ids.computer) {
      const session = await db.session.create({
        data: {
          teammateId,
          computerId,
          startedByMemberId: ids.carol,
          title: 'Weekly forecast',
        } as never,
      })
      await db.threadTeammate.create({ data: { sessionId: session.id, teammateId } as never })
      return session.id
    }

    /** A credential in the vault, made by this member. */
    async function credential(name: string, createdByMemberId: string) {
      return db.credential.create({
        data: {
          kind: 'api_key',
          name,
          details: {},
          access: 'all',
          vaultSecretId: await sealSecret(db, scope, { apiKey: `${name}-key` }),
          createdByMemberId,
        } as never,
      })
    }

    /** Carol's laptop, with her Claude on it, its runner not connected. */
    async function laptop() {
      const computer = await db.computer.create({
        data: { name: 'Laptop', kind: 'member_machine', memberId: ids.carol, status: 'running' },
      } as never)
      await db.account.create({
        data: {
          memberId: ids.carol,
          computerId: computer.id,
          provider: 'claude_code',
          label: 'Claude',
          status: 'ready',
        } as never,
      })
      return computer.id
    }

    /** Chief's ticket asking for a credential for the teammates named, answered by `member`. */
    async function give(
      credentialId: string,
      teammates: string[],
      member: { id: string; role: 'owner' | 'member' },
      {
        lasting = true,
        claimedAt,
        offline = false,
        sent,
      }: {
        lasting?: boolean
        claimedAt?: Date
        offline?: boolean
        /**
         * What happens once the answer reached the runner, before the request closes the ticket:
         * the runner tells of it (ticket.answered); or of an older answer, a decline, that this
         * one took the ticket over from; or another answer took the ticket over from this one.
         */
        sent?: 'told' | 'told-older' | 'overtaken'
      } = {},
    ) {
      // Offline: on Carol's laptop, its runner not connected (a cloud one would keep the answer).
      const computerId = offline ? await laptop() : ids.computer
      const sessionId = await thread(ids.chief, computerId)
      const opened = ticketAsks({
        title: 'Service API key',
        asks: [
          {
            id: 'a1',
            type: 'access',
            kind: 'credential',
            what: 'Service',
            credential: {
              kind: 'api_key',
              name: 'Service',
              fields: [{ name: 'AUTH_VALUE', label: 'Authorization value' }],
              teammates,
            },
          },
        ],
      })!
      const ticket = await db.ticket.create({
        data: {
          sessionId,
          type: 'request',
          title: 'Service API key',
          payload: {
            source: 'harness',
            requestId: randomUUID(),
            teammateId: ids.chief,
            asks: opened.asks,
          },
          // Another answer under way (or one that stopped mid-way, when long ago).
          ...(claimedAt && { resolvedAt: claimedAt }),
        } as never,
      })
      const runner = await fakeRunner(scope, ids.computer)
      const hub = localHub(scope.workspaceId)
      const dispatch = hub.dispatch
      if (sent)
        hub.dispatch = async function (this: typeof hub, ...args: Parameters<typeof dispatch>) {
          const result = await dispatch.apply(this, args)
          const command = args[1] as { type: string; requestId: string; answer: TicketAnswer }
          if (command.type !== 'thread.ticket') return result
          if (sent === 'overtaken')
            await db.ticket.updateMany({
              where: { id: ticket.id, status: 'open' },
              data: { resolvedAt: new Date(Date.now() + 1_000) },
            })
          const session = await db.session.findFirstOrThrow({ where: { id: sessionId } })
          await noteEvents(session as never, [
            {
              sessionId,
              seq: 1,
              event: {
                type: 'ticket.answered',
                at: new Date().toISOString(),
                requestId: command.requestId,
                answer:
                  sent === 'told-older' ? { action: 'declined', note: 'Not now' } : command.answer,
                memberId: member.id,
              },
            },
          ])
          return result
        }
      try {
        await runner.run(() =>
          answerTicket(
            { ...scope, memberId: member.id, userId: `${member.id}-user`, role: member.role },
            ticket.id,
            {
              action: 'answered',
              replies: {
                a1: {
                  type: 'access',
                  granted: true,
                  credential: `@[Service](credential:${credentialId})`,
                  ...(lasting && { lasting: true }),
                } as never,
              },
            },
          ),
        )
      } finally {
        hub.dispatch = dispatch
        runner.close()
      }
      return ticket.id
    }

    /** A teammate asks for the credential in a thread of its own; what it was answered. */
    async function use(teammateId: string, credentialId: string) {
      const sessionId = await thread(teammateId)
      const out: { ok?: boolean }[] = []
      await handleCredentialRequest(
        { computerId: ids.computer, ...scope },
        {
          type: 'credential.request',
          callId: `call-${randomUUID()}`,
          sessionId,
          teammateId,
          action: 'release',
          credentialId,
          use: 'env',
        },
        (m) => void out.push(m as never),
      )
      const tickets = await db.ticket.findMany({ where: { sessionId, type: 'approval' } })
      return { released: out.some((m) => m.ok === true), tickets }
    }

    test('saved by the person from the ticket: the teammates it names use it anywhere, unasked', async () => {
      // Carol saved it from the ticket: hers to share.
      const saved = await credential('Service', ids.carol)
      await give(saved.id, [ids.pace], { id: ids.carol, role: 'member' })
      const grants = await db.credentialGrant.findMany({ where: { credentialId: saved.id } })
      assert.deepEqual(
        grants.map((g) => [g.teammateId, g.withoutAsking]).sort(),
        [
          [ids.chief, true],
          [ids.pace, true],
        ].sort(),
      )
      // In another thread, with nobody mentioning it there: no ticket, it goes.
      const pace = await use(ids.pace, saved.id)
      assert.equal(pace.released, true)
      assert.equal(pace.tickets.length, 0)
      // A teammate the ask did not name still asks, and the ask says no person gave it there.
      const other = await use(ids.other, saved.id)
      assert.equal(other.released, false)
      assert.equal(other.tickets.length, 1)
      assert.match(
        (other.tickets[0]!.payload as { reason: string }).reason,
        /No person has given it in this thread yet\./,
      )
    })

    test('one picked that the person may not share goes to this thread only, by its mention', async () => {
      // Ada's, picked by Carol: she may not decide who uses it.
      const adas = await credential('Ada service', ids.ada)
      await give(adas.id, [ids.pace], { id: ids.carol, role: 'member' })
      assert.equal(await db.credentialGrant.count({ where: { credentialId: adas.id } }), 0)
      assert.equal((await use(ids.pace, adas.id)).released, false)
      // Given by Ada, an owner: shared as asked.
      await give(adas.id, [ids.pace], { id: ids.ada, role: 'owner' })
      assert.equal(
        await db.credentialGrant.count({ where: { credentialId: adas.id, withoutAsking: true } }),
        2,
      )
    })

    test('given for this thread only (no lasting reply, as from an older page): no grant', async () => {
      const saved = await credential('Service once', ids.carol)
      await give(saved.id, [ids.pace], { id: ids.carol, role: 'member' }, { lasting: false })
      assert.equal(await db.credentialGrant.count({ where: { credentialId: saved.id } }), 0)
      assert.equal((await use(ids.pace, saved.id)).released, false)
    })

    test('a ticket another answer is taking is refused; one left mid-way long ago is not', async () => {
      const saved = await credential('Service twice', ids.carol)
      const carol = { id: ids.carol, role: 'member' as const }
      await assert.rejects(
        give(saved.id, [ids.pace], carol, { claimedAt: new Date() }),
        (error: { status?: number }) => error.status === 409,
      )
      assert.equal(await db.credentialGrant.count({ where: { credentialId: saved.id } }), 0)
      const id = await give(saved.id, [ids.pace], carol, {
        claimedAt: new Date(Date.now() - 10 * 60_000),
      })
      assert.equal(await db.credentialGrant.count({ where: { credentialId: saved.id } }), 2)
      assert.equal((await db.ticket.findUniqueOrThrow({ where: { id } })).status, 'resolved')
    })

    test('an answer its computer never got gives no lasting use', async () => {
      const saved = await credential('Service offline', ids.carol)
      await assert.rejects(
        give(saved.id, [ids.pace], { id: ids.carol, role: 'member' }, { offline: true }),
        (error: { status?: number; message?: string }) =>
          error.status === 409 && /offline/.test(error.message ?? ''),
      )
      assert.equal(await db.credentialGrant.count({ where: { credentialId: saved.id } }), 0)
    })

    test('a runner that closes the ticket first, telling of this answer, still gets its grants', async () => {
      const saved = await credential('Service echoed', ids.carol)
      await give(saved.id, [ids.pace], { id: ids.carol, role: 'member' }, { sent: 'told' })
      assert.equal(
        await db.credentialGrant.count({ where: { credentialId: saved.id, withoutAsking: true } }),
        2,
      )
    })

    test('an older answer the runner tells of late does not close the ticket over this one', async () => {
      const saved = await credential('Service late', ids.carol)
      const id = await give(
        saved.id,
        [ids.pace],
        { id: ids.carol, role: 'member' },
        {
          sent: 'told-older',
        },
      )
      assert.equal((await db.ticket.findUniqueOrThrow({ where: { id } })).status, 'resolved')
      assert.equal(
        await db.credentialGrant.count({ where: { credentialId: saved.id, withoutAsking: true } }),
        2,
      )
    })

    test('an answer another of the same person overtook gives nothing lasting', async () => {
      const saved = await credential('Service overtaken', ids.carol)
      await give(saved.id, [ids.pace], { id: ids.carol, role: 'member' }, { sent: 'overtaken' })
      assert.equal(await db.credentialGrant.count({ where: { credentialId: saved.id } }), 0)
    })
  },
)
