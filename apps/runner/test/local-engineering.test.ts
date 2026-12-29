import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { NO_MEMORY_EDIT, type ThreadSpec } from '@brigade/contracts'
import { memoryRun } from '../src/memory.js'
import { localEngineeringTools, runLocalGit } from '../src/harness/local-engineering.js'

const person = { id: 't1', name: 'Ed' }
const spec = {
  sessionId: 's',
  teammate: person,
  project: { id: 'p', name: 'P', memory: '' },
  tree: { rootId: 'r' },
} as unknown as ThreadSpec

test('managed memory prevents workspace edits while retaining project notes', () => {
  const run = memoryRun({
    workspaceManaged: true,
    spec,
    entries: [],
    summary: undefined,
    speakers: [person],
    memory: () => ({
      workspace: '# Shared\n\n- Stable\n',
      teammate: '# Local\n',
      projects: { p: '# Project\n' },
    }),
  })
  const update = run.parse(
    JSON.stringify({
      summary: 'done',
      workspace: { add: ['spill'] },
      project: { add: ['local'] },
      teammates: {},
    }),
  )
  assert.ok(update)
  assert.deepEqual(update.workspace, NO_MEMORY_EDIT)
  assert.equal(update.project?.lines[0]?.text, 'local')
  assert.deepEqual(run.tidyAfter(update), [])
})

test('write tools respect private threads and read-only roles', async () => {
  const h = tmpdir()
  assert.deepEqual(
    Object.keys(
      localEngineeringTools(
        { ...spec, teammate: { ...spec.teammate, instructions: '[role:read-only]' } },
        h,
        h,
      ),
    ),
    [],
  )
  assert.deepEqual(Object.keys(localEngineeringTools({ ...spec, private: true }, h, h)), [
    'local_write_baseline',
  ])
  const t = localEngineeringTools(spec, h, h)
  assert.deepEqual(Object.keys(t), ['local_write_baseline', 'local_git_workspace'])
  const dir = await mkdtemp(join(h, 'brigade-baseline-'))
  try {
    const protect = localEngineeringTools(spec, dir, dir).local_write_baseline!
      .execute! as unknown as (arg: { paths: string[] }) => Promise<{ status: string }[]>
    const file = join(dir, 'unsaved.txt')
    assert.equal((await protect({ paths: [file] }))[0]?.status, 'new')
    await assert.rejects(protect({ paths: ['relative.txt'] }), /absolute/)
  } finally {
    await rm(dir, { recursive: true })
  }
})
test('local Git binding isolates project, task, external checkout and commit permission', async () => {
  const home = await mkdtemp(join(tmpdir(), 'brigade-binding-'))
  const h = (v: string) => createHash('sha256').update(v).digest('hex')
  try {
    await writeFile(
      join(home, 'local-repositories.json'),
      JSON.stringify({
        version: 1,
        repositories: [
          {
            name: 'one',
            repo: home,
            project: h('p'),
            baseBranch: 'main',
            existingRoots: [h('r')],
            commitRoots: [],
          },
        ],
      }),
    )
    assert.deepEqual(await runLocalGit(home, 'r', 'q', { action: 'list' }), [])
    assert.deepEqual(await runLocalGit(home, 'r', 'p', { action: 'list' }), [
      {
        name: 'one',
        base: 'main',
        existing: true,
        allowCommit: false,
        mode: 'external',
        scope: null,
      },
    ])
    const reuse = await runLocalGit(home, 'r', 'p', {
      action: 'prepare',
      name: 'one',
      scope: ['docs'],
    })
    assert.ok('next' in reuse && reuse.next === 'reuse_existing_checkout')
    assert.ok('prepared' in reuse && !reuse.prepared)
    await assert.rejects(
      runLocalGit(home, 'r', 'p', {
        action: 'checkpoint',
        name: 'one',
        files: ['file.txt'],
        message: 'test',
      }),
      /external working directory/,
    )
    await assert.rejects(
      runLocalGit(home, 'other', 'p', {
        action: 'checkpoint',
        name: 'one',
        scope: ['docs'],
        files: ['docs/a'],
        message: 'done',
      }),
      /grant/,
    )
  } finally {
    await rm(home, { recursive: true })
  }
})
