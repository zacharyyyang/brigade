// A side chat works in its parent's folder (docs/side-panel.md): while only the side chat is at
// work, the parent's folder is in use, so disk tidying never archives it under the running turn
// (Folders asks inUse by the folder's thread, the parent's id).
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import type { ThreadSpec } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-side-chat-'))
process.env.BRIGADE_HOME = home
await mkdir(join(home, 'state'), { recursive: true })
const { Threads } = await import('../src/threads.js')
const released: number[] = []

const threads = new Threads({
  concurrency: 4,
  emit: () => undefined,
  folders: {
    release: async () => void released.push(Date.now()),
    arrive: async () => undefined,
    ready: async () => undefined,
    takeNote: async () => '',
    touch: () => undefined,
  },
  previews: { threadBusy: async () => undefined, stop: async () => undefined },
  attachments: { deliver: async () => [] },
  context: { memoryFor: () => ({ workspace: '', teammate: '' }) },
  memoryRoom: async () => true,
} as unknown as ConstructorParameters<typeof Threads>[0])

let end: (() => void) | undefined
const seats: { parkTimer?: NodeJS.Timeout; harness: { active: boolean } }[] = []
;(threads as unknown as { harness: (thread: unknown, spec: ThreadSpec) => unknown }).harness = (
  _,
  spec,
) => {
  const seat = {
    harness: {
      active: false,
      run: async () => {
        seat.harness.active = true
        await new Promise<void>((resolve) => (end = resolve))
        seat.harness.active = false
        return { status: 'idle' }
      },
      park: async () => undefined,
      backup: async () => undefined,
      awaitingPerson: async () => false,
      holdsMessages: async () => false,
      decidesNothing: () => false,
      awaitsApproval: async () => true,
      holdsAnswer: () => false,
      keepsAnswer: async () => false,
      answersToGive: async () => [],
    },
    folder: { key: `${spec.sessionId}-mark`, workDir: join(home, 'parent') },
    parkTimer: undefined,
    turn: [],
    waiting: false,
    told: new Set(),
    background: [],
  }
  seats.push(seat)
  return seat
}

test.after(async () => {
  for (const thread of (
    threads as unknown as { threads: Map<string, { quietTimer?: NodeJS.Timeout }> }
  ).threads.values())
    clearTimeout(thread.quietTimer)
  for (const seat of seats) clearTimeout(seat.parkTimer)
  await rm(home, { recursive: true, force: true })
})

test("a side chat at work keeps its parent's folder in use", async () => {
  assert.equal(threads.inUse('parent'), false)
  threads.handle({
    type: 'thread.prompt',
    commandId: 'c1',
    thread: {
      sessionId: 'chat',
      teammate: { id: 'mark', name: 'Mark', harness: 'claude_code' },
      teammates: [{ id: 'mark', name: 'Mark', harness: 'claude_code' }],
      account: { id: 'acct' },
      attachments: [],
      side: { parentId: 'parent', parentTitle: 'Fix the login', starter: true, digest: '' },
    } as unknown as ThreadSpec,
    text: 'What is this about?',
    memberId: 'm1',
    messageId: 'msg1',
    then: [],
    attachments: [],
  })
  for (let i = 0; i < 100 && !end; i++) await sleep(10)
  assert.ok(end, 'its turn runs')
  assert.equal(threads.inUse('chat'), true)
  assert.equal(threads.inUse('parent'), true)
  // Another thread's folder is not.
  assert.equal(threads.inUse('other'), false)
  end!()
  for (let i = 0; i < 100 && threads.inUse('parent'); i++) await sleep(10)
  assert.equal(threads.inUse('parent'), false)
})

test("a thread's folder is handed over once the side chat taken in before has ended", async () => {
  end = undefined
  threads.handle({
    type: 'thread.prompt',
    commandId: 'c2',
    thread: {
      sessionId: 'chat',
      teammate: { id: 'mark', name: 'Mark', harness: 'claude_code' },
      teammates: [{ id: 'mark', name: 'Mark', harness: 'claude_code' }],
      account: { id: 'acct' },
      attachments: [],
      side: { parentId: 'parent', parentTitle: 'Fix the login', starter: true, digest: '' },
    } as unknown as ThreadSpec,
    text: 'And now?',
    memberId: 'm1',
    messageId: 'msg2',
    then: [],
    attachments: [],
  })
  // Asked to hand the folder over as soon as the turn is taken in, before it even starts.
  const handed = threads.handOver('parent', ['mark'])
  for (let i = 0; i < 100 && !end; i++) await sleep(10)
  assert.ok(end, 'its turn runs')
  await sleep(30)
  assert.deepEqual(released, [], 'not while the side chat works in it')
  const ended = Date.now()
  end!()
  await handed
  assert.equal(released.length, 1)
  assert.ok(released[0]! >= ended)
})
