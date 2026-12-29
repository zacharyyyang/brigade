import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as fs from 'node:fs'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { compileFunction } from 'node:vm'

type EventFile = {
  opened: Promise<unknown>
  write: (line: string) => void
  close: () => Promise<void>
}

// Test the actual self-contained programs delivered to the SDK bootstrap, not
// the companion @ai-sdk/harness/bridge export or the developer's live bridge.
async function writer(asset: URL, t: TestContext) {
  const src = await readFile(asset, 'utf8')
  const begin = src.indexOf('function openBridgeEventLog(')
  const end = src.indexOf('async function runBridge(options)', begin)
  assert.ok(begin >= 0 && end > begin)
  const streams: WriteStream[] = []
  const failures: NodeJS.ErrnoException[] = []
  const dir = await mkdtemp(join(tmpdir(), 'brigade-log-test-'))
  const path = join(dir, 'event-log.ndjson')
  const files: EventFile[] = []
  t.after(async () => {
    for (const file of files) await file.close()
    const names = await readdir(dir)
    if (names.includes('event-log.ndjson')) await unlink(path)
    await rmdir(dir)
  })
  const factory = compileFunction(
    src.slice(begin, end) + '\nreturn { openBridgeEventLog, bindBridgeEvent }',
    ['createWriteStream', 'onceEventFile'],
  )
  const { openBridgeEventLog: open, bindBridgeEvent: bind } = factory(
    (...args: Parameters<typeof createWriteStream>) => {
      const stream = createWriteStream(...args)
      streams.push(stream)
      return stream
    },
    once,
  ) as {
    openBridgeEventLog: (path: string, fail: (error: NodeJS.ErrnoException) => void) => EventFile
    bindBridgeEvent: (
      active: () => boolean,
      report: (failure: { message: string; error: Error }) => void,
      send: (line: string) => void,
    ) => (line: string) => void
  }
  function start(target: string) {
    const file = open(target, (error) => failures.push(error))
    files.push(file)
    return file
  }
  return { path, dir, streams, failures, start, bind }
}

for (const [adapter, asset] of [
  ['codex', new URL('./bridge/index.mjs', import.meta.resolve('@ai-sdk/harness-codex'))],
  [
    'claude-code',
    new URL('./bridge/index.mjs', import.meta.resolve('@ai-sdk/harness-claude-code')),
  ],
  ['acp', new URL('./bridge/index.mjs', import.meta.resolve('@ai-sdk/harness-acp'))],
  ['acp-v1', new URL('./v1/bridge/index.mjs', import.meta.resolve('@ai-sdk/harness-acp'))],
] as const) {
  test(adapter + ' publishes rapid status changes in order without a partial file', async (t) => {
    const { dir } = await writer(asset, t)
    const path = join(dir, 'bridge-meta.json')
    const src = await readFile(asset, 'utf8')
    const begin = src.indexOf('function publishBridgeMeta(')
    const end = src.indexOf('async function runBridge(options)', begin)
    assert.ok(begin >= 0 && end > begin)
    const create = compileFunction(src.slice(begin, end) + '\nreturn publishBridgeMeta', [
      'bridgeStateFs',
    ]) as (io: typeof fs) => (path: string, state: { state: string; pid: number }) => void
    const publish = create(fs)
    const done = { state: 'done', pid: process.pid }
    for (let i = 0; i < 24; i++) {
      publish(path, { ...done, state: 'running' })
      publish(path, done)
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), done)
    }
    const failure = Object.assign(new Error('rename failed'), { code: 'ENOSPC' })
    const blocked = create({
      ...fs,
      renameSync() {
        throw failure
      },
    })
    assert.throws(
      () => blocked(path, { ...done, state: 'waiting' }),
      (err) => err === failure,
    )
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), done)
    assert.deepEqual(await readdir(dir), ['bridge-meta.json'])
    await unlink(path)
  })

  test(
    adapter + ' uses one stream per turn, visible while open and drained before replay',
    async (t) => {
      const { path, streams, failures, start } = await writer(asset, t)
      const lines = Array.from({ length: 1000 }, (_, seq) =>
        JSON.stringify({ seq, text: '中文 😀\n' + 'x'.repeat(200) }),
      )
      const first = start(path)
      await first.opened
      const stream = streams[0]!
      let closes = 0
      stream.on('close', () => closes++)
      for (const line of lines.slice(0, 500)) first.write(line)
      await new Promise<void>((resolve, reject) => {
        stream.write('', (error) => (error ? reject(error) : resolve()))
      })
      assert.equal(stream.closed, false)
      assert.equal(await readFile(path, 'utf8'), lines.slice(0, 500).join('\n') + '\n')
      for (const line of lines.slice(500)) first.write(line)
      await Promise.all([first.close(), first.close()])
      assert.equal(stream.closed, true)
      assert.equal(closes, 1)
      assert.equal(streams.length, 1)
      assert.equal(await readFile(path, 'utf8'), lines.join('\n') + '\n')
      assert.throws(() => first.write('late'), /not writable/)

      const second = start(path)
      await second.opened
      assert.equal(await readFile(path, 'utf8'), '')
      second.write('{"seq":1000}')
      await second.close()
      assert.equal(await readFile(path, 'utf8'), '{"seq":1000}\n')
      assert.equal(streams.length, 2)
      assert.ok(streams.every((entry) => entry.closed))
      assert.deepEqual(failures, [])
    },
  )

  test(adapter + ' rejects late callbacks before they can enter a replacement log', async (t) => {
    const { path, start, bind } = await writer(asset, t)
    const rejected: string[] = []
    const sent: string[] = []
    let active = 1
    let current = start(path)
    await current.opened
    const handler = (owner: number) =>
      bind(
        () => active === owner,
        (event) => rejected.push(event.error.message),
        (value) => {
          current.write(value)
          sent.push(value)
        },
      )
    const old = handler(1)
    old('{"turn":1}')
    await current.close()
    active = 2
    current = start(path)
    await current.opened
    const next = handler(2)
    next('{"turn":2}')
    old('{"turn":1,"late":true}')
    await current.close()
    assert.deepEqual(sent, ['{"turn":1}', '{"turn":2}'])
    assert.deepEqual(rejected, ['The producing turn is no longer active.'])
    assert.equal(await readFile(path, 'utf8'), '{"turn":2}\n')
  })

  test(adapter + ' reports a failed open without starting a replacement writer', async (t) => {
    const { dir, streams, failures, start } = await writer(asset, t)
    const file = start(join(dir, 'missing', 'event-log.ndjson'))
    await assert.rejects(file.opened, { code: 'ENOENT' })
    await file.close()
    assert.deepEqual(
      failures.map((error) => error.code),
      ['ENOENT'],
    )
    assert.equal(streams.length, 1)
    assert.equal(streams[0]!.closed, true)
    assert.deepEqual(await readdir(dir), [])
  })

  test(adapter + ' surfaces a write failure once and closes the original stream', async (t) => {
    const { path, streams, failures, start } = await writer(asset, t)
    const file = start(path)
    await file.opened
    const error = Object.assign(new Error('simulated write failure'), { code: 'ENOSPC' })
    streams[0]!.destroy(error)
    await file.close()
    assert.deepEqual(failures, [error])
    assert.equal(streams.length, 1)
    assert.ok(streams[0]!.closed)
    assert.throws(() => file.write('after error'), /not writable/)
  })
}
