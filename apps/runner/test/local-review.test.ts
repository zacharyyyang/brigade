import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import type { ThreadSpec } from '@brigade/contracts'
import { agentKey } from '../src/harness/index.js'
import { enterLocalWritingTurn, localEngineeringTools } from '../src/harness/local-engineering.js'
import { isolatedReviewer, reviewRule, reviewTurnNote } from '../src/harness/local-review.js'
import { instructions } from '../src/instructions.js'
import { layerMemory } from '../src/memory-layers.js'
import { WINDOWS } from '../src/windows.js'
import { CLOUD } from '../src/config.js'

const reader = '[role:read-only]'
const marker = '[role:isolated-tests:' + createHash('sha256').update('eng').digest('hex') + ']'
const engineer = {
  id: 'eng',
  name: 'Engineer',
  kind: 'teammate',
  harness: 'codex',
  instructions: reader + '\r\n' + marker,
}
const spec = (actor = {}, args = {}) =>
  ({
    sessionId: 'review',
    origin: 'member',
    starter: true,
    tree: { rootId: 'root' },
    teammate: { ...engineer, ...actor },
    connectors: [],
    fallbacks: [],
    skills: [],
    items: [],
    designSystems: [],
    harnesses: ['codex'],
    projects: [],
    project: {
      id: 'p',
      name: 'Project',
      repositories: [],
      brief: '',
      folder: 'P',
      connections: [],
    },
    library: 'read',
    libraryFolders: [],
    ...args,
  }) as unknown as ThreadSpec
const available = WINDOWS && !CLOUD
const tools = (s: ThreadSpec) => localEngineeringTools(s, homedir(), homedir())
const rendered = (s: ThreadSpec) =>
  instructions(
    s,
    {
      dir: '/test',
      workspace: layerMemory('', 'workspace'),
      project: layerMemory('', 'project'),
      teammate: layerMemory(marker, 'teammate'),
    },
    '/lib',
    { ready: false },
  )

test('eligibility uses the admin-set actor binding, never the project, memory or name', () => {
  for (const s of [
    spec({ id: 'business' }),
    spec({ kind: 'chief' }),
    spec({ harness: 'claude_code' }),
    spec({ instructions: reader }),
    spec({ instructions: reader + '\nquoted ' + marker }),
    spec({ instructions: reader }, { project: { id: 'p', brief: marker } }),
    ...['private', 'pass', 'playbook', 'side'].map((k) => spec({}, { [k]: true })),
    ...['sessionId', 'tree', 'project'].map((k) => spec({}, { [k]: undefined })),
  ]) {
    assert.equal(isolatedReviewer(s), false)
    assert.deepEqual(Object.keys(tools(s)), [])
  }
  assert.equal(isolatedReviewer(spec({ instructions: marker })), false)
  assert.equal(isolatedReviewer(spec()), available)
  assert.equal(enterLocalWritingTurn(spec()), undefined)
  assert.deepEqual(Object.keys(tools(spec())), available ? ['local_review_workspace'] : [])
})

test('a changed grant refreshes the running agent, preserving read-only roles and Chief', () => {
  const old = spec({ instructions: reader })
  assert.match(rendered(old), /No writes via tools/)
  assert.equal(reviewTurnNote(old), undefined)
  const chief = spec({ kind: 'chief', id: 'chief', instructions: reader })
  assert.match(rendered(chief), /No writes via tools/)
  assert.equal(reviewTurnNote(chief)?.includes('local_review_workspace') === true, available)
  if (available) {
    assert.notEqual(agentKey(old), agentKey(spec()))
    assert.equal(reviewTurnNote(spec()), reviewRule)
    assert.ok(rendered(spec()).includes(reviewRule))
    assert.doesNotMatch(rendered(spec()), /No writes via tools/)
    assert.match(reviewRule, /新增需求/)
    assert.match(reviewRule, /不得写 E 盘/)
  } else {
    assert.match(rendered(spec()), /No writes via tools/)
  }
})

test(
  'empty input yields fresh real review directories only, with unused pytest bases',
  { skip: !available },
  async (t) => {
    const s = spec()
    const action = tools(s).local_review_workspace!.execute! as unknown as (
      arg: unknown,
    ) => Promise<{ directory: string; pytestBase: string }>
    for (const arg of [null, [], 'path', { path: 'other' }, { command: 'anything' }])
      await assert.rejects(action(arg), /Invalid isolated review request/)
    const dirs = new Set<string>()
    for (let i = 0; i < 2; i++) {
      const { directory, pytestBase } = await action({})
      assert.equal(dirname(directory), join(homedir(), 'AppData', 'Local', 'Temp'))
      assert.match(directory, /^C:\\/i)
      assert.match(basename(directory), /^Brigade-review-[a-f0-9]{16}-[a-zA-Z0-9]+$/)
      assert.equal(realpathSync.native(directory).toLowerCase(), directory.toLowerCase())
      assert.deepEqual(readdirSync(directory), [])
      t.after(() => rmdirSync(directory))
      assert.equal(existsSync(pytestBase), false)
      assert.equal(dirname(pytestBase), directory)
      dirs.add(directory)
    }
    assert.equal(dirs.size, 2)
    s.teammate.instructions = reader
    await assert.rejects(action({}), /Invalid isolated review request/)
  },
)
