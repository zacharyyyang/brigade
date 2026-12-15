// Shared browser profiles on a workspace cloud computer: access checks, thread resolution, and
// summaries. Never widens a teammate's access: a thread's browserProfileId applies only to
// teammates granted that profile.
import {
  BROWSER_PROFILE_PROTOCOL,
  type BrowserProfileAccess,
  type BrowserProfileSummary,
  type ThreadBrowserProfile,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import type { ScopedDb } from './db.js'
import { hubs } from './hub.js'

type ProfileRow = {
  id: string
  name: string
  notes: string | null
  access: string
  oneThreadAtATime: boolean
  createdAt: Date
  updatedAt: Date
  grants: { teammateId: string }[]
  defaultFor?: { id: string }[]
}

export function summarizeBrowserProfile(row: ProfileRow): BrowserProfileSummary {
  return {
    id: row.id,
    name: row.name,
    notes: row.notes,
    access: (row.access === 'all' ? 'all' : 'selected') as BrowserProfileAccess,
    oneThreadAtATime: row.oneThreadAtATime,
    teammateIds: row.grants.map((g) => g.teammateId),
    defaultForTeammateIds: row.defaultFor?.map((t) => t.id) ?? [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** Whether `teammateId` is allowed to use `profile`. */
export function teammateMayUseProfile(
  profile: { access: string; grants: { teammateId: string }[] },
  teammateId: string,
) {
  return profile.access === 'all' || profile.grants.some((g) => g.teammateId === teammateId)
}

/**
 * Look up a shared browser profile and check that `teammateId` is granted it.
 * Throws 404 when unknown, 403 when the teammate is not granted it.
 */
export async function requireProfileForTeammate(
  db: ScopedDb,
  profileId: string,
  teammateId: string,
) {
  const row = await db.browserProfile.findFirst({
    where: { id: profileId },
    include: { grants: { select: { teammateId: true } } },
  })
  if (!row) throw new HTTPException(404, { message: 'Browser profile not found' })
  if (!teammateMayUseProfile(row, teammateId))
    throw new HTTPException(403, {
      message: 'This teammate does not have access to that browser profile',
    })
  return row
}

/**
 * The shared browser profile a teammate uses in a thread, or null for its private browser.
 * Checks grant per `(teammateId, profileId)` so an ungranted teammate joining a thread never
 * inherits a shared profile it was not granted.
 */
export async function resolveThreadBrowserProfile(
  db: ScopedDb,
  input: {
    threadBrowserProfileId: string | null | undefined
    threadBrowserPrivate?: boolean | null | undefined
    teammateId: string
    teammateDefaultBrowserProfileId: string | null | undefined
  },
): Promise<ThreadBrowserProfile | null> {
  if (input.threadBrowserPrivate) return null
  const profileId = input.threadBrowserProfileId ?? input.teammateDefaultBrowserProfileId
  if (!profileId) return null
  const row = await db.browserProfile.findFirst({
    where: { id: profileId },
    include: { grants: { select: { teammateId: true } } },
  })
  if (!row || !teammateMayUseProfile(row, input.teammateId)) return null
  return {
    id: row.id,
    name: row.name,
    notes: row.notes,
    oneThreadAtATime: row.oneThreadAtATime,
  }
}

/** Whether the workspace's cloud computer runner supports shared browser profiles. */
export async function takesBrowserProfiles(workspaceId: string, computerId: string) {
  const protocol = await hubs.get(workspaceId).runnerProtocol(computerId)
  return protocol === undefined || protocol >= BROWSER_PROFILE_PROTOCOL
}

export const tooOldForBrowserProfiles = () =>
  new HTTPException(409, {
    message:
      'This cloud computer’s Brigade needs to update before it can use shared browser profiles. Try again in a moment.',
  })
