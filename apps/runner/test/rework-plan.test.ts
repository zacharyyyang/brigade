import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentEvent, ScheduleOperation, type ReworkPlan, type ThreadSpec } from '@brigade/contracts'
import { reportWithFiles } from '../src/harness/report-files.js'
import { childTools, startedThreadTools, type ScheduleCaller } from '../src/harness/tools.js'
import { instructions } from '../src/instructions.js'

const rework: ReworkPlan = {
  issue: 'import/header',
  method: 'decode UTF-8 BOM',
  basis: 'fixture-2',
  previous: 'Changing the delimiter did not restore the first column.',
  check: 'Compare the first column before and after decoding.',
}
const opts = { toolCallId: 'call-1', messages: [] } as never

test('new and continued assignments keep evidence in the tool event and the API operation', async () => {
  const sent: Parameters<ScheduleCaller>[0][] = []
  const send: ScheduleCaller = async (call) => {
    sent.push(call)
    return { ok: true }
  }
  const call: ScheduleCaller = (request) =>
    reportWithFiles(request, {
      send,
      read: async () => Buffer.from('fixture'),
      upload: async () => 'attachment-1',
    })
  const start = childTools(call, {
    child: false,
    tree: { level: 0, rootId: 'parent' },
  }).start_child!
  const message = startedThreadTools(call, { playbook: false, top: true }).message_thread!
  const begin = {
    title: 'Import',
    instructions: 'Fix the header.',
    files: ['/fixture.csv'],
    rework,
  }
  const follow = { threadId: 'child', text: 'Fix the header.', rework }
  await start.execute!(begin, opts)
  await message.execute!(follow, opts)
  assert.equal(sent.length, 2)
  for (const [i, tool] of [start, message].entries()) {
    const { input, operation, toolCallId, toolName } = sent[i]!
    const event = AgentEvent.parse({
      type: 'tool.started',
      at: '2026-12-23T00:00:00.000Z',
      toolCallId,
      toolName,
      input,
    })
    assert.ok(event.type === 'tool.started')
    assert.deepEqual(event.input, i === 0 ? begin : follow)
    assert.deepEqual(
      ScheduleOperation.parse(operation),
      i === 0
        ? { name: 'start_child', ...begin, wait: true, files: ['attachment-1'] }
        : { name: 'message_thread', ...follow },
    )
    const schema = (
      tool.inputSchema as { jsonSchema: { properties: { rework: { required: string[] } } } }
    ).jsonSchema
    assert.deepEqual(schema.properties.rework.required, Object.keys(rework))
  }
})

test('project handoffs preserve request IDs and the local rework plan together', async () => {
  const sent: Parameters<ScheduleCaller>[0][] = []
  const send: ScheduleCaller = async (call) => sent.push(call)
  const tools = startedThreadTools(send, { chat: true, top: false, playbook: false })
  assert.equal(tools.start_thread, undefined)
  const start = childTools(send, { child: false, chat: true, tree: { level: 0, rootId: 'lead' } })
  const requestIds = [3, 7]
  await start.start_child!.execute!(
    { title: 'Import', instructions: 'Check the header.', requestIds, rework },
    opts,
  )
  await tools.message_thread!.execute!(
    { threadId: 'child', text: 'Check again.', requestIds, rework },
    opts,
  )
  assert.equal(sent.length, 2)
  for (const [index, call] of sent.entries()) {
    const op = ScheduleOperation.parse(call.operation)
    assert.ok(op.name === 'start_child' || op.name === 'message_thread')
    assert.equal(op.name, index === 0 ? 'start_child' : 'message_thread')
    assert.deepEqual(op.requestIds, requestIds)
    assert.deepEqual(op.rework, rework)
  }
})

test('ordinary child messages carry no invented evidence', async () => {
  const input = { threadId: 'child', text: 'Thanks.' }
  for (const playbook of [false, true]) {
    const sent: Parameters<ScheduleCaller>[0][] = []
    const tools = startedThreadTools(async (call) => sent.push(call), { playbook })
    await tools.message_thread!.execute!(input, opts)
    assert.deepEqual(sent[0]!.operation, { name: 'message_thread', ...input })
    assert.deepEqual(sent[0]!.input, input)
  }
})

test('Chief uses the evidence before rework and distinguishes the three API responses', () => {
  const spec = {
    sessionId: 'parent',
    starter: true,
    origin: 'member',
    teammate: { id: 'chief', name: 'Chief', kind: 'chief', harness: 'codex', instructions: '' },
    connectors: [],
    fallbacks: [],
    harnesses: ['codex'],
    skills: [],
    items: [],
    projects: [],
    designSystems: [],
    library: 'read',
    libraryFolders: [],
  } as unknown as ThreadSpec
  const text = instructions(
    spec,
    { dir: '/memory', workspace: null, project: null, teammate: null },
    '/library',
    { ready: true },
  )
  assert.doesNotMatch(text, /Never exceed 2 rework rounds/)
  for (const marker of ['REWORK_ACTIVE', 'REWORK_REPLAN', 'REWORK_PAUSE', 'read_child', 'rework']) {
    assert.ok(text.includes(marker), marker)
  }
})
