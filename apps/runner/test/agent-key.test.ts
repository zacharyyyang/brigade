import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ThreadSpec } from '@brigade/contracts'
import { agentKey, machineToolsInView } from '../src/harness/index.js'

// A live session is made anew when its agent's key changes (HarnessThread.run parks it): its
// tools, and its instructions, written only as a session starts. Whether an account can be used
// is in those instructions ("Accounts you cannot use now"), so it is in the key, even where the
// account's tools stay the same.
const grant = (extra: Record<string, unknown> = {}) => ({
  connectionId: 'c1',
  kind: 'openrouter',
  label: 'OpenRouter',
  externalAccount: 'Personal account',
  scope: 'read_write',
  operations: [],
  ...extra,
})
const key = (...connectors: ReturnType<typeof grant>[]) =>
  agentKey({ connectors, effort: null } as unknown as ThreadSpec)

test("an account's availability changing makes the session anew, its tools the same", () => {
  // An MCP server down one turn, refusing the account the next: no tools either way.
  assert.notEqual(
    key(grant({ unavailable: 'unreachable' })),
    key(grant({ unavailable: 'signed_out' })),
  )
  // Brigade's own connector, its tools listed whatever its state: reconnected.
  const gmail = grant({ kind: 'gmail', operations: [{ name: 'gmail_search' }] })
  assert.notEqual(key({ ...gmail, unavailable: 'signed_out' }), key(gmail))
  // A usable account's key is as it was before availability: a runner update parks nothing.
  assert.equal(key(grant()), JSON.stringify([null, [['c1', 'read_write', []]], undefined]))
})

test('a machine of its own for the thread makes the session anew; none keeps the key as before', () => {
  const spec = (machine?: boolean) =>
    agentKey({
      connectors: [],
      effort: null,
      ...(machine ? { machine } : {}),
    } as unknown as ThreadSpec)
  // Its tools (run_on_machine, machine_run) and its instructions come with it.
  assert.notEqual(spec(true), spec(false))
  assert.equal(spec(false), JSON.stringify([null, [], undefined]))
})

test('in a thread with a machine of its own, run_on_machine is always in view; elsewhere nothing changes', () => {
  assert.deepEqual(machineToolsInView({ machine: true }, {}), ['run_on_machine'])
  assert.deepEqual(machineToolsInView({ machine: false }, {}), [])
  // No machine tools on this runner (a member's own machine): nothing to show.
  assert.deepEqual(machineToolsInView({ machine: true }, undefined), [])
})

test('a teammate moved to another harness gets a new agent; Claude Code keeps its key as before', () => {
  const spec = (harness: string) =>
    agentKey({ connectors: [], effort: null, teammate: { harness } } as unknown as ThreadSpec)
  assert.notEqual(spec('pi'), spec('claude_code'))
  assert.notEqual(spec('pi'), spec('codex'))
  assert.notEqual(spec('codex'), spec('claude_code'))
  assert.equal(spec('claude_code'), JSON.stringify([null, [], undefined]))
})

test('a model picked for the thread makes the session anew; none keeps the key as before', () => {
  const spec = (model: string | null) =>
    agentKey({ connectors: [], effort: null, model } as unknown as ThreadSpec)
  assert.notEqual(spec('claude-haiku-5-5'), spec(null))
  assert.notEqual(spec('claude-haiku-5-5'), spec('claude-sonnet-5-5'))
  assert.equal(spec(null), JSON.stringify([null, [], undefined]))
})
