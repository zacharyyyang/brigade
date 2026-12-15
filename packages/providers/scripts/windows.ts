// Windows templates at boat (docs/windows-vms.md): build one, try it, share it.
//   pnpm --filter @brigade/providers windows build <name> [--version 11] [--profiles dev,...] [--keep]
//   pnpm --filter @brigade/providers windows try <template> [--keep]
//   pnpm --filter @brigade/providers windows share <name> <file>   (the code is written to <file>)
//   pnpm --filter @brigade/providers windows list
// Reads BOAT_API_KEY from the environment, else from apps/api/.env.
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { runCommand, waitUntilReady } from '@boatdev/sdk'
import { boatClient, createBoatProvider } from '../src/boat/index.js'
import { createBoatWindows, saveWindowsTemplate } from '../src/boat/windows.js'

const envFile = new URL('../../../apps/api/.env', import.meta.url).pathname
if (!process.env.BOAT_API_KEY && existsSync(envFile)) process.loadEnvFile(envFile)
const apiKey = process.env.BOAT_API_KEY
if (!apiKey) throw new Error('Set BOAT_API_KEY (or put it in apps/api/.env)')

const boat = boatClient(apiKey)
const vms = createBoatProvider({ apiKey, autoStopSeconds: null })
const windows = createBoatWindows({ apiKey })

const [command, name = '', ...rest] = process.argv.slice(2)
const flag = (f: string) => {
  const i = rest.indexOf(f)
  return i === -1 ? undefined : (rest[i + 1] ?? '')
}
const has = (f: string) => rest.includes(f)
const log = (line: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`)
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`

async function build() {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(name)) throw new Error('usage: build <name> (a-z, 0-9, -)')
  const begun = Date.now()
  // The guest side: winvm, its compose file, the install's setup and the profiles.
  const guest = new URL('../windows', import.meta.url).pathname
  const tarball = execFileSync('tar', ['czf', '-', '-C', guest, '.'])

  // A template keeps its VM's size: large, so its copies have room for Windows (8 GB, 6 cores).
  const created = await boat.create({ type: 'large', noEnv: true, ttlSeconds: 6 * 3600 })
  const ref = { provider: 'boat', id: created.sandbox.id }
  log(`building on ${ref.id}`)
  try {
    await boat.update({ sandboxId: ref.id, name: `winvm-build-${name}` })
    await waitUntilReady(boat, ref.id)
    await boat.writeFile({
      sandboxId: ref.id,
      path: '/home/user/winvm-guest.tgz',
      content: tarball.toString('base64'),
      encoding: 'base64',
    })
    const settings = Object.entries({
      VERSION: flag('--version'),
      PROFILES: flag('--profiles')?.replaceAll(',', ' '),
      RAM_SIZE: flag('--ram'),
      CPU_CORES: flag('--cores'),
      LANGUAGE: flag('--language'),
    })
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}='${v}'`)
      .join(' ')
    const setup = await vms.exec(
      ref,
      'set -e; rm -rf ~/winvm-src; mkdir ~/winvm-src; tar xzf ~/winvm-guest.tgz -C ~/winvm-src; ' +
        `${settings} bash ~/winvm-src/install.sh`,
    )
    if (setup.exitCode !== 0) throw new Error(`install.sh failed: ${setup.stderr || setup.stdout}`)

    // An hour or more: a detached command, followed (it reconnects across boat's 10-minute cuts).
    let exitCode: number | null = null
    for await (const frame of runCommand(boat, ref.id, 'winvm build 2>&1')) {
      if (frame.type === 'stdout' || frame.type === 'stderr')
        process.stdout.write(String(frame.data))
      if (frame.type === 'exit') exitCode = Number(frame.exitCode ?? 1)
      if (frame.type === 'error') throw new Error(`winvm build: ${String(frame.message)}`)
    }
    if (exitCode !== 0) throw new Error(`winvm build exited ${exitCode}`)

    // Saved stopped: Windows is shut down and its disk sealed, and boat's stop takes the snapshot.
    log('stopping the VM to save it')
    await vms.stop(ref)
    for (;;) {
      const { sandbox } = await boat.get({ sandboxId: ref.id })
      if (sandbox.state === 'archived') break
      if (sandbox.state === 'error') throw new Error(`boat could not stop ${ref.id}`)
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
    log(`saving the template ${name}`)
    const saved = await saveWindowsTemplate({ apiKey: apiKey!, sandboxId: ref.id, name })
    const size = saved.sizeBytes ? ` (${(saved.sizeBytes / 2 ** 30).toFixed(1)} GiB)` : ''
    log(`template ${name} saved${size} in ${minutes(Date.now() - begun)}`)
  } finally {
    if (has('--keep')) log(`kept ${ref.id}`)
    else await vms.destroy(ref).catch((error) => log(`could not delete ${ref.id}: ${error}`))
  }
}

async function tryTemplate() {
  if (!name) throw new Error('usage: try <template>')
  const begun = Date.now()
  const ref = await windows.create({
    template: name,
    name: `winvm-try-${name}`.slice(0, 60),
    key: `winvm-try-${name}-${begun}`,
    onCreated: (r) => log(`made ${r.id}`),
    onStep: (step, ms) => log(`${step} after ${minutes(ms)}`),
  })
  try {
    const run = await windows.run(
      ref,
      '$os = Get-CimInstance Win32_OperatingSystem; "$($os.Caption) $($os.Version), up since $($os.LastBootUpTime)"; ' +
        '"user: $env:USERNAME"; "free on C: $([math]::Round((Get-PSDrive C).Free / 1GB, 1)) GB"',
    )
    process.stdout.write(run.stdout)
    if (run.exitCode !== 0) throw new Error(`a command in Windows failed: ${run.stderr}`)

    const r0 = Date.now()
    await windows.run(ref, 'New-Item -ItemType File C:\\winvm-reset-check.txt | Out-Null')
    await windows.reset(ref)
    const gone = await windows.run(ref, 'Test-Path C:\\winvm-reset-check.txt')
    if (gone.stdout.trim() !== 'False') throw new Error(`reset kept a change: ${gone.stdout}`)
    log(`reset to the template and booted in ${minutes(Date.now() - r0)}`)
    log(`ready to use ${minutes(Date.now() - begun)} after asking`)
  } finally {
    if (has('--keep')) log(`kept ${ref.id}`)
    else await windows.destroy(ref)
  }
}

async function share() {
  const file = rest[0]
  if (!name || !file) throw new Error('usage: share <name> <file>')
  // The code lets any boat account make VMs from this template: shown once, kept in a file.
  const shared = await boat.createSnapshotShare({ name })
  writeFileSync(file, `${shared.shareCode}\n`, { mode: 0o600 })
  log(`share code of ${name} written to ${file}`)
}

async function list() {
  const { snapshots, allowance } = await boat.listNamedSnapshots({})
  for (const s of snapshots)
    console.log(
      `${s.name}\t${s.status}\t${((s.sizeBytes ?? 0) / 2 ** 30).toFixed(1)} GiB\t${s.createdAt?.toISOString()}`,
    )
  console.log(`${allowance?.used ?? '?'} of ${allowance?.free ?? '?'} included snapshots used`)
}

try {
  switch (command) {
    case 'build':
      await build()
      break
    case 'try':
      await tryTemplate()
      break
    case 'share':
      await share()
      break
    case 'list':
      await list()
      break
    default:
      console.error('usage: windows <build|try|share|list> ...')
      process.exitCode = 1
  }
} catch (error) {
  const response = (error as { response?: Response }).response
  console.error(response ? `boat ${response.status}: ${await response.text()}` : error)
  process.exitCode = 1
}
