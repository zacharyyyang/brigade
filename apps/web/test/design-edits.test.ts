import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DesignEdits } from '../components/design-edits'

/** The edits' requests, answered with a new version each. */
function fakeApi() {
  const bodies: { sha256: string; ops: { id: number }[] }[] = []
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body))
    return new Response(JSON.stringify({ sha256: `saved-${bodies.length}`, updatedAt: '' }), {
      status: 200,
    })
  }) as unknown as typeof fetch
  return bodies
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const change = {
  folder: 'x.design',
  file: 'index.html',
  ops: [{ id: 0, style: { translate: '20px 0px' } }],
  undo: [{ id: 0, style: { translate: null } }],
}

test('a version someone else saved drops the steps of undo made on the one before', async () => {
  const bodies = fakeApi()
  const edits = new DesignEdits({ onSaved() {}, onLost() {}, onChange() {} })
  edits.seen('x.design', 'index.html', 'original')
  edits.push(change)
  edits.flushAll()
  await settle()
  assert.equal(bodies.length, 1)
  // Its own save, as a view reports it: undo stays.
  edits.seen('x.design', 'index.html', 'saved-1')
  assert.equal(edits.canUndo, true)
  // A teammate saved a page whose elements are numbered anew: undo would change another one.
  edits.seen('x.design', 'index.html', 'teammate')
  assert.equal(edits.canUndo, false)
  assert.equal(edits.undo(), null)
  edits.flushAll()
  await settle()
  assert.equal(bodies.length, 1)
})

test('a version restored by someone else to the one first loaded drops them too', async () => {
  fakeApi()
  const edits = new DesignEdits({ onSaved() {}, onLost() {}, onChange() {} })
  edits.seen('x.design', 'index.html', 'A')
  edits.push(change)
  edits.flushAll()
  await settle()
  edits.seen('x.design', 'index.html', 'A')
  assert.equal(edits.canUndo, false)
})

test('a change to the design itself is a step of undo among the pages’ changes', async () => {
  fakeApi()
  const edits = new DesignEdits({ onSaved() {}, onLost() {}, onChange() {} })
  edits.seen('x.design', 'index.html', 'original')
  const calls: string[] = []
  edits.push(change)
  edits.pushStep({
    kind: 'design',
    undo: () => void calls.push('boards back'),
    redo: () => void calls.push('boards again'),
  })
  // The last change first: the boards, then the page.
  assert.equal(edits.undo(), null)
  await settle()
  assert.deepEqual(calls, ['boards back'])
  assert.deepEqual(edits.undo()?.ops, change.undo)
  assert.equal(edits.canUndo, false)
  // Redo in the order they were made.
  assert.deepEqual(edits.redo()?.ops, change.ops)
  assert.equal(edits.redo(), null)
  await settle()
  assert.deepEqual(calls, ['boards back', 'boards again'])
  // A page saved by someone else keeps the design's steps.
  edits.seen('x.design', 'index.html', 'teammate')
  assert.equal(edits.canUndo, true)
  edits.flushAll()
  await settle()
})

test('a change to the design refused on undo or redo stays a step to try again', async () => {
  fakeApi()
  const edits = new DesignEdits({ onSaved() {}, onLost() {}, onChange() {} })
  let refuse = true
  const step = () => (refuse ? Promise.reject(new Error('changed')) : Promise.resolve())
  edits.pushStep({ kind: 'design', undo: step, redo: step })
  assert.equal(edits.undo(), null)
  await settle()
  // Refused: still there to undo, nothing to redo.
  assert.equal(edits.canUndo, true)
  assert.equal(edits.canRedo, false)
  refuse = false
  edits.undo()
  await settle()
  assert.equal(edits.canUndo, false)
  assert.equal(edits.canRedo, true)
  refuse = true
  edits.redo()
  await settle()
  assert.equal(edits.canRedo, true)
  assert.equal(edits.canUndo, false)
})

test('undo and redo wait for a change to the design on its way', async () => {
  fakeApi()
  const edits = new DesignEdits({ onSaved() {}, onLost() {}, onChange() {} })
  const runs: string[] = []
  let answer = () => {}
  const slow = (name: string) => () =>
    new Promise<void>((resolve) => {
      runs.push(name)
      answer = resolve
    })
  edits.pushStep({ kind: 'design', undo: slow('undo'), redo: slow('redo') })
  edits.undo()
  await settle()
  // Undo on its way: redo waits, and says so.
  assert.equal(edits.canRedo, false)
  assert.equal(edits.canUndo, false)
  assert.equal(edits.redo(), null)
  assert.deepEqual(runs, ['undo'])
  answer()
  await settle()
  assert.equal(edits.canRedo, true)
  edits.redo()
  await settle()
  assert.deepEqual(runs, ['undo', 'redo'])
})
