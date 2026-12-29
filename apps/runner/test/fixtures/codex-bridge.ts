import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, delimiter } from 'node:path'
import { HarnessAgent } from '@ai-sdk/harness/agent'
import { createCodex } from '@ai-sdk/harness-codex'
import { createLocalSandboxSession, freePort } from '../../src/harness/local-sandbox.js'
import { toNative, WINDOWS } from '../../src/windows.js'
import { fakeNativeProgram } from './native-program.js'

// Runs of the Codex bridge (patched) with a stand-in for `codex app-server`: what the bridge
// asks Codex, without Codex. The stand-in answers each request, plays one turn that says
// FAKE_CODEX_REPLY, and writes every request it got to FAKE_CODEX_RECORD. With FAKE_CODEX_CALL
// ({ tool, arguments }), its first turn calls that dynamic tool first, as Codex does from a
// script it runs, and goes on once the bridge answers (written down as `tool/answered`).

const require = createRequire(import.meta.url)
const packageDir = (name: string) => dirname(require.resolve(`${name}/package.json`))

/** The stand-in: JSON-RPC over stdio, a line per message, as the bridge's client speaks it. */
const FAKE_APP_SERVER = `import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const permissions = { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' }, model: 'fake-model' }
// FAKE_CODEX_EXIT: what it writes to stderr before it exits, with code 1, before any answer.
if (process.env.FAKE_CODEX_EXIT) {
  process.stderr.write(process.env.FAKE_CODEX_EXIT)
  process.exit(1)
}
let called = false
const finishTurn = (threadId) => {
  const turn = { id: 'turn-1' }
  const item = { type: 'agentMessage', id: 'message-1', text: process.env.FAKE_CODEX_REPLY ?? 'done' }
  send({ method: 'item/started', params: { threadId, turnId: 'turn-1', item: { ...item, text: '' } } })
  send({ method: 'item/completed', params: { threadId, turnId: 'turn-1', item } })
  send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } })
}
let afterCall = () => {}
// How the bridge started it: its --config overrides, before any request.
appendFileSync(process.env.FAKE_CODEX_RECORD, JSON.stringify({ method: 'process/start', params: process.argv.slice(2) }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  // The bridge's answer to the tool call the stand-in made (FAKE_CODEX_CALL).
  if (message.method === undefined) {
    appendFileSync(process.env.FAKE_CODEX_RECORD, JSON.stringify({ method: 'tool/answered', params: message.result ?? message.error ?? null }) + '\\n')
    return afterCall()
  }
  appendFileSync(process.env.FAKE_CODEX_RECORD, JSON.stringify({ method: message.method, params: message.params ?? null }) + '\\n')
  const answer = (result) => send({ id: message.id, result })
  switch (message.method) {
    case 'thread/list':
      return answer({ data: process.env.FAKE_CODEX_EMPTY === '1' ? [] : [{ id: 'main-thread' }], nextCursor: null })
    case 'thread/fork':
      return answer({ thread: { id: 'forked-thread' }, ...permissions })
    case 'thread/start':
    case 'thread/resume':
      return answer({ thread: { id: message.params?.threadId ?? 'new-thread' }, ...permissions })
    case 'turn/start': {
      const threadId = message.params.threadId
      answer({ turn: { id: 'turn-1' } })
      const turn = { id: 'turn-1' }
      send({ method: 'turn/started', params: { threadId, turn } })
      if (process.env.FAKE_CODEX_CALL && !called) {
        called = true
        const call = JSON.parse(process.env.FAKE_CODEX_CALL)
        afterCall = () => finishTurn(threadId)
        send({ id: 'tool-call-1', method: 'item/tool/call', params: { threadId, turnId: 'turn-1', callId: 'call-1', tool: call.tool, arguments: call.arguments } })
        return
      }
      finishTurn(threadId)
      return
    }
    // A dev server the turn left running (FAKE_CODEX_TERMINAL=1): listed for good.
    case 'thread/backgroundTerminals/list':
      return answer({ data: process.env.FAKE_CODEX_TERMINAL === '1' ? [{ id: 'dev-server' }] : [] })
    default:
      return answer({})
  }
})
`

/** What the bootstrap's pnpm install would put there: the bridge's own ws, and the stand-in. */
export async function fakeInstall(dir: string) {
  const modules = join(dir, 'node_modules')
  const codex = join(modules, '@openai', 'codex')
  await mkdir(join(codex, 'bin'), { recursive: true })
  await writeFile(
    join(codex, 'package.json'),
    JSON.stringify({ name: '@openai/codex', type: 'module', bin: { codex: 'bin/codex.js' } }),
  )
  await writeFile(join(codex, 'bin', 'codex.js'), FAKE_APP_SERVER)
  await fakeNativeProgram(dir, '@openai/codex')
  await symlink(packageDir('ws'), join(modules, 'ws'), 'junction')
}

/** One turn through the Codex bridge: its text, and the requests the stand-in got, in order. */
export async function codexBridgeTurn(options: {
  env: Record<string, string>
  mcpServers?: Record<string, unknown>
  activeTools?: never[]
  /** The session it resumes, as the harness saved it. */
  resumeFrom?: unknown
}): Promise<{
  text: string
  /** The error the turn ended on, if it did. */
  error?: string
  requests: { method: string; params: any }[]
  work: string
}> {
  const home = await mkdtemp(join(tmpdir(), 'codex-bridge-'))
  const record = join(home, 'record.jsonl')
  const work = join(home, 'work')
  await mkdir(work)
  const sandbox = createLocalSandboxSession({
    id: 'codex-bridge-test',
    workingDirectory: work,
    port: await freePort(),
    env: {
      // Windows needs its own variables (SystemRoot…) for node to start.
      ...(WINDOWS ? (process.env as Record<string, string>) : {}),
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
      HOME: home,
      // Node's homedir() on Windows.
      USERPROFILE: home,
      CODEX_HOME: join(home, '.codex'),
      FAKE_CODEX_RECORD: record,
      ...options.env,
    },
  })
  const run = sandbox.run
  const bootstrapRun: typeof run = async (input) => {
    if (input.command.startsWith('pnpm install')) {
      await fakeInstall(toNative(input.workingDirectory ?? '.', work))
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    return run(input)
  }
  const restricted = { ...sandbox.restricted(), run: bootstrapRun }
  const session = { ...sandbox, run: bootstrapRun, restricted: () => restricted }
  const agent = new HarnessAgent({
    harness: createCodex({ auth: {}, mcpServers: options.mcpServers }),
    activeTools: options.activeTools,
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  try {
    const harnessSession = await agent.createSession({
      sandboxSession: session,
      ...(options.resumeFrom ? { resumeFrom: options.resumeFrom as never } : {}),
    })
    const result = await agent.stream({ session: harnessSession, prompt: 'hello' })
    let text = ''
    let error: string | undefined
    for await (const part of result.fullStream) {
      const { type } = part as { type: string }
      if (type === 'text-delta') text += (part as { text: string }).text
      if (type === 'error') error = JSON.stringify((part as { error: unknown }).error)
    }
    await harnessSession.destroy()
    const lines = (await readFile(record, 'utf8').catch(() => '')).trim().split('\n')
    return {
      text,
      ...(error ? { error } : {}),
      requests: lines.filter(Boolean).map((line) => JSON.parse(line)),
      work: resolve(work),
    }
  } finally {
    await sandbox.destroy()
    await rm(home, { recursive: true, force: true })
  }
}
