// A Codex teammate on Default runs GPT-6.2 Sol, which ChatGPT's Free and Go plans do not have in
// Codex: every turn failed at once ("The 'gpt-6.2-sol' model is not supported when using Codex
// with a ChatGPT account"), a new member's first messages among them. Such an account runs GPT-6
// Luna instead, known from its plan or from that refusal, after which the turn runs again on it
// without showing the refusal. The harness is scripted, the session the runner's own
// (HarnessThread), as in lost-session.test.ts.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import {
  type AgentEvent,
  CODEX_DEFAULT_MODEL,
  CODEX_SMALL_PLAN_MODEL,
  type ThreadSpec,
} from '@brigade/contracts'
import {
  codexDefaultFor,
  forgetCodexPlans,
  modelRefused,
  refusedDefault,
  rememberCodexPlan,
} from '../src/codex-plan.js'
import { forgetIdentityReads, reportIdentity } from '../src/account-identity.js'
import { EventMapper } from '../src/harness/events.js'
import { agentKey, HarnessThread } from '../src/harness/index.js'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'

afterEach(() => {
  forgetCodexPlans()
  forgetIdentityReads()
})

/** Codex's own words for a Go account asked for GPT-6.2 Sol (a thread's error, Nov 30). */
const REFUSED = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."

type Emit = (part: Record<string, unknown>) => void

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0 },
}

test("the account's plan picks the model a Codex teammate on Default runs", () => {
  assert.equal(codexDefaultFor('plus'), CODEX_DEFAULT_MODEL)
  assert.equal(codexDefaultFor(undefined), CODEX_DEFAULT_MODEL)
  rememberCodexPlan('go', 'go')
  rememberCodexPlan('free', 'free')
  rememberCodexPlan('plus', 'plus')
  rememberCodexPlan('unsaid', undefined)
  assert.equal(codexDefaultFor('go'), CODEX_SMALL_PLAN_MODEL)
  assert.equal(codexDefaultFor('free'), CODEX_SMALL_PLAN_MODEL)
  assert.equal(codexDefaultFor('plus'), CODEX_DEFAULT_MODEL)
  assert.equal(codexDefaultFor('unsaid'), CODEX_DEFAULT_MODEL)
  // Upgraded to Plus: the default again.
  rememberCodexPlan('go', 'plus')
  assert.equal(codexDefaultFor('go'), CODEX_DEFAULT_MODEL)
  // Refused, whatever its plan says after.
  refusedDefault('plus')
  rememberCodexPlan('plus', 'plus')
  assert.equal(codexDefaultFor('plus'), CODEX_SMALL_PLAN_MODEL)
})

test('the plan Codex names after a turn is the one the next turn goes by', async () => {
  const account = { id: 'acct-go', provider: 'codex', source: 'machine' } as const
  await reportIdentity(
    account,
    () => true,
    async () => ({ email: 'a@example.com', plan: 'go' }),
  )
  assert.equal(codexDefaultFor('acct-go'), CODEX_SMALL_PLAN_MODEL)
})

test('the refusal is recognised, held back from the thread, and nothing else is', () => {
  assert.ok(modelRefused(REFUSED))
  assert.equal(modelRefused('stream disconnected before completion'), false)
  const events: AgentEvent[] = []
  const mapper = new EventMapper((event) => events.push(event))
  mapper.map({ type: 'error', error: REFUSED } as never)
  assert.equal(mapper.refusedModel, true)
  assert.equal(mapper.error, REFUSED)
  assert.deepEqual(
    events.filter((e) => e.type === 'error'),
    [],
  )
})

/**
 * Codex as a thread sees it: a session made on a model the account refuses fails its turn as Codex
 * does, one made on another answers. `models` is the model each session was made with.
 */
function scriptedCodex(
  models: string[],
  refuses: (model: string) => boolean,
  /** Runs as a refused turn starts: another thread's refusal, say. */
  onRefusal: () => void = () => {},
) {
  return {
    harnessId: 'scripted',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: true,
    doStart: async ({ sessionId }: { sessionId: string }) => {
      const model = models.at(-1)!
      return {
        sessionId,
        isResume: false,
        doPromptTurn: async ({ emit }: { emit: Emit }) => {
          emit({ type: 'stream-start', modelId: model })
          if (refuses(model)) {
            onRefusal()
            emit({ type: 'error', error: REFUSED.replace('gpt-6.2-sol', model) })
            return { submitToolResult: async () => {}, done: Promise.resolve() }
          }
          emit({ type: 'text-start', id: 'r' })
          emit({ type: 'text-delta', id: 'r', delta: `Done on ${model}` })
          emit({ type: 'text-end', id: 'r' })
          emit({ type: 'finish-step', finishReason: { unified: 'stop', raw: 'stop' }, usage })
          return { submitToolResult: async () => {}, done: Promise.resolve() }
        },
        doContinueTurn: async () => ({
          submitToolResult: async () => {},
          done: Promise.resolve(),
        }),
        doStop: async () => undefined,
        doDestroy: async () => {},
      }
    },
  }
}

async function setup(
  model: string | null,
  refuses: (model: string) => boolean,
  onRefusal?: () => void,
) {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-codex-plan-'))
  const events: AgentEvent[] = []
  const spec = {
    sessionId: 'codex-plan',
    starter: true,
    teammate: { id: 'chief', name: 'Chief', harness: 'codex', model, kind: 'teammate' },
    account: { id: 'go-account', provider: 'codex', source: 'machine' },
    connectors: [],
    fallbacks: [],
  } as unknown as ThreadSpec
  const thread = new HarnessThread(
    spec,
    dir,
    dir,
    (event) => events.push(event),
    async () => ({ output: null, attachments: [] }),
    async () => null,
    {} as never,
  )
  /** The model each new agent was made with, as createAgent's withModel would. */
  const models: string[] = []
  const agent = new HarnessAgent({
    harness: scriptedCodex(models, refuses, onRefusal) as never,
    tools: {},
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandboxes: ReturnType<typeof createLocalSandboxSession>[] = []
  Object.assign(thread, {
    attach: async function (this: { live?: unknown }) {
      if (this.live) return this.live
      const made = model ?? codexDefaultFor(spec.account.id)
      models.push(made)
      const sandbox = createLocalSandboxSession({
        id: `codex-plan-${sandboxes.length}`,
        workingDirectory: dir,
        port: 0,
        env: {},
      })
      sandboxes.push(sandbox)
      const session = await agent.createSession({ sandboxSession: sandbox })
      this.live = {
        agent,
        session,
        sandbox,
        account: spec.account,
        credentials: { cleanup: async () => {} },
        // As the real one: the key the spec gives as the agent is made.
        made: agentKey(spec),
        harness: 'codex',
        model: made,
        tools: { digests: {}, changed: [] },
      }
      return this.live
    },
  })
  const run = (text: string) =>
    thread.run({ kind: 'prompt', text }, spec, new AbortController().signal)
  const done = async () => {
    for (const sandbox of sandboxes) await Promise.resolve(sandbox.destroy()).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
  return { run, events, models, done }
}

const errors = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === 'error' ? [e.message] : []))

test('refused on Default, the turn runs again on the small plans’ model, and the next starts there', async () => {
  const { run, events, models, done } = await setup(null, (m) => m === CODEX_DEFAULT_MODEL)
  try {
    assert.deepEqual(await run('www.example.com'), { status: 'idle' })
    assert.deepEqual(models, [CODEX_DEFAULT_MODEL, CODEX_SMALL_PLAN_MODEL])
    assert.deepEqual(errors(events), [])
    assert.ok(
      events.some(
        (e) => e.type === 'message.done' && e.text.includes(`Done on ${CODEX_SMALL_PLAN_MODEL}`),
      ),
    )
    assert.deepEqual(await run('And the quotes?'), { status: 'idle' })
    assert.deepEqual(models, [CODEX_DEFAULT_MODEL, CODEX_SMALL_PLAN_MODEL])
  } finally {
    await done()
  }
})

test('a model the person picked fails the turn as Codex said, and is not swapped', async () => {
  const { run, events, models, done } = await setup(CODEX_DEFAULT_MODEL, () => true)
  try {
    const outcome = await run('www.example.com')
    assert.equal(outcome.status, 'failed')
    assert.deepEqual(models, [CODEX_DEFAULT_MODEL])
    assert.deepEqual(errors(events), [REFUSED])
  } finally {
    await done()
  }
})

test('refused on the small plans’ model too, the turn fails once, saying so', async () => {
  const { run, events, models, done } = await setup(null, () => true)
  try {
    const outcome = await run('www.example.com')
    assert.equal(outcome.status, 'failed')
    assert.deepEqual(models, [CODEX_DEFAULT_MODEL, CODEX_SMALL_PLAN_MODEL])
    assert.deepEqual(errors(events), [REFUSED.replace('gpt-6.2-sol', CODEX_SMALL_PLAN_MODEL)])
  } finally {
    await done()
  }
})

test('refused on the default while another thread marked the account, the turn still runs again', async () => {
  // Two threads on one Go account start on GPT-6.2 Sol; the other's refusal marks the account
  // first. This session ran the default all the same, so it is run again too.
  const { run, events, models, done } = await setup(
    null,
    (m) => m === CODEX_DEFAULT_MODEL,
    () => refusedDefault('go-account'),
  )
  try {
    assert.deepEqual(await run('www.example.com'), { status: 'idle' })
    assert.deepEqual(models, [CODEX_DEFAULT_MODEL, CODEX_SMALL_PLAN_MODEL])
    assert.deepEqual(errors(events), [])
  } finally {
    await done()
  }
})

test("an agent made on the default is made anew once its account is known to need the small plans' model", () => {
  const spec = (harness: string, model: string | null) =>
    ({
      teammate: { harness, model },
      account: { id: 'acct', provider: 'codex', source: 'machine' },
      connectors: [],
      suggestions: false,
    }) as unknown as ThreadSpec
  const before = [
    agentKey(spec('codex', null)),
    agentKey(spec('codex', CODEX_DEFAULT_MODEL)),
    agentKey(spec('claude_code', null)),
  ]
  rememberCodexPlan('acct', 'go')
  assert.notEqual(agentKey(spec('codex', null)), before[0])
  // A model the person picked, and other harnesses, keep their agent.
  assert.equal(agentKey(spec('codex', CODEX_DEFAULT_MODEL)), before[1])
  assert.equal(agentKey(spec('claude_code', null)), before[2])
})
