// Shared browser profiles on a workspace's cloud computer: one Chrome per profile, under its own
// Linux user, so several teammates can share authenticated sessions (e.g. Reddit, X, backoffice)
// without sharing their private profiles or duplicating cookies.
import { z } from 'zod'

/**
 * Sentinel value on StartThread / UpdateThread (`browserProfileId: 'private'`) to explicitly force
 * the teammate's private browser even when the teammate has a default shared browser profile.
 */
export const PRIVATE_BROWSER_PROFILE = 'private' as const

export const BrowserProfileAccess = z.enum(['all', 'selected'])
export type BrowserProfileAccess = z.infer<typeof BrowserProfileAccess>

export const CreateBrowserProfile = z.object({
  name: z.string().trim().min(1).max(80),
  notes: z.string().trim().max(2000).optional(),
  access: BrowserProfileAccess.default('selected'),
  teammateIds: z.array(z.string().min(1).max(64)).max(200).default([]),
  /** Only one thread may drive this browser profile at a time (e.g. anti-bot sensitive accounts). */
  oneThreadAtATime: z.boolean().default(false),
})
export type CreateBrowserProfile = z.infer<typeof CreateBrowserProfile>

export const UpdateBrowserProfile = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  access: BrowserProfileAccess.optional(),
  teammateIds: z.array(z.string().min(1).max(64)).max(200).optional(),
  oneThreadAtATime: z.boolean().optional(),
})
export type UpdateBrowserProfile = z.infer<typeof UpdateBrowserProfile>

export const SetBrowserProfileAccess = z.object({
  access: BrowserProfileAccess,
  teammateIds: z.array(z.string().min(1).max(64)).max(200).default([]),
})
export type SetBrowserProfileAccess = z.infer<typeof SetBrowserProfileAccess>

/** The shared browser profile a thread uses (ThreadSpec.browserProfile). */
export const ThreadBrowserProfile = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  notes: z.string().max(2000).nullish(),
  oneThreadAtATime: z.boolean().default(false),
})
export type ThreadBrowserProfile = z.infer<typeof ThreadBrowserProfile>

/** One shared browser profile as returned by GET /api/browser-profiles. */
export type BrowserProfileSummary = {
  id: string
  name: string
  notes: string | null
  access: BrowserProfileAccess
  oneThreadAtATime: boolean
  teammateIds: string[]
  defaultForTeammateIds: string[]
  createdAt: string
  updatedAt: string
}
