import assert from 'node:assert/strict'
import { test } from 'node:test'
// Loaded on its own first, as a test or the runner may: no import cycle with models.js.
import {
  accountRuns,
  includedHarness,
  includedRuns,
  runningAccounts,
} from '../dist/included-runs.js'
import {
  INCLUDED_DEFAULT_MODEL,
  includedModel,
  isHarnessModel,
  loginOf,
  modelLabel,
} from '../dist/index.js'

// AI included's account on the workspace's cloud computer (docs/included-ai.md).
const included = { id: 'inc', provider: 'openrouter', included: true }
const claude = { id: 'claude', provider: 'claude_code' }
const chatgpt = { id: 'chatgpt', provider: 'codex' }
const openrouter = { id: 'key', provider: 'openrouter' }

test('GLM stays the default, and every included model is one a teammate can pick', () => {
  assert.equal(INCLUDED_DEFAULT_MODEL, 'openrouter/z-ai/glm-5.3')
  assert.ok(isHarnessModel('claude_code', 'claude-haiku-5-5'))
  assert.ok(isHarnessModel('codex', 'gpt-6-luna'))
  assert.ok(isHarnessModel('pi', 'openrouter/google/gemini-3.8-flash'))
  assert.equal(
    modelLabel('pi', 'openrouter/google/gemini-3.8-flash'),
    'Gemini 3.8 Flash (OpenRouter)',
  )
  assert.equal(loginOf('pi', 'openrouter/google/gemini-3.8-flash'), 'openrouter')
})

test('each included model runs on its own harness: native ids on Claude Code and Codex', () => {
  assert.ok(includedModel('claude-haiku-5-5'), 'includedModel takes the native Claude id')
  assert.ok(includedModel('gpt-6-luna'), 'includedModel takes the native GPT id')
  assert.equal(includedHarness('claude-haiku-5-5'), 'claude_code')
  assert.equal(includedHarness('gpt-6-luna'), 'codex')
  assert.equal(includedHarness('openrouter/google/gemini-3.8-flash'), 'pi')
  assert.equal(includedHarness('openrouter/z-ai/glm-5.3'), 'pi')
  assert.equal(includedHarness('openrouter/moonshotai/kimi-k3.1-pro'), 'pi')
  assert.equal(includedHarness('openrouter/deepseek/deepseek-v4.1-flash'), 'pi')
  // Not included: a frontier model, and an id no harness lists.
  assert.equal(includedHarness('claude-opus-5-5'), undefined)
  assert.equal(includedHarness('gpt-6.2-sol'), undefined)
  assert.equal(includedHarness('openrouter/anthropic/claude-opus-5.5'), undefined)
  assert.equal(includedHarness(null), undefined)
})

test('the included account runs only its models, each on its harness', () => {
  assert.ok(accountRuns(included, 'claude_code', 'claude-haiku-5-5'))
  assert.ok(accountRuns(included, 'codex', 'gpt-6-luna'))
  assert.ok(accountRuns(included, 'pi', 'openrouter/google/gemini-3.8-flash'))
  assert.ok(accountRuns(included, 'pi', INCLUDED_DEFAULT_MODEL))
  // Defaults: Claude Code's is the account's own model, Codex's GPT-6.2, Pi's Opus.
  assert.ok(!accountRuns(included, 'claude_code', null))
  assert.ok(!accountRuns(included, 'codex', null))
  assert.ok(!accountRuns(included, 'pi', null))
  // A model on another harness than its own, or one it does not run.
  assert.ok(!accountRuns(included, 'pi', 'claude-haiku-5-5'))
  assert.ok(!accountRuns(included, 'pi', 'gpt-6-luna'))
  assert.ok(!accountRuns(included, 'claude_code', 'claude-sonnet-5-5'))
  assert.ok(!accountRuns(included, 'codex', 'gpt-6.2-sol'))
  assert.ok(!accountRuns(included, 'pi', 'openrouter/x-ai/grok-4.7'))
  assert.ok(!accountRuns(included, 'antigravity', 'gemini-3.8-flash'))
  assert.ok(!includedRuns('openrouter', INCLUDED_DEFAULT_MODEL))
  // Other accounts as before: by login.
  assert.ok(accountRuns(claude, 'claude_code', 'claude-haiku-5-5'))
  assert.ok(accountRuns(claude, 'pi', 'claude-haiku-5-5'))
  assert.ok(!accountRuns(claude, 'codex', 'gpt-6-luna'))
  assert.ok(accountRuns(openrouter, 'pi', 'openrouter/x-ai/grok-4.7'))
  assert.ok(!accountRuns(openrouter, 'claude_code', 'claude-haiku-5-5'))
})

test("a person's own Claude or ChatGPT account comes first; the included one stands in without", () => {
  const ids = (accounts, harness, model) =>
    runningAccounts(accounts, harness, model).map((a) => a.id)
  assert.deepEqual(ids([included, claude], 'claude_code', 'claude-haiku-5-5'), ['claude'])
  assert.deepEqual(ids([included], 'claude_code', 'claude-haiku-5-5'), ['inc'])
  assert.deepEqual(ids([included, chatgpt], 'codex', 'gpt-6-luna'), ['chatgpt'])
  assert.deepEqual(ids([included], 'codex', 'gpt-6-luna'), ['inc'])
  // No account at all for a model it does not run: no personal account is faked.
  assert.deepEqual(ids([included], 'claude_code', null), [])
  assert.deepEqual(ids([included], 'codex', 'gpt-6.2-sol'), [])
  // On Pi, one OpenRouter account among the others, for its models only.
  assert.deepEqual(ids([included, openrouter], 'pi', INCLUDED_DEFAULT_MODEL), ['inc', 'key'])
  assert.deepEqual(ids([included, openrouter], 'pi', 'openrouter/x-ai/grok-4.7'), ['key'])
})
