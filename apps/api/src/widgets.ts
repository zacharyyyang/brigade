// Widget pages (packages/contracts/src/widgets.ts, docs/widgets.md): a whole HTML file a
// teammate showed in a thread, kept as one of the thread's files with its screenshot (an
// Attachment of source `teammate`, never linked to a message: it goes with the thread). A member
// who may see the thread gets a short-lived signed address for each; the page is served from
// the sandbox origin (DESIGN_URL), as designs are, under rules that let it run its scripts but
// call no one.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { WIDGET_PAGE_CSP } from '@brigade/contracts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { attachmentKey } from './bucket.js'
import { env } from './config.js'
import { prisma, type Scope, type ScopedDb } from './db.js'
import { designHost, separateHost } from './designs.js'
import { serveObject } from './serve-object.js'

/** How long a widget's address works. The dashboard asks again for a widget seen later. */
const VIEW_SECONDS = 4 * 60 * 60

/** `a`: the file; `n`: a nonce, so no two addresses are the same. */
type WidgetClaim = { o: string; w: string; a: string; e: number; n: string }

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url')
// Its own key: a design's address cannot be turned into a widget's, nor the other way.
const sign = (payload: string) =>
  b64url(createHmac('sha256', `widget-view:${env.BETTER_AUTH_SECRET}`).update(payload).digest())

export function widgetToken(scope: Scope, attachmentId: string) {
  const claim: WidgetClaim = {
    o: scope.organizationId,
    w: scope.workspaceId,
    a: attachmentId,
    e: Math.floor(Date.now() / 1000) + VIEW_SECONDS,
    n: randomBytes(6).toString('base64url'),
  }
  const payload = b64url(JSON.stringify(claim))
  return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(claim.e * 1000) }
}

export function readWidgetToken(token: string): WidgetClaim | null {
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return null
  const expected = Buffer.from(sign(payload))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const claim = JSON.parse(Buffer.from(payload, 'base64url').toString()) as WidgetClaim
    return typeof claim.a === 'string' && claim.e * 1000 > Date.now() ? claim : null
  } catch {
    return null
  }
}

/** The types a widget's files have: its page and its screenshot. */
const WIDGET_TYPES = /^(text\/html|image\/(png|jpeg|webp))$/

/**
 * Addresses for a widget's files, for a member who may see its thread (a private one only
 * by whoever started it). Each file must be one a teammate sent from that very thread.
 */
export async function openWidget(
  db: ScopedDb,
  scope: Scope & { memberId: string },
  threadId: string,
  ids: string[],
) {
  const thread = await db.session.findFirst({
    where: { id: threadId, OR: [{ private: false }, { startedByMemberId: scope.memberId }] },
    select: { id: true },
  })
  if (!thread) throw new HTTPException(404, { message: 'Thread not found' })
  const rows = await db.attachment.findMany({
    where: { id: { in: ids }, sessionId: thread.id, source: 'teammate', status: 'ready' },
    select: { id: true, contentType: true },
  })
  const urls: Record<string, string> = {}
  let expiresAt: Date | undefined
  for (const row of rows) {
    if (!WIDGET_TYPES.test(row.contentType)) continue
    const view = widgetToken(scope, row.id)
    urls[row.id] = `${env.DESIGN_URL.replace(/\/+$/, '')}/w/${view.token}`
    expiresAt = view.expiresAt
  }
  if (!urls[ids[0]!]) throw new HTTPException(404, { message: 'Widget not found' })
  return { urls, expiresAt: expiresAt!.toISOString() }
}

/**
 * Who may frame a widget's page: the dashboard. Its scripts run in an opaque origin (no
 * cookies, no storage of the sandbox host); `allow-forms` lets a component's form handle its
 * submit event, while form-action stops any from leaving.
 */
const WIDGET_CSP = [
  'sandbox allow-scripts allow-forms',
  WIDGET_PAGE_CSP,
  `frame-ancestors ${[...env.WEB_URL, ...env.SANDBOX_FRAME_ANCESTORS].join(' ')}`,
].join('; ')

/** A widget's file, under `/w/<token>`, on the sandbox origin, for as long as its address works. */
export const widgetFiles = new Hono().get('/:token', async (c) => {
  if (separateHost && c.req.header('host') !== designHost) return c.text('Not found', 404)
  const claim = readWidgetToken(c.req.param('token'))
  if (!claim) return c.text('This link has expired. Open the thread again.', 410)
  const scope = { organizationId: claim.o, workspaceId: claim.w }
  const row = await prisma.attachment.findFirst({
    where: {
      id: claim.a,
      ...scope,
      source: 'teammate',
      status: 'ready',
      sessionId: { not: null },
    },
    select: { id: true, contentType: true },
  })
  if (!row || !WIDGET_TYPES.test(row.contentType)) return c.text('Not found', 404)
  const html = row.contentType === 'text/html'
  return serveObject(c, attachmentKey(scope, row.id), {
    'content-type': html ? 'text/html; charset=utf-8' : row.contentType,
    ...(html ? { 'content-security-policy': WIDGET_CSP } : {}),
    'x-content-type-options': 'nosniff',
    // The address carries the token: never sent on to the CDNs a page loads from.
    'referrer-policy': 'no-referrer',
    // The file never changes; its address lasts a few hours.
    'cache-control': 'private, max-age=3600, immutable',
  })
})
