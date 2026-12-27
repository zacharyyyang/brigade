import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ScopedDb } from '../src/db.js'
import { retireAfterMemberDone } from '../src/local-retirement.js'

const windows = { skip: process.platform !== 'win32' }
const scope = {
  organizationId: 'org',
  workspaceId: 'ws',
  memberId: 'person',
  userId: 'user',
  role: 'member' as const,
}
const doneAt = new Date('2026-01-01T00:00:00Z')

async function fixture(t: TestContext) {
  const parent = await realpath(tmpdir())
  const home = await mkdtemp(join(parent, 'brigade-retire-api-'))
  const prior = process.env.BRIGADE_HOME,
    cloud = process.env.BRIGADE_CLOUD
  process.env.BRIGADE_HOME = home
  delete process.env.BRIGADE_CLOUD
  t.after(async () => {
    if (prior === undefined) delete process.env.BRIGADE_HOME
    else process.env.BRIGADE_HOME = prior
    if (cloud !== undefined) process.env.BRIGADE_CLOUD = cloud
    assert.equal(dirname(home), parent)
    await rm(home, { recursive: true })
  })
  const registry = join(home, 'local-worktrees')
  const point = join(home, 'runner', 'dist', 'retire-local-worktrees.js')
  const outbox = join(home, 'outbox')
  const marker = join(home, 'invoked')
  const grant = async (repo: string) => {
    const key = createHash('sha256')
      .update(resolve(repo).toLowerCase() + '\0root')
      .digest('hex')
      .slice(0, 24)
    await writeFile(join(registry, key + '.json'), JSON.stringify({ repo }))
  }
  const install = async () => {
    await mkdir(registry)
    await mkdir(dirname(point), { recursive: true })
    await mkdir(outbox)
    await grant(join(home, 'synthetic-project'))
    await writeFile(
      join(home, 'runner.json'),
      JSON.stringify({ workspaceId: 'ws', computerId: 'local' }),
    )
    await writeFile(join(outbox, 'acked.json'), JSON.stringify({ root: 10, child: 10 }))
    await writeFile(
      point,
      `
    const input=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
    if(input.home!==process.env.BRIGADE_HOME || process.argv.length!==2 || input.projectId!=='project' || input.rootTaskId!=='root') process.exit(1)
    require('node:fs').writeFileSync('invoked','ok')
    console.log(JSON.stringify({removed:1}))
  `,
    )
  }
  const root = {
    id: 'root',
    parentId: null,
    rootId: null,
    projectId: 'project',
    computerId: 'local',
    lastSeq: 10,
    settled: true,
    status: 'idle',
    confirmed: true,
    reported: false,
  }
  const child = {
    ...root,
    id: 'child',
    parentId: 'root',
    rootId: 'root',
    reported: true,
    confirmed: false,
  }
  const state = { locked: 0, stale: false, open: false, preview: false, vm: false, local: true }
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      assert.ok(values.includes(scope.organizationId))
      assert.ok(values.includes(scope.workspaceId))
      if (sql.join('').includes('FOR UPDATE OF s NOWAIT')) {
        assert.ok(values.includes(scope.memberId))
        assert.ok(values.includes(doneAt))
        state.locked++
        return [root, child]
      }
      assert.ok(sql.join('').includes('message.queued'))
      return state.stale ? [{ id: 'root' }] : []
    },
    computer: { findFirst: async () => (state.local ? { id: 'local' } : null) },
    session: {
      findFirst: async ({ where }: { where: unknown }) => {
        const query = JSON.stringify(where)
        for (const key of [
          'runnerCommands',
          'pending',
          'wakeups',
          'goals',
          'heldCalls',
          'followers',
          'reportingSchedules',
          'pullRequests',
        ])
          assert.ok(query.includes(key))
        return state.open ? { id: 'child' } : null
      },
    },
    previewMachine: { findFirst: async () => (state.preview ? { id: 'preview' } : null) },
    vmRun: { findFirst: async () => (state.vm ? { id: 'vm' } : null) },
  }
  const db = {
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as ScopedDb
  return {
    home,
    registry,
    point,
    marker,
    outbox,
    install,
    grant,
    root,
    child,
    state,
    run: (id = 'root') => retireAfterMemberDone(db, scope, id, doneAt),
  }
}

test(
  'unmanaged, unrelated and ambiguous checkouts never start the CLI or lock sessions',
  windows,
  async (t) => {
    const f = await fixture(t)
    assert.equal(await f.run(), null)
    await f.install()
    assert.equal(await f.run('different-task'), null)
    await f.grant(join(f.home, 'another-project'))
    assert.deepEqual(await f.run(), { retained: 'multiple_registrations' })
    assert.equal(f.state.locked, 0)
    await assert.rejects(access(f.marker), { code: 'ENOENT' })
  },
)

test(
  'member confirmation is not enough while a child, report, command, preview or outbox is live',
  windows,
  async (t) => {
    const f = await fixture(t)
    await f.install()
    const refused = async (reason: string) => assert.deepEqual(await f.run(), { retained: reason })
    f.root.confirmed = false
    await refused('unconfirmed')
    f.root.confirmed = true
    f.child.status = 'running'
    await refused('unfinished_tree')
    f.child.status = 'idle'
    f.child.reported = false
    await refused('unfinished_tree')
    f.child.reported = true
    f.child.settled = false
    await refused('unfinished_tree')
    f.child.settled = true
    f.state.local = false
    await refused('runner_identity')
    f.state.local = true
    for (const key of ['open', 'preview', 'vm'] as const) {
      f.state[key] = true
      await refused('live_reference')
      f.state[key] = false
    }
    f.state.stale = true
    await refused('events_pending')
    f.state.stale = false
    const pending = join(f.outbox, 'child.jsonl')
    await writeFile(pending, 'pending')
    await refused('outbox')
    await unlink(pending)
    f.child.lastSeq = 11
    await refused('outbox')
    await assert.rejects(access(f.marker), { code: 'ENOENT' })
  },
)

test(
  'member-closed, settled tree invokes the installed local CLI via stdin only',
  windows,
  async (t) => {
    const f = await fixture(t)
    await f.install()
    assert.deepEqual(await f.run(), { removed: 1 })
    assert.equal(await readFile(f.marker, 'utf8'), 'ok')
    assert.equal(f.state.locked, 1)
  },
)

test(
  'invalid registry and CLI failures surface an error class without child diagnostics',
  windows,
  async (t) => {
    const f = await fixture(t)
    await f.install()
    await writeFile(f.point, "process.stderr.write('private diagnostic');process.exitCode=1")
    assert.deepEqual(await f.run(), { retained: 'runner_refused' })
    await writeFile(join(f.registry, 'broken.json'), '{')
    assert.deepEqual(await f.run(), { retained: 'registration' })
  },
)
