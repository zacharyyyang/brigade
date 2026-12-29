import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import {
  DeviceWebRtcCloseRequest,
  DeviceWebRtcOfferRequest,
  type DeviceInfo,
  type ThreadSpec,
} from '@brigade/contracts'
import { WebSocketServer } from 'ws'
import {
  agentDeviceSessionName,
  agentDeviceTargetArgs,
  bindAgentDeviceLauncher,
  pruneAgentDeviceLaunchers,
  removeAgentDeviceLauncher,
  writeAgentDeviceConfig,
} from '../src/devices/agent-shim.js'
import { CaffeinateLock } from '../src/devices/caffeinate.js'
import {
  CLOUD_PHASE1_NOTICE,
  DeviceManager,
  buildAgentQuickStart,
  pngDimensions,
} from '../src/devices/index.js'
import {
  DeviceInputBridge,
  chunkAndroidText,
  hidUsageForCode,
  iosHidSequenceForText,
  iosTouchEdge,
  isPlainIosAsciiText,
} from '../src/devices/input-bridge.js'
import {
  FROZEN_AVD_CONFIRM_PROBES,
  FROZEN_AVD_MIN_AGE_SECONDS,
  LocalDeviceHost,
  PEER_HEARTBEAT_TIMEOUT_MS,
  PeerRegistry,
  brigadeEmulatorTag,
  buildHubArgs,
  buildHubEnv,
  detectAndroidSdk,
  HUB_STDERR_LINES_PER_MINUTE,
  hubStderrLine,
  hubStderrLogger,
  findHeadlessAvdProcesses,
  parseAdbEmulatorPorts,
  parseAdbGetprop,
  parseEmuAvdName,
  parseOnlineAdbSerials,
  parsePsEtimeSeconds,
  parseSimctlCatalog,
  parseSimctlDevices,
  shouldRestartHub,
  sortDevices,
} from '../src/devices/local-host.js'
import {
  DEVICE_MANIFEST_DIR,
  deviceInstallDir,
  ensureDeviceToolchain,
} from '../src/devices/toolchain.js'
import { agentKey } from '../src/harness/index.js'

const execFileAsync = promisify(execFile)

test('devices manifest pins expo-device-hub and agent-device with lockfile integrity hashes', async () => {
  const pkg = JSON.parse(await readFile(join(DEVICE_MANIFEST_DIR, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  assert.equal(pkg.dependencies['expo-device-hub'], '0.26.1')
  assert.equal(pkg.dependencies['agent-device'], '0.21.41')
  const lock = await readFile(join(DEVICE_MANIFEST_DIR, 'pnpm-lock.yaml'), 'utf8')
  assert.match(lock, /integrity:\s+sha512-/)
  const dir1 = await deviceInstallDir(DEVICE_MANIFEST_DIR, '/tmp/brigade-test-devices')
  const dir2 = await deviceInstallDir(DEVICE_MANIFEST_DIR, '/tmp/brigade-test-devices')
  assert.deepEqual(dir1, dir2)
  assert.match(dir1.lockHash, /^[a-f0-9]{16}$/)
  assert.equal(dir1.dir, join('/tmp/brigade-test-devices', dir1.lockHash))
})

// As for Pi (pi-package.test.ts): pnpm's junctions broke when the install was moved into place.
// A real install from npm.
test(
  'on Windows, the device tools are found and run once installed',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'brigade-devices-'))
    try {
      const tools = await ensureDeviceToolchain({ root })
      // Each starts with its own dependencies.
      for (const entry of [tools.agentDeviceEntryPath, tools.hubEntryPath])
        await execFileAsync(process.execPath, [entry, '--help'], { timeout: 60_000 })
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  },
)

test('CaffeinateLock reference-counts macOS sleep locks and stays idle on Linux', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-caf-'))
  try {
    const spawned: Array<{ cmd: string; args: string[]; killed: boolean }> = []
    const lock = new CaffeinateLock(join(root, 'caffeinate.json'), 'darwin', (cmd, args) => {
      const ee = new EventEmitter() as EventEmitter & {
        pid: number
        kill: () => boolean
      }
      const entry = { cmd, args, killed: false }
      spawned.push(entry)
      ee.pid = 999991
      ee.kill = () => {
        entry.killed = true
        ee.emit('exit', 0, null)
        return true
      }
      return ee
    })

    await lock.acquire('t1:d1')
    assert.equal(lock.active, true)
    assert.equal(lock.count, 1)
    assert.equal(spawned.length, 1)
    assert.deepEqual(spawned[0], { cmd: 'caffeinate', args: ['-di'], killed: false })

    // Second holder reuses the same process.
    await lock.acquire('t1:d2')
    assert.equal(lock.count, 2)
    assert.equal(spawned.length, 1)

    // Releasing first holder keeps lock active.
    await lock.release('t1:d1')
    assert.equal(lock.active, true)
    assert.equal(spawned[0]!.killed, false)

    // Releasing last holder kills caffeinate.
    await lock.release('t1:d2')
    assert.equal(lock.active, false)
    assert.equal(spawned[0]!.killed, true)

    // Non-macOS never spawns caffeinate.
    const linuxSpawns: string[] = []
    const linuxLock = new CaffeinateLock(join(root, 'linux.json'), 'linux', (cmd) => {
      linuxSpawns.push(cmd)
      throw new Error('should not spawn on linux')
    })
    await linuxLock.acquire('t1:d1')
    assert.equal(linuxSpawns.length, 0)
    await linuxLock.release('t1:d1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('agent-device launcher binds session/device flags, strips env, blocks daemon subcommands and prunes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-shim-'))
  try {
    const session = agentDeviceSessionName('thread_1', 'ABC-123')
    assert.deepEqual(agentDeviceTargetArgs('ios', 'ABC-123'), [
      '--platform',
      'ios',
      '--udid',
      'ABC-123',
    ])
    assert.deepEqual(agentDeviceTargetArgs('android', 'emulator-5554'), [
      '--platform',
      'android',
      '--serial',
      'emulator-5554',
    ])

    const configPath = await writeAgentDeviceConfig(root, session, {
      baseUrl: 'http://127.0.0.1:45123',
      token: 'secret-token',
    })
    const cfgStat = await stat(configPath)
    if (process.platform !== 'win32') assert.equal(cfgStat.mode & 0o777, 0o600)

    // Fake agent-device CLI that echoes its argv and env as JSON.
    const fakeEntry = join(root, 'fake-agent-device.mjs')
    await writeFile(
      fakeEntry,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env).filter(k => k.startsWith("AGENT_DEVICE_")) }))\n',
      'utf8',
    )

    const launcher = await bindAgentDeviceLauncher({
      stateRoot: root,
      session,
      entryPath: fakeEntry,
      configPath,
      platform: 'ios',
      deviceId: 'ABC-123',
    })

    // Node cannot execFile a .cmd directly. Run its bound JS entry on Windows.
    const launch = (args: string[], options: { env?: NodeJS.ProcessEnv } = {}) =>
      process.platform === 'win32'
        ? execFileAsync(
            process.execPath,
            [join(dirname(launcher), 'agent-device-launcher.mjs'), ...args],
            options,
          )
        : execFileAsync(launcher, args, options)
    // Normal command forwards pre-bound flags and strips ambient AGENT_DEVICE_* env vars.
    const ok = await launch(['snapshot', '-i', '-d', '4', '-s', 'Settings'], {
      env: { ...process.env, AGENT_DEVICE_TOKEN: 'leaked', AGENT_DEVICE_SESSION: 'evil' },
    })
    const parsed = JSON.parse(ok.stdout) as { argv: string[]; env: string[] }
    assert.deepEqual(parsed.env, ['AGENT_DEVICE_NO_UPDATE_NOTIFIER'])
    assert.deepEqual(parsed.argv, [
      'snapshot',
      '-i',
      '-d',
      '4',
      '-s',
      'Settings',
      '--platform',
      'ios',
      '--udid',
      'ABC-123',
      '--config',
      configPath,
      '--session',
      session,
    ])

    // Managed subcommand is blocked with non-zero exit code.
    await assert.rejects(() => launch(['daemon', 'stop']), /Brigade manages/i)

    // Locked session/device/daemon flags cannot be overridden by the agent.
    for (const badArgs of [
      ['snapshot', '--session', 'other-session'],
      ['snapshot', '--session=other-session'],
      ['snapshot', '--udid', 'OTHER-UDID'],
      ['snapshot', '--udid=OTHER-UDID'],
      ['snapshot', '--serial', 'emulator-5554'],
      ['snapshot', '--platform', 'android'],
      ['snapshot', '--device', 'iPhone 15'],
      ['snapshot', '--config', '/tmp/evil.json'],
      ['snapshot', '--state-dir', '/tmp/other'],
    ]) {
      await assert.rejects(() => launch(badArgs), /Brigade binds/i)
    }

    // Pruning keeps active sessions and removes stale ones.
    const stale = agentDeviceSessionName('thread_old', 'OLD-1')
    const staleCfg = await writeAgentDeviceConfig(root, stale, {
      baseUrl: 'http://127.0.0.1:45123',
      token: 't',
    })
    const staleLauncher = await bindAgentDeviceLauncher({
      stateRoot: root,
      session: stale,
      entryPath: fakeEntry,
      configPath: staleCfg,
      platform: 'android',
      deviceId: 'emulator-5554',
    })
    await pruneAgentDeviceLaunchers(root, new Set([session]))
    await assert.doesNotReject(() => stat(launcher))
    await assert.rejects(() => stat(staleLauncher))

    await removeAgentDeviceLauncher(root, session)
    await assert.rejects(() => stat(launcher))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('input-bridge helpers flag iOS Home swipes, map HID keys and chunk Android UTF-8 text', () => {
  // A touch starting in the bottom 7% of the screen is a Home swipe: serve-sim's bottom edge (3).
  assert.equal(iosTouchEdge(0.985), 3)
  assert.equal(iosTouchEdge(0.93), 3)
  assert.equal(iosTouchEdge(0.92), undefined)
  assert.equal(iosTouchEdge(0.01), undefined)

  assert.equal(hidUsageForCode('KeyA'), 0x04)
  assert.equal(hidUsageForCode('Enter'), 0x28)
  assert.equal(hidUsageForCode('Backspace'), 0x2a)
  assert.equal(hidUsageForCode('NonExistentKey'), null)

  // Multibyte emoji text chunked cleanly below 300 UTF-8 bytes without splitting code points.
  const longEmoji = '🚀'.repeat(120) // 480 UTF-8 bytes
  const chunks = chunkAndroidText(longEmoji)
  assert.ok(chunks.length >= 2)
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= 300)
  }
  assert.equal(chunks.join(''), longEmoji)
})

test('buildHubArgs enables WebRTC H.264, STUN, optional TURN and platform scoping', () => {
  const macStunOnly = buildHubArgs({
    entryPath: '/opt/hub.js',
    port: 4999,
    os: 'darwin',
  })
  assert.ok(macStunOnly.includes('--transport'))
  assert.ok(macStunOnly.includes('webrtc'))
  assert.ok(macStunOnly.includes('--webrtc-codec'))
  assert.ok(macStunOnly.includes('h264'))
  assert.ok(macStunOnly.includes('stun:stun.cloudflare.com:3478'))
  assert.ok(!macStunOnly.includes('--turn-url'))
  assert.ok(!macStunOnly.includes('--platform'))

  const linuxWithTurn = buildHubArgs({
    entryPath: '/opt/hub.js',
    port: 4999,
    os: 'linux',
    turn: {
      stunUrls: ['stun:stun.cloudflare.com:3478'],
      turnUrls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
      ],
      turnUsername: 'u1',
      turnCredential: 'c1',
      expiresAt: Date.now() + 60_000,
    },
  })
  assert.ok(linuxWithTurn.includes('--turn-url'))
  assert.ok(linuxWithTurn.includes('--turn-username'))
  assert.ok(linuxWithTurn.includes('u1'))
  assert.ok(linuxWithTurn.includes('--turn-credential'))
  assert.ok(linuxWithTurn.includes('c1'))
  assert.ok(linuxWithTurn.includes('--platform'))
  assert.ok(linuxWithTurn.includes('android'))
})

test('DeviceManager enforces Phase 1 local scope on cloud computers and parses PNG dimensions', async () => {
  const closedStreams: Array<{ streamId: string; reason?: string }> = []
  const manager = new DeviceManager({
    stateRoot: '/tmp/brigade-cloud-devices-unused',
    cloud: true,
    emitChanged: () => {},
    onScreen: () => {},
    onInputClosed: (streamId, reason) => closedStreams.push({ streamId, reason }),
  })

  const listed = await manager.list('s1')
  assert.equal(listed.devices.length, 0)
  assert.equal(listed.detail, CLOUD_PHASE1_NOTICE)
  assert.equal(
    listed.platforms.every((p) => !p.available),
    true,
  )

  await assert.rejects(() => manager.open({ sessionId: 's1', platform: 'ios' }), /Phase 2/)
  await assert.rejects(() => manager.screenshot({ sessionId: 's1' }), /Phase 2/)
  await manager.openInputBridge({
    streamId: 'st1',
    sessionId: 's1',
    deviceId: 'd1',
    platform: 'ios',
  })
  assert.deepEqual(closedStreams, [{ streamId: 'st1', reason: CLOUD_PHASE1_NOTICE }])

  // Valid PNG IHDR header with 390x844 dimensions.
  const png = Buffer.alloc(24)
  png.writeUInt32BE(0x89504e47, 0)
  png.writeUInt32BE(0x0d0a1a0a, 4)
  png.writeUInt32BE(13, 8)
  png.writeUInt32BE(0x49484452, 12)
  png.writeUInt32BE(390, 16)
  png.writeUInt32BE(844, 20)
  assert.deepEqual(pngDimensions(png), { width: 390, height: 844 })
  assert.deepEqual(pngDimensions(Buffer.from('not a png')), { width: 0, height: 0 })

  const quick = buildAgentQuickStart(
    {
      deviceId: 'UDID-1',
      platform: 'ios',
      name: 'iPhone 16',
      version: 'iOS 18.2',
      physical: false,
      status: 'running',
    } satisfies DeviceInfo,
    '/tmp/agent-device-launcher',
  )
  assert.match(quick, /\/tmp\/agent-device-launcher snapshot -i/)
})

test('agentKey changes when devices flag flips on, and stays backward-compatible when off', () => {
  const base = { connectors: [], effort: null } as unknown as ThreadSpec
  const withDevices = { connectors: [], effort: null, devices: true } as unknown as ThreadSpec
  assert.equal(agentKey(base), JSON.stringify([null, [], undefined]))
  assert.notEqual(agentKey(base), agentKey(withDevices))
})

test('iOS text input converts characters to HID key presses with Shift and streams through DeviceInputBridge', async () => {
  // 'Hi!\r\n' -> Shift+H, i, Shift+!, Enter (normalized single newline)
  assert.deepEqual(iosHidSequenceForText('Hi!\r\n'), [
    { type: 'down', usage: 0xe1 },
    { type: 'down', usage: 0x0b },
    { type: 'up', usage: 0x0b },
    { type: 'up', usage: 0xe1 },
    { type: 'down', usage: 0x0c },
    { type: 'up', usage: 0x0c },
    { type: 'down', usage: 0xe1 },
    { type: 'down', usage: 0x1e },
    { type: 'up', usage: 0x1e },
    { type: 'up', usage: 0xe1 },
    { type: 'down', usage: 0x28 },
    { type: 'up', usage: 0x28 },
  ])

  const received: Array<{ tag: number; body: Record<string, unknown> }> = []
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  const address = wss.address()
  assert.ok(address && typeof address === 'object')

  let resolveScreen!: () => void
  const screenReady = new Promise<void>((resolve) => {
    resolveScreen = resolve
  })
  const bridge = new DeviceInputBridge(
    () => resolveScreen(),
    () => {},
  )

  try {
    wss.on('connection', (ws) => {
      // Admit input and send portrait screen config just like serve-sim.
      ws.send(Buffer.from([0x83]))
      const cfg = Buffer.from(
        JSON.stringify({ width: 390, height: 844, orientation: 'portrait' }),
        'utf8',
      )
      ws.send(Buffer.concat([Buffer.from([0x82]), cfg]))
      ws.on('message', (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
        received.push({
          tag: buf[0]!,
          body: JSON.parse(buf.subarray(1).toString('utf8')) as Record<string, unknown>,
        })
      })
    })
    bridge.open({
      streamId: 'st-ios',
      sessionId: 'sess-1',
      deviceId: 'UDID-1',
      platform: 'ios',
      hubOrigin: `http://127.0.0.1:${address.port}`,
      hubToken: 'tok',
    })
    await screenReady
    bridge.send('st-ios', { type: 'text', text: 'Ab' })
    bridge.send('st-ios', { type: 'text', text: 'Café 🚀' })
    await new Promise((r) => setTimeout(r, 80))
  } finally {
    bridge.close('st-ios')
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }

  assert.equal(isPlainIosAsciiText('Wifi 2!\r\n'), true)
  assert.equal(isPlainIosAsciiText('Café 🚀'), false)
  assert.deepEqual(received, [
    { tag: 0x06, body: { type: 'down', usage: 0xe1 } },
    { tag: 0x06, body: { type: 'down', usage: 0x04 } },
    { tag: 0x06, body: { type: 'up', usage: 0x04 } },
    { tag: 0x06, body: { type: 'up', usage: 0xe1 } },
    { tag: 0x06, body: { type: 'down', usage: 0x05 } },
    { tag: 0x06, body: { type: 'up', usage: 0x05 } },
    { tag: 0x12, body: { requestId: 1, text: 'Café 🚀' } },
  ])
})

test('iOS touches reach serve-sim as shown, unturned by orientation, with the edge flag on a Home swipe', async () => {
  const received: Array<{ tag: number; body: Record<string, unknown> }> = []
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  const address = wss.address()
  assert.ok(address && typeof address === 'object')

  let resolveScreen!: () => void
  const screenReady = new Promise<void>((resolve) => {
    resolveScreen = resolve
  })
  const bridge = new DeviceInputBridge(
    () => resolveScreen(),
    () => {},
  )

  try {
    wss.on('connection', (ws) => {
      ws.send(Buffer.from([0x83]))
      // What serve-sim sends for an iPhone turned sideways whose screen stays portrait (its
      // Home Screen): a portrait framebuffer with orientation landscape_left.
      const cfg = Buffer.from(
        JSON.stringify({
          width: 1206,
          height: 2622,
          orientation: 'landscape_left',
          screenOrientation: 'portrait',
          deviceOrientation: 'landscape-right',
        }),
        'utf8',
      )
      ws.send(Buffer.concat([Buffer.from([0x82]), cfg]))
      ws.on('message', (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
        received.push({
          tag: buf[0]!,
          body: JSON.parse(buf.subarray(1).toString('utf8')) as Record<string, unknown>,
        })
      })
    })
    bridge.open({
      streamId: 'st-ios-touch',
      sessionId: 'sess-1',
      deviceId: 'UDID-1',
      platform: 'ios',
      hubOrigin: `http://127.0.0.1:${address.port}`,
      hubToken: 'tok',
    })
    await screenReady
    // A tap on Settings, then a swipe up from the home indicator, then a scroll in the middle.
    bridge.send('st-ios-touch', { type: 'touch', phase: 'begin', x: 0.85, y: 0.48 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'end', x: 0.85, y: 0.48 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'begin', x: 0.5, y: 0.98 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'move', x: 0.5, y: 0.7 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'end', x: 0.5, y: 0.5 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'begin', x: 0.5, y: 0.6 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'move', x: 0.5, y: 0.95 })
    bridge.send('st-ios-touch', { type: 'touch', phase: 'end', x: 0.5, y: 0.97 })
    await new Promise((r) => setTimeout(r, 80))
  } finally {
    bridge.close('st-ios-touch')
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }

  assert.deepEqual(received, [
    { tag: 0x03, body: { type: 'begin', x: 0.85, y: 0.48 } },
    { tag: 0x03, body: { type: 'end', x: 0.85, y: 0.48 } },
    { tag: 0x03, body: { type: 'begin', x: 0.5, y: 0.98, edge: 3 } },
    { tag: 0x03, body: { type: 'move', x: 0.5, y: 0.7, edge: 3 } },
    { tag: 0x03, body: { type: 'end', x: 0.5, y: 0.5, edge: 3 } },
    { tag: 0x03, body: { type: 'begin', x: 0.5, y: 0.6 } },
    { tag: 0x03, body: { type: 'move', x: 0.5, y: 0.95 } },
    { tag: 0x03, body: { type: 'end', x: 0.5, y: 0.97 } },
  ])
})

test('LocalDeviceHost.reapOrphans closes Brigade daemon sessions over RPC, terminates stale daemon, and never kills external xcodebuild processes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-reap-'))
  const daemonDir = join(root, 'agent-device')
  await mkdir(daemonDir, { recursive: true })

  // Fake local daemon RPC server recording session_list and close calls before termination.
  const rpcCalls: Array<{ command?: string; session?: string }> = []
  const rpcServer = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as {
        params?: { command?: string; session?: string }
      }
      rpcCalls.push({ command: parsed.params?.command, session: parsed.params?.session })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (parsed.params?.command === 'session_list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            result: { sessions: [{ name: 'brigade-abc123' }, { name: 'other-user-session' }] },
          }),
        )
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', result: { ok: true } }))
      }
    })
  })
  await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve))
  const rpcAddr = rpcServer.address()
  assert.ok(rpcAddr && typeof rpcAddr === 'object')

  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 60000)', '--', 'agent-device', '--state-dir', daemonDir],
    { stdio: 'ignore' },
  )
  // Simulate an external standalone xcodebuild process on the same machine; reapOrphans must not touch it.
  const externalXcode = spawn(
    process.execPath,
    [
      '-e',
      'setInterval(() => {}, 60000)',
      '--',
      'xcodebuild',
      'AgentDeviceRunnerUITests',
      'UDID-1',
    ],
    { stdio: 'ignore' },
  )
  assert.ok(child.pid && child.pid > 1)
  assert.ok(externalXcode.pid && externalXcode.pid > 1)
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    await writeFile(
      join(daemonDir, 'daemon.json'),
      JSON.stringify({ httpPort: rpcAddr.port, token: 'tok', pid: child.pid }),
      'utf8',
    )
    // Fresh LocalDeviceHost has no cached toolchain, matching runner startup after a crash.
    const host = new LocalDeviceHost(root)
    await host.reapOrphans()
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15000)
    try {
      await exited
      assert.notEqual(child.signalCode, 'SIGKILL', 'daemon did not stop gracefully')
    } finally {
      clearTimeout(timeout)
    }
    await assert.rejects(() => stat(join(daemonDir, 'daemon.json')))
    assert.deepEqual(rpcCalls, [
      { command: 'session_list', session: undefined },
      { command: 'close', session: 'brigade-abc123' },
    ])
    // External xcodebuild process is still running untouched.
    assert.equal(externalXcode.exitCode, null)
  } finally {
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()))
    for (const proc of [child, externalXcode]) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Already dead.
      }
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('sortDevices puts booted first, preserves hub last-used order, and orders iPhones before iPads', () => {
  const devices = [
    {
      id: 'ipad-18',
      name: 'iPad Pro 13-inch',
      platform: 'ios' as const,
      version: 'iOS 18.2',
      booted: false,
      physical: false,
    },
    {
      id: 'iphone-17',
      name: 'iPhone 17',
      platform: 'ios' as const,
      version: 'iOS 18.2',
      booted: false,
      physical: false,
    },
    {
      id: 'iphone-last',
      name: 'iPhone 16 Pro',
      platform: 'ios' as const,
      version: 'iOS 18.1',
      booted: false,
      physical: false,
    },
    {
      id: 'ipad-booted',
      name: 'iPad Air',
      platform: 'ios' as const,
      version: 'iOS 18.0',
      booted: true,
      physical: false,
    },
  ]
  // Without hub order: booted first, then iPhones (newest OS first), then iPads.
  assert.deepEqual(
    sortDevices(devices).map((d) => d.id),
    ['ipad-booted', 'iphone-17', 'iphone-last', 'ipad-18'],
  )
  // With hub last-used order: booted first, then hub's last-used device, then iPhones before iPads.
  const hubOrder = new Map([['iphone-last', 0]])
  assert.deepEqual(
    sortDevices(devices, hubOrder).map((d) => d.id),
    ['ipad-booted', 'iphone-last', 'iphone-17', 'ipad-18'],
  )
})

test('parseSimctlDevices includes never-booted iOS simulators, marks used ones recent, and excludes unavailable/non-iOS ones', () => {
  const sample = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
        { udid: 'U1', name: 'iPhone 16 Pro', state: 'Shutdown', isAvailable: true },
        { udid: 'U2', name: 'iPhone 16', state: 'Booted', isAvailable: true },
        // A template Xcode made and nobody started, and one used before.
        {
          udid: 'U5',
          name: 'iPad Air',
          state: 'Shutdown',
          isAvailable: true,
          dataPathSize: 18_337_792,
        },
        {
          udid: 'U6',
          name: 'iPhone 11',
          state: 'Shutdown',
          isAvailable: true,
          dataPathSize: 9_901_154_304,
        },
        { udid: 'U3', name: 'Broken Sim', state: 'Shutdown', isAvailable: false },
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-17-5-1': [
        { udid: 'U4', name: 'iPhone SE', state: 'Shutdown', isAvailable: true },
      ],
      'com.apple.CoreSimulator.SimRuntime.watchOS-11-2': [
        { udid: 'W1', name: 'Apple Watch', state: 'Shutdown', isAvailable: true },
      ],
    },
  })
  assert.deepEqual(parseSimctlDevices(sample), [
    {
      id: 'U1',
      name: 'iPhone 16 Pro',
      platform: 'ios',
      version: 'iOS 18.2',
      booted: false,
      physical: false,
    },
    {
      id: 'U2',
      name: 'iPhone 16',
      platform: 'ios',
      version: 'iOS 18.2',
      booted: true,
      physical: false,
      recent: true,
    },
    {
      id: 'U5',
      name: 'iPad Air',
      platform: 'ios',
      version: 'iOS 18.2',
      booted: false,
      physical: false,
      recent: false,
    },
    {
      id: 'U6',
      name: 'iPhone 11',
      platform: 'ios',
      version: 'iOS 18.2',
      booted: false,
      physical: false,
      recent: true,
    },
    {
      id: 'U4',
      name: 'iPhone SE',
      platform: 'ios',
      version: 'iOS 17.5.1',
      booted: false,
      physical: false,
    },
  ])
})

test('WebRTC offer and close contracts require a valid UUID peerSessionId', () => {
  const validUuid = '11111111-1111-4111-8111-111111111111'
  assert.equal(
    DeviceWebRtcOfferRequest.safeParse({
      deviceId: 'U1',
      platform: 'ios',
      peerSessionId: validUuid,
      sdp: 'v=0\r\n',
    }).success,
    true,
  )
  assert.equal(
    DeviceWebRtcOfferRequest.safeParse({
      deviceId: 'U1',
      platform: 'ios',
      peerSessionId: 'not-a-uuid',
      sdp: 'v=0\r\n',
    }).success,
    false,
  )
  assert.equal(
    DeviceWebRtcCloseRequest.safeParse({
      deviceId: 'U1',
      platform: 'ios',
      peerSessionId: 'not-a-uuid',
    }).success,
    false,
  )
})

test('shouldRestartHub never cuts an active viewer and never restarts just for a second viewer fresh TURN creds', () => {
  const now = 1_000_000
  const turnA = {
    stunUrls: ['stun:stun.cloudflare.com:3478'],
    turnUrls: ['turn:turn.cloudflare.com:3478?transport=udp'],
    turnUsername: 'viewer-1',
    turnCredential: 'secret-1',
    expiresAt: now + 3_600_000,
  }
  const turnB = {
    ...turnA,
    turnUsername: 'viewer-2',
    turnCredential: 'secret-2',
  }

  // Hub already running with valid TURN: second viewer's fresh credentials never restart it.
  assert.equal(
    shouldRestartHub({
      runningHasTurn: true,
      runningExpiresAt: turnA.expiresAt,
      incomingTurn: turnB,
      activePeerCount: 1,
      now,
    }),
    false,
  )
  assert.equal(
    shouldRestartHub({
      runningHasTurn: true,
      runningExpiresAt: turnA.expiresAt,
      incomingTurn: turnB,
      activePeerCount: 0,
      now,
    }),
    false,
  )

  // STUN-only hub upgrades to TURN when idle, but never while a viewer is live.
  assert.equal(
    shouldRestartHub({
      runningHasTurn: false,
      incomingTurn: turnA,
      activePeerCount: 0,
      now,
    }),
    true,
  )
  assert.equal(
    shouldRestartHub({
      runningHasTurn: false,
      incomingTurn: turnA,
      activePeerCount: 1,
      now,
    }),
    false,
  )

  // Expired TURN restarts when idle, but never cuts a live viewer.
  assert.equal(
    shouldRestartHub({
      runningHasTurn: true,
      runningExpiresAt: now + 10_000,
      incomingTurn: turnB,
      activePeerCount: 0,
      now,
    }),
    true,
  )
  assert.equal(
    shouldRestartHub({
      runningHasTurn: true,
      runningExpiresAt: now + 10_000,
      incomingTurn: turnB,
      activePeerCount: 1,
      now,
    }),
    false,
  )
})

test('DeviceManager closes input/WebRTC on close, refuses late offers without acquiring caffeinate, and reports shutdown errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-mgr-'))
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  const wsAddr = wss.address()
  assert.ok(wsAddr && typeof wsAddr === 'object')

  const fakeCafSpawns: Array<{ killed: boolean }> = []
  const caffeinate = new CaffeinateLock(join(root, 'caffeinate.json'), 'darwin', () => {
    const ee = new EventEmitter() as EventEmitter & { pid: number; kill: () => boolean }
    const rec = { killed: false }
    fakeCafSpawns.push(rec)
    ee.pid = 999992
    ee.kill = () => {
      rec.killed = true
      ee.emit('exit', 0, null)
      return true
    }
    return ee
  })

  let attachCalls = 0
  let webrtcOfferCalls = 0
  const closedPeers: string[] = []
  let failShutdown = false

  const stubHost = {
    listDevices: async () => ({
      platforms: [{ platform: 'ios' as const, available: true }],
      devices: [
        {
          id: 'UDID-1',
          name: 'iPhone 16',
          platform: 'ios' as const,
          version: 'iOS 18.2',
          booted: true,
          physical: false,
        },
      ],
    }),
    attachDevice: async () => {
      attachCalls += 1
      return { origin: `http://127.0.0.1:${wsAddr.port}`, token: 'tok' }
    },
    webrtcOffer: async () => {
      webrtcOfferCalls += 1
      return 'v=0\r\nanswer'
    },
    webrtcClose: async ({ peerSessionId }: { peerSessionId: string }) => {
      closedPeers.push(peerSessionId)
    },
    releaseAgentSession: async () => {},
    shutdownDevice: async () => {
      if (failShutdown) throw new Error('simctl shutdown timed out')
    },
  } as unknown as LocalDeviceHost

  const events: DeviceInfo[] = []
  const closedStreams: Array<{ streamId: string; reason?: string }> = []
  const manager = new DeviceManager({
    stateRoot: root,
    cloud: false,
    host: stubHost,
    caffeinate,
    emitChanged: (_sessionId, info) => events.push(info),
    onScreen: () => {},
    onInputClosed: (streamId, reason) => closedStreams.push({ streamId, reason }),
  })

  try {
    // Open booted device, connect WebRTC peer & input bridge.
    await manager.open({ sessionId: 's1', deviceId: 'UDID-1', platform: 'ios', forAgent: false })
    assert.equal(caffeinate.active, true)
    const peerId = '11111111-1111-4111-8111-111111111111'
    const answer = await manager.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: peerId,
      sdp: 'v=0\r\noffer',
    })
    assert.equal(answer, 'v=0\r\nanswer')
    await manager.openInputBridge({
      streamId: 'stream-1',
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
    })
    assert.equal(manager.inputBridge.count, 1)

    // Close without shutting down simulator: input bridge + WebRTC peer + caffeinate all close.
    await manager.close({ sessionId: 's1', deviceId: 'UDID-1', shutdown: false })
    assert.equal(manager.isOpen('s1', 'UDID-1'), false)
    assert.equal(manager.inputBridge.count, 0)
    assert.deepEqual(closedPeers, [peerId])
    assert.ok(closedStreams.some((s) => s.streamId === 'stream-1' && s.reason === 'Device closed'))
    assert.equal(caffeinate.active, false)
    assert.equal(caffeinate.count, 0)

    // Reconnecting input bridge on closed session is refused without touching host.
    const attachesBefore = attachCalls
    await manager.openInputBridge({
      streamId: 'stream-2',
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
    })
    assert.equal(attachCalls, attachesBefore)
    assert.ok(
      closedStreams.some((s) => s.streamId === 'stream-2' && /not open/i.test(s.reason ?? '')),
    )

    // Late WebRTC offer on closed session is refused and NEVER re-acquires caffeinate.
    const offersBefore = webrtcOfferCalls
    await assert.rejects(
      () =>
        manager.webrtcOffer({
          sessionId: 's1',
          deviceId: 'UDID-1',
          platform: 'ios',
          peerSessionId: '22222222-2222-4222-8222-222222222222',
          sdp: 'v=0\r\nlate',
        }),
      /not open/i,
    )
    assert.equal(webrtcOfferCalls, offersBefore)
    assert.equal(caffeinate.active, false)
    assert.equal(caffeinate.count, 0)

    // Failed shutdown reports the error while still cleaning up session state & caffeinate.
    await manager.open({ sessionId: 's2', deviceId: 'UDID-1', platform: 'ios', forAgent: false })
    assert.equal(caffeinate.active, true)
    failShutdown = true
    await assert.rejects(
      () => manager.close({ sessionId: 's2', deviceId: 'UDID-1', shutdown: true }),
      /simctl shutdown timed out/,
    )
    assert.equal(manager.isOpen('s2', 'UDID-1'), false)
    assert.equal(caffeinate.active, false)
    const lastEvent = events.at(-1)
    assert.equal(lastEvent?.status, 'stopped')
    assert.match(lastEvent?.reason ?? '', /shutdown failed: simctl shutdown timed out/)
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test('PeerRegistry and LocalDeviceHost keep passive heartbeating viewers alive >10m, prune silent peers after 90s, and prevent phantom viewers', async () => {
  const registry = new PeerRegistry()
  const t0 = 1_000_000

  // 1. Close arrives before offer: register() refuses and liveCount stays 0.
  const peerA = '11111111-1111-4111-8111-111111111111'
  registry.markClosed(peerA, t0)
  assert.equal(
    registry.register(
      { peerSessionId: peerA, sessionId: 's1', deviceId: 'UDID-1', platform: 'ios' },
      t0 + 100,
    ),
    false,
  )
  assert.equal(registry.liveCount(t0 + 100), 0)

  // 2. Passive viewer sending heartbeats every 30 s with ZERO taps/typing survives > 10 minutes
  //    and blocks hub restarts even when TURN is expiring or a second viewer arrives.
  const passivePeer = '22222222-2222-4222-8222-222222222222'
  assert.equal(
    registry.register(
      { peerSessionId: passivePeer, sessionId: 's1', deviceId: 'UDID-1', platform: 'ios' },
      t0,
    ),
    true,
  )
  let now = t0
  for (let i = 0; i < 24; i++) {
    // 24 * 30s = 12 minutes (> 10 min) of pure watching, zero input
    now += 30_000
    assert.deepEqual(registry.heartbeat(passivePeer, now), { status: 'ok' })
    assert.equal(registry.liveCount(now), 1)
  }
  assert.equal(
    shouldRestartHub({
      runningHasTurn: true,
      runningExpiresAt: now - 1_000,
      incomingTurn: {
        stunUrls: ['stun:stun.cloudflare.com:3478'],
        turnUrls: ['turn:turn.cloudflare.com:3478'],
        turnUsername: 'viewer-2',
        turnCredential: 'secret-2',
        expiresAt: now + 3_600_000,
      },
      activePeerCount: registry.liveCount(now),
      now,
    }),
    false,
  )

  // 3. Silent viewer with no heartbeat for >= 90 s is pruned and tombstoned (refused thereafter).
  const silentPeer = '33333333-3333-4333-8333-333333333333'
  assert.equal(
    registry.register(
      { peerSessionId: silentPeer, sessionId: 's1', deviceId: 'UDID-1', platform: 'ios' },
      now,
    ),
    true,
  )
  assert.equal(registry.liveCount(now + PEER_HEARTBEAT_TIMEOUT_MS - 1), 2)
  // Advance past 90 s while keeping passivePeer heartbeating? Let's let both stop to verify expiry:
  const expired = registry.prune(now + PEER_HEARTBEAT_TIMEOUT_MS)
  assert.equal(expired.length, 2)
  assert.equal(registry.liveCount(now + PEER_HEARTBEAT_TIMEOUT_MS), 0)
  // Pruned peer is tombstoned: late heartbeats and late re-registrations are refused.
  assert.equal(registry.isClosed(silentPeer, now + PEER_HEARTBEAT_TIMEOUT_MS + 100), true)
  assert.deepEqual(registry.heartbeat(silentPeer, now + PEER_HEARTBEAT_TIMEOUT_MS + 100), {
    status: 'unknown',
  })
  assert.equal(
    registry.register(
      { peerSessionId: silentPeer, sessionId: 's1', deviceId: 'UDID-1', platform: 'ios' },
      now + PEER_HEARTBEAT_TIMEOUT_MS + 100,
    ),
    false,
  )

  // 4. End-to-end LocalDeviceHost: passive viewer survives ensureHub() & second viewer,
  //    while out-of-order webrtcClose before & mid-flight leaves 0 phantom viewers.
  const raceRoot = await mkdtemp(join(tmpdir(), 'brigade-peer-race-'))
  const expiredNotices: Array<{ peerSessionId: string; reason: string }> = []
  const host = new LocalDeviceHost(
    raceRoot,
    process.platform,
    process.env,
    (peerSessionId, reason) => expiredNotices.push({ peerSessionId, reason }),
  )
  const hubCloses: string[] = []
  let releaseOffer!: () => void
  const offerHeld = new Promise<void>((resolve) => {
    releaseOffer = resolve
  })
  let holdNextOffer = false
  const fakeHub = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.url?.includes('/webrtc/offer')) {
        const reply = () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ type: 'answer', sdp: 'v=0\r\nanswer' }))
        }
        if (holdNextOffer) {
          holdNextOffer = false
          void offerHeld.then(reply)
        } else {
          reply()
        }
        return
      }
      if (req.url?.includes('/webrtc/close')) {
        const parsed = JSON.parse(body || '{}') as { sessionId?: string }
        if (parsed.sessionId) hubCloses.push(parsed.sessionId)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => fakeHub.listen(0, '127.0.0.1', resolve))
  const hubAddr = fakeHub.address()
  assert.ok(hubAddr && typeof hubAddr === 'object')
  let hubKilled = false
  const initialHub = {
    child: {
      exitCode: null,
      kill: () => {
        hubKilled = true
        return true
      },
    },
    origin: `http://127.0.0.1:${hubAddr.port}`,
    token: 'tok',
    port: hubAddr.port,
    hasTurn: false,
  }
  ;(host as unknown as Record<string, unknown>).hub = initialHub
  try {
    // 4a. Passive viewer connects and sends heartbeat; ensureHub() with TURN & second viewer keeps hub alive.
    const viewer1 = '66666666-6666-4666-8666-666666666666'
    const viewer2 = '77777777-7777-4777-8777-777777777777'
    await host.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: viewer1,
      sdp: 'v=0\r\n',
    })
    assert.equal(host.heartbeatPeer(viewer1), true)
    const sameHub = await host.ensureHub({
      stunUrls: ['stun:stun.cloudflare.com:3478'],
      turnUrls: ['turn:turn.cloudflare.com:3478'],
      turnUsername: 'u2',
      turnCredential: 'c2',
      expiresAt: Date.now() + 3_600_000,
    })
    assert.equal(sameHub, initialHub)
    assert.equal(hubKilled, false)
    await host.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: viewer2,
      sdp: 'v=0\r\n',
      turn: {
        stunUrls: ['stun:stun.cloudflare.com:3478'],
        turnUrls: ['turn:turn.cloudflare.com:3478'],
        turnUsername: 'u2',
        turnCredential: 'c2',
        expiresAt: Date.now() + 3_600_000,
      },
    })
    assert.equal(hubKilled, false)
    assert.equal(host.peers.liveCount(), 2)
    await host.webrtcClose({ deviceId: 'UDID-1', platform: 'ios', peerSessionId: viewer1 })
    await host.webrtcClose({ deviceId: 'UDID-1', platform: 'ios', peerSessionId: viewer2 })
    assert.equal(host.peers.liveCount(), 0)

    // 4b. Close before offer -> offer rejected immediately, liveCount stays 0.
    const preClosed = '44444444-4444-4444-8444-444444444444'
    await host.webrtcClose({ deviceId: 'UDID-1', platform: 'ios', peerSessionId: preClosed })
    await assert.rejects(
      () =>
        host.webrtcOffer({
          sessionId: 's1',
          deviceId: 'UDID-1',
          platform: 'ios',
          peerSessionId: preClosed,
          sdp: 'v=0\r\n',
        }),
      /already closed/i,
    )
    assert.equal(host.peers.liveCount(), 0)

    // 4c. Close arrives while offer is in flight -> hub peer is torn down, offer rejects, liveCount stays 0.
    const midFlight = '55555555-5555-4555-8555-555555555555'
    holdNextOffer = true
    const inFlight = host.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: midFlight,
      sdp: 'v=0\r\n',
    })
    await new Promise((r) => setTimeout(r, 30))
    await host.webrtcClose({ deviceId: 'UDID-1', platform: 'ios', peerSessionId: midFlight })
    releaseOffer()
    await assert.rejects(() => inFlight, /closed while connecting/i)
    assert.equal(host.peers.liveCount(), 0)
    assert.ok(hubCloses.filter((id) => id === midFlight).length >= 2)

    // 4d. After a >90s WorkspaceHub cut, the first heartbeat back tears down the peer on the hub
    //     (/webrtc/close), notifies the browser via onPeerExpired, tombstones it, and leaves
    //     liveCount() === 0 so no forgotten viewer can keep playing across a hub restart.
    const cutViewer = '88888888-8888-4888-8888-888888888888'
    await host.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: cutViewer,
      sdp: 'v=0\r\n',
    })
    const closesBeforeCut = hubCloses.filter((id) => id === cutViewer).length
    const noticesBeforeCut = expiredNotices.length
    const afterCut = Date.now() + PEER_HEARTBEAT_TIMEOUT_MS + 1_000
    assert.equal(host.heartbeatPeer(cutViewer, afterCut), false)
    // Wait briefly for the loopback POST /webrtc/close to land on fakeHub.
    for (
      let i = 0;
      i < 20 && hubCloses.filter((id) => id === cutViewer).length === closesBeforeCut;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(hubCloses.filter((id) => id === cutViewer).length, closesBeforeCut + 1)
    assert.equal(host.peers.liveCount(afterCut), 0)
    assert.equal(host.peers.isClosed(cutViewer, afterCut), true)
    assert.deepEqual(expiredNotices.slice(noticesBeforeCut), [
      { peerSessionId: cutViewer, reason: 'Viewer heartbeat timed out' },
    ])

    // A subsequent heartbeat for the already-tombstoned peer still emits expiry so a browser
    // that missed the first notice reconnects cleanly with a new peerSessionId.
    assert.equal(host.heartbeatPeer(cutViewer, afterCut + 500), false)
    assert.equal(expiredNotices.length, noticesBeforeCut + 2)
    assert.equal(expiredNotices.at(-1)?.peerSessionId, cutViewer)
  } finally {
    await new Promise<void>((resolve) => fakeHub.close(() => resolve()))
    await rm(raceRoot, { recursive: true, force: true })
  }
})

test('DeviceManager keeps open devices across a runner restart and drops those shut down meanwhile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-restore-'))
  let booted = new Set(['UDID-1', 'UDID-2'])
  const device = (id: string) => ({
    id,
    name: `iPhone ${id}`,
    platform: 'ios' as const,
    version: 'iOS 18.2',
    booted: booted.has(id),
    physical: false,
  })
  const stubHost = {
    listDevices: async () => ({
      platforms: [{ platform: 'ios' as const, available: true }],
      devices: [device('UDID-1'), device('UDID-2')],
    }),
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    webrtcOffer: async () => 'v=0\r\nanswer',
    webrtcClose: async () => {},
    releaseAgentSession: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  const caffeinate = () =>
    new CaffeinateLock(join(root, 'caffeinate.json'), 'linux') as CaffeinateLock
  const make = (events: Array<{ sessionId: string; info: DeviceInfo; teammateId?: string }>) =>
    new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: caffeinate(),
      emitChanged: (sessionId, info, teammateId) => events.push({ sessionId, info, teammateId }),
      onScreen: () => {},
      onInputClosed: () => {},
    })

  try {
    const first = make([])
    await first.start()
    await first.open({ sessionId: 's1', deviceId: 'UDID-1', teammateId: 't1' })
    await first.open({ sessionId: 's2', deviceId: 'UDID-2', teammateId: 't2' })
    await first.open({ sessionId: 's3', deviceId: 'UDID-1' })
    await first.close({ sessionId: 's3' })
    // An update stops the runner: helpers go, the simulators keep running.
    await first.stopAll()
    assert.equal(first.isOpen('s1', 'UDID-1'), false)

    // UDID-2 is shut down while no runner runs.
    booted = new Set(['UDID-1'])
    const events: Array<{ sessionId: string; info: DeviceInfo; teammateId?: string }> = []
    const second = make(events)
    const starting = second.start()
    // A stream asking before the restore is done waits for it rather than being refused.
    const answer = second.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: '33333333-3333-4333-8333-333333333333',
      sdp: 'v=0\r\noffer',
    })
    await starting
    assert.equal(await answer, 'v=0\r\nanswer')
    assert.equal(second.isOpen('s1', 'UDID-1'), true)
    assert.equal(second.isOpen('s2', 'UDID-2'), false)
    assert.equal(second.isOpen('s3', 'UDID-1'), false)
    assert.deepEqual(
      events.map((e) => [e.sessionId, e.info.deviceId, e.info.status, e.teammateId]),
      [['s2', 'UDID-2', 'stopped', 't2']],
    )
    assert.equal((await second.list('s1')).open[0]?.deviceId, 'UDID-1')

    // Opening it again (for a launcher) keeps it open once; closing it is remembered too.
    await second.open({ sessionId: 's1', deviceId: 'UDID-1', teammateId: 't1' })
    assert.equal(second.openForThread('s1').length, 1)
    await second.close({ sessionId: 's1' })
    await second.stopAll()
    const third = make([])
    await third.start()
    assert.equal(third.has('s1'), false)

    // A damaged file restores nothing and does not throw.
    await writeFile(join(root, 'open.json'), '{not json')
    const fourth = make([])
    await fourth.start()
    assert.equal(fourth.has('s1'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LocalDeviceHost starts a hub for a call without TURN with the last viewer TURN still valid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-turn-'))
  const host = new LocalDeviceHost(root)
  const spawned: Array<unknown> = []
  const fakeHub = () => ({
    child: { exitCode: null },
    origin: 'http://127.0.0.1:1',
    token: 'tok',
    hasTurn: true,
  })
  const internals = host as unknown as {
    spawnHub: (turn?: unknown) => Promise<unknown>
    hub?: unknown
  }
  internals.spawnHub = async (turn) => {
    spawned.push(turn)
    return fakeHub()
  }
  const turn = {
    turnUrls: ['turn:turn.cloudflare.com:3478'],
    turnUsername: 'u',
    turnCredential: 'c',
    expiresAt: Date.now() + 3_600_000,
  }
  try {
    // A viewer's offer brings TURN; the hub dies (a restart); the input channel starts it again.
    await host.ensureHub(turn)
    internals.hub = undefined
    await host.ensureHub()
    assert.deepEqual(spawned, [turn, turn])
    // Expired ones are not used.
    internals.hub = undefined
    ;(host as unknown as { lastTurn: unknown }).lastTurn = {
      ...turn,
      expiresAt: Date.now() + 1_000,
    }
    await host.ensureHub()
    assert.equal(spawned.at(-1), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DeviceManager restores neither another emulator on a reused serial nor a deleted thread', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-restore2-'))
  let listed = [
    {
      id: 'emulator-5554',
      name: 'Pixel_9_Pro',
      platform: 'android' as const,
      version: 'Android',
      booted: true,
      physical: false,
    },
    {
      id: 'UDID-1',
      name: 'iPhone 17',
      platform: 'ios' as const,
      version: 'iOS 27.0',
      booted: true,
      physical: false,
    },
  ]
  const stubHost = {
    listDevices: async () => ({ platforms: [], devices: listed }),
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    releaseAgentSession: async () => {},
    webrtcClose: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  const deleted = new Set<string>()
  const make = (events: Array<{ sessionId: string; info: DeviceInfo }>) =>
    new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caffeinate.json'), 'linux'),
      emitChanged: (sessionId, info) => events.push({ sessionId, info }),
      onScreen: () => {},
      onInputClosed: () => {},
      threadGone: async (sessionId) => deleted.has(sessionId),
    })
  try {
    const first = make([])
    await first.start()
    await first.open({ sessionId: 'android', deviceId: 'emulator-5554' })
    await first.open({ sessionId: 'kept', deviceId: 'UDID-1' })
    await first.open({ sessionId: 'deleted', deviceId: 'UDID-1' })
    await first.stopAll()

    // Another emulator took emulator-5554; the thread "deleted" went while no runner ran.
    listed = [{ ...listed[0]!, name: 'Pixel_8' }, listed[1]!]
    deleted.add('deleted')
    const events: Array<{ sessionId: string; info: DeviceInfo }> = []
    const second = make(events)
    await second.start()
    assert.equal(second.isOpen('android', 'emulator-5554'), false)
    assert.ok(
      events.some(
        (e) =>
          e.sessionId === 'android' && e.info.status === 'stopped' && e.info.name === 'Pixel_9_Pro',
      ),
    )
    assert.equal(second.isOpen('kept', 'UDID-1'), true)
    // The deletion check runs in the background, after the restore.
    for (let i = 0; i < 50 && second.isOpen('deleted', 'UDID-1'); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(second.isOpen('deleted', 'UDID-1'), false)
    await second.stopAll()
    const third = make([])
    await third.start()
    assert.equal(third.has('deleted'), false)
    assert.equal(third.isOpen('kept', 'UDID-1'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DeviceManager closes restored devices nobody claims, retries the deletion check, and skips serial-named emulators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-claim-'))
  const listed = [
    {
      id: 'emulator-5554',
      name: 'emulator-5554',
      platform: 'android' as const,
      version: 'Android',
      booted: true,
      physical: false,
    },
    {
      id: 'UDID-1',
      name: 'iPhone 17',
      platform: 'ios' as const,
      version: 'iOS 27.0',
      booted: true,
      physical: false,
    },
  ]
  const stubHost = {
    listDevices: async () => ({ platforms: [], devices: listed }),
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    webrtcOffer: async () => 'v=0\r\nanswer',
    releaseAgentSession: async () => {},
    webrtcClose: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  let probes = 0
  const make = (claimMs: number) =>
    new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caffeinate.json'), 'linux'),
      emitChanged: () => {},
      onScreen: () => {},
      onInputClosed: () => {},
      restoreClaimMs: claimMs,
      threadGone: async () => {
        probes += 1
        throw new Error('offline')
      },
    })
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
  }
  try {
    const first = make(60_000)
    await first.start()
    await first.open({ sessionId: 'android', deviceId: 'emulator-5554' })
    await first.open({ sessionId: 'watched', deviceId: 'UDID-1' })
    await first.open({ sessionId: 'moved', deviceId: 'UDID-1' })
    await first.stopAll()

    // Long enough for the assertions just after the restore, even on a busy machine.
    const second = make(800)
    await second.start()
    // Its identity cannot be confirmed: not restored.
    assert.equal(second.isOpen('android', 'emulator-5554'), false)
    assert.equal(second.isOpen('moved', 'UDID-1'), true)
    // A viewer comes back to "watched"; "moved" is never claimed and closes.
    await second.webrtcOffer({
      sessionId: 'watched',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: '66666666-6666-4666-8666-666666666666',
      sdp: 'v=0\r\noffer',
    })
    await until(() => !second.isOpen('moved', 'UDID-1'))
    assert.equal(second.isOpen('moved', 'UDID-1'), false)
    assert.equal(second.isOpen('watched', 'UDID-1'), true)
    // The deletion check failed (offline) and was asked once per restored thread at least.
    assert.ok(probes >= 2)
    await second.stopAll()
    const third = make(60_000)
    await third.start()
    assert.equal(third.has('moved'), false)
    assert.equal(third.isOpen('watched', 'UDID-1'), true)
    await third.stopAll()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Android is offered only with the SDK command-line tools and an emulator that takes a camera image', async (t) => {
  if (process.platform === 'win32') return t.skip('Linux SDK fixtures use executable shell scripts')
  const root = await mkdtemp(join(tmpdir(), 'brigade-sdk-'))
  const sdk = join(root, 'sdk')
  const script = (path: string, body: string) =>
    writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  try {
    await mkdir(join(sdk, 'platform-tools'), { recursive: true })
    await mkdir(join(sdk, 'emulator'), { recursive: true })
    await script(join(sdk, 'platform-tools', 'adb'), 'exit 0')
    await writeFile(join(sdk, 'emulator', 'source.properties'), 'Pkg.Revision=35.2.10\n')
    await script(
      join(sdk, 'emulator', 'emulator'),
      'echo "  Valid values for <mode> are:"; echo "     emulated"; echo "     webcam<N>"',
    )
    const env = { HOME: root, ANDROID_HOME: sdk, PATH: '/usr/bin:/bin' }
    const android = async () =>
      (await new LocalDeviceHost(join(root, 'state'), 'linux', env).platformAvailability()).find(
        (p) => p.platform === 'android',
      )

    // No command-line tools: avdmanager is what the hub lists AVDs with.
    assert.equal(detectAndroidSdk(env, 'linux').avdmanager, false)
    let found = await android()
    assert.equal(found?.available, false)
    assert.match(found?.reason ?? '', /Command-line Tools are missing/)

    // With them, an emulator that takes no camera image file is too old.
    await mkdir(join(sdk, 'cmdline-tools', 'latest', 'bin'), { recursive: true })
    await script(join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager'), 'exit 0')
    assert.equal(detectAndroidSdk(env, 'linux').avdmanager, true)
    found = await android()
    assert.equal(found?.available, false)
    assert.match(found?.reason ?? '', /Android Emulator .* is too old/)

    // An updated one does.
    await writeFile(join(sdk, 'emulator', 'source.properties'), 'Pkg.Revision=37.3.10\n')
    await script(
      join(sdk, 'emulator', 'emulator'),
      'echo "     imagefile:<filename> -> Camera will render an image file."',
    )
    found = await android()
    assert.equal(found?.available, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a mobile app's preview picks a simulator, never a phone it was not told of, and shows the one it reuses", async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-preview-pick-'))
  const devices = [
    // A phone on USB, booted, listed first.
    {
      id: 'PHONE',
      name: 'Pixel 8',
      platform: 'android' as const,
      version: 'Android 15',
      booted: true,
      physical: true,
    },
    {
      id: 'AVD',
      name: 'Pixel_9_Pro',
      platform: 'android' as const,
      version: 'Android 15',
      booted: false,
      physical: false,
    },
    {
      id: 'SIM-27',
      name: 'iPhone 17',
      platform: 'ios' as const,
      version: 'iOS 27.0',
      booted: true,
      physical: false,
    },
    {
      id: 'SIM-26',
      name: 'iPhone 17 Pro',
      platform: 'ios' as const,
      version: 'iOS 26.3',
      booted: false,
      physical: false,
    },
  ]
  const stubHost = {
    listDevices: async () => ({
      platforms: [
        { platform: 'ios' as const, available: true },
        { platform: 'android' as const, available: true },
      ],
      devices,
    }),
    bootDevice: async (target: { id: string }) => target.id,
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    releaseAgentSession: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  const events: Array<{ sessionId: string; info: DeviceInfo }> = []
  const manager = new DeviceManager({
    stateRoot: root,
    cloud: false,
    host: stubHost,
    caffeinate: new CaffeinateLock(join(root, 'caffeinate.json'), 'linux'),
    emitChanged: (sessionId, info) => events.push({ sessionId, info }),
    onScreen: () => {},
    onInputClosed: () => {},
  })
  try {
    await manager.start()
    const open = (platform: 'ios' | 'android', more: { name?: string; os?: string } = {}) =>
      manager.openForPreview({ sessionId: 's1', teammateId: 't1', platform, ...more })

    // Android: the emulator, though the phone is booted; the phone only by its name.
    assert.equal((await open('android')).deviceId, 'AVD')
    assert.equal((await open('android', { name: 'pixel 8' })).deviceId, 'PHONE')
    // iOS on version 26: not the booted iOS 27 one.
    assert.equal((await open('ios', { os: '26' })).deviceId, 'SIM-26')
    await assert.rejects(
      open('ios', { os: '25' }),
      /No iOS Simulator on version 25 on this computer\. It has iPhone 17 \(iOS 27\.0\), iPhone 17 Pro \(iOS 26\.3\)\./,
    )

    // The thread opened another device since: reusing SIM-26 makes it the one its Device view shows.
    events.length = 0
    assert.equal((await open('ios', { os: '26' })).deviceId, 'SIM-26')
    assert.deepEqual(
      events.map((e) => [e.sessionId, e.info.deviceId, e.info.status]),
      [['s1', 'SIM-26', 'running']],
    )
  } finally {
    await manager.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})

test('a preview that stops while its simulator boots leaves the device out of the thread', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-preview-boot-'))
  let booted!: (id: string) => void
  const stubHost = {
    listDevices: async () => ({
      platforms: [{ platform: 'ios' as const, available: true }],
      devices: [
        {
          id: 'SIM-1',
          name: 'iPhone 17 Pro',
          platform: 'ios' as const,
          version: 'iOS 26.3',
          booted: false,
          physical: false,
        },
      ],
    }),
    // A cold boot, which ends after the preview stopped.
    bootDevice: () => new Promise<string>((done) => (booted = done)),
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    releaseAgentSession: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  const events: DeviceInfo[] = []
  const manager = new DeviceManager({
    stateRoot: root,
    cloud: false,
    host: stubHost,
    caffeinate: new CaffeinateLock(join(root, 'caffeinate.json'), 'linux'),
    emitChanged: (_sessionId, info) => events.push(info),
    onScreen: () => {},
    onInputClosed: () => {},
  })
  try {
    await manager.start()
    const abort = new AbortController()
    const opening = manager.openForPreview({
      sessionId: 's1',
      teammateId: 't1',
      platform: 'ios',
      signal: abort.signal,
    })
    for (let i = 0; i < 100 && !booted; i++) await new Promise((done) => setTimeout(done, 10))
    abort.abort()
    booted('SIM-1')
    await assert.rejects(opening)
    assert.equal(manager.isOpen('s1', 'SIM-1'), false)
    assert.deepEqual(manager.openForThread('s1'), [])
    // Its Device view was told it started, then that it is not there: never that it runs.
    assert.deepEqual(
      events.map((e) => e.status),
      ['starting', 'stopped'],
    )
    // Nothing kept for the thread across a restart either.
    assert.equal(manager.has('s1'), false)
  } finally {
    await manager.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})

test('a preview that stops while its device is being taken for the thread gives back what it took', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-preview-lock-'))
  const stubHost = {
    listDevices: async () => ({
      platforms: [{ platform: 'ios' as const, available: true }],
      devices: [
        {
          id: 'SIM-1',
          name: 'iPhone 17 Pro',
          platform: 'ios' as const,
          version: 'iOS 26.3',
          booted: true,
          physical: false,
        },
      ],
    }),
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    releaseAgentSession: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  // The sleep lock, slow to take (its first PID record on a Mac): the preview stops meanwhile.
  const held = new Set<string>()
  let locked: (() => void) | undefined
  const caffeinate = {
    acquire: (key: string) =>
      new Promise<void>(
        (done) =>
          (locked = () => {
            held.add(key)
            done()
          }),
      ),
    release: async (key: string) => void held.delete(key),
    stop: async () => {},
    reapOrphan: async () => false,
  } as unknown as CaffeinateLock
  const events: DeviceInfo[] = []
  const manager = new DeviceManager({
    stateRoot: root,
    cloud: false,
    host: stubHost,
    caffeinate,
    emitChanged: (_sessionId, info) => events.push(info),
    onScreen: () => {},
    onInputClosed: () => {},
  })
  try {
    await manager.start()
    const abort = new AbortController()
    const opening = manager.openForPreview({
      sessionId: 's1',
      teammateId: 't1',
      platform: 'ios',
      signal: abort.signal,
    })
    for (let i = 0; i < 100 && !locked; i++) await new Promise((done) => setTimeout(done, 10))
    abort.abort()
    locked!()
    await assert.rejects(opening)
    assert.equal(manager.isOpen('s1', 'SIM-1'), false)
    assert.deepEqual(manager.openForThread('s1'), [])
    assert.deepEqual([...held], [])
    assert.deepEqual(
      events.map((e) => e.status),
      ['starting', 'stopped'],
    )
    // Not kept for a runner after this one either.
    await manager.stopAll()
    const next = new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caffeinate-next.json'), 'linux'),
      emitChanged: () => {},
      onScreen: () => {},
      onInputClosed: () => {},
    })
    await next.start()
    assert.equal(next.has('s1'), false)
    await next.stopAll()
  } finally {
    await manager.stopAll()
    await rm(root, { recursive: true, force: true })
  }
})

test('parseSimctlCatalog orders by lastUsedAt and Android parsers parse adb output cleanly', () => {
  const catalog = parseSimctlCatalog(
    JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-3': [
          {
            udid: 'OLD',
            name: 'iPhone 16',
            state: 'Shutdown',
            isAvailable: true,
            lastUsedAt: '2026-12-01T10:00:00Z',
          },
          {
            udid: 'NEW',
            name: 'iPhone 17 Pro',
            state: 'Shutdown',
            isAvailable: true,
            lastUsedAt: '2026-12-09T10:00:00Z',
          },
        ],
      },
    }),
  )
  assert.equal(catalog.lastUsedOrder.get('NEW'), 0)
  assert.equal(catalog.lastUsedOrder.get('OLD'), 1)
  assert.deepEqual(
    sortDevices(catalog.devices, catalog.lastUsedOrder).map((d) => d.id),
    ['NEW', 'OLD'],
  )

  assert.deepEqual(
    parseOnlineAdbSerials(
      [
        '* daemon not running; starting now at tcp:5037',
        '* daemon started successfully',
        'List of devices attached',
        'emulator-5554          device product:sdk_gphone64_arm64 transport_id:1',
        'emulator-5556          offline transport_id:2',
        'R5CR30ABCDE            device usb:1-1 model:Pixel_8 transport_id:3',
      ].join('\n'),
    ),
    ['emulator-5554', 'R5CR30ABCDE'],
  )
  assert.deepEqual(
    parseAdbGetprop(
      '[ro.kernel.qemu]: [1]\n[ro.build.version.release]: [16]\nnot a prop line\n[ro.product.model]: [Pixel 8]',
    ),
    {
      'ro.kernel.qemu': '1',
      'ro.build.version.release': '16',
      'ro.product.model': 'Pixel 8',
    },
  )
  assert.equal(parseEmuAvdName('Pixel_9_Pro\nOK\n'), 'Pixel_9_Pro')
  assert.equal(parseEmuAvdName('KO: could not get AVD name\n'), null)
})

test('LocalDeviceHost.listDevices probes Android directly with per-device isolation and never spawns the hub', async (t) => {
  if (process.platform === 'win32') return t.skip('Linux SDK fixtures use executable shell scripts')
  const root = await mkdtemp(join(tmpdir(), 'brigade-direct-list-'))
  const sdk = join(root, 'sdk')
  const script = (path: string, body: string) =>
    writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  try {
    await mkdir(join(sdk, 'platform-tools'), { recursive: true })
    await mkdir(join(sdk, 'emulator'), { recursive: true })
    await mkdir(join(sdk, 'cmdline-tools', 'latest', 'bin'), { recursive: true })
    await writeFile(join(sdk, 'emulator', 'source.properties'), 'Pkg.Revision=37.3.10\n')
    await script(join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager'), 'exit 0')
    await script(
      join(sdk, 'emulator', 'emulator'),
      [
        'if [ "$1" = "-help-camera-back" ]; then echo "imagefile:<filename>"; exit 0; fi',
        'if [ "$1" = "-list-avds" ]; then printf "Pixel_9_Pro\\nPixel_8\\n"; exit 0; fi',
        'exit 0',
      ].join('\n'),
    )
    // emulator-5554 fails getprop immediately (unresponsive); emulator-5556 answers cleanly.
    await script(
      join(sdk, 'platform-tools', 'adb'),
      [
        'if [ "$1" = "devices" ]; then',
        '  printf "List of devices attached\\nemulator-5554\\tdevice\\nemulator-5556\\tdevice\\n"',
        '  exit 0',
        'fi',
        'if [ "$2" = "emulator-5554" ]; then exit 1; fi',
        'if [ "$2" = "emulator-5556" ] && [ "$3" = "shell" ]; then',
        '  printf "[ro.kernel.qemu]: [1]\\n[ro.build.version.release]: [15]\\n"',
        '  exit 0',
        'fi',
        'if [ "$2" = "emulator-5556" ] && [ "$3" = "emu" ]; then',
        '  printf "Pixel_8\\nOK\\n"',
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n'),
    )
    const env = { HOME: root, ANDROID_HOME: sdk, PATH: '/usr/bin:/bin' }
    const host = new LocalDeviceHost(join(root, 'state'), 'linux', env)
    let hubSpawned = false
    ;(host as unknown as { ensureHub: () => Promise<never> }).ensureHub = async () => {
      hubSpawned = true
      throw new Error('listDevices must not spawn expo-device-hub')
    }

    const res = await host.listDevices('android')
    assert.equal(hubSpawned, false)
    assert.deepEqual(res.unresponsiveIds, ['emulator-5554'])
    assert.match(res.detail ?? '', /emulator-5554/)
    // Healthy booted emulator + stopped AVD both appear despite the broken emulator.
    assert.deepEqual(
      res.devices.map((d) => [d.id, d.name, d.booted, d.version]),
      [
        ['emulator-5556', 'Pixel_8', true, 'Android 15.0'],
        ['Pixel_9_Pro', 'Pixel_9_Pro', false, 'Android'],
      ],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LocalDeviceHost deduplicates serve-sim helper start per hub and self-heals on offer error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-ios-attach-'))
  let startCalls = 0
  let failNextOffer = false
  const fakeHub = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url?.includes('/grid/api/start')) {
        startCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url?.includes('/webrtc/offer')) {
        if (failNextOffer) {
          failNextOffer = false
          res.writeHead(502, { 'content-type': 'text/plain' })
          res.end('helper exited')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'answer', sdp: 'v=0\r\nanswer' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => fakeHub.listen(0, '127.0.0.1', resolve))
  const hubAddr = fakeHub.address()
  assert.ok(hubAddr && typeof hubAddr === 'object')
  const host = new LocalDeviceHost(root)
  ;(host as unknown as Record<string, unknown>).hub = {
    child: { exitCode: null, kill: () => true },
    origin: `http://127.0.0.1:${hubAddr.port}`,
    token: 'tok',
    port: hubAddr.port,
    hasTurn: true,
  }
  try {
    // attachDevice + webrtcOffer + second attachDevice only call /grid/api/start once.
    await host.attachDevice({ id: 'UDID-1', platform: 'ios' })
    await host.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: '11111111-1111-4111-8111-111111111111',
      sdp: 'v=0\r\n',
    })
    await host.attachDevice({ id: 'UDID-1', platform: 'ios' })
    assert.equal(startCalls, 1)

    // If the serve-sim helper died independently, webrtcOffer re-attaches and succeeds on retry.
    failNextOffer = true
    const sdp = await host.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: '22222222-2222-4222-8222-222222222222',
      sdp: 'v=0\r\n',
    })
    assert.equal(sdp, 'v=0\r\nanswer')
    assert.equal(startCalls, 2)
  } finally {
    await new Promise<void>((resolve) => fakeHub.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test('DeviceManager restores iOS independently of Android failures, retries transient failures, and scopes open() lists by platform', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brigade-restore-resilient-'))
  let iosFails = false
  let iosBooted = true
  let androidState: 'fail' | 'unresponsive' | 'ok' = 'fail'
  const listedPlatforms: Array<string | undefined> = []

  const stubHost = {
    listDevices: async (platform?: 'ios' | 'android') => {
      listedPlatforms.push(platform)
      if (platform === 'ios') {
        if (iosFails) {
          return {
            platforms: [{ platform: 'ios' as const, available: true }],
            devices: [],
            failedPlatforms: ['ios' as const],
            detail: 'simctl timed out',
          }
        }
        return {
          platforms: [{ platform: 'ios' as const, available: true }],
          devices: [
            {
              id: 'UDID-1',
              name: 'iPhone 17 Pro',
              platform: 'ios' as const,
              version: 'iOS 26.3',
              booted: iosBooted,
              physical: false,
            },
          ],
        }
      }
      if (platform === 'android') {
        if (androidState === 'fail') {
          return {
            platforms: [{ platform: 'android' as const, available: true }],
            devices: [],
            failedPlatforms: ['android' as const],
            detail: 'adb timed out',
          }
        }
        if (androidState === 'unresponsive') {
          return {
            platforms: [{ platform: 'android' as const, available: true }],
            devices: [],
            unresponsiveIds: ['emulator-5554'],
            detail: 'Android device emulator-5554 did not respond in time.',
          }
        }
        return {
          platforms: [{ platform: 'android' as const, available: true }],
          devices: [
            {
              id: 'emulator-5554',
              name: 'Pixel_9_Pro',
              platform: 'android' as const,
              version: 'Android 16.0',
              booted: true,
              physical: false,
            },
          ],
        }
      }
      return {
        platforms: [
          { platform: 'ios' as const, available: true },
          { platform: 'android' as const, available: true },
        ],
        devices: [
          {
            id: 'UDID-1',
            name: 'iPhone 17 Pro',
            platform: 'ios' as const,
            version: 'iOS 26.3',
            booted: iosBooted,
            physical: false,
          },
          {
            id: 'emulator-5554',
            name: 'Pixel_9_Pro',
            platform: 'android' as const,
            version: 'Android 16.0',
            booted: true,
            physical: false,
          },
        ],
      }
    },
    attachDevice: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok' }),
    webrtcOffer: async () => 'v=0\r\nanswer',
    webrtcClose: async () => {},
    releaseAgentSession: async () => {},
    reapOrphans: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
  }

  try {
    // 1. Open both iOS and Android, then restart the runner.
    androidState = 'ok'
    const first = new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caf-1.json'), 'linux'),
      emitChanged: () => {},
      onScreen: () => {},
      onInputClosed: () => {},
    })
    await first.start()
    await first.open({ sessionId: 's1', deviceId: 'UDID-1', platform: 'ios' })
    await first.open({ sessionId: 's1', deviceId: 'emulator-5554', platform: 'android' })
    await first.stopAll()

    // 2. On restart, Android fails initially while iOS succeeds: iOS is open immediately,
    //    Android is NOT falsely marked stopped, and recovers automatically on retry.
    androidState = 'unresponsive'
    const events: Array<{ sessionId: string; info: DeviceInfo }> = []
    const second = new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caf-2.json'), 'linux'),
      emitChanged: (sessionId, info) => events.push({ sessionId, info }),
      onScreen: () => {},
      onInputClosed: () => {},
      restoreRetryMs: 25,
    })
    await second.start()
    assert.equal(second.isOpen('s1', 'UDID-1'), true)
    assert.equal(second.isOpen('s1', 'emulator-5554'), false)
    assert.equal(events.length, 0)

    androidState = 'ok'
    await until(() => second.isOpen('s1', 'emulator-5554'))
    assert.equal(second.isOpen('s1', 'emulator-5554'), true)
    assert.equal(events.length, 0)
    await second.stopAll()

    // 3. When iOS listing fails on restart, iOS restores optimistically and reconciles once
    //    simctl responds (closing if it actually shut down meanwhile).
    iosFails = true
    iosBooted = false
    const events3: Array<{ sessionId: string; info: DeviceInfo }> = []
    const third = new DeviceManager({
      stateRoot: root,
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caf-3.json'), 'linux'),
      emitChanged: (sessionId, info) => events3.push({ sessionId, info }),
      onScreen: () => {},
      onInputClosed: () => {},
      restoreRetryMs: 25,
    })
    await third.start()
    assert.equal(third.isOpen('s1', 'UDID-1'), true)
    iosFails = false
    await until(() => !third.isOpen('s1', 'UDID-1'))
    assert.ok(events3.some((e) => e.info.deviceId === 'UDID-1' && e.info.status === 'stopped'))
    await third.stopAll()

    // 4. open() with platform='ios' and an empty cache lists only iOS, never Android.
    iosBooted = true
    listedPlatforms.length = 0
    const fourth = new DeviceManager({
      stateRoot: join(root, 'fresh'),
      cloud: false,
      host: stubHost,
      caffeinate: new CaffeinateLock(join(root, 'caf-4.json'), 'linux'),
      emitChanged: () => {},
      onScreen: () => {},
      onInputClosed: () => {},
    })
    await fourth.start()
    await fourth.open({ sessionId: 's2', deviceId: 'UDID-1', platform: 'ios', boot: false })
    assert.deepEqual(listedPlatforms, ['ios'])
    await fourth.stopAll()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('parseAdbEmulatorPorts, parsePsEtimeSeconds, buildHubEnv, and findHeadlessAvdProcesses isolate Brigade-owned offline headless AVDs', () => {
  const ports = parseAdbEmulatorPorts(
    [
      'List of devices attached',
      'emulator-5554          offline transport_id:1',
      'emulator-5556          device product:sdk_gphone64_arm64 transport_id:2',
      'R5CR30ABCDE            offline transport_id:3',
    ].join('\n'),
  )
  assert.deepEqual([...ports.offline], [5554])
  assert.deepEqual([...ports.online], [5556])

  assert.equal(parsePsEtimeSeconds('00:00'), 0)
  assert.equal(parsePsEtimeSeconds('00:05'), 5)
  assert.equal(parsePsEtimeSeconds('03:00'), 180)
  assert.equal(parsePsEtimeSeconds('01:02:03'), 3723)
  assert.equal(parsePsEtimeSeconds('2-03:04:05'), ((2 * 24 + 3) * 60 + 4) * 60 + 5)
  assert.equal(parsePsEtimeSeconds('1-02:03'), null)
  assert.equal(parsePsEtimeSeconds('00:60'), null)
  assert.equal(parsePsEtimeSeconds('1-24:00:00'), null)
  assert.equal(parsePsEtimeSeconds('not-a-time'), null)

  const tag = brigadeEmulatorTag('/tmp/brigade-state')
  assert.match(tag, /^brigade\.host=[0-9a-f]{12}$/)
  assert.equal(brigadeEmulatorTag('/tmp/brigade-state'), tag)
  assert.notEqual(brigadeEmulatorTag('/tmp/other-state'), tag)

  const hubEnv = buildHubEnv({}, '/tmp/brigade-state/hub', tag)
  assert.equal(hubEnv.EXPO_DEVICE_HUB_STATE_DIR, '/tmp/brigade-state/hub')
  assert.equal(hubEnv.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS, `-prop ${tag}`)
  const withExisting = buildHubEnv(
    { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: '-writable-system' },
    '/tmp/brigade-state/hub',
    tag,
  )
  assert.equal(withExisting.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS, `-writable-system -prop ${tag}`)
  const deduped = buildHubEnv(withExisting, '/tmp/brigade-state/hub', tag)
  assert.equal(deduped.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS, `-writable-system -prop ${tag}`)

  const psOut = [
    `37197 1-02:03:04 /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_9_Pro -no-audio -no-window -port 5554 -prop ${tag}`,
    // SDK path containing spaces and multiple -prop flags is still recognized.
    `38000      05:30 /Users/Jane Doe/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_9_Pro -no-window -port 5556 -prop foo=bar -prop ${tag}`,
    // External headless emulator without our ownership tag: never matched.
    '38500      12:00 /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_9_Pro -no-window -port 5566',
    // Emulator owned by a different Brigade host: never matched.
    '38600      12:00 /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_9_Pro -no-window -port 5568 -prop brigade.host=000000000000',
    // Read-only headless instance does not own the AVD write lock: never matched.
    `39000      12:00 /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_9_Pro -no-window -read-only -port 5558 -prop ${tag}`,
    // Interactive Android Studio window (no -no-window): never matched.
    `41000      12:00 /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9_Pro -port 5560 -prop ${tag}`,
    // Different AVD: never matched.
    `42000      12:00 /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_8 -no-window -port 5562 -prop ${tag}`,
    // Unrelated process mentioning the flags: never matched.
    `43000      12:00 node script.js -avd Pixel_9_Pro -no-window -port 5554 -prop ${tag}`,
    // Malformed etime: never matched.
    `44000       oops /Users/me/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd Pixel_9_Pro -no-window -port 5564 -prop ${tag}`,
  ].join('\n')
  assert.deepEqual(findHeadlessAvdProcesses(psOut, 'Pixel_9_Pro', tag), [
    { pid: 37197, port: 5554, elapsedSeconds: ((24 + 2) * 60 + 3) * 60 + 4 },
    { pid: 38000, port: 5556, elapsedSeconds: 330 },
  ])
})

test(
  'LocalDeviceHost.bootDevice preserves external/cold-booting/transiently-offline AVDs, reaps persistently frozen Brigade-owned AVDs without unlinking locks, and deduplicates concurrent boots',
  { skip: process.platform === 'win32' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'brigade-reap-avd-'))
    const sdk = join(root, 'sdk')
    const avdDir = join(root, '.android', 'avd', 'Pixel_9_Pro.avd')
    await mkdir(join(sdk, 'platform-tools'), { recursive: true })
    await mkdir(avdDir, { recursive: true })
    const lockFile = join(avdDir, 'hardware-qemu.ini.lock')
    const multiLockFile = join(avdDir, 'multiinstance.lock')
    const stateDir = join(root, 'state')
    const tag = brigadeEmulatorTag(stateDir)

    const fakeQemuBin = join(root, 'qemu-system-aarch64-headless')
    await symlink(process.execPath, fakeQemuBin)
    const spawnFakeQemu = (extra: string[]) =>
      spawn(
        fakeQemuBin,
        [
          '-e',
          'setInterval(() => {}, 60000)',
          '--',
          '-avd',
          'Pixel_9_Pro',
          '-no-window',
          '-port',
          '5554',
          ...extra,
        ],
        { stdio: 'ignore' },
      )

    // Start an external headless emulator (no Brigade ownership tag) on port 5554.
    const externalQemu = spawnFakeQemu([])
    assert.ok(externalQemu.pid && externalQemu.pid > 1)
    let ownedQemu: ReturnType<typeof spawn> | undefined

    const adbPath = join(sdk, 'platform-tools', 'adb')
    const writeAdb = async (pid: number, mode: 'offline' | 'transient') => {
      const marker = join(root, `probe-${pid}`)
      await rm(marker, { force: true }).catch(() => undefined)
      await writeFile(
        adbPath,
        [
          '#!/bin/sh',
          'if [ "$1" = "devices" ]; then',
          '  echo "List of devices attached"',
          `  if ! kill -0 ${pid} 2>/dev/null; then exit 0; fi`,
          mode === 'transient'
            ? `  if [ -f "${marker}" ]; then printf "emulator-5554\\tdevice\\n"; else touch "${marker}"; printf "emulator-5554\\toffline\\n"; fi`
            : '  printf "emulator-5554\\toffline\\n"',
          '  exit 0',
          'fi',
          'if [ "$3" = "shell" ] && [ "$4" = "true" ]; then exit 0; fi',
          'exit 1',
        ].join('\n'),
        { mode: 0o755 },
      )
    }

    let bootCalls = 0
    let failNextBoot = true
    let holdBoot: (() => void) | undefined
    let holdNextBoot = false
    const fakeHub = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.url === '/api/devices/boot') {
          bootCalls += 1
          if (failNextBoot) {
            failNextBoot = false
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                ok: false,
                error:
                  'The emulator process for "Pixel_9_Pro" exited with code 1 before coming online.',
              }),
            )
            return
          }
          const finish = () => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, serial: 'emulator-5554' }))
          }
          if (holdNextBoot) {
            holdNextBoot = false
            holdBoot = finish
            return
          }
          finish()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((resolve) => fakeHub.listen(0, '127.0.0.1', resolve))
    const hubAddr = fakeHub.address()
    assert.ok(hubAddr && typeof hubAddr === 'object')

    const env = { HOME: root, ANDROID_HOME: sdk, PATH: '/usr/bin:/bin' }
    const stubHub = {
      child: { exitCode: null, kill: () => true },
      origin: `http://127.0.0.1:${hubAddr.port}`,
      token: 'tok',
      port: hubAddr.port,
      hasTurn: true,
    }
    const device = {
      id: 'Pixel_9_Pro',
      name: 'Pixel_9_Pro',
      platform: 'android' as const,
      version: 'Android',
      booted: false,
      physical: false,
    }

    try {
      assert.equal(FROZEN_AVD_MIN_AGE_SECONDS, 180)
      assert.equal(FROZEN_AVD_CONFIRM_PROBES, 3)

      const fastHost = new LocalDeviceHost(stateDir, process.platform, env, undefined, {
        frozenAvdMinAgeSeconds: 0,
        frozenAvdConfirmProbes: 3,
        frozenAvdConfirmIntervalMs: 25,
      })
      ;(fastHost as unknown as Record<string, unknown>).hub = stubHub

      // 1. An external headless emulator (missing our -prop ownership tag) is NEVER reaped,
      //    even when offline and past the age threshold.
      await writeAdb(externalQemu.pid, 'offline')
      failNextBoot = true
      await assert.rejects(() => fastHost.bootDevice(device), /exited with code 1/)
      assert.equal(bootCalls, 1)
      assert.equal(externalQemu.exitCode, null)
      assert.equal(externalQemu.signalCode, null)
      externalQemu.kill('SIGKILL')
      await new Promise<void>((resolve) => externalQemu.once('exit', () => resolve()))

      // Now spawn a Brigade-owned headless emulator carrying this host's ownership tag.
      ownedQemu = spawnFakeQemu(['-prop', tag])
      assert.ok(ownedQemu.pid && ownedQemu.pid > 1)
      await writeFile(lockFile, `${ownedQemu.pid}\0`)
      await writeFile(multiLockFile, '')
      const ownedExited = new Promise<void>((resolve) => ownedQemu!.once('exit', () => resolve()))

      // 2. Default min-age (180s) spares a freshly-started Brigade-owned AVD still cold-booting.
      await writeAdb(ownedQemu.pid, 'offline')
      const defaultHost = new LocalDeviceHost(stateDir, process.platform, env)
      ;(defaultHost as unknown as Record<string, unknown>).hub = stubHub
      bootCalls = 0
      failNextBoot = true
      await assert.rejects(() => defaultHost.bootDevice(device), /exited with code 1/)
      assert.equal(bootCalls, 1)
      assert.equal(ownedQemu.exitCode, null)
      assert.equal(ownedQemu.signalCode, null)

      // 3. Even when aged, a single transient ADB offline that recovers on the next probe spares
      //    the Brigade-owned emulator.
      await writeAdb(ownedQemu.pid, 'transient')
      bootCalls = 0
      failNextBoot = true
      await assert.rejects(() => fastHost.bootDevice(device), /exited with code 1/)
      assert.equal(bootCalls, 1)
      assert.equal(ownedQemu.exitCode, null)
      assert.equal(ownedQemu.signalCode, null)

      // 4. Persistently offline across all 3 consecutive probes: reaps the Brigade-owned AVD,
      //    retries boot once, and leaves AVD lock files untouched for AOSP to reclaim.
      await writeAdb(ownedQemu.pid, 'offline')
      bootCalls = 0
      failNextBoot = true
      const serial = await fastHost.bootDevice(device)
      await ownedExited
      assert.equal(serial, 'emulator-5554')
      assert.equal(bootCalls, 2)
      await assert.doesNotReject(() => stat(lockFile))
      await assert.doesNotReject(() => stat(multiLockFile))

      // 5. Concurrent bootDevice calls for the same AVD share a single in-flight boot and never collide.
      holdNextBoot = true
      const first = fastHost.bootDevice(device)
      const second = fastHost.bootDevice(device)
      for (let i = 0; i < 50 && !holdBoot; i++) await new Promise((r) => setTimeout(r, 10))
      assert.equal(bootCalls, 3)
      holdBoot!()
      assert.deepEqual(await Promise.all([first, second]), ['emulator-5554', 'emulator-5554'])
      assert.equal(bootCalls, 3)
    } finally {
      for (const child of [externalQemu, ownedQemu]) {
        try {
          child?.kill('SIGKILL')
        } catch {
          // Already exited.
        }
      }
      await new Promise<void>((resolve) => fakeHub.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('DeviceManager.connectionLost closes the device hub input sockets, those being opened too, and keeps the device and its video', async () => {
  // The runner's connection to the API dropped (1006): the API forgot its relayed input streams
  // and cannot send device.input.close, so the runner lets go of their serve-sim sockets itself,
  // else they pile up to serve-sim's limit of HID clients per simulator.
  const root = await mkdtemp(join(tmpdir(), 'brigade-mgr-lost-'))
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  const wsAddr = wss.address()
  assert.ok(wsAddr && typeof wsAddr === 'object')
  let hubSockets = 0
  let hubSocketsClosed = 0
  wss.on('connection', (ws) => {
    hubSockets += 1
    ws.on('close', () => (hubSocketsClosed += 1))
  })
  const caffeinate = new CaffeinateLock(join(root, 'caffeinate.json'), 'linux')
  let holdAttach: Promise<void> | undefined
  const closedPeers: string[] = []
  const stubHost = {
    listDevices: async () => ({
      platforms: [{ platform: 'ios' as const, available: true }],
      devices: [
        {
          id: 'UDID-1',
          name: 'iPhone 16',
          platform: 'ios' as const,
          version: 'iOS 18.2',
          booted: true,
          physical: false,
        },
      ],
    }),
    attachDevice: async () => {
      await holdAttach
      return { origin: `http://127.0.0.1:${wsAddr.port}`, token: 'tok' }
    },
    webrtcOffer: async () => 'v=0\r\nanswer',
    webrtcClose: async ({ peerSessionId }: { peerSessionId: string }) => {
      closedPeers.push(peerSessionId)
    },
    releaseAgentSession: async () => {},
    shutdownDevice: async () => {},
    stopAll: async () => {},
  } as unknown as LocalDeviceHost
  const closedStreams: string[] = []
  const manager = new DeviceManager({
    stateRoot: root,
    cloud: false,
    host: stubHost,
    caffeinate,
    emitChanged: () => {},
    onScreen: () => {},
    onInputClosed: (streamId) => closedStreams.push(streamId),
  })
  const until = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(check(), `timed out waiting for ${what}`)
  }
  try {
    await manager.open({ sessionId: 's1', deviceId: 'UDID-1', platform: 'ios', forAgent: false })
    await manager.webrtcOffer({
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
      peerSessionId: '11111111-1111-4111-8111-111111111111',
      sdp: 'v=0\r\noffer',
    })
    for (const streamId of ['stream-1', 'stream-2'])
      await manager.openInputBridge({
        streamId,
        sessionId: 's1',
        deviceId: 'UDID-1',
        platform: 'ios',
      })
    assert.equal(manager.inputBridge.count, 2)
    await until(() => hubSockets === 2, 'two sockets at the device hub')

    // One more is being opened (its hub attach under way) as the connection drops.
    let release!: () => void
    holdAttach = new Promise<void>((resolve) => (release = resolve))
    const opening = manager.openInputBridge({
      streamId: 'stream-3',
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
    })
    await new Promise((r) => setTimeout(r, 20))

    manager.connectionLost()
    assert.equal(manager.inputBridge.count, 0)
    await until(() => hubSocketsClosed === 2, 'the sockets closed at the device hub')

    release()
    await opening
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(manager.inputBridge.count, 0, 'one opened for the lost connection is not')
    assert.equal(hubSockets, 2)
    // The API forgot these streams: nothing is sent about them.
    assert.deepEqual(closedStreams, [])
    // The device and its video go on.
    assert.equal(manager.isOpen('s1', 'UDID-1'), true)
    assert.deepEqual(closedPeers, [])

    // Once back, a dashboard's new stream opens as before.
    holdAttach = undefined
    await manager.openInputBridge({
      streamId: 'stream-4',
      sessionId: 's1',
      deviceId: 'UDID-1',
      platform: 'ios',
    })
    assert.equal(manager.inputBridge.count, 1)
  } finally {
    manager.inputBridge.closeAll()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test('hubStderrLine logs the device hub errors and never its session token or TURN credentials', () => {
  const secrets = ['hub-session-token-123', 'turn-user-42', 'turn-secret-xyz']
  assert.equal(
    hubStderrLine('  [hid] Input setup failed: too many clients  ', secrets),
    '[hid] Input setup failed: too many clients',
  )
  assert.equal(hubStderrLine('', secrets), undefined)
  // The line printing the session token, and any naming a token or a credential.
  assert.equal(hubStderrLine('Ready at http://127.0.0.1:1234/?token=abc.DEF-1', secrets), undefined)
  assert.equal(hubStderrLine('session token: hub-session-token-123', secrets), undefined)
  assert.equal(hubStderrLine('TURN credential rejected', secrets), undefined)
  assert.equal(hubStderrLine('Authorization: Bearer xyz', secrets), undefined)
  // A secret in a line that names none.
  assert.equal(hubStderrLine('ice: turn-secret-xyz@turn.example.com failed', secrets), undefined)
  assert.equal(hubStderrLine('user turn-user-42 allocated', secrets), undefined)
  assert.equal(hubStderrLine('peer hub-session-token-123 gone', secrets), undefined)
  // A TURN URL's user info is masked.
  assert.equal(
    hubStderrLine('ice: turns:someone:pw@turn.example.com:5349 unreachable', [undefined]),
    'ice: turn:[redacted]@turn.example.com:5349 unreachable',
  )
  // A secret too short to tell apart does not hide every line.
  assert.equal(hubStderrLine('[hid] ready', ['a']), '[hid] ready')
  assert.match(hubStderrLine(`[hid] ${'x'.repeat(2_000)}`, [])!, /^\[hid\] x+ \[cut\]$/)
  assert.ok(hubStderrLine(`[hid] ${'x'.repeat(2_000)}`, [])!.length < 600)

  // At most HUB_STDERR_LINES_PER_MINUTE lines a minute, then one notice of those left out.
  const logged: string[] = []
  let now = 0
  const log = hubStderrLogger(
    () => secrets,
    (line) => logged.push(line),
    () => now,
  )
  log('?token=hub-session-token-123')
  for (let i = 0; i < HUB_STDERR_LINES_PER_MINUTE + 5; i++) log(`[hid] failure ${i}`)
  assert.equal(logged.length, HUB_STDERR_LINES_PER_MINUTE)
  assert.equal(logged[0], '[device-hub] [hid] failure 0')
  now = 60_000
  log('[hid] later')
  assert.deepEqual(logged.slice(-2), [
    '[device-hub] 5 more stderr lines not logged',
    '[device-hub] [hid] later',
  ])
  assert.ok(logged.every((line) => !secrets.some((secret) => line.includes(secret))))
})
