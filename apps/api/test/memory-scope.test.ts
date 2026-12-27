import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryEdit, NO_MEMORY_EDIT, parseMemoryFile } from '@brigade/contracts'
import { scopeMemory } from '../src/memory-scope.js'
import { applyMemoryEdit } from '../src/memory-edit.js'

const session = { private: false, projectId: 'p' }
const update = {
  summary: 'Run 3',
  workspace: MemoryEdit.parse({
    add: ['local case'],
    lines: [{ text: 'backups for case A', topic: null }],
    replace: [{ from: 'old workspace rule', to: 'corrected detail' }],
    remove: ['member rule'],
    archive: [{ text: 'global instruction', reason: 'obsolete' }],
    confirm: ['global confirmation'],
  }),
  project: MemoryEdit.parse({ add: ['project fact'] }),
}

test('old and new formats route local cases to project topics, no workspace mutation or raw audit text', () => {
  const plan = scopeMemory(session, update, 'win32')
  assert.equal(plan.workspace, undefined)
  assert.equal(plan.summary, 'Run 3')
  assert.equal(plan.audit?.proposed, 6)
  assert.doesNotMatch(JSON.stringify(plan.audit), /backups|global|member rule|local case/)
  const project = applyMemoryEdit('# Project\n', plan.project!)
  const layers = parseMemoryFile(project.text)
  assert.deepEqual(
    layers.core.map((l) => l.text),
    ['project fact'],
  )
  assert.deepEqual(
    layers.topics.flatMap((t) => t.lines.map((l) => l.text)),
    ['local case', 'backups for case A', 'corrected detail'],
  )
  assert.doesNotMatch(project.text, /old workspace rule|member rule|global/)
})

test('a proposed workspace edit may not undo a project removal or duplicate a core fact', () => {
  const project = MemoryEdit.parse({ add: ['LOCAL CASE'], remove: ['backups for case A'] })
  const plan = scopeMemory(session, { ...update, project }, 'win32')
  assert.deepEqual(
    plan.project?.lines.map((l) => l.text),
    ['corrected detail'],
  )
  assert.deepEqual(plan.project?.remove, ['backups for case A'])
})

test('non-project notes stay with the thread; private work never reaches project or workspace', () => {
  const plan = scopeMemory({ private: false, projectId: null }, update, 'win32')
  assert.match(plan.summary, /local case/)
  assert.doesNotMatch(plan.summary, /global|old workspace rule/)
  assert.equal(plan.project, undefined)
  assert.equal(plan.workspace, undefined)
  assert.equal(plan.audit?.destination, 'thread_summary')
  assert.deepEqual(scopeMemory({ ...session, private: true }, update, 'win32'), {
    summary: 'Run 3',
  })
})

test('confirmations cannot approve rules and empty updates do not cause another write', () => {
  const plan = scopeMemory(
    session,
    { ...update, workspace: MemoryEdit.parse({ confirm: ['rule'] }) },
    'win32',
  )
  assert.equal(plan.workspace, undefined)
  assert.equal(plan.project, update.project)
  assert.equal(plan.audit?.notes, 0)
  const empty = scopeMemory(session, { ...update, workspace: NO_MEMORY_EDIT }, 'win32')
  assert.equal(empty.audit, undefined)
  assert.equal(empty.project, update.project)
})

test('existing non-Windows behavior is unchanged', () => {
  assert.deepEqual(scopeMemory(session, update, 'linux'), update)
})
