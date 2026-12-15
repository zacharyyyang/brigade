import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { SIDE_CHAT_ENV } from '../src/harness/side-reply-env.js'
import { codexBridgeTurn } from './fixtures/codex-bridge.js'

// The Codex bridge (patched) for a side reply (side-replies.ts): it forks the thread its folder's
// turn runs in, without saving the copy, and the turn only reads. Runs through the bridge with a
// stand-in for codex app-server (fixtures/codex-bridge.ts).

const FORK = { BRIGADE_FORK_SESSION: '1', FAKE_CODEX_REPLY: 'It is in exportRows.\nROUTE: answer' }

test('a side reply forks the newest thread in its folder, unsaved, and its turn only reads', async () => {
  const { text, requests, work } = await codexBridgeTurn({ env: FORK })
  const methods = requests.map((r) => r.method)
  assert.ok(!methods.includes('thread/start') && !methods.includes('thread/resume'))
  const list = requests.find((r) => r.method === 'thread/list')!
  // On Windows, Git Bash gives the bridge the folder with / (C:/Users/…): the same folder.
  assert.equal(resolve(list.params.cwd), resolve(work))
  assert.equal(list.params.sortKey, 'updated_at')
  assert.equal(list.params.limit, 1)
  const fork = requests.find((r) => r.method === 'thread/fork')!
  assert.equal(fork.params.threadId, 'main-thread')
  assert.equal(fork.params.ephemeral, true)
  const turn = requests.find((r) => r.method === 'turn/start')!
  assert.equal(turn.params.threadId, 'forked-thread')
  assert.deepEqual(turn.params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.match(text, /exportRows/)
})

test('it forks the thread the runner names, when it names one', async () => {
  const { requests } = await codexBridgeTurn({
    env: FORK,
    resumeFrom: {
      type: 'resume-session',
      specificationVersion: 'harness-v1',
      harnessId: 'codex',
      data: { threadId: 'named-thread' },
    },
  })
  assert.equal(
    requests.some((r) => r.method === 'thread/list'),
    false,
  )
  assert.equal(requests.find((r) => r.method === 'thread/fork')?.params.threadId, 'named-thread')
})

test('with no thread in its folder there is nothing to answer from: the turn fails', async () => {
  const { error, requests } = await codexBridgeTurn({ env: { ...FORK, FAKE_CODEX_EMPTY: '1' } })
  assert.match(error ?? '', /No conversation in this folder/)
  assert.equal(
    requests.some((r) => r.method === 'turn/start' || r.method === 'thread/start'),
    false,
  )
})

test("a thread's own turn starts or resumes its thread as before, and is not made read-only", async () => {
  const { requests } = await codexBridgeTurn({ env: {} })
  const methods = requests.map((r) => r.method)
  assert.ok(methods.includes('thread/start'))
  assert.equal(methods.includes('thread/fork'), false)
  assert.equal(methods.includes('thread/list'), false)
  const turn = requests.find((r) => r.method === 'turn/start')!
  assert.equal(turn.params.sandboxPolicy.type, 'externalSandbox')
})

// The state database of a Codex home of Brigade's own (codex-home.ts): a sqlite_home in the
// person's config.toml wins over CODEX_SQLITE_HOME, so the bridge starts Codex with it.
test('Brigade’s Codex home keeps its state database there, over the person’s config', async () => {
  const own = resolve('fixture', '.brigade', 'codex-home')
  const started = (requests: { method: string; params: any }[]) =>
    requests.find((r) => r.method === 'process/start')?.params as string[]
  const { requests } = await codexBridgeTurn({ env: { BRIGADE_CODEX_SQLITE_HOME: own } })
  const args = started(requests)
  assert.ok(args.includes(`sqlite_home=${JSON.stringify(own)}`))
  assert.ok(args.indexOf(`sqlite_home=${JSON.stringify(own)}`) < args.indexOf('app-server'))
  // A side reply's fork too.
  const fork = await codexBridgeTurn({ env: { ...FORK, BRIGADE_CODEX_SQLITE_HOME: own } })
  assert.ok(started(fork.requests).includes(`sqlite_home=${JSON.stringify(own)}`))
  // Elsewhere (the machine's own home), nothing changes.
  const machine = await codexBridgeTurn({ env: {} })
  assert.equal(
    started(machine.requests).some((arg) => arg.startsWith('sqlite_home=')),
    false,
  )
})

// A side chat (docs/side-panel.md): its first session forks its parent's Codex thread into one
// that is kept, and its turn runs with the thread's own sandbox, not a side reply's read-only one.
test("a side chat forks its parent's thread into one that is kept, and may write", async () => {
  const { requests } = await codexBridgeTurn({
    env: { ...SIDE_CHAT_ENV, FAKE_CODEX_REPLY: 'Done.' },
    resumeFrom: {
      type: 'resume-session',
      specificationVersion: 'harness-v1',
      harnessId: 'codex',
      data: { threadId: 'parent-thread' },
    },
  })
  const fork = requests.find((r) => r.method === 'thread/fork')!
  assert.equal(fork.params.threadId, 'parent-thread')
  assert.equal(fork.params.ephemeral, false)
  assert.equal(
    requests.some((r) => r.method === 'thread/resume' || r.method === 'thread/start'),
    false,
  )
  const turn = requests.find((r) => r.method === 'turn/start')!
  assert.equal(turn.params.threadId, 'forked-thread')
  assert.equal(turn.params.sandboxPolicy.type, 'externalSandbox')
})
