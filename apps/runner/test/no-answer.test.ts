// A model that answers nothing, even once asked for its reply (an endpoint's model whose context
// the teammate's instructions and tools fill: a word of its thinking, then it stops). The turn
// fails, saying so, rather than ending with nothing for the person to read.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import type { AgentEvent, ThreadSpec } from '@brigade/contracts'
import { agentKey, HarnessThread } from '../src/harness/index.js'
import { createLocalSandboxSession } from '../src/harness/local-sandbox.js'
import { NO_ANSWER, NO_REPLY } from '../src/harness/replies.js'

type Emit = (part: Record<string, unknown>) => void

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0 },
}

/** A harness whose model thinks a word for each prompt, then writes `answers` (one per prompt). */
function scripted(prompts: string[], answers: (string | undefined)[]) {
  return {
    harnessId: 'pi',
    specificationVersion: 'harness-v1',
    builtinTools: {},
    supportsBuiltinToolApprovals: true,
    doStart: async ({ sessionId }: { sessionId: string }) => ({
      sessionId,
      isResume: false,
      doPromptTurn: async ({ emit, prompt }: { emit: Emit; prompt: unknown }) => {
        const answer = answers[prompts.length]
        prompts.push(String(prompt))
        emit({ type: 'stream-start', modelId: 'scripted' })
        emit({ type: 'reasoning-start', id: 'think' })
        emit({ type: 'reasoning-delta', id: 'think', delta: 'The' })
        emit({ type: 'reasoning-end', id: 'think' })
        if (answer) {
          emit({ type: 'text-start', id: 'r' })
          emit({ type: 'text-delta', id: 'r', delta: answer })
          emit({ type: 'text-end', id: 'r' })
        }
        emit({ type: 'finish-step', finishReason: { unified: 'stop', raw: 'stop' }, usage })
        return { submitToolResult: async () => {}, done: Promise.resolve() }
      },
      doContinueTurn: async () => ({ submitToolResult: async () => {}, done: Promise.resolve() }),
      doStop: async () => ({ type: 'resume-session', harnessId: 'pi', data: {} }),
      doDestroy: async () => {},
    }),
  }
}

async function turn(answers: (string | undefined)[], options: Partial<ThreadSpec> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-no-answer-'))
  const prompts: string[] = []
  const events: AgentEvent[] = []
  const spec = {
    sessionId: 'no-answer',
    starter: true,
    teammate: { id: 'riley', name: 'Riley', harness: 'pi', model: null, kind: 'teammate' },
    account: { id: 'acct', provider: 'claude_code', source: 'brigade' },
    connectors: [],
    fallbacks: [],
    effort: null,
    ...options,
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
  const sandbox = createLocalSandboxSession({
    id: 'no-answer',
    workingDirectory: dir,
    port: 0,
    env: {},
  })
  Object.assign(thread, {
    attach: async function (this: { live?: unknown; spec: ThreadSpec }) {
      if (this.live) return this.live
      const agent = new HarnessAgent({
        harness: scripted(prompts, answers) as never,
        tools: {},
        permissionMode: 'allow-all',
        sandboxConfig: { workDir: '.' },
      })
      const session = await agent.createSession({ sandboxSession: sandbox })
      this.live = {
        agent,
        session,
        sandbox,
        account: this.spec.account,
        credentials: { cleanup: async () => {} },
        harness: 'pi',
        made: agentKey(this.spec),
        tools: { digests: {}, changed: [] },
      }
      return this.live
    },
  })
  try {
    const outcome = await thread.run(
      { kind: 'prompt', text: 'Hello' },
      spec,
      new AbortController().signal,
    )
    return { outcome, prompts, events }
  } finally {
    await Promise.resolve(sandbox.destroy()).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
}

test('no answer, even once asked for it: the turn fails, saying the model returned none', async () => {
  const { outcome, prompts, events } = await turn([undefined, undefined])
  // Asked once, as before.
  assert.equal(prompts.length, 2)
  assert.match(prompts[1]!, new RegExp(NO_REPLY.slice(0, 40)))
  assert.deepEqual(outcome, { status: 'failed', error: NO_ANSWER })
  assert.deepEqual(
    events.filter((e) => e.type === 'error').map((e) => (e as { message: string }).message),
    [NO_ANSWER],
  )
  assert.equal(events.filter((e) => e.type === 'turn.completed').length, 0)
})

test('an answer once asked for it: the turn ends as usual', async () => {
  const { outcome, prompts, events } = await turn([undefined, 'Here it is'])
  assert.equal(prompts.length, 2)
  assert.deepEqual(outcome, { status: 'idle' })
  assert.equal(events.filter((e) => e.type === 'error').length, 0)
})

test('an answer at once: nothing asked, no error', async () => {
  const { outcome, prompts, events } = await turn(['Here it is'])
  assert.equal(prompts.length, 1)
  assert.deepEqual(outcome, { status: 'idle' })
  assert.equal(events.filter((e) => e.type === 'error').length, 0)
})

test('a local movie download gets one chance to deliver the library file', async () => {
  const link = '[Download](./trend-short.mp4)'
  const saved = '@[Videos/trend-short.mp4](document:file1)'
  const { prompts, events } = await turn([link, saved], { library: 'read_write' })
  assert.equal(prompts.length, 2)
  assert.match(prompts[1]!, /save_to_library/)
  assert.ok(events.some((e) => e.type === 'message.done' && e.text === saved))
  assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1)
  assert.equal(
    (
      await turn([link, link], {
        library: 'read',
        libraryFolders: [{ path: 'Videos', access: 'read_write' }],
      })
    ).prompts.length,
    2,
  )
  assert.equal((await turn([link], { library: 'read' })).prompts.length, 1)
  assert.equal((await turn([link], { library: 'read_write', private: true })).prompts.length, 1)
})
