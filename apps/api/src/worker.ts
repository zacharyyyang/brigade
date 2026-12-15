// The API on Cloudflare Workers. One Durable Object, `Api`, runs the whole API,
// as the one Node process does on a server (src/index.ts), with the WebSocket hubs
// of the workspaces whose hub is still its own; a workspace whose hubMode is
// 'object' has its hub, and its sockets, in a Durable Object of its own,
// WorkspaceHubObject (src/hub-object.ts, docs/workspace-hubs-plan.md). In
// production a small Worker routes requests and sockets (src/front.ts); this one's
// fetch sends everything to the Api object under `wrangler dev`. Each minute its
// cron wakes the Api object, and, once the JOBS queue is bound, puts the jobs due on
// it, which its consumer runs apart (src/jobs.ts); until then the Api object runs
// them on its own timers.
//
// The API itself loads only in the object, on first use: this Worker's own isolates
// then start without evaluating the whole app (281 ms at deploy, with Prisma).
import './worker-env.js'
import { DurableObject } from 'cloudflare:workers'
import { apiObject, NAME } from './api-object.js'
import { runIn } from './hub/place.js'
import { STATELESS_HEADER } from './hub/route.js'
import type { OperationName } from './hub/operations.js'
import type { JobMessage } from './jobs.js'
import type { ThreadWaiting } from './hub/host.js'
import type { Failure } from './ops/failures.js'
import { diagnose, watchdog, type Pulse } from './ops/watchdog.js'

export { WorkspaceHubObject } from './hub-object.js'

type Env = {
  API: DurableObjectNamespace<Api>
  HUBS?: DurableObjectNamespace<import('./hub-object.js').WorkspaceHubObject>
  /** The jobs' queue (src/jobs.ts): used once JOBS_ON_QUEUE is '1'; until then timers run them. */
  JOBS?: Queue<JobMessage>
  JOBS_ON_QUEUE?: string
  /** Hyperdrive, cache off: the cron and the consumer connect each time (src/hub-object.ts). */
  DB_HYPERDRIVE?: Hyperdrive
  /** Which version of this Worker runs: a restart with the same one is no deploy's. */
  CF_VERSION_METADATA?: WorkerVersionMetadata
  // Secrets of this Worker (src/config.ts): where the watchdog's alert goes.
  OPS_ALERT_WEBHOOK_URL?: string
  OPS_ALERT_WEBHOOK_SECRET?: string
  OPS_ALERT_EMAILS?: string
  RESEND_API_KEY?: string
  MAIL_DOMAIN?: string
}

const startedAt = { at: 0 }

/** Whether the jobs go through their queue (wrangler.jsonc), or the Api object's timers. */
const onQueue = (env: Env) => Boolean(env.JOBS) && env.JOBS_ON_QUEUE === '1'

export class Api extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // An object left behind under an earlier name runs no jobs, should anything wake it. Its jobs
    // run as the Api object's code: the hubs they reach that are its own run here. With the jobs'
    // queue, it runs none: the cron and the queue's consumer do (src/jobs.ts).
    if ((ctx.id.name ?? NAME) === NAME && !onQueue(env))
      void import('./jobs.js').then((jobs) => runIn({ kind: 'api' }, () => jobs.startJobs()))
    startedAt.at = Date.now()
  }

  override async fetch(request: Request) {
    const { app } = await import('./app.js')
    return runIn({ kind: 'api' }, () => app.fetch(request))
  }

  /**
   * An operation of a workspace's hub that is this object's (hubs.get, src/hub.ts), asked by code
   * in another object. One that came here while the workspace's hub has its own object is passed
   * on there, once.
   */
  async hubCall(workspaceId: string, name: OperationName, args: unknown[], forwarded: boolean) {
    return runIn({ kind: 'api' }, async () => {
      const [{ outcomeHere }, { hubIsElsewhere, hubStub }] = await Promise.all([
        import('./hub.js'),
        import('./platform/node.js'),
      ])
      if (!forwarded && (await hubIsElsewhere(workspaceId)))
        return hubStub(workspaceId).call(workspaceId, name, args, true)
      return outcomeHere(workspaceId, name, args)
    })
  }

  /** Failures of the workspaces' hub objects, counted here, where the checks run. */
  async noteFailures(failures: Failure[]) {
    const { keepFailure } = await import('./ops/failures.js')
    for (const failure of failures) keepFailure(failure)
  }

  /** A hub object's threads whose events wait, for the checks (src/ops/checks.ts). */
  async noteThreadsWaiting(workspaceId: string, waiting: ThreadWaiting[]) {
    const { noteReportedWaiting } = await import('./ops/checks.js')
    noteReportedWaiting(workspaceId, waiting)
  }

  /**
   * The cron's minute: keeps the object up, and says whether its checks run. With the jobs on
   * the queue, the object has no timers: this minute also runs the ops checks, and watches its
   * own hubs (src/hub/jobs.ts).
   */
  async ping(): Promise<Pulse> {
    const { lastChecksAt, lastCheckError, runChecks } = await import('./ops/checks.js')
    if (onQueue(this.env) && (this.ctx.id.name ?? NAME) === NAME) {
      const { logLocalHubs, tickLocalHubs } = await import('./hub/jobs.js')
      this.ctx.waitUntil(
        runIn({ kind: 'api' }, async () => {
          await tickLocalHubs()
          logLocalHubs()
          await runChecks()
        }).catch((error: unknown) => console.error(`api: the minute's work failed`, error)),
      )
    }
    return {
      upForMs: Date.now() - startedAt.at,
      checksAt: lastChecksAt,
      error: lastCheckError,
    }
  }
}

/**
 * Code of this Worker's own isolates (the cron, the queue's consumer, the reads the front sends
 * here), not of an object: a client of its own for each run, as connections cannot outlive it,
 * and its failures counted in the Api object, where the checks run.
 */
async function stateless<T>(
  env: Env,
  ctx: ExecutionContext,
  fn: () => Promise<T>,
  /** Work its result leaves under way on the client (a streamed AI included call), waited for. */
  lingering: (result: T) => Promise<unknown> | undefined = () => undefined,
) {
  const [{ newPrismaClient, withPrismaClient }, { withFailureSink }] = await Promise.all([
    import('./db.js'),
    import('./ops/failures.js'),
  ])
  const client = newPrismaClient(env.DB_HYPERDRIVE?.connectionString ?? process.env.DATABASE_URL!, {
    max: 3,
    idleTimeoutMillis: 1_000,
  })
  const failures: Failure[] = []
  let left: Promise<unknown> | undefined
  try {
    const result = await withPrismaClient(client, () =>
      withFailureSink((failure) => failures.push(failure), fn),
    )
    left = lingering(result)
    return result
  } finally {
    ctx.waitUntil(
      Promise.all([
        // Its analytics events (src/analytics.ts) first: their lookups use the client. After what
        // the result left under way, which still uses it.
        Promise.resolve(left)
          .catch(() => undefined)
          .then(() =>
            withPrismaClient(client, () =>
              import('./analytics.js').then((a) => a.flushAnalytics()),
            ),
          )
          .catch(() => undefined)
          .then(() => client.$disconnect())
          .catch(() => undefined),
        failures.length
          ? apiObject(env.API)
              .noteFailures(failures)
              .catch((error: unknown) => console.error(`failures not counted: ${String(error)}`))
          : undefined,
      ]),
    )
  }
}

/** A queue's batch takes at most this many messages at once; more wait for the next batch. */
const SEND_BATCH = 100

export default {
  /**
   * A request the front sends here runs in this isolate, with a client of its own (Phase 4 of
   * docs/workspace-hubs-plan.md): a read under STATELESS_ROUTES. Everything else goes to the Api
   * object, as under `wrangler dev` without the front.
   */
  async fetch(request, env, ctx) {
    if (request.headers.get(STATELESS_HEADER) !== '1') return apiObject(env.API).fetch(request)
    const [{ app }, { callsUnderWay }] = await Promise.all([
      import('./app.js'),
      import('./included-ai.js'),
    ])
    // An AI included call's answer streams on after its response went out: its settlement still
    // needs the client (src/routes/runner-included-ai.ts).
    const response = await stateless(
      env,
      ctx,
      async () => app.fetch(request),
      () => callsUnderWay.get(request),
    )
    // Where it ran, to compare its times with the Api object's (Server-Timing).
    const answer = new Response(response.body, response)
    answer.headers.set('x-brigade-ran', 'isolate')
    return answer
  },

  /**
   * The jobs' queue (src/jobs.ts): each message one job for one workspace, or for all. One that
   * fails is tried again later, a few times, then dead-lettered (wrangler.jsonc).
   */
  async queue(batch, env, ctx) {
    await stateless(env, ctx, async () => {
      const { BATCH_BUDGET_MS, runJob } = await import('./jobs.js')
      const started = Date.now()
      for (const message of batch.messages) {
        // Past the batch's time, the rest go back on the queue untried, for another consumer:
        // they wait no longer behind a slow job of this batch.
        if (Date.now() - started >= BATCH_BUDGET_MS) {
          message.retry()
          continue
        }
        try {
          await runJob(message.body)
          message.ack()
        } catch {
          message.retry({
            delaySeconds: Math.min(600, 30 * 2 ** Math.max(0, message.attempts - 1)),
          })
        }
      }
    })
  },

  async scheduled(controller, env, ctx) {
    // The jobs due this minute, each workspace's apart, on the queue.
    if (onQueue(env) && env.JOBS) {
      const jobs = env.JOBS
      ctx.waitUntil(
        stateless(env, ctx, async () => {
          const { dueMessages } = await import('./jobs.js')
          const messages = await dueMessages(new Date(controller.scheduledTime))
          for (let i = 0; i < messages.length; i += SEND_BATCH)
            await jobs.sendBatch(messages.slice(i, i + SEND_BATCH))
        }).catch((error: unknown) => console.error(`jobs not queued: ${String(error)}`)),
      )
    }
    // A deploy resets the object: a ping that fails is tried again before it counts.
    let pulse: Pulse | Error = new Error('no answer')
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 20_000))
      pulse = await apiObject(env.API, 'weur')
        .ping()
        .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
      if (!(pulse instanceof Error)) break
    }
    const problem = diagnose(pulse, Date.now())
    if (problem) console.error(`watchdog: ${problem}`)
    const to = {
      webhookUrl: env.OPS_ALERT_WEBHOOK_URL,
      webhookSecret: env.OPS_ALERT_WEBHOOK_SECRET,
      emails: env.OPS_ALERT_EMAILS?.split(',')
        .map((a) => a.trim())
        .filter(Boolean),
      resendKey: env.RESEND_API_KEY,
      from: `Brigade alerts <alerts@${env.MAIL_DOMAIN || 'mails.brigade.lol'}>`,
    }
    await watchdog(to, problem).catch((error: unknown) =>
      console.error(`watchdog: ${String(error)}`),
    )
  },
} satisfies ExportedHandler<Env, JobMessage>
