// A held call's ticket decided once no tool waits on it (thread.settle) takes its note away
// (held.ts), so a new session is no longer told not to make it (a credential's approval asks for
// the call again). The note goes before the command is acknowledged, and two decisions at once
// both stand. Threads is the runner's own; the thread's session is not loaded, as after a restart.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AgentEvent } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-held-settle-'))
process.env.BRIGADE_HOME = home
await mkdir(join(home, 'state'), { recursive: true })
const { Threads } = await import('../src/threads.js')
const { NotTaken } = await import('../src/connection.js')

test.after(() => rm(home, { recursive: true, force: true }))

function setup() {
  const events: AgentEvent[] = []
  const threads = new Threads({
    concurrency: 2,
    emit: (_, event) => events.push(event),
    folders: {
      arrive: async () => undefined,
      ready: async () => undefined,
      takeNote: async () => '',
      touch: () => undefined,
    },
    previews: { threadBusy: async () => undefined },
    attachments: { deliver: async () => [] },
    context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
  } as unknown as ConstructorParameters<typeof Threads>[0])
  return { threads, events }
}

const note = (ticketId: string) => ({
  toolCallId: `call-${ticketId}`,
  toolName: 'gmail_send',
  input: { to: ['customer@example.com'] },
  at: new Date().toISOString(),
  ticketId,
})

const settle = (sessionId: string, approvalId: string) => ({
  type: 'thread.settle' as const,
  commandId: `settle:${approvalId}`,
  sessionId,
  teammateId: 'riley',
  approvalId,
  approved: true,
  memberId: 'm1',
  moved: null,
})

const held = async (file: string) =>
  (JSON.parse(await readFile(file, 'utf8')) as { held?: { ticketId: string }[] }).held?.map(
    (h) => h.ticketId,
  )

test('two decisions at once both take their note away', async () => {
  const { threads, events } = setup()
  const file = join(home, 'state', 'both.json')
  await writeFile(
    file,
    JSON.stringify({ accountId: 'a', transcript: [], held: [note('t1'), note('t2'), note('t3')] }),
  )
  await Promise.all([
    threads.settleApproval(settle('both', 't1')),
    threads.settleApproval(settle('both', 't2')),
  ])
  assert.deepEqual(await held(file), ['t3'])
  assert.equal(events.filter((e) => e.type === 'approval.resolved').length, 2)
})

test('the note is gone before the decision is acknowledged; a failed write is not taken', async () => {
  const { threads, events } = setup()
  const file = join(home, 'state', 'durable.json')
  await writeFile(file, JSON.stringify({ accountId: 'a', transcript: [], held: [note('t1')] }))
  // Resolved only once written: the command's ack waits for this promise (connection.ts).
  await threads.settleApproval(settle('durable', 't1'))
  assert.equal(await held(file), undefined)
  // A state that cannot be written (its folder read-only): sent again later, shown decided then.
  // Root writes anyway, and Windows keeps no such mode on a folder: this half needs a POSIX
  // system and another user (held-handoff.test.ts fails a write on any system, on a loaded session).
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  await writeFile(
    join(home, 'state', 'broken.json'),
    JSON.stringify({ accountId: 'a', transcript: [], held: [note('t9')] }),
  )
  const { chmod } = await import('node:fs/promises')
  await chmod(join(home, 'state'), 0o500)
  try {
    const before = events.length
    await assert.rejects(threads.settleApproval(settle('broken', 't9')), NotTaken)
    assert.equal(events.length, before)
  } finally {
    await chmod(join(home, 'state'), 0o700)
  }
})
