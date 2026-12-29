import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StartThread, UpdateThread } from '../dist/api.js'
import { effortLabel, EFFORTS } from '../dist/models.js'
import { Effort } from '../dist/runner.js'

test('every effort the harnesses take has a label, and none is Default', () => {
  assert.deepEqual(
    EFFORTS.map((e) => e.id),
    Effort.options,
  )
  assert.equal(effortLabel('xhigh'), 'Extra high')
  assert.equal(effortLabel(null), 'Default')
})

test('a thread changes its effort, or goes back to the default', () => {
  assert.deepEqual(UpdateThread.parse({ effort: 'max' }), { effort: 'max' })
  assert.deepEqual(UpdateThread.parse({ effort: null }), { effort: null })
  assert.deepEqual(UpdateThread.parse({}), {})
  assert.deepEqual(UpdateThread.parse({ effort: 'persistent' }), { effort: 'persistent' })
  assert.equal(UpdateThread.safeParse({ effort: 'turbo' }).success, false)
})

test('a new thread may start with an effort', () => {
  const base = { teammateId: 't', computerId: 'c', text: 'hi' }
  assert.equal(StartThread.parse({ ...base, effort: 'high' }).effort, 'high')
  assert.equal(StartThread.parse(base).effort, undefined)
})

test("Default sits on the model's own level, Medium when it is not known", async () => {
  const { defaultEffort } = await import('../dist/models.js')
  assert.equal(defaultEffort('claude_code', 'claude-opus-5-5'), 'medium')
  assert.equal(defaultEffort('claude_code', 'claude-fable-5-2'), 'high')
  assert.equal(defaultEffort('claude_code', 'claude-fable-5-1'), 'high')
  // On Default, Claude Code runs the account's own model: not known here.
  assert.equal(defaultEffort('claude_code', null), 'medium')
  // On Default, Codex runs GPT-6.2 Sol: Low, as `codex debug models` gives it (this fork syncs
  // the default efforts from the CLI, scripts/sync-codex-models.mjs).
  assert.equal(defaultEffort('codex', null), 'low')
  assert.equal(defaultEffort('codex', 'gpt-6-astra'), 'medium')
  assert.equal(defaultEffort('codex', 'gpt-6.1-sol'), 'medium')
})

test("a thread runs its teammate on another harness's model, or goes back to its own", async () => {
  const { threadRun } = await import('../dist/models.js')
  const gemini = { harness: 'antigravity', model: 'gemini-3.8-flash' }
  assert.deepEqual(UpdateThread.parse({ run: gemini }), { run: gemini })
  assert.deepEqual(UpdateThread.parse({ run: null }), { run: null })
  // A model of another harness than the one named, or none: refused.
  assert.equal(
    UpdateThread.safeParse({ run: { harness: 'codex', model: 'claude-opus-5-5' } }).success,
    false,
  )
  assert.equal(UpdateThread.safeParse({ run: { harness: 'codex', model: null } }).success, false)
  const base = { teammateId: 't', computerId: 'c', text: 'hi' }
  const sol = { harness: 'codex', model: 'gpt-6.2-sol' }
  assert.deepEqual(StartThread.parse({ ...base, run: sol }).run, sol)
  const codex = { harness: 'codex', model: null }
  // The thread's while its harness lists the model, else the teammate's own.
  assert.deepEqual(threadRun(codex, gemini), gemini)
  assert.deepEqual(threadRun(codex, { harness: 'claude_code', model: 'claude-haiku-5-5' }), {
    harness: 'claude_code',
    model: 'claude-haiku-5-5',
  })
  assert.deepEqual(threadRun(codex, { harness: null, model: null }), codex)
  assert.deepEqual(threadRun(codex, { harness: 'claude_code', model: 'claude-retired-1' }), codex)
  assert.deepEqual(threadRun(codex, { harness: 'nope', model: 'gpt-6.2-sol' }), codex)
})

test('Claude Code accepts Opus and Sonnet 5.6 and preserves explicit 5.5 choices', async () => {
  const { defaultEffort, isHarnessModel, modelLabel, runModel } = await import('../dist/models.js')
  const { includedHarness } = await import('../dist/included-runs.js')
  for (const family of ['Opus', 'Sonnet']) {
    const model = `claude-${family.toLowerCase()}-5-6`
    const run = { harness: 'claude_code', model }
    assert.deepEqual(UpdateThread.parse({ run }).run, run)
    assert.equal(modelLabel(run.harness, model), `${family} 5.6`)
    assert.equal(defaultEffort(run.harness, model), 'medium')
    assert.equal(runModel(run.harness, model), model)
    assert.equal(isHarnessModel('pi', model), false)
    assert.equal(includedHarness(model), undefined)
    const previous = `claude-${family.toLowerCase()}-5-5`
    assert.equal(UpdateThread.parse({ run: { ...run, model: previous } }).run.model, previous)
  }
})

test("GPT-6.3 Astra is on Codex, and kept off Pi until Pi's catalog has it", async () => {
  const { HARNESS_MODELS } = await import('../dist/models.js')
  const ids = (harness) => HARNESS_MODELS[harness].map((m) => m.id)
  assert.ok(ids('codex').includes('gpt-6.3-astra'))
  assert.ok(!ids('pi').includes('gpt-6.3-astra'))
  assert.ok(ids('pi').includes('gpt-6.2-astra'))
})

test('Ultra and Persistent are offered, and run, only on the models that take them', async () => {
  const { effortLevels, modelEffort, antigravityModelId } = await import('../dist/models.js')
  const usual = ['low', 'medium', 'high', 'xhigh', 'max']
  assert.deepEqual(effortLevels('codex', 'gpt-6.3-astra'), [...usual, 'ultra', 'persistent'])
  assert.deepEqual(effortLevels('codex', 'gpt-6.2-sol'), usual)
  assert.deepEqual(effortLevels('claude_code', 'claude-opus-5-5'), usual)
  assert.deepEqual(effortLevels('claude_code', null), usual)
  // Antigravity's models take fewer levels, and the slider still shows the five.
  assert.deepEqual(effortLevels('antigravity', null), usual)
  // The thread's effort applies to every teammate: each runs the nearest its model takes.
  assert.equal(modelEffort('codex', 'gpt-6.3-astra', 'persistent'), 'persistent')
  assert.equal(modelEffort('codex', 'gpt-6.3-astra', 'ultra'), 'ultra')
  assert.equal(modelEffort('codex', 'gpt-6.2-sol', 'persistent'), 'max')
  assert.equal(modelEffort('claude_code', 'claude-opus-5-5', 'ultra'), 'max')
  assert.equal(modelEffort('claude_code', 'claude-unknown-9', 'persistent'), 'max')
  assert.equal(modelEffort('pi', null, 'persistent'), 'max')
  assert.equal(modelEffort('claude_code', 'claude-opus-5-5', 'high'), 'high')
  assert.ok(!antigravityModelId(null, 'persistent').endsWith('-persistent'))
})
