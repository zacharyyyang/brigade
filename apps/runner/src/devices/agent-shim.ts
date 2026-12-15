// Per-session agent-device launcher and 0600 endpoint config.
//
// Each open device session gets its own executable wrapper that pre-binds `--config`, `--session`,
// `--platform`, and `--udid` / `--serial`, strips AGENT_DEVICE_* environment overrides, and blocks
// daemon/connection management subcommands so agents never handle raw daemon tokens or retarget
// another thread's device.
import { createHash } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DevicePlatform } from '@brigade/contracts'

const TARGETS_DIR = 'targets'
const CONFIGS_DIR = 'configs'
const STALE_RUNTIME =
  'This agent-device command is out of date because Brigade updated or closed the device session. Call device_open again for a fresh one.'

const quoteShell = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`

/** Flags that consume a following argument so the launcher finds the subcommand past them. */
const VALUE_FLAGS = [
  '--activity',
  '--app',
  '--artifact',
  '--artifacts-dir',
  '--baseline',
  '--bearer-token',
  '--bundle-url',
  '--button',
  '--config',
  '--count',
  '--daemon-auth-token',
  '--daemon-base-url',
  '--daemon-server-mode',
  '--daemon-transport',
  '--delay-ms',
  '--depth',
  '--device',
  '--device-orientation',
  '--duration-ms',
  '--env',
  '--fps',
  '--from',
  '--geo-location',
  '--header',
  '--hold-ms',
  '--host',
  '--in-app',
  '--include',
  '--interval-ms',
  '--language',
  '--launch-args',
  '--launch-url',
  '--level',
  '--locale',
  '--metro-host',
  '--metro-port',
  '--network-profile',
  '--os',
  '--os-version',
  '--out',
  '--pattern',
  '--pause-ms',
  '--pixel-density',
  '--pixels',
  '--platform',
  '--port',
  '--project-root',
  '--quality',
  '--retries',
  '--scale',
  '--scope',
  '--serial',
  '--session',
  '--state-dir',
  '--steps',
  '--steps-file',
  '--surface',
  '--target',
  '--target-app',
  '--timeout',
  '--timezone',
  '--udid',
  '--until',
  '--wait',
  '-b',
  '-d',
  '-e',
  '-s',
] as const

export type AgentDaemonEndpoint = {
  readonly baseUrl: string
  readonly token: string
}

/** Deterministic session name for one thread + device pair. */
export function agentDeviceSessionName(threadId: string, deviceId: string): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([threadId, deviceId]))
    .digest('hex')
    .slice(0, 24)
  return `brigade-${hash}`
}

export function agentDeviceTargetArgs(platform: DevicePlatform, deviceId: string): string[] {
  return platform === 'ios'
    ? ['--platform', 'ios', '--udid', deviceId]
    : ['--platform', 'android', '--serial', deviceId]
}

/** Writes the 0600 JSON config file holding the local daemon endpoint and auth token. */
export async function writeAgentDeviceConfig(
  stateRoot: string,
  session: string,
  endpoint: AgentDaemonEndpoint,
): Promise<string> {
  const file = join(stateRoot, CONFIGS_DIR, `${session}.json`)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const content = JSON.stringify({
    daemonBaseUrl: endpoint.baseUrl,
    daemonAuthToken: endpoint.token,
  })
  const current = await readFile(file, 'utf8').catch(() => '')
  if (current === content) return file
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, content, { mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, file)
  return file
}

export function buildLauncherSource(
  nodePath: string,
  entryPath: string,
  boundArgs: readonly string[],
): string {
  return `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const entry = ${JSON.stringify(entryPath)};
const bound = ${JSON.stringify(boundArgs)};
const refused = new Map([["cdp", ["--platform", "--udid", "--serial", "--config", "--session"]], ["connection", ["--platform", "--udid", "--serial"]]]);
const managed = new Set(["connect", "disconnect", "auth", "daemon"]);
const locked = new Set([
  "--platform",
  "--udid",
  "--serial",
  "--device",
  "--target",
  "--session",
  "--config",
  "--state-dir",
  "--daemon-base-url",
  "--daemon-auth-token",
  "--daemon-server-mode",
  "--daemon-transport",
  "--bearer-token",
  "--remote-config",
  "--os",
  "--os-version",
]);
const args = process.argv.slice(2);
const end = args.indexOf("--");
const options = end < 0 ? [...args] : args.slice(0, end);
const valued = new Set(${JSON.stringify(VALUE_FLAGS)});
let name = "";
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--") { name = args[i + 1] ?? ""; break; }
  if (!arg.startsWith("-")) { name = arg; break; }
  if (!arg.includes("=") && valued.has(arg)) i++;
}
const informational =
  args.length === 0 ||
  ["help", "--help", "-h", "--version", "version"].includes(args[0]) ||
  options.includes("--help") ||
  options.includes("-h");
if (!informational && managed.has(name)) {
  console.error("Brigade manages this command's connection to the device, so \`" + name + "\` is not available through it.");
  process.exit(1);
}
if (!informational && name === "device") {
  console.error("\`device\` management commands are handled by Brigade's device_* tools, not through this launcher.");
  process.exit(1);
}
if (!informational) {
  for (const arg of options) {
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (locked.has(flag)) {
      console.error("Brigade binds this command to one device and session; do not pass \`" + flag + "\`.");
      process.exit(1);
    }
  }
}
const skip = refused.get(name) ?? [];
if (!informational) {
  for (let i = 0; i + 1 < bound.length; i += 2) {
    const flag = bound[i];
    if (!skip.includes(flag)) {
      options.push(flag, bound[i + 1]);
    }
  }
}
const command = end < 0 ? options : [...options, ...args.slice(end)];
if (!existsSync(entry)) {
  console.error(${JSON.stringify(STALE_RUNTIME)});
  process.exit(1);
}
const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
for (const key of Object.keys(env)) {
  if (key.startsWith("AGENT_DEVICE_")) delete env[key];
}
env.AGENT_DEVICE_NO_UPDATE_NOTIFIER = "1";
const child = spawn(${JSON.stringify(nodePath)}, [entry, ...command], { stdio: "inherit", env });
child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
`
}

/** Creates an executable launcher bound to one thread + device session. */
export async function bindAgentDeviceLauncher(input: {
  readonly stateRoot: string
  readonly session: string
  readonly entryPath: string
  readonly configPath: string
  readonly platform: DevicePlatform
  readonly deviceId: string
  readonly nodePath?: string
  readonly os?: NodeJS.Platform
}): Promise<string> {
  const nodePath = input.nodePath ?? process.execPath
  const os = input.os ?? process.platform
  const dir = join(input.stateRoot, TARGETS_DIR, input.session)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const boundArgs = [
    ...agentDeviceTargetArgs(input.platform, input.deviceId),
    '--config',
    input.configPath,
    '--session',
    input.session,
  ]
  const launcherPath = join(dir, 'agent-device-launcher.mjs')
  await writeFile(launcherPath, buildLauncherSource(nodePath, input.entryPath, boundArgs), {
    mode: 0o600,
  })
  if (os === 'win32') {
    const scriptPath = join(dir, 'agent-device.cmd')
    const script =
      `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\n` +
      `if not exist "${nodePath}" (echo ${STALE_RUNTIME} 1>&2 & exit /b 1)\r\n` +
      `set "ELECTRON_RUN_AS_NODE=1"\r\n"${nodePath}" "${launcherPath}" %*\r\n`
    await writeFile(scriptPath, script)
    return scriptPath
  }
  const scriptPath = join(dir, 'agent-device')
  const script =
    `#!/bin/sh\n` +
    `[ -x ${quoteShell(nodePath)} ] || { echo ${quoteShell(STALE_RUNTIME)} >&2; exit 1; }\n` +
    `export ELECTRON_RUN_AS_NODE=1\n` +
    `exec ${quoteShell(nodePath)} ${quoteShell(launcherPath)} "$@"\n`
  await writeFile(scriptPath, script, { mode: 0o755 })
  await chmod(scriptPath, 0o755)
  return scriptPath
}

/** Removes the launcher directory and config file for a single session. */
export async function removeAgentDeviceLauncher(stateRoot: string, session: string): Promise<void> {
  await Promise.all([
    rm(join(stateRoot, TARGETS_DIR, session), { recursive: true, force: true }).catch(
      () => undefined,
    ),
    rm(join(stateRoot, CONFIGS_DIR, `${session}.json`), { force: true }).catch(() => undefined),
  ])
}

/** Removes all launchers and configs whose session name is not in `live`. */
export async function pruneAgentDeviceLaunchers(
  stateRoot: string,
  live: ReadonlySet<string>,
): Promise<void> {
  const targetDir = join(stateRoot, TARGETS_DIR)
  const sessions = await readdir(targetDir).catch(() => [] as string[])
  await Promise.all(
    sessions.filter((s) => !live.has(s)).map((s) => removeAgentDeviceLauncher(stateRoot, s)),
  )
}
