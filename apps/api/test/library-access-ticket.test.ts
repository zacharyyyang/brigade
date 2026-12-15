import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { folderAccessFor, type ThreadSpec } from '@brigade/contracts'
import { fakeRunner } from './in-hub.js'

process.env.DATABASE_URL ??= 'postgresql://brigade:brigade@localhost:5433/brigade'
process.env.ENCRYPTION_KEY ??= '0'.repeat(64)
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'

const { prisma, scoped } = await import('../src/db.js')
const { answerTicket } = await import('../src/decide.js')
const { folderRules } = await import('../src/library-folders.js')
const { ticketAsks } = await import('../../runner/src/harness/events.js')

const database = await prisma.$queryRaw`SELECT 1`.then(
  () => true,
  () => false,
)

describe(
  'library access defaults and tickets',
  { skip: !database && 'no database answers' },
  () => {
    const suffix = randomUUID().slice(0, 8)
    const ids = {
      org: '',
      workspace: '',
      ada: '',
      carol: '',
      computer: '',
      neon: '',
      other: '',
      session: '',
    }
    let scope: { organizationId: string; workspaceId: string }
    let db: ReturnType<typeof scoped>

    before(async () => {
      const org = await prisma.organization.create({
        data: {
          id: `org-lib-${suffix}`,
          name: `LibTicket ${suffix}`,
          slug: `lib-ticket-${suffix}`,
        },
      })
      const workspace = await prisma.workspace.create({
        data: { organizationId: org.id, name: 'Main' },
      })
      const user = (name: string) =>
        prisma.user.create({
          data: { id: `${name}-${suffix}`, name, email: `${name}-${suffix}@example.test` },
        })
      const [adaUser, carolUser] = await Promise.all([user('ada'), user('carol')])
      const member = (name: string, userId: string, role: 'owner' | 'member') =>
        prisma.member.create({
          data: { id: `m-${name}-${suffix}`, organizationId: org.id, userId, role },
        })
      const [ada, carol] = await Promise.all([
        member('ada', adaUser.id, 'owner'),
        member('carol', carolUser.id, 'member'),
      ])
      scope = { organizationId: org.id, workspaceId: workspace.id }
      db = scoped(scope)
      const computer = await db.computer.create({
        data: {
          name: 'Cloud',
          kind: 'cloud',
          status: 'running',
        } as never,
      })
      const neon = await db.teammate.create({
        data: { name: 'Neon', libraryAccess: 'read' } as never,
      })
      const other = await db.teammate.create({
        data: { name: 'Other' } as never,
      })
      const session = await db.session.create({
        data: {
          teammateId: neon.id,
          computerId: computer.id,
          startedByMemberId: carol.id,
          title: 'Save article',
        } as never,
      })
      await db.threadTeammate.create({
        data: { sessionId: session.id, teammateId: neon.id } as never,
      })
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
        workspace: workspace.id,
        ada: ada.id,
        carol: carol.id,
        computer: computer.id,
        neon: neon.id,
        other: other.id,
        session: session.id,
      })
    })

    after(async () => {
      if (!ids.org) return
      await prisma.organization.delete({ where: { id: ids.org } }).catch(() => {})
    })

    async function openAndAnswer(
      asks: unknown[],
      reply: Record<string, unknown>,
      member: { id: string; role: 'owner' | 'member' } = { id: ids.ada, role: 'owner' },
    ) {
      const ticket = await db.ticket.create({
        data: {
          sessionId: ids.session,
          type: 'request',
          title: 'Library access',
          payload: { source: 'harness', requestId: randomUUID(), teammateId: ids.neon, asks },
        } as never,
      })
      const runner = await fakeRunner(scope, ids.computer)
      try {
        await runner.run(() =>
          answerTicket(
            {
              ...scope,
              memberId: member.id,
              userId: `${member.role}-${suffix}`,
              role: member.role,
            },
            ticket.id,
            { action: 'answered', replies: { a1: reply as never } },
          ),
        )
        return runner.sent.find((m) => m.type === 'thread.ticket') as
          { type: string; thread: ThreadSpec } | undefined
      } finally {
        runner.close()
      }
    }

    test('a newly created teammate defaults to read_write on the library', async () => {
      const created = await db.teammate.findFirstOrThrow({ where: { id: ids.other } })
      assert.equal(created.libraryAccess, 'read_write')
    })

    test('non-admin cannot grant library access from a ticket', async () => {
      const opened = ticketAsks({
        title: 'Library access',
        asks: [{ id: 'a1', type: 'access', kind: 'library', library: { scope: 'read_write' } }],
      })!
      await assert.rejects(
        openAndAnswer(
          opened.asks,
          { type: 'access', granted: true, libraryScope: 'library' },
          { id: ids.carol, role: 'member' },
        ),
        { status: 403 },
      )
      const neon = await db.teammate.findFirstOrThrow({ where: { id: ids.neon } })
      assert.equal(neon.libraryAccess, 'read')
    })

    test('granting folder access creates a folder grant, preserves other grants, and updates the dispatched spec', async () => {
      const existingFolder = await db.libraryFolder.create({
        data: { path: 'Projects/Brigade', restricted: false } as never,
      })
      await db.libraryFolderGrant.create({
        data: { folderId: existingFolder.id, teammateId: ids.other, access: 'read' } as never,
      })

      const opened = ticketAsks({
        title: 'Save launch draft',
        asks: [
          {
            id: 'a1',
            type: 'access',
            kind: 'library',
            library: { path: 'Projects/Brigade/', scope: 'read_write' },
          },
        ],
      })!
      const dispatched = await openAndAnswer(opened.asks, {
        type: 'access',
        granted: true,
        libraryScope: 'folder',
      })

      const neon = await db.teammate.findFirstOrThrow({ where: { id: ids.neon } })
      assert.equal(neon.libraryAccess, 'read')
      const rules = await folderRules(db)
      assert.equal(
        folderAccessFor('Projects/Brigade', { id: ids.neon, library: neon.libraryAccess }, rules),
        'read_write',
      )
      // Other teammates' folder grants are kept intact.
      assert.equal(
        folderAccessFor('Projects/Brigade', { id: ids.other, library: 'read_write' }, rules),
        'read',
      )
      assert.equal(dispatched?.thread.library, 'read')
      assert.deepEqual(dispatched?.thread.libraryFolders, [
        { path: 'Projects/Brigade', access: 'read_write' },
      ])
    })

    test('granting whole-library access updates libraryAccess, unlocks a restricted folder ask, and sends the updated spec', async () => {
      await db.libraryFolder.create({
        data: { path: 'Secret', restricted: true } as never,
      })
      const opened = ticketAsks({
        title: 'Save secret note',
        asks: [
          {
            id: 'a1',
            type: 'access',
            kind: 'library',
            library: { path: 'Secret', scope: 'read_write' },
          },
        ],
      })!
      const dispatched = await openAndAnswer(opened.asks, {
        type: 'access',
        granted: true,
        libraryScope: 'library',
      })

      const neon = await db.teammate.findFirstOrThrow({ where: { id: ids.neon } })
      assert.equal(neon.libraryAccess, 'read_write')
      const rules = await folderRules(db)
      assert.equal(
        folderAccessFor('Secret', { id: ids.neon, library: neon.libraryAccess }, rules),
        'read_write',
      )
      assert.equal(dispatched?.thread.library, 'read_write')
    })

    test('granting read on an unrestricted folder does not downgrade existing read_write access', async () => {
      const opened = ticketAsks({
        title: 'Read docs',
        asks: [
          {
            id: 'a1',
            type: 'access',
            kind: 'library',
            library: { path: 'Projects/Open', scope: 'read' },
          },
        ],
      })!
      await openAndAnswer(opened.asks, {
        type: 'access',
        granted: true,
        libraryScope: 'folder',
      })
      const rules = await folderRules(db)
      assert.equal(
        folderAccessFor('Projects/Open', { id: ids.neon, library: 'read_write' }, rules),
        'read_write',
      )
    })

    test('refuses a library folder ask whose path is an existing file', async () => {
      await db.document.create({
        data: {
          kind: 'library',
          path: 'Notes/readme.md',
          contentType: 'text/markdown',
          size: 2,
          text: 'hi',
        } as never,
      })
      const opened = ticketAsks({
        title: 'Bad folder',
        asks: [
          {
            id: 'a1',
            type: 'access',
            kind: 'library',
            library: { path: 'Notes/readme.md', scope: 'read_write' },
          },
        ],
      })!
      await assert.rejects(
        openAndAnswer(opened.asks, { type: 'access', granted: true, libraryScope: 'folder' }),
        { status: 409 },
      )
    })
  },
)
