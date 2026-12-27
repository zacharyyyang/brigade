// Only markDone (a person's explicit action) calls this. Thread completion and
// safe disposal of a local checkout are separate facts. Never enumerate repos.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { ScopedDb } from './db.js'
import type { WorkspaceScope } from './scope.js'

type Result = { removed: 1 } | { retained: string } | null
const exec = promisify(execFile)
const plain = async (path: string, dir = false) => {
  const stat = await lstat(path)
  if (stat.isSymbolicLink() || !(dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1))
    throw new Error('unsafe local path')
}
async function read(path: string) {
  await plain(path)
  return JSON.parse(await readFile(path, 'utf8'))
}

// Match the runner's root/repo key. No task ID is kept in the registration.
// No managed directory or no matching tree costs no database queries or CLI.
async function owned(home: string, id: string) {
  const root = join(home, 'local-worktrees')
  if (!lstatSync(root, { throwIfNoEntry: false })) return 0
  if (!isAbsolute(home) || /^(?:\\\\|\/\/)/.test(home) || relative(home, await realpath(home)))
    throw new Error('invalid home')
  await plain(home, true)
  await plain(root, true)
  let found = 0
  for (const name of await readdir(root)) {
    if (!/\.json$/i.test(name)) continue
    const { repo } = await read(join(root, name))
    if (!isAbsolute(repo) || !/^[a-f0-9]{24}\.json$/.test(name))
      throw new Error('invalid registration')
    const key = createHash('sha256')
      .update(resolve(repo).toLowerCase() + '\0' + id)
      .digest('hex')
      .slice(0, 24)
    if (name === key + '.json') found++
  }
  return found
}

// Pass only the three identifiers and the local OS environment, never API
// credentials or data from the command line. Do not forward Git/child errors.
async function invoke(home: string, cli: string, rootTaskId: string, projectId: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|pathext|systemroot|windir|userprofile|homedrive|homepath|localappdata|appdata|temp|tmp|comspec|programfiles|programfiles\(x86\))$/i.test(
        k,
      ),
    ),
  )
  const job = exec(process.execPath, [cli], {
    cwd: home,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3500,
    maxBuffer: 1024,
    env: { ...env, BRIGADE_HOME: home },
  })
  const [{ stdout, stderr }] = await Promise.all([
    job,
    pipeline([JSON.stringify({ home, rootTaskId, projectId })], job.child.stdin!),
  ])
  if (stderr || stdout.trim() !== '{"removed":1}') throw new Error('unexpected result')
}

type Row = {
  id: string
  parentId: string | null
  rootId: string | null
  projectId: string | null
  computerId: string
  lastSeq: number
  status: string
  settled: boolean
  confirmed: boolean
  reported: boolean
}

export async function retireAfterMemberDone(
  db: ScopedDb,
  scope: WorkspaceScope,
  id: string,
  doneAt: Date,
): Promise<Result> {
  if (process.platform !== 'win32' || process.env.BRIGADE_CLOUD === '1' || scope.role === 'viewer')
    return null
  const home = process.env.BRIGADE_HOME ?? join(homedir(), '.brigade')
  let stage = 'registration'
  try {
    const count = await owned(home, id)
    if (!count) return null
    if (count !== 1) return { retained: 'multiple_registrations' }
    stage = 'runner_identity'
    const { computerId, workspaceId } = await read(join(home, 'runner.json'))
    if (!computerId || typeof computerId !== 'string' || workspaceId !== scope.workspaceId)
      return { retained: stage }
    const dist = join(home, 'runner', 'dist')
    const cli = join(dist, 'retire-local-worktrees.js')
    await plain(join(home, 'runner'), true)
    await plain(dist, true)
    await plain(cli)

    // An idle status alone proves neither a successful turn nor an empty queue.
    // Hold just this tree's rows, without waiting on concurrent edits. FK checks
    // on new children, events and durable commands conflict with FOR UPDATE.
    stage = 'database'
    return await db.$transaction(
      async (tx) => {
        const started = performance.now()
        const tree = await tx.$queryRaw<Row[]>`
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM "Session"
        WHERE "organizationId"=${scope.organizationId} AND "workspaceId"=${scope.workspaceId}
          AND (id=${id} OR "rootId"=${id})
        UNION
        SELECT c.id FROM "Session" c JOIN tree t ON t.id=c."parentId"
        WHERE c."organizationId"=${scope.organizationId} AND c."workspaceId"=${scope.workspaceId}
      )
      SELECT s.id,s."parentId",s."rootId",s."projectId",s."computerId",s."lastSeq",s.status::text,
        (s."reportDueAt" IS NULL AND s."move" IS NULL AND s."external" IS NULL
          AND s."controlledByMemberId" IS NULL AND (s."askedByMemberId" IS NULL OR s."askedByMemberId"=${scope.memberId})
          AND s."playbookRunId" IS NULL AND s."scheduleId" IS NULL AND s."initiativeId" IS NULL
          AND NOT s.side AND NOT s.private AND s."coldSeq"=0) AS settled,
        (s.origin='member' AND s."startedByMemberId"=${scope.memberId}
          AND s."doneByType"='member' AND s."doneById"=${scope.memberId}
          AND s."doneAt"=${doneAt}) AS confirmed,
        (s.origin='child' AND s."reportDeliveredAt" IS NOT NULL
          AND s.report->>'status' IN ('nothing','report')) AS reported
      FROM "Session" s JOIN tree t ON t.id=s.id ORDER BY s.id FOR UPDATE OF s NOWAIT`
        const root = tree.find((s) => s.id === id)
        if (!root?.confirmed || root.parentId !== null || root.rootId !== null || !root.projectId)
          return { retained: 'unconfirmed' }
        const ids = tree.map((s) => s.id)
        if (
          tree.some(
            (s) =>
              !s.settled ||
              s.status !== 'idle' ||
              s.lastSeq <= 0 ||
              !/^[\w-]+$/.test(s.id) ||
              s.computerId !== computerId ||
              s.projectId !== root.projectId ||
              (s !== root &&
                (!s.reported ||
                  !s.parentId ||
                  !ids.includes(s.parentId) ||
                  (s.rootId !== null && s.rootId !== id))),
          )
        )
          return { retained: 'unfinished_tree' }

        const computer = await tx.computer.findFirst({
          where: {
            id: computerId,
            kind: 'member_machine',
            memberId: scope.memberId,
            status: 'running',
            runner: { is: { platform: { startsWith: 'win32-' } } },
          },
          select: { id: true },
        })
        if (!computer) return { retained: 'runner_identity' }

        const sessions = { in: ids }
        const open = await tx.session.findFirst({
          where: {
            OR: [
              { id: { notIn: ids }, OR: [{ parentId: sessions }, { rootId: id }] },
              { startedFromId: sessions, doneAt: null },
              {
                id: sessions,
                OR: [
                  { tickets: { some: { status: 'open' } } },
                  { runnerCommands: { some: { status: 'pending' } } },
                  { pullRequests: { some: { state: 'open' } } },
                  { reviewsOf: { some: { state: 'open' } } },
                  { goals: { some: { status: { in: ['proposed', 'active', 'paused'] } } } },
                  { wakeups: { some: { status: 'pending' } } },
                  { reportingSchedules: { some: {} } },
                  { replyWatches: { some: { until: { gte: new Date() } } } },
                  { heldCalls: { some: { status: { in: ['waiting', 'decided', 'running'] } } } },
                  {
                    chiefDecisions: {
                      some: { status: { in: ['pending', 'suggested', 'escalated'] } },
                    },
                  },
                  { following: { some: { deliveredAt: null } } },
                  { followers: { some: { deliveredAt: null } } },
                  { task: { is: { completedAt: null } } },
                ],
              },
            ],
          },
          select: { id: true },
        })
        if (
          open ||
          (await tx.previewMachine.findFirst({
            where: { sessionId: sessions, status: { not: 'stopped' } },
            select: { id: true },
          })) ||
          (await tx.vmRun.findFirst({
            where: { sessionId: sessions, status: { in: ['pending', 'open'] } },
            select: { id: true },
          }))
        )
          return { retained: 'live_reference' }

        // Read only flags, not chat text. Include messages from automatic dispatch
        // regardless of age. An acknowledged command is not proof its turn ran.
        const busy = await tx.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM "Session" s
      LEFT JOIN LATERAL (
        SELECT e.type,e.data,e.at FROM "SessionEvent" e WHERE e."sessionId"=s.id
          AND e.type IN ('turn.started','turn.completed','error','message.user','message.side')
        ORDER BY e.seq DESC LIMIT 1
      ) last ON true
      WHERE s."organizationId"=${scope.organizationId} AND s."workspaceId"=${scope.workspaceId}
        AND s.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
        AND (last.type IS DISTINCT FROM 'turn.completed'
          OR last.data->>'finishReason' IS DISTINCT FROM 'stop'
          OR COALESCE(last.data->>'waiting','false')<>'false'
          OR COALESCE(last.data->>'toolErrors','0')<>'0'
          OR (SELECT max(e.seq) FROM "SessionEvent" e WHERE e."sessionId"=s.id) IS DISTINCT FROM s."lastSeq"
          OR EXISTS (SELECT 1 FROM "RunnerCommand" c WHERE c."sessionId"=s.id
             AND c.type IN ('thread.prompt','thread.retry') AND c.status='acked' AND c."createdAt">=last.at)
          OR EXISTS (SELECT 1 FROM "SessionEvent" q WHERE q."sessionId"=s.id AND q.type='message.queued'
             AND NOT EXISTS (SELECT 1 FROM "SessionEvent" e WHERE e."sessionId"=s.id AND e.seq>q.seq
               AND e.type IN ('message.user','message.cancelled') AND e.data->>'messageId'=q.data->>'messageId'))
          OR EXISTS (
            SELECT 1 FROM (SELECT DISTINCT ON (e.data->>'previewId') e.data->>'status' AS state
                FROM "SessionEvent" e WHERE e."sessionId"=s.id AND e.type='preview.changed'
                ORDER BY e.data->>'previewId',e.seq DESC) p
            WHERE p.state IS NULL OR p.state NOT IN ('stopped','failed')))
      LIMIT 1`
        if (busy.length) return { retained: 'events_pending' }

        stage = 'outbox'
        const outbox = join(home, 'outbox')
        await plain(outbox, true)
        const acked = await read(join(outbox, 'acked.json'))
        if (
          tree.some(
            (s) =>
              acked[s.id] !== s.lastSeq ||
              lstatSync(join(outbox, s.id + '.jsonl'), { throwIfNoEntry: false }),
          )
        )
          return { retained: 'outbox' }
        if (performance.now() - started > 1100) return { retained: 'busy_database' }
        stage = 'runner_refused'
        await invoke(home, cli, id, root.projectId)
        stage = 'transaction_result'
        return { removed: 1 as const }
      },
      { maxWait: 400, timeout: 5500 },
    )
  } catch {
    // Surface the stage via the caller's durable audit and warning, not raw
    // validation, database or child-process diagnostics.
    return { retained: stage }
  }
}
