// Where vendors deliver events. Each request is verified (Stripe's signature
// with the endpoint's secret, or the event read again from Stripe, Pub/Sub's
// Google-signed token, a Calendar channel's token, a custom app's URL and
// signature) before anything is read.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { Prisma, prisma, scoped, type Scope, type ScopedDb } from '../db.js'
import { fromPubSub, inboxChanged } from '../subscriptions/gmail.js'
import { calendarChanged } from '../subscriptions/google-calendar.js'
import { stripeAccountOf } from '../connectors/stripe.js'
import { accountKey, readStripeEvent, verifyStripe } from '../subscriptions/stripe.js'
import { dispatch, findTrigger } from '../triggers.js'
import { keepInbound, onInbound } from '../inbound.js'
import { noteInThread } from '../thread-notes.js'
import { loadThread } from '../thread-spec.js'
import { promptThread } from '../work.js'
import { openSecret } from '../vault.js'
import { received as mailReceived } from '../mail/inbound.js'
import { statusChanged as mailStatus } from '../mail/outbound.js'
import { verifyWebhook } from '../mail/resend.js'
import { noteFailure } from '../ops/failures.js'

const MAX_BODY = 1024 * 1024
type SigningSecret = { secret: string }

/**
 * At most `limit` takes per key in any `windowMs`, in this process: how many events an
 * endpoint may have read again from Stripe, so posting made-up ones cannot flood it.
 */
export function rateLimit(limit: number, windowMs: number, now = () => Date.now()) {
  const used = new Map<string, number[]>()
  return {
    take(key: string) {
      const since = now() - windowMs
      const recent = (used.get(key) ?? []).filter((t) => t > since)
      if (recent.length >= limit) {
        used.set(key, recent)
        return false
      }
      recent.push(now())
      used.set(key, recent)
      // Keys that went quiet are forgotten as others come.
      if (used.size > 10_000)
        for (const [k, times] of used) if (!times.some((t) => t > since)) used.delete(k)
      return true
    },
  }
}
const stripeReads = rateLimit(120, 60_000)

export const events = new Hono()
  /** Stripe, to the endpoint Brigade registered for one Stripe account of the connection. */
  .post('/stripe/:id', async (c) => {
    const sub = await prisma.subscription.findUnique({
      where: { id: c.req.param('id') },
      include: { connection: true },
    })
    if (!sub || sub.connection.kind !== 'stripe') return c.json({ error: 'Unknown endpoint' }, 404)
    const body = await c.req.text()
    if (body.length > MAX_BODY) return c.json({ error: 'Payload too large' }, 413)
    const scope: Scope = { organizationId: sub.organizationId, workspaceId: sub.workspaceId }
    // An endpoint on another account than the one the row is (left from a sign-in that stood for
    // several): its events start nothing, until the next sync turns it off. A row that names no
    // account yet (one of those sign-ins, until its owner signs in again) keeps its endpoints.
    const own = stripeAccountOf(sub.connection.externalAccount)
    if (own && sub.resource !== 'account' && accountKey(own) !== sub.resource)
      return c.json({ ok: true })
    let event: { id: string; type: string }
    if (sub.secretId) {
      const { secret } = await openSecret<SigningSecret>(scoped(scope), scope, sub.secretId)
      if (!verifyStripe(c.req.header('stripe-signature'), body, secret))
        return c.json({ error: 'Bad signature' }, 401)
      event = JSON.parse(body) as typeof event
    } else {
      // No signing secret (Stripe's MCP server did not show it): it counts only as Stripe has it.
      if (sub.connection.status === 'removed') return c.json({ ok: true })
      let posted: unknown
      try {
        posted = JSON.parse(body)
      } catch {
        return c.json({ error: 'Not a Stripe event' }, 400)
      }
      const id = (posted as { id?: unknown } | null)?.id
      if (typeof id !== 'string' || !/^evt_\w{1,255}$/.test(id))
        return c.json({ error: 'Not a Stripe event' }, 400)
      // Each event is a request to Stripe: past a few a second, Stripe sends them again later.
      if (!stripeReads.take(sub.id)) return c.json({ error: 'Too many events' }, 429)
      let read: Awaited<ReturnType<typeof readStripeEvent>>
      try {
        read = await readStripeEvent(scoped(scope), scope, sub.connection, sub.resource, id)
      } catch (error) {
        // Signed out or Stripe is down: Stripe retries for three days.
        console.error(`stripe event ${id}:`, error instanceof Error ? error.message : error)
        return c.json({ error: 'Could not read the event from Stripe yet' }, 503)
      }
      if (!read) return c.json({ error: 'Stripe has no such event' }, 401)
      event = read
    }
    // Kept, then processed from its row (src/inbound.ts), again until its threads started.
    await keepInbound({
      source: `stripe:${sub.id}`,
      externalId: event.id,
      type: event.type,
      payload: event,
    })
    return c.json({ ok: true })
  })

  /** Gmail, through the Pub/Sub push subscription: a mailbox changed. */
  .post('/gmail', async (c) => {
    if (!(await fromPubSub(c.req.header('authorization'))))
      return c.json({ error: 'Not from Pub/Sub' }, 401)
    // Acknowledge at once; the inbox's history says what is new, and its reader retries.
    await inboxChanged(await c.req.json().catch(() => ({})))
    return c.body(null, 204)
  })

  /**
   * Resend: Brigade's own addresses (the Email App). Mail is kept at once and delivered in the
   * background; mail to other products' domains on the shared account is left alone, unread.
   */
  .post('/resend', async (c) => {
    const body = await c.req.text()
    if (body.length > MAX_BODY) return c.json({ error: 'Payload too large' }, 413)
    const signed = verifyWebhook(body, {
      id: c.req.header('svix-id'),
      timestamp: c.req.header('svix-timestamp'),
      signature: c.req.header('svix-signature'),
    })
    if (!signed) {
      noteFailure('resend-webhook', 'bad signature: is RESEND_WEBHOOK_SECRET the webhook’s?')
      return c.json({ error: 'Bad signature' }, 401)
    }
    let event: { type?: string; data?: Record<string, unknown> }
    try {
      event = JSON.parse(body)
    } catch {
      return c.json({ error: 'Not JSON' }, 400)
    }
    if (!event.data || typeof event.data.email_id !== 'string') return c.json({ ok: true })
    try {
      if (event.type === 'email.received') await mailReceived(event.data as never)
      else if (event.type?.startsWith('email.')) await mailStatus(event.type, event.data as never)
    } catch (error) {
      console.error('resend webhook failed:', error)
      noteFailure('resend-webhook', error)
      // Resend tries again.
      return c.json({ error: 'Not kept yet' }, 503)
    }
    return c.json({ ok: true })
  })

  /** Google Calendar, on a channel Brigade opened. */
  .post('/google-calendar', async (c) => {
    const ok = await calendarChanged({
      channelId: c.req.header('x-goog-channel-id'),
      token: c.req.header('x-goog-channel-token'),
      state: c.req.header('x-goog-resource-state'),
    })
    // Not ours, or no longer: tell Google to stop sending.
    return ok ? c.body(null, 200) : c.json({ error: 'Unknown channel' }, 404)
  })

const equal = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** X-Brigade-Signature: sha256=<hex HMAC of the body>. */
const verifyHmac = (header: string | undefined, body: string, secret: string) =>
  Boolean(header) &&
  equal(header!, `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`)

/** A custom app's trigger URL. No session: the URL and signature identify it. */
export const customApps = new Hono().post('/:token', async (c) => {
  const trigger = await findTrigger(c.req.param('token'))
  if (!trigger) return c.json({ error: 'Unknown webhook' }, 404)
  const scope: Scope = { organizationId: trigger.organizationId, workspaceId: trigger.workspaceId }
  const body = await c.req.text()
  if (body.length > MAX_BODY) return c.json({ error: 'Payload too large' }, 413)
  if (trigger.verification === 'hmac') {
    if (!trigger.verificationSecretId) return c.json({ error: 'No signing secret' }, 401)
    const { secret } = await openSecret<SigningSecret>(
      scoped(scope),
      scope,
      trigger.verificationSecretId,
    )
    if (!verifyHmac(c.req.header('x-brigade-signature'), body, secret))
      return c.json({ error: 'Bad signature' }, 401)
  }
  if (!trigger.teammate || trigger.teammate.archivedAt || trigger.connection.status === 'removed')
    return c.json({ error: 'This webhook is no longer active' }, 410)

  let payload: unknown = body
  try {
    payload = JSON.parse(body)
  } catch {
    // Not JSON: passed on as text.
  }
  const fields = typeof payload === 'object' && payload ? (payload as Record<string, unknown>) : {}
  // Senders retry; one thread per event id. Without one, the same body within the same five
  // minutes is the same event: a retry starts nothing, a resend later starts a thread again.
  const id =
    (typeof fields.id === 'string' && fields.id) ||
    c.req.header('x-request-id') ||
    `body:${createHash('sha256')
      .update(`${Math.floor(Date.now() / BODY_BUCKET_MS)}:${body}`)
      .digest('hex')}`
  // Kept, then processed from its row (src/inbound.ts), again until its thread started.
  const { duplicate } = await keepInbound({
    source: `hook:${trigger.id}`,
    externalId: id,
    type: 'received',
    payload,
  })
  return c.json({ ok: true, duplicate }, duplicate ? 200 : 202)
})

/**
 * A note for a thread, from a custom app (a bridge reporting an outside run): it lands in that
 * thread as a note, and starts no thread and no turn. Same URL and signature as the trigger.
 */
/** A Multica issue a thread waits on, as the bridge last saw it: shown while it runs outside Brigade. */
type ExternalWork = {
  system: 'multica'
  id: string
  identifier: string
  status: 'queued' | 'in_progress' | 'in_review'
  title: string
  at: string
}

/**
 * `external` from a note's body: undefined leaves the thread's external work as it is, null
 * clears it (the issue reported), and anything else must name the issue it is.
 */
function parseExternalWork(
  value: unknown,
): { ok: true; value: ExternalWork | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'object') return { ok: false }
  const o = value as Record<string, unknown>
  const status = o.status
  if (
    o.system !== 'multica' ||
    typeof o.id !== 'string' ||
    !o.id ||
    o.id.length > 100 ||
    typeof o.identifier !== 'string' ||
    !o.identifier ||
    o.identifier.length > 100 ||
    (status !== 'queued' && status !== 'in_progress' && status !== 'in_review') ||
    (o.title !== undefined && (typeof o.title !== 'string' || o.title.length > 300)) ||
    (o.at !== undefined && typeof o.at !== 'string')
  )
    return { ok: false }
  return {
    ok: true,
    value: {
      system: 'multica',
      id: o.id,
      identifier: o.identifier,
      status,
      title: typeof o.title === 'string' ? o.title : '',
      at: typeof o.at === 'string' ? o.at : new Date().toISOString(),
    },
  }
}

export const threadNotes = new Hono().post('/:token', async (c) => {
  const trigger = await findTrigger(c.req.param('token'))
  if (!trigger) return c.json({ error: 'Unknown webhook' }, 404)
  const scope: Scope = { organizationId: trigger.organizationId, workspaceId: trigger.workspaceId }
  const body = await c.req.text()
  if (body.length > MAX_BODY) return c.json({ error: 'Payload too large' }, 413)
  if (trigger.verification === 'hmac') {
    if (!trigger.verificationSecretId) return c.json({ error: 'No signing secret' }, 401)
    const { secret } = await openSecret<SigningSecret>(
      scoped(scope),
      scope,
      trigger.verificationSecretId,
    )
    if (!verifyHmac(c.req.header('x-brigade-signature'), body, secret))
      return c.json({ error: 'Bad signature' }, 401)
  }
  let payload: {
    threadId?: unknown
    text?: unknown
    wake?: unknown
    external?: unknown
    progress?: unknown
  }
  try {
    payload = JSON.parse(body) as typeof payload
  } catch {
    return c.json({ error: 'A JSON body with threadId and text' }, 400)
  }
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : ''
  const text = typeof payload.text === 'string' ? payload.text.trim() : ''
  // Only a thread of this trigger's workspace is written in.
  const db = scoped(scope)
  // progress: a line on the outside work under way, and nothing else (progressLine).
  if (payload.progress === true) {
    if (!threadId || !text || payload.wake === true || payload.external !== undefined)
      return c.json({ error: 'A progress line carries threadId and text, and nothing else' }, 400)
    if (text.length > PROGRESS_MAX) return c.json({ error: 'text is too long' }, 413)
    const { status, body: answer } = await progressLine(db, threadId, text)
    return c.json(answer, status)
  }
  const external = parseExternalWork(payload.external)
  if (!external.ok) return c.json({ error: 'external must name a Multica issue, or be null' }, 400)
  // A note, or just what the thread waits on outside Brigade: a status change alone writes
  // no line in the timeline.
  if (!threadId || (!text && external.value === undefined))
    return c.json({ error: 'threadId and text are required' }, 400)
  if (text.length > 4000) return c.json({ error: 'text is too long' }, 413)
  if (text) await noteInThread(db, threadId, text)
  // What it waits on outside Brigade, so the sidebar shows the thread at work while it runs
  // there: null once the issue reported.
  if (external.value !== undefined)
    await db.session.updateMany({
      where: { id: threadId },
      data: {
        external:
          external.value === null ? Prisma.DbNull : (external.value as Prisma.InputJsonValue),
      },
    })
  // wake: the thread's teammate answers the note in a turn of its own. A child thread (the Multica
  // proxy's) is asked to verify and report to its parent; a top-level thread closes out with the
  // person.
  let woke = false
  if (payload.wake === true) {
    const thread = await loadThread(db, threadId).catch(() => null)
    if (thread)
      woke =
        (await promptThread(
          db,
          scope,
          thread,
          {
            text: wakePrompt(text, !!thread.parentId),
            memberId: null,
          },
          { skipCaps: true },
        ).catch(() => 'offline')) === 'sent'
  }
  return c.json({ ok: true, woke })
})

/**
 * The turn a reported outside run starts. In a child thread its report goes to the thread that
 * started it, so the teammate verifies and reports there; at the top it tells the person.
 */
export function wakePrompt(text: string, child: boolean) {
  return child
    ? '【外部回报】' +
        text +
        '\n\n这条是你所派 Multica 单的回报。先按本线程任务书的验收标准独立核对证据（不要采信自报），' +
        '然后用 report 回报上级线程：通过或需上级裁决用 report，确实无法完成用 failed，必须由人决定用 needs_person；' +
        '若退回 Multica 继续返修，不要 report，重设看门狗唤醒后结束本轮。'
    : '【外部回报】' + text + '\n\n请用两三句话向用户收尾：结果、是否需要他做什么。'
}

/** A progress line's longest text: what a runner takes in a thread.note (contracts' runner.ts). */
const PROGRESS_MAX = 2000

/**
 * A progress line on outside work under way (a Multica run started or ended), for the child
 * thread that waits on it: no wake-up, nothing changes but the line. Only a child thread takes
 * one: in a top-level thread a note settles the card the thread ended on, which waits on a
 * person (choices-waiting.ts), and a person's conversation is no run log. A line no runner was
 * told of (its computer offline) is refused, for the sender to send again: nothing keeps it.
 */
export async function progressLine(
  db: ScopedDb,
  threadId: string,
  text: string,
  tell: (db: ScopedDb, threadId: string, text: string) => Promise<boolean> = noteInThread,
): Promise<{ status: 200 | 404 | 409 | 503; body: Record<string, unknown> }> {
  const thread = await db.session.findFirst({
    where: { id: threadId },
    select: { parentId: true },
  })
  if (!thread) return { status: 404, body: { error: 'No such thread' } }
  if (!thread.parentId)
    return {
      status: 409,
      body: { error: 'A progress line goes to a child thread only', topLevel: true },
    }
  if (!(await tell(db, threadId, text)))
    return { status: 503, body: { error: "The thread's computer is offline: send it again later" } }
  return { status: 200, body: { ok: true } }
}

/** Custom apps' events without an id: one body counts once within this window. */
const BODY_BUCKET_MS = 5 * 60_000

/** A Stripe event, from its row: offered to the triggers of its endpoint's connection. */
onInbound('stripe', async ({ source, externalId, type, payload }) => {
  const sub = await prisma.subscription.findUnique({
    where: { id: source.slice('stripe:'.length) },
    include: { connection: true },
  })
  // Its account is gone since: nothing to start.
  if (!sub) return 'done'
  const { failed } = await dispatch(sub.connection, { id: externalId, type, payload })
  if (failed) noteFailure('trigger-webhook', `stripe ${type}: could not start a thread yet`)
  return failed ? 'retry' : 'done'
})

/** A custom app's event, from its row: offered to its trigger. */
onInbound('hook', async ({ source, externalId, type, payload }) => {
  const trigger = await prisma.trigger.findUnique({
    where: { id: source.slice('hook:'.length) },
    include: { teammate: true, connection: true },
  })
  if (
    !trigger ||
    !trigger.teammate ||
    trigger.teammate.archivedAt ||
    trigger.connection.status === 'removed'
  )
    return 'done'
  const { failed } = await dispatch(trigger.connection, { id: externalId, type, payload }, trigger)
  if (failed) noteFailure('trigger-webhook', 'custom app: could not start a thread yet')
  return failed ? 'retry' : 'done'
})
