import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createBoatWindows,
  encodePowerShell,
  saveWindowsTemplate,
  windowsCommand,
} from '../src/boat/windows.js'

const decode = (encoded: string) => Buffer.from(encoded, 'base64').toString('utf16le')

test('a PowerShell script reaches Windows untouched by the shells on its way', () => {
  const script = `Write-Output "it's $env:USERNAME"; Get-ChildItem 'C:\\Program Files' | % { $_.Name }`
  const encoded = encodePowerShell(script)
  assert.match(encoded, /^[A-Za-z0-9+/]+=*$/, 'nothing bash, ssh or PowerShell would read')
  assert.equal(decode(encoded), `$ProgressPreference = 'SilentlyContinue'\n${script}`)
  assert.equal(
    windowsCommand(script),
    `winvm ssh powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
  )
})

/** boat's answer to a command that ran to its end. */
const ran = (exitCode: number, stdout = '', stderr = '') => ({
  ok: true,
  type: 'command',
  success: exitCode === 0,
  exitCode,
  stdout,
  stderr,
  timedOut: false,
})

type Asked = { method: string; path: string; body: any; headers: Headers }

/** A boat answering `answer`, recording what was asked. */
function boatAnswering(answer: (method: string, path: string, body: any) => object) {
  const asked: Asked[] = []
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v1', '')
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    asked.push({ method, path, body, headers: new Headers(init?.headers) })
    return new Response(JSON.stringify(answer(method, path, body)), {
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const windows = createBoatWindows({
    apiKey: 'key',
    basePath: 'https://boat.test/api/v1',
    send,
    hydrateWait: { forMs: 200, everyMs: 1 },
  })
  return { windows, asked, send }
}

const commandsOf = (asked: Asked[]) =>
  asked.filter((a) => a.method === 'POST' && a.path.endsWith('/commands')).map((a) => a.body)

test('a Windows machine is made from its template, then booted once its disk is all there', async () => {
  let gets = 0
  const { windows, asked } = boatAnswering((method, path) => {
    if (method === 'POST' && path === '/sandboxes')
      return { sandbox: { id: 'sb7', state: 'provisioning' } }
    if (method === 'GET' && path === '/sandboxes/sb7') {
      gets++
      // Ready at once; its template's files still copying in for the next two asks.
      return { sandbox: { id: 'sb7', state: 'ready', hydrated: gets > 3 } }
    }
    if (path.endsWith('/commands')) return ran(0, 'up', '')
    return { sandbox: { id: 'sb7', state: 'ready' } }
  })
  const steps: string[] = []
  const ref = await windows.create({
    template: 'bsh_shared-by-another-account',
    name: 'windows-test-1',
    key: 'windows-test-1-0',
    size: '8x16',
    onCreated: (made) => {
      steps.push(`created ${made.id}`)
    },
    onStep: (step) => steps.push(step),
  })
  assert.deepEqual(ref, { provider: 'boat', id: 'sb7' })
  assert.deepEqual(steps, ['created sb7', 'created', 'ready', 'hydrated', 'booted'])

  const made = asked.find((a) => a.method === 'POST' && a.path === '/sandboxes')!
  assert.deepEqual(made.body, {
    from: 'bsh_shared-by-another-account',
    noEnv: true,
    ttlSeconds: 7200,
    type: 'large',
  })
  assert.equal(made.headers.get('idempotency-key'), 'windows-test-1-0')
  assert.deepEqual(asked.find((a) => a.method === 'PATCH')!.body, { name: 'windows-test-1' })

  // Windows is booted only after boat said the disk was all there, and only once.
  const boots = commandsOf(asked)
  assert.equal(boots.length, 1)
  assert.match(boots[0].command, /^winvm up \d+$/)
  assert.ok(boots[0].timeoutSeconds <= 600, 'within boat’s limit for one command')
  const bootAt = asked.findIndex((a) => a.path.endsWith('/commands'))
  const lastGet = asked.findLastIndex((a) => a.method === 'GET')
  assert.ok(lastGet < bootAt)
  assert.equal(gets, 4)
})

test('a template keeps its own size unless one is asked, and no auto-stop when told none', async () => {
  const { windows, asked } = boatAnswering((method, path) =>
    path.endsWith('/commands') ? ran(0, '', '') : { sandbox: { id: 'sb8', state: 'ready' } },
  )
  await windows.create({ template: 'windows-11', name: 'w', key: 'k', autoStopSeconds: null })
  const made = asked.find((a) => a.method === 'POST' && a.path === '/sandboxes')!
  assert.deepEqual(made.body, { from: 'windows-11', noEnv: true, ttlSeconds: null })
})

test('a copy whose disk never finishes copying in is not booted', async () => {
  const { windows, asked } = boatAnswering((method, path) =>
    path.endsWith('/commands')
      ? ran(0, '', '')
      : { sandbox: { id: 'sb8', state: 'ready', hydrated: false } },
  )
  await assert.rejects(
    windows.create({ template: 'windows-11', name: 'w', key: 'k' }),
    /had not copied the template into sb8/,
  )
  assert.equal(commandsOf(asked).length, 0)
})

test('a Windows that does not come up fails with what winvm said', async () => {
  const { windows } = boatAnswering((method, path) =>
    path.endsWith('/commands')
      ? ran(1, '', 'winvm: Windows did not answer over SSH within 540s\n')
      : { sandbox: { id: 'sb8', state: 'ready' } },
  )
  await assert.rejects(
    windows.create({ template: 'windows-11', name: 'w', key: 'k' }),
    /Booting Windows failed \(1\): winvm: Windows did not answer over SSH within 540s/,
  )
})

test('a script runs in Windows encoded, for at most boat’s 600 seconds', async () => {
  const { windows, asked } = boatAnswering(() => ran(3, 'out', 'err'))
  const ref = { provider: 'boat', id: 'sb8' }
  const result = await windows.run(ref, 'exit 3', { timeoutSeconds: 3600 })
  assert.deepEqual(result, { exitCode: 3, stdout: 'out', stderr: 'err' })
  const [sent] = commandsOf(asked)
  assert.equal(sent.command, windowsCommand('exit 3'))
  assert.equal(sent.timeoutSeconds, 600)
  await windows.run(ref, 'Get-Date')
  assert.equal(commandsOf(asked)[1].timeoutSeconds, 300)
  await assert.rejects(
    windows.run({ provider: 'other', id: 'x' }, 'Get-Date'),
    /Not a boat machine/,
  )
})

test('a reset goes back to the template, then boots Windows', async () => {
  const { windows, asked } = boatAnswering(() => ran(0, '', ''))
  await windows.reset({ provider: 'boat', id: 'sb8' })
  assert.deepEqual(
    commandsOf(asked).map((c) => c.command.replace(/\d+$/, 'N')),
    ['winvm reset', 'winvm up N'],
  )
})

test('a template is saved once boat says it is ready, and a failed save says why', async () => {
  let asks = 0
  const asked: string[] = []
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v1', '')
    asked.push(`${init?.method ?? 'GET'} ${path} ${init?.body ?? ''}`)
    const status = path === '/named-snapshots' ? 'saving' : ++asks < 3 ? 'saving' : 'ready'
    return new Response(
      JSON.stringify({ snapshot: { name: 'windows-11', status, sizeBytes: 12 * 2 ** 30 } }),
      { headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  const saved = await saveWindowsTemplate({
    apiKey: 'key',
    basePath: 'https://boat.test/api/v1',
    send,
    sandboxId: 'sb7',
    name: 'windows-11',
    wait: { forMs: 200, everyMs: 1 },
  })
  assert.deepEqual(saved, { name: 'windows-11', sizeBytes: 12 * 2 ** 30 })
  assert.equal(asked[0], 'POST /named-snapshots {"sandboxId":"sb7","name":"windows-11"}')
  assert.equal(asked.length, 4)

  const failing = (async () =>
    new Response(
      JSON.stringify({ snapshot: { name: 'windows-11', status: 'failed', error: 'disk too big' } }),
      { headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    saveWindowsTemplate({
      apiKey: 'key',
      basePath: 'https://boat.test/api/v1',
      send: failing,
      sandboxId: 'sb7',
      name: 'windows-11',
      wait: { forMs: 200, everyMs: 1 },
    }),
    /could not save windows-11: disk too big/,
  )
})
