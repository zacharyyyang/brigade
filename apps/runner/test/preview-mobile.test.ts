// A mobile app's preview (docs/devices.md): its dev server is the preview, and once it answers the
// app opens on a device in the thread's Device view, for a thread whose starter has simulators.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AgentEvent, DeviceInfo, PreviewDevice } from '@brigade/contracts'
import type { PreviewDevices } from '../src/preview-device.js'

const home = await mkdtemp(join(tmpdir(), 'brigade-preview-mobile-'))
process.env.BRIGADE_HOME = home
delete process.env.BRIGADE_CLOUD
// start_preview waits this long for the app on its device, then leaves it going.
process.env.BRIGADE_PREVIEW_DEVICE_WAIT_MS = '1000'

const { Previews } = await import('../src/previews.js')

test.after(() => rm(home, { recursive: true, force: true, maxRetries: 20 }))

async function freePort() {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as { port: number }
  await new Promise((done) => server.close(done))
  return port
}

const device: DeviceInfo = {
  deviceId: 'SIM-1',
  platform: 'ios',
  name: 'iPhone 17 Pro',
  version: 'iOS 26.3',
  physical: false,
  status: 'running',
}
const links: string[] = []
const devices: PreviewDevices = {
  open: async () => device,
  installed: async () => true,
  reverse: async () => undefined,
  openLink: async (_device, url) => void links.push(url),
  env: (base) => ({ ...process.env, ...base }),
}
const app: PreviewDevice = {
  platform: 'ios',
  app: 'com.example.app',
  url: 'exp+example://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${PORT}',
}

const events: AgentEvent[] = []
const eventsOf = new Map<string, AgentEvent[]>()
async function previewsFor(sessionId: string, on: PreviewDevices = devices) {
  const workDir = join(home, 'teammates', 'tm1', 'threads', sessionId)
  await mkdir(workDir, { recursive: true })
  const seat = { sessionId, teammateId: 'tm1', workDir }
  const previews = new Previews({
    emit: (sessionId, event) => {
      events.push(event)
      eventsOf.set(sessionId, [...(eventsOf.get(sessionId) ?? []), event])
    },
    expose: null,
    viewUrl: null,
    recipes: async () => ({ recipe: null }),
    seat: () => seat,
    stateFile: join(home, 'state', `${sessionId}.json`),
    devices: on,
  })
  return previews
}

/** A dev server on the loopback's IPv6 address only, as Metro with --localhost on Node 17 and later. */
const metro = (port: number) =>
  `node -e ${JSON.stringify(
    `require('http').createServer((q, s) => s.end('packager-status:running')).listen(${port}, '::1')`,
  )}`

test('once its server answers, even on ::1 only, the app opens on a device on its port', async (t) => {
  const previews = await previewsFor('s1')
  const seat = {
    sessionId: 's1',
    teammateId: 'tm1',
    workDir: join(home, 'teammates', 'tm1', 'threads', 's1'),
  }
  const control = previews.forSeat(seat, { devices: true })
  t.after(() => control.stop())
  const port = await freePort()
  const result = await control.start({ command: metro(port), port, paths: [], device: app })
  assert.equal(result.status, 'running', result.logs)
  assert.deepEqual(result.device, { platform: 'ios', name: 'iPhone 17 Pro', status: 'open' })
  assert.deepEqual(links, [
    `exp+example://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${port}`,
  ])
  // People see where it stands as it goes.
  const states = events.flatMap((e) =>
    e.type === 'preview.changed' && e.device ? [e.device.status] : [],
  )
  assert.equal(states[0], 'waiting')
  assert.equal(states.at(-1), 'open')
  assert.ok(states.includes('opening'))
  const { logs } = await control.logs()
  assert.match(logs, /\[preview\] com\.example\.app runs on iPhone 17 Pro/)
  // Stopped, it no longer says the app is open on the device.
  await control.stop()
  const ended = eventsOf
    .get('s1')
    ?.filter((e) => e.type === 'preview.changed')
    .at(-1) as Extract<AgentEvent, { type: 'preview.changed' }> | undefined
  assert.equal(ended?.status, 'stopped')
  assert.equal(ended?.device, undefined)
})

test('a thread whose starter has no simulators runs the server alone, and says why', async (t) => {
  links.length = 0
  const previews = await previewsFor('s2')
  const seat = {
    sessionId: 's2',
    teammateId: 'tm1',
    workDir: join(home, 'teammates', 'tm1', 'threads', 's2'),
  }
  const control = previews.forSeat(seat)
  t.after(() => control.stop())
  const port = await freePort()
  const result = await control.start({ command: metro(port), port, paths: [], device: app })
  assert.equal(result.status, 'running', result.logs)
  assert.equal(result.device, undefined)
  assert.ok(
    result.notes?.some((n) => /Device simulators are off/.test(n)),
    String(result.notes),
  )
  assert.deepEqual(links, [])
})

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function until(what: string, ok: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; !ok(); await sleep(50))
    if (Date.now() > end) throw new Error(`Never: ${what}`)
}

test("a person's restart opens the app again only for whoever may drive the simulators, once the step before is over", async (t) => {
  const said: string[] = []
  let links = 0
  const slow: PreviewDevices = {
    ...devices,
    open: async () => {
      said.push(`open ${links + 1}`)
      return device
    },
    openLink: (_device, _url, signal) => {
      const n = ++links
      said.push(`link ${n}`)
      // The first: a command still under way when the preview restarts, ending after its
      // replacement answers.
      if (n > 1) return Promise.resolve()
      return new Promise<void>((done) =>
        signal?.addEventListener('abort', () =>
          setTimeout(() => {
            said.push('link 1 over')
            done()
          }, 2500),
        ),
      )
    },
  }
  const previews = await previewsFor('s3', slow)
  const seat = {
    sessionId: 's3',
    teammateId: 'tm1',
    workDir: join(home, 'teammates', 'tm1', 'threads', 's3'),
  }
  const control = previews.forSeat(seat, { devices: true })
  t.after(() => control.stop())
  const port = await freePort()
  const started = await control.start({ command: metro(port), port, paths: [], device: app })
  assert.equal(started.status, 'running', started.logs)
  // Still opening: start_preview leaves it going.
  assert.equal(started.device?.status, 'opening')

  const last = () =>
    eventsOf
      .get('s3')
      ?.filter((e) => e.type === 'preview.changed')
      .at(-1) as Extract<AgentEvent, { type: 'preview.changed' }> | undefined
  await previews.restart('s3', { devices: true })
  await until(
    'opened again',
    () => last()?.status === 'running' && last()?.device?.status === 'open',
  )
  // The new step opened the device only once the old one's link was over.
  assert.deepEqual(said, ['open 1', 'link 1', 'link 1 over', 'open 2', 'link 2'])

  // Restarted by someone who may not drive them: the server alone.
  await previews.restart('s3')
  await until(
    'running again',
    () => last()?.status === 'running' && last()?.startedAt !== undefined && !last()?.device,
  )
  await sleep(300)
  assert.deepEqual(said, ['open 1', 'link 1', 'link 1 over', 'open 2', 'link 2'])
})
