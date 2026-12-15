// Shared browser profiles on the workspace's cloud computer, behind the `shared_browsers` feature:
//   GET    /api/browser-profiles                list workspace profiles (any member, for thread picker)
//   POST   /api/browser-profiles                create profile (owner/admin)
//   PATCH  /api/browser-profiles/:id            update name, notes, access, grants, exclusive (owner/admin)
//   PUT    /api/browser-profiles/:id/access     update access and teammate grants (owner/admin)
//   DELETE /api/browser-profiles/:id            delete profile, its backup and Chrome data (owner/admin)
//   POST   /api/browser-profiles/:id/open       open this profile's Chrome on the cloud desktop (owner/admin)
//   POST   /api/browser-profiles/:id/desktop    watch/wake the cloud desktop for sign-in (owner/admin)
//   POST   /api/browser-profiles/:id/desktop/clipboard  clipboard while signing in (owner/admin)
import { randomUUID } from 'node:crypto'
import {
  BROWSER_PROFILE_PROTOCOL,
  CreateBrowserProfile,
  DesktopClipboard,
  OpenBrowser,
  SetBrowserProfileAccess,
  UpdateBrowserProfile,
} from '@brigade/contracts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { audit } from '../audit.js'
import { planEntitled } from '../billing.js'
import {
  summarizeBrowserProfile,
  takesBrowserProfiles,
  tooOldForBrowserProfiles,
} from '../browser-profiles.js'
import { browserProfileBackupKey, deleteObject } from '../bucket.js'
import { computerStarting, desktopClipboard } from '../cloud.js'
import type { ScopedDb } from '../db.js'
import { COMPUTER_ASLEEP, watchDesktop } from '../desktop-proxy.js'
import { featuresOfUser, requireFeature } from '../features.js'
import { hubs } from '../hub.js'
import { parseBody, requireRole, requireUser, requireWorkspace, type AppEnv } from '../scope.js'

const NO_CLOUD_COMPUTER =
  'Shared browser profiles live on the cloud computer, and this workspace has none'

const include = {
  grants: { select: { teammateId: true } },
  defaultFor: { where: { archivedAt: null }, select: { id: true } },
} as const

export const browserProfiles = new Hono<AppEnv>()
  .use(requireUser, requireWorkspace)
  .use(async (c, next) => {
    requireFeature(
      await featuresOfUser(c.var.scope.userId, c.var.scope.workspaceId),
      'shared_browsers',
    )
    await next()
  })

  .get('/', async (c) => {
    const rows = await c.var.db.browserProfile.findMany({
      orderBy: { name: 'asc' },
      include,
    })
    return c.json(rows.map(summarizeBrowserProfile))
  })

  .post('/', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const input = await parseBody(c.req.raw, CreateBrowserProfile)
    const teammateIds = await checkTeammates(db, input.teammateIds)
    const row = await db.browserProfile.create({
      data: {
        name: input.name,
        notes: input.notes || null,
        access: input.access,
        oneThreadAtATime: input.oneThreadAtATime,
        createdByMemberId: scope.memberId,
      } as never,
    })
    if (teammateIds.length)
      await db.browserProfileGrant.createMany({
        data: teammateIds.map((teammateId) => ({ profileId: row.id, teammateId })) as never,
      })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'browser_profile.created',
      target: { type: 'browser_profile', id: row.id },
      data: {
        name: row.name,
        access: row.access,
        oneThreadAtATime: row.oneThreadAtATime,
        teammateIds,
      },
    })
    const created = await db.browserProfile.findFirstOrThrow({ where: { id: row.id }, include })
    return c.json(summarizeBrowserProfile(created), 201)
  })

  .patch('/:id', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const existing = await db.browserProfile.findFirst({ where: { id: c.req.param('id') } })
    if (!existing) throw new HTTPException(404, { message: 'Browser profile not found' })
    const input = await parseBody(c.req.raw, UpdateBrowserProfile)
    const teammateIds =
      input.teammateIds !== undefined ? await checkTeammates(db, input.teammateIds) : undefined
    const nextAccess = input.access ?? existing.access
    await db.browserProfile.updateMany({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
        ...(input.access !== undefined ? { access: input.access } : {}),
        ...(input.oneThreadAtATime !== undefined
          ? { oneThreadAtATime: input.oneThreadAtATime }
          : {}),
      },
    })
    if (teammateIds !== undefined) {
      await db.browserProfileGrant.deleteMany({ where: { profileId: existing.id } })
      if (teammateIds.length)
        await db.browserProfileGrant.createMany({
          data: teammateIds.map((teammateId) => ({ profileId: existing.id, teammateId })) as never,
        })
    }
    if (nextAccess === 'selected' && (input.access !== undefined || teammateIds !== undefined)) {
      const allowed =
        teammateIds ??
        (
          await db.browserProfileGrant.findMany({
            where: { profileId: existing.id },
            select: { teammateId: true },
          })
        ).map((g) => g.teammateId)
      await db.teammate.updateMany({
        where: {
          defaultBrowserProfileId: existing.id,
          ...(allowed.length ? { id: { notIn: allowed } } : {}),
        },
        data: { defaultBrowserProfileId: null },
      })
    }
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'browser_profile.updated',
      target: { type: 'browser_profile', id: existing.id },
      data: { fields: Object.keys(input) },
    })
    const updated = await db.browserProfile.findFirstOrThrow({
      where: { id: existing.id },
      include,
    })
    return c.json(summarizeBrowserProfile(updated))
  })

  .put('/:id/access', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const existing = await db.browserProfile.findFirst({ where: { id: c.req.param('id') } })
    if (!existing) throw new HTTPException(404, { message: 'Browser profile not found' })
    const input = await parseBody(c.req.raw, SetBrowserProfileAccess)
    const teammateIds = await checkTeammates(db, input.teammateIds)
    await db.browserProfile.updateMany({
      where: { id: existing.id },
      data: { access: input.access },
    })
    await db.browserProfileGrant.deleteMany({ where: { profileId: existing.id } })
    if (teammateIds.length)
      await db.browserProfileGrant.createMany({
        data: teammateIds.map((teammateId) => ({ profileId: existing.id, teammateId })) as never,
      })
    if (input.access === 'selected') {
      await db.teammate.updateMany({
        where: {
          defaultBrowserProfileId: existing.id,
          ...(teammateIds.length ? { id: { notIn: teammateIds } } : {}),
        },
        data: { defaultBrowserProfileId: null },
      })
    }
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'browser_profile.access_set',
      target: { type: 'browser_profile', id: existing.id },
      data: { access: input.access, teammateIds },
    })
    const updated = await db.browserProfile.findFirstOrThrow({
      where: { id: existing.id },
      include,
    })
    return c.json(summarizeBrowserProfile(updated))
  })

  .delete('/:id', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const existing = await db.browserProfile.findFirst({ where: { id: c.req.param('id') } })
    if (!existing) throw new HTTPException(404, { message: 'Browser profile not found' })
    await db.browserProfile.deleteMany({ where: { id: existing.id } })
    await deleteObject(browserProfileBackupKey(scope, existing.id)).catch(() => undefined)
    const computer = await cloudComputer(db)
    if (computer) {
      const hub = hubs.get(computer.workspaceId)
      const protocol = await hub.runnerProtocol(computer.id)
      if (protocol !== undefined && protocol >= BROWSER_PROFILE_PROTOCOL)
        await hub
          .dispatch(computer, {
            type: 'browser.profile.delete',
            commandId: randomUUID(),
            profileId: existing.id,
          })
          .catch(() => undefined)
    }
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'browser_profile.deleted',
      target: { type: 'browser_profile', id: existing.id },
      data: { name: existing.name },
    })
    return c.body(null, 204)
  })

  /** Open this shared profile's Chrome window on the workspace cloud computer for sign-in. */
  .post('/:id/open', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const profile = await db.browserProfile.findFirst({ where: { id: c.req.param('id') } })
    if (!profile) throw new HTTPException(404, { message: 'Browser profile not found' })
    const { url } = await parseBody(c.req.raw, OpenBrowser)
    const computer = await cloudComputer(db)
    if (!computer) throw new HTTPException(409, { message: NO_CLOUD_COMPUTER })
    if (!(await takesBrowserProfiles(scope.workspaceId, computer.id)))
      throw tooOldForBrowserProfiles()
    await hubs.get(computer.workspaceId).dispatch(computer, {
      type: 'browser.open',
      commandId: randomUUID(),
      profileId: profile.id,
      profileName: profile.name,
      ...(url ? { url } : {}),
    })
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'browser_profile.opened',
      target: { type: 'browser_profile', id: profile.id },
      data: { computerId: computer.id, ...(url ? { url } : {}) },
    })
    return c.json({ computerId: computer.id })
  })

  /** Connect to the cloud desktop to sign in to a shared browser profile. */
  .post('/:id/desktop', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const profile = await db.browserProfile.findFirst({ where: { id: c.req.param('id') } })
    if (!profile) throw new HTTPException(404, { message: 'Browser profile not found' })
    const computer = await cloudComputer(db)
    if (!computer && !(await planEntitled(scope.workspaceId)))
      return c.json({ error: NO_CLOUD_COMPUTER, noCloud: true }, 409)
    if (!computer) throw new HTTPException(409, { message: NO_CLOUD_COMPUTER })
    if (computer.status !== 'running' && c.req.query('wake') === '1') {
      await hubs.get(computer.workspaceId).ensureRunning(computer.id)
      throw computerStarting()
    }
    if (computer.status !== 'running') return c.json({ error: COMPUTER_ASLEEP, asleep: true }, 409)
    const view = await watchDesktop(computer)
    await audit({
      ...scope,
      actor: { type: 'member', id: scope.memberId },
      action: 'desktop.watched',
      target: { type: 'browser_profile', id: profile.id },
    })
    return c.json(view)
  })

  .post('/:id/desktop/clipboard', async (c) => {
    const { scope, db } = c.var
    requireRole(scope, 'owner', 'admin')
    const profile = await db.browserProfile.findFirst({ where: { id: c.req.param('id') } })
    if (!profile) throw new HTTPException(404, { message: 'Browser profile not found' })
    const computer = await cloudComputer(db)
    if (!computer) throw new HTTPException(409, { message: NO_CLOUD_COMPUTER })
    const { text } = await parseBody(c.req.raw, DesktopClipboard)
    try {
      return c.json({ text: await desktopClipboard(computer, text) })
    } catch (error) {
      throw new HTTPException(503, { message: (error as Error).message })
    }
  })

const cloudComputer = (db: ScopedDb) =>
  db.computer.findFirst({ where: { kind: 'cloud', status: { notIn: ['destroyed', 'error'] } } })

async function checkTeammates(db: ScopedDb, ids: string[]) {
  const unique = [...new Set(ids)]
  if (!unique.length) return []
  const found = await db.teammate.count({ where: { id: { in: unique }, archivedAt: null } })
  if (found !== unique.length) throw new HTTPException(400, { message: 'Unknown teammate' })
  return unique
}
