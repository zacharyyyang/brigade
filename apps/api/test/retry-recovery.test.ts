import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import pg from 'pg'
import {
  PROTOCOL_VERSION,
  RESTART_RETRY_NOTE,
  RETRY_RESUME_PROTOCOL,
  TURN_PREPARING_SOURCE,
  type AgentEvent,
} from '@brigade/contracts'

const fromEnvFile = () => {
  try {
    const line = readFileSync(new URL('../.env', import.meta.url), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('DATABASE_URL='))
    return line?.slice('DATABASE_URL='.length).replace(/^"|"$/g, '') || undefined
  } catch {
    return undefined
  }
}
process.env.DATABASE_URL ??= fromEnvFile() ?? 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

async function reachable() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  })
  try {
    await client.connect()
    await client.query('select 1 from "Session" limit 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}
const skipDb = (await reachable()) ? false : 'no database to reach (apps/api/.env DATABASE_URL)'

const { pendingRetryFromEvents, retriesToResume } = await import('../src/recovery.js')
const { prisma } = await import('../src/db.js')

const RESTORE_ERR =
  "Could not put Riley's files for this thread back on this computer, so its turn did not start (Error: tar timed out after 900000ms without input progress)."

const row = (event: AgentEvent, at = '2026-12-19T06:29:19.696Z') => ({
  type: event.type,
  at: new Date(at),
  data: event,
})

test('protocol version advertises restart retry recovery', () => {
  assert.ok(PROTOCOL_VERSION >= RETRY_RESUME_PROTOCOL)
})

test('pendingRetryFromEvents reproduces a restore retry interrupted during turn.preparing', () => {
  const rows = [
    row(
      {
        at: '2026-12-19T04:35:05.738Z',
        type: 'message.user',
        text: 'any new users?',
        memberId: 'm1',
        messageId: 'msg-1',
      },
      '2026-12-19T04:35:05.738Z',
    ),
    row(
      {
        at: '2026-12-19T04:35:54.721Z',
        type: 'raw',
        source: TURN_PREPARING_SOURCE,
        value: { teammateId: 'riley' },
      },
      '2026-12-19T04:35:54.721Z',
    ),
    row(
      {
        at: '2026-12-19T05:04:06.483Z',
        type: 'error',
        message: RESTORE_ERR,
        retrying: true,
      },
      '2026-12-19T05:04:06.483Z',
    ),
    row(
      {
        at: '2026-12-19T06:03:33.019Z',
        type: 'raw',
        source: TURN_PREPARING_SOURCE,
        value: { teammateId: 'riley' },
      },
      '2026-12-19T06:03:33.019Z',
    ),
    row(
      {
        at: '2026-12-19T06:29:19.696Z',
        type: 'error',
        message: RESTORE_ERR,
        retrying: true,
      },
      '2026-12-19T06:29:19.696Z',
    ),
    row(
      {
        at: '2026-12-19T06:44:48.787Z',
        type: 'raw',
        source: TURN_PREPARING_SOURCE,
        value: { teammateId: 'riley' },
      },
      '2026-12-19T06:44:48.787Z',
    ),
  ]

  const pending = pendingRetryFromEvents(rows)
  assert.deepEqual(pending, {
    error: RESTORE_ERR,
    tries: 2,
    failedAt: '2026-12-19T06:29:19.696Z',
    teammateId: 'riley',
    unstarted: { kind: 'prompt', text: 'any new users?' },
  })
})

test('pendingRetryFromEvents ignores non-retrying errors and settled threads', () => {
  assert.equal(
    pendingRetryFromEvents([
      row({ at: '2026-12-19T06:00:00Z', type: 'error', message: RESTORE_ERR }),
    ]),
    null,
    'retrying not set',
  )
  assert.equal(
    pendingRetryFromEvents([
      row({
        at: '2026-12-19T06:00:00Z',
        type: 'error',
        message: 'Claude Code process exited with code 1',
        retrying: true,
      }),
    ]),
    null,
    'error is not retriedOnItsOwn',
  )
  assert.equal(
    pendingRetryFromEvents([
      row({ at: '2026-12-19T06:00:00Z', type: 'error', message: RESTORE_ERR, retrying: true }),
      row({ at: '2026-12-19T06:01:00Z', type: 'turn.started', teammateId: 'riley' }),
    ]),
    null,
    'turn already started after error',
  )
})

test('pendingRetryFromEvents counts interrupted restarts without double-counting clean retry failures', () => {
  const note = () =>
    row({
      at: '2026-12-19T06:30:00Z',
      type: 'raw',
      source: 'runner',
      value: `${RESTART_RETRY_NOTE} Riley tries again.`,
    })
  const err = (at: string) =>
    row({ at, type: 'error', message: RESTORE_ERR, retrying: true, teammateId: 'riley' }, at)

  // Clean retry after restart: note followed by error counts once (errors = 2, interrupted = 0).
  assert.equal(
    pendingRetryFromEvents([err('2026-12-19T06:00:00Z'), note(), err('2026-12-19T06:10:00Z')])
      ?.tries,
    2,
  )

  // Two hard crashes after one error: errors = 1, interrupted = 2 => tries = 3.
  assert.equal(pendingRetryFromEvents([err('2026-12-19T06:00:00Z'), note(), note()])?.tries, 3)

  // Three hard crashes after one error => tries = 4 (runner will settle as permanently failed).
  assert.equal(
    pendingRetryFromEvents([err('2026-12-19T06:00:00Z'), note(), note(), note()])?.tries,
    4,
  )
})

test('pendingRetryFromEvents resets streak after an earlier non-retrying error (manual retry)', () => {
  const rows = [
    row({ at: '2026-12-19T01:00:00Z', type: 'error', message: RESTORE_ERR, retrying: true }),
    row({ at: '2026-12-19T01:05:00Z', type: 'error', message: RESTORE_ERR, retrying: true }),
    row({ at: '2026-12-19T01:20:00Z', type: 'error', message: RESTORE_ERR, retrying: true }),
    row({
      at: '2026-12-19T01:35:00Z',
      type: 'error',
      message: `${RESTORE_ERR} Send a message to try again.`,
    }),
    // Manual retry hit restore error once: streak starts fresh at tries = 1.
    row({
      at: '2026-12-19T02:00:00Z',
      type: 'error',
      message: RESTORE_ERR,
      retrying: true,
      teammateId: 'riley',
    }),
  ]
  const pending = pendingRetryFromEvents(rows)
  assert.equal(pending?.tries, 1)
  assert.equal(pending?.unstarted, undefined)
})

test('pendingRetryFromEvents distinguishes unstarted approval from mid-turn failure', () => {
  const approval = pendingRetryFromEvents([
    row({
      at: '2026-12-19T06:00:00Z',
      type: 'approval.resolved',
      teammateId: 'riley',
      approvalId: 'ap-1',
      approved: true,
      memberId: 'm1',
    }),
    row({ at: '2026-12-19T06:01:00Z', type: 'error', message: RESTORE_ERR, retrying: true }),
  ])
  assert.deepEqual(approval?.unstarted, { kind: 'approval', approvalId: 'ap-1', approved: true })

  const midTurn = pendingRetryFromEvents([
    row({
      at: '2026-12-19T06:00:00Z',
      type: 'message.user',
      text: 'do the thing',
      memberId: 'm1',
      messageId: 'm-1',
    }),
    row({ at: '2026-12-19T06:00:05Z', type: 'turn.started', teammateId: 'riley' }),
    row({
      at: '2026-12-19T06:02:00Z',
      type: 'error',
      teammateId: 'riley',
      message: 'Stopped to give the computer memory back: pressure.',
      retrying: true,
    }),
  ])
  assert.equal(midTurn?.unstarted, undefined)
  assert.equal(midTurn?.tries, 1)
})

const id = randomUUID().slice(0, 8)
const ids = {
  organization: `org-retry-rec-${id}`,
  user: `user-retry-rec-${id}`,
  member: `mem-retry-rec-${id}`,
}
let scope: { organizationId: string; workspaceId: string }
let teammateId: string
let computerId: string

before(async () => {
  if (skipDb) return
  await prisma.organization.create({
    data: { id: ids.organization, name: 'Retry recovery test', slug: ids.organization },
  })
  await prisma.user.create({
    data: { id: ids.user, name: 'Owner', email: `${ids.user}@example.com` },
  })
  await prisma.member.create({
    data: { id: ids.member, organizationId: ids.organization, userId: ids.user, role: 'owner' },
  })
  const workspace = await prisma.workspace.create({
    data: { organizationId: ids.organization, name: 'Retry recovery test' },
  })
  scope = { organizationId: ids.organization, workspaceId: workspace.id }
  teammateId = (await prisma.teammate.create({ data: { ...scope, name: 'Riley' } })).id
  computerId = (
    await prisma.computer.create({
      data: { ...scope, kind: 'cloud', name: 'Workspace computer', status: 'running' },
    })
  ).id
  await prisma.account.create({
    data: {
      ...scope,
      computerId,
      memberId: ids.member,
      provider: 'claude_code',
      label: 'Claude',
      status: 'ready',
    },
  })
})

after(async () => {
  if (skipDb) return
  await prisma.organization.deleteMany({ where: { id: ids.organization } })
  await prisma.user.deleteMany({ where: { id: ids.user } })
  await prisma.$disconnect()
})

test(
  'retriesToResume returns retrying failed threads and skips moving, requeued or controlled ones',
  { skip: skipDb },
  async () => {
    const make = async (
      title: string,
      opts: { controlled?: boolean; moving?: boolean; retrying?: boolean } = {},
    ) => {
      const s = await prisma.session.create({
        data: {
          ...scope,
          teammateId,
          startedByMemberId: ids.member,
          computerId,
          title,
          status: 'failed',
          ...(opts.controlled ? { controlledByMemberId: ids.member } : {}),
          ...(opts.moving ? { move: { phase: 'releasing', toComputerId: 'other-computer' } } : {}),
        },
      })
      await prisma.sessionEvent.createMany({
        data: [
          {
            ...scope,
            sessionId: s.id,
            seq: 1,
            type: 'message.user',
            at: new Date('2026-12-19T06:00:00Z'),
            data: {
              at: '2026-12-19T06:00:00Z',
              type: 'message.user',
              text: 'any new users?',
              memberId: ids.member,
              messageId: `m-${s.id}`,
            },
          },
          {
            ...scope,
            sessionId: s.id,
            seq: 2,
            type: 'error',
            at: new Date('2026-12-19T06:15:00Z'),
            data: {
              at: '2026-12-19T06:15:00Z',
              type: 'error',
              teammateId,
              message: RESTORE_ERR,
              ...(opts.retrying === false ? {} : { retrying: true }),
            },
          },
        ],
      })
      return s.id
    }

    const eligible = await make('Eligible retry')
    const moving = await make('Moving to another computer', { moving: true })
    const requeued = await make('Superseded by queued message')
    const controlled = await make('Controlled by member', { controlled: true })
    const exhausted = await make('Final error', { retrying: false })

    const items = await retriesToResume(
      scope,
      [eligible, moving, requeued, controlled, exhausted],
      new Set([requeued]),
    )
    assert.deepEqual(
      items.map((i) => ({ id: i.thread.sessionId, tries: i.tries, unstarted: i.unstarted })),
      [{ id: eligible, tries: 1, unstarted: { kind: 'prompt', text: 'any new users?' } }],
    )
  },
)
