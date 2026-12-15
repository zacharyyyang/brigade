// Abuse a cloud computer's runner saw (its abuse.ts, docs/abuse.md): what its egress limits
// stopped, miners it killed, a teammate keeping the CPU for hours. For Brigade's operators, as
// the abuse:<computerId> alert, open while reports keep coming and resolved an hour after the
// last one (src/ops/checks.ts). Members are not told: an operator decides what to do.
import type { RunnerToApi } from '@brigade/contracts'
import { prisma } from './db.js'
import { raise, resolve } from './ops/alerts.js'

type Report = Extract<RunnerToApi, { type: 'abuse' }>
type Runner = { workspaceId: string; computerId: string }

/** An abuse: alert with no report for this long is over. */
export const ABUSE_QUIET_MS = 60 * 60_000

const WHAT: Record<keyof Report['blocked'], string> = {
  smtp: 'mail sent straight to mail servers (port 25)',
  metadata: "the cloud's metadata address (169.254.0.0/16)",
  scan: 'bursts of new connections, as a network scan makes',
  mining: "a mining pool's protocol",
}

/** How far back the threads a report names are looked for: its runner looks every 2 minutes. */
export const ABUSE_THREADS_MS = 5 * 60_000

/** A thread of the computer that called tools while the runner looked, for the operator to read. */
export type ThreadAtWork = { id: string; title: string; teammate: string; tools: number }

/**
 * Each report's part of the alert's detail starts with this, then its time: `raise` keeps what
 * follows the first one in the open alert's detail, under the new report (its `history`).
 */
export const ABUSE_REPORT = '\n\nReport at '

/** How long a report waits for its threads before it is raised without them. */
export const ABUSE_THREADS_WAIT_MS = 5_000

const minute = (at: Date) => `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`

/**
 * The alert a report raises: critical for a miner killed, mail or a scan; a warning for CPU alone
 * or a process with a pool in its arguments. Its detail holds this report; `raise` puts the
 * earlier ones of the same open alert under it, newest first, in the statement that writes it
 * (`history`), since a report tells only what was stopped since the last one: a scan's count
 * must not be lost to a later report of a few mails, even one raised at the same time from
 * another connection of the runner. Each report names the computer's threads that called tools
 * then (null: they could not be read), which an operator otherwise looks for by hand
 * (docs/abuse.md).
 */
export function abuseAlert(
  report: Report,
  computerId: string,
  workspace: string,
  { threads = [], at = new Date() }: { threads?: ThreadAtWork[] | null; at?: Date } = {},
) {
  const blocked = (Object.keys(WHAT) as (keyof Report['blocked'])[]).filter(
    (k) => report.blocked[k] > 0,
  )
  const lines: string[] = []
  if (blocked.length)
    lines.push(
      `Stopped by the egress limits since the last report:\n${blocked
        .map((k) => `- ${WHAT[k]}: ${report.blocked[k]} packet(s)`)
        .join('\n')}`,
    )
  if (report.miners.length)
    lines.push(
      `Miners found:\n${report.miners
        .map(
          (m) =>
            `- ${m.user} pid ${m.pid}${m.killed ? ' (killed)' : m.evidence === 'arguments' ? ' (a pool in its arguments, left running: check it)' : ' (NOT killed)'}: ${m.command}`,
        )
        .join('\n')}`,
    )
  if (report.cpu.length)
    lines.push(
      `CPU kept for long:\n${report.cpu
        .map((c) => `- ${c.user}: ${Math.round(c.share * 100)}% of all cores for ${c.minutes} min`)
        .join('\n')}`,
    )
  lines.push(
    !threads
      ? "The threads at work on the computer then could not be read: look for them in its threads' events."
      : threads.length
        ? `Threads that called tools on the computer in the ${ABUSE_THREADS_MS / 60_000} minutes before:\n${threads
            .map((t) => `- "${t.title}" (${t.id}), ${t.teammate}: ${t.tools} tool call(s)`)
            .join('\n')}`
        : `No thread called tools on the computer in the ${ABUSE_THREADS_MS / 60_000} minutes before.`,
  )
  const detail =
    `Workspace: ${workspace}. Computer: ${computerId}.\n\nWhat to do: docs/abuse.md.` +
    `${ABUSE_REPORT}${minute(at)}:\n${lines.join('\n\n')}`
  // A miner only by an argument may be something else: an operator looks.
  const serious = blocked.length > 0 || report.miners.some((m) => m.evidence !== 'arguments')
  return {
    key: `abuse:${computerId}`,
    severity: serious ? ('critical' as const) : ('warning' as const),
    title: `Abuse on a cloud computer: ${workspace}`,
    detail,
    history: ABUSE_REPORT,
  }
}

/**
 * The computer's threads that called tools since `since`, most calls first: what made the
 * traffic a report counts is among them.
 */
export async function threadsAtWork(runner: Runner, since: Date): Promise<ThreadAtWork[]> {
  const counts = await prisma.sessionEvent.groupBy({
    by: ['sessionId'],
    where: {
      workspaceId: runner.workspaceId,
      type: 'tool.started',
      at: { gte: since },
      session: { computerId: runner.computerId },
    },
    _count: { _all: true },
  })
  const top = counts.sort((a, b) => b._count._all - a._count._all).slice(0, 10)
  if (!top.length) return []
  const sessions = await prisma.session.findMany({
    where: { id: { in: top.map((c) => c.sessionId) } },
    select: { id: true, title: true, teammate: { select: { name: true } } },
  })
  const byId = new Map(sessions.map((s) => [s.id, s]))
  return top.flatMap((c) => {
    const s = byId.get(c.sessionId)
    return s ? [{ id: s.id, title: s.title, teammate: s.teammate.name, tools: c._count._all }] : []
  })
}

/** What the runner said (an `abuse` message). */
export async function noteAbuse(runner: Runner, report: Report, now = new Date()) {
  const computer = await prisma.computer.findFirst({
    where: { id: runner.computerId, workspaceId: runner.workspaceId },
    select: { kind: true, workspace: { select: { name: true } } },
  })
  // A member's own machine is theirs: its runner never looks anyway.
  if (computer?.kind !== 'cloud') return
  // The runner has dropped this report already: naming threads must never hold back its alert.
  const threads = await withTimeout(
    threadsAtWork(runner, new Date(now.getTime() - ABUSE_THREADS_MS)),
    ABUSE_THREADS_WAIT_MS,
  ).catch((error) => {
    console.error(`abuse report from ${runner.computerId}: no threads`, error)
    return null
  })
  await raise(
    abuseAlert(report, runner.computerId, computer.workspace.name, { threads, at: now }),
    now,
  )
}

function withTimeout<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** abuse: alerts with no report for ABUSE_QUIET_MS, resolved. */
export async function settleAbuse(now = new Date()) {
  const quiet = await prisma.opsAlert.findMany({
    where: {
      key: { startsWith: 'abuse:' },
      resolvedAt: null,
      lastAt: { lt: new Date(now.getTime() - ABUSE_QUIET_MS) },
    },
    select: { key: true },
  })
  for (const { key } of quiet) await resolve(key, now)
}
