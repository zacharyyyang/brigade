import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScopedDb } from '../src/db.js'

process.env.DATABASE_URL ??= 'postgresql://localhost:5432/brigade'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-that-is-at-least-thirty-two-chars-long'
process.env.VAULT_KEY ??= Buffer.alloc(32, 1).toString('base64')

const { resolveThreadBrowserProfile, summarizeBrowserProfile, teammateMayUseProfile } =
  await import('../src/browser-profiles.js')
const { browserProfileBackupKey } = await import('../src/bucket.js')

const fakeDb = (
  profiles: Array<{
    id: string
    name: string
    notes: string | null
    access: string
    oneThreadAtATime: boolean
    grants: { teammateId: string }[]
  }>,
) =>
  ({
    browserProfile: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        profiles.find((p) => p.id === where.id) ?? null,
    },
  }) as unknown as ScopedDb

test('teammateMayUseProfile checks all vs selected grants', () => {
  assert.equal(teammateMayUseProfile({ access: 'all', grants: [] }, 'tm1'), true)
  assert.equal(teammateMayUseProfile({ access: 'selected', grants: [] }, 'tm1'), false)
  assert.equal(
    teammateMayUseProfile({ access: 'selected', grants: [{ teammateId: 'tm1' }] }, 'tm1'),
    true,
  )
  assert.equal(
    teammateMayUseProfile({ access: 'selected', grants: [{ teammateId: 'tm2' }] }, 'tm1'),
    false,
  )
})

test('resolveThreadBrowserProfile prefers thread override, falls back to default, and never widens access', async () => {
  const db = fakeDb([
    {
      id: 'bp1',
      name: 'Social',
      notes: 'Reddit @founder',
      access: 'selected',
      oneThreadAtATime: true,
      grants: [{ teammateId: 'tm1' }],
    },
    {
      id: 'bp2',
      name: 'Everyone',
      notes: null,
      access: 'all',
      oneThreadAtATime: false,
      grants: [],
    },
  ])

  // Granted teammate gets thread's explicit shared profile.
  const granted = await resolveThreadBrowserProfile(db, {
    threadBrowserProfileId: 'bp1',
    teammateId: 'tm1',
    teammateDefaultBrowserProfileId: 'bp2',
  })
  assert.deepEqual(granted, {
    id: 'bp1',
    name: 'Social',
    notes: 'Reddit @founder',
    oneThreadAtATime: true,
  })

  // Ungranted teammate joining the same thread stays on its private browser (null).
  const ungranted = await resolveThreadBrowserProfile(db, {
    threadBrowserProfileId: 'bp1',
    teammateId: 'tm2',
    teammateDefaultBrowserProfileId: null,
  })
  assert.equal(ungranted, null)

  // No thread override falls back to teammate default.
  const fallback = await resolveThreadBrowserProfile(db, {
    threadBrowserProfileId: null,
    teammateId: 'tm2',
    teammateDefaultBrowserProfileId: 'bp2',
  })
  assert.equal(fallback?.id, 'bp2')

  // Explicit private override wins over the teammate's default shared profile.
  const forcedPrivate = await resolveThreadBrowserProfile(db, {
    threadBrowserProfileId: null,
    threadBrowserPrivate: true,
    teammateId: 'tm2',
    teammateDefaultBrowserProfileId: 'bp2',
  })
  assert.equal(forcedPrivate, null)
})

test('summarizeBrowserProfile formats profile summary cleanly', () => {
  const now = new Date('2026-12-03T12:00:00.000Z')
  const summary = summarizeBrowserProfile({
    id: 'bp1',
    name: 'Social',
    notes: 'Reddit',
    access: 'selected',
    oneThreadAtATime: true,
    createdAt: now,
    updatedAt: now,
    grants: [{ teammateId: 'tm1' }],
    defaultFor: [{ id: 'tm1' }],
  })
  assert.deepEqual(summary, {
    id: 'bp1',
    name: 'Social',
    notes: 'Reddit',
    access: 'selected',
    oneThreadAtATime: true,
    teammateIds: ['tm1'],
    defaultForTeammateIds: ['tm1'],
    createdAt: '2026-12-03T12:00:00.000Z',
    updatedAt: '2026-12-03T12:00:00.000Z',
  })
})

test('browserProfileBackupKey builds workspace-scoped key and rejects bad ids', () => {
  const scope = { organizationId: 'org1', workspaceId: 'ws1' }
  assert.equal(
    browserProfileBackupKey(scope, 'bp123'),
    'org1/ws1/profile-backups/bp123/browser.bin',
  )
  assert.throws(() => browserProfileBackupKey(scope, '../escape'), /Invalid bucket key part/)
})
