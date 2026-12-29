// A Codex sign-in on a member's machine runs the harnesses' own copy of the CLI, not the one on
// the PATH: a Mac's Codex from before October 2025 has no `login --device-auth`, and each sign-in
// on it failed at once, saying only "For more information, try '--help'." (vendor-cli.ts).
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeNativeProgram } from './fixtures/native-program.js'

const home = await mkdtemp(join(tmpdir(), 'brigade-sign-in-cli-'))
process.env.BRIGADE_ACCOUNTS_DIR = join(home, 'accounts')
process.env.HOME = home
process.env.USERPROFILE = home
test.after(() => rm(home, { recursive: true, force: true, maxRetries: 10 }))
const { Accounts, loginPrompt } = await import('../src/accounts.js')
const { bootstrapDir, vendorCli } = await import('../src/vendor-cli.js')

const codex = { id: 'acct-old', provider: 'codex', source: 'brigade' } as never
const claude = { id: 'acct-claude', provider: 'claude_code', source: 'brigade' } as never

/** A sign-in's result, with the CLI `cli` gives and what it was asked for. */
async function signIn(
  cli: (vendor: string, options: object) => Promise<[string, string[]]>,
  account = codex,
) {
  const asked: object[] = []
  const done = new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const accounts = new Accounts(
      { prompt: () => undefined, done: (_id, result) => resolve(result) },
      (async (vendor: string, options: { onInstall?: unknown }) => {
        const { onInstall, ...rest } = options
        assert.equal(typeof onInstall, 'function')
        asked.push(rest)
        return cli(vendor, options)
      }) as never,
    )
    void accounts.start('login', account)
  })
  return { result: await done, asked }
}

test("a member's machine signs in to Codex with the harnesses' own CLI, installed if need be", async () => {
  const fail = async (): Promise<[string, string[]]> => [
    process.execPath,
    ['-e', 'process.exit(1)'],
  ]
  assert.deepEqual((await signIn(fail)).asked, [{ install: true, own: true }])
  // Claude's sign-in, status and sign-out (a Mac's keychain) stay with the machine's own CLI.
  assert.deepEqual((await signIn(fail, claude)).asked, [{ install: true, own: false }])
})

test('a sign-in that waits for its CLI to install says so before its link, and only then', async () => {
  const run = async (install: boolean) => {
    const said: string[] = []
    const done = new Promise<void>((resolve) => {
      const accounts = new Accounts(
        {
          prompt: () => said.push('prompt'),
          done: () => {
            said.push('done')
            resolve()
          },
          progress: (loginId, step) => said.push(`${loginId}:${step}`),
        },
        (async (_vendor: string, options: { onInstall?: () => void }) => {
          // The install itself (vendor-cli.ts): its wait, then the installed copy.
          if (install) options.onInstall?.()
          return [
            process.execPath,
            [
              '-e',
              'console.log("https://auth.openai.com/codex/device ABCD-12345"); process.exit(1)',
            ],
          ]
        }) as never,
      )
      void accounts.start('login-install', codex)
    })
    await done
    return said
  }
  assert.deepEqual(await run(true), ['login-install:installing', 'prompt', 'done'])
  // Already installed (or on the PATH): straight to its link.
  assert.deepEqual(await run(false), ['prompt', 'done'])
})

test('a split device code or sign-in link waits for the entire line', () => {
  const url = 'https://auth.openai.com/codex/device'
  const head = 'Open this link\r\n  ' + url + '\r\n  \x1b[94mABCD-1234'
  assert.equal(loginPrompt('codex', head), undefined)
  assert.deepEqual(loginPrompt('codex', head + '5\x1b[0m\r\n'), {
    url,
    userCode: 'ABCD-12345',
    flow: 'device',
  })
  for (const [provider, link] of [
    ['claude_code', 'https://claude.ai/oauth/authorize?client_id=example'],
    ['antigravity', 'https://accounts.google.com/o/oauth2/auth?client_id=example'],
  ] as const) {
    assert.equal(loginPrompt(provider, 'Open:\n' + link), undefined)
    assert.deepEqual(loginPrompt(provider, link + '&state=example\nPaste here: '), {
      url: link + '&state=example',
      flow: 'paste',
    })
  }
})

test('interrupted device sign-ins never report the code or polling URL as an error', async () => {
  const prompt = 'https://auth.openai.com/codex/device\nABCD-12345\n'
  for (const failure of [
    '',
    'Error logging in: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/token)',
  ]) {
    const { result } = await signIn(async () => [
      process.execPath,
      ['-e', `process.stderr.write(${JSON.stringify(prompt + failure)}); process.exitCode = 1`],
    ])
    assert.equal(result.ok, false)
    assert.match(result.error!, failure ? /connection/i : /new code/i)
    assert.doesNotMatch(result.error!, /ABCD|https:/)
  }
})

test('vendorCli waits on an install only when it must install', async () => {
  if (process.platform === 'win32') return
  const bin = join(home, 'path-bin-install')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
  let waited = 0
  const onInstall = () => waited++
  // On the PATH: no install.
  assert.deepEqual(await vendorCli('claude', { path: bin, install: true, onInstall }), [
    'claude',
    [],
  ])
  // Not installed, not asked to install: none, and no wait.
  assert.equal(await vendorCli('codex', { own: true, path: bin, onInstall }), undefined)
  assert.equal(waited, 0)
})

test("a CLI that refuses the sign-in's flags says why, not its usage's last line", async () => {
  // What Codex 0.42 writes for `codex login --device-auth`, then exits 2.
  const usage =
    "error: unexpected argument '--device-auth' found\n\nUsage: codex login [OPTIONS] [COMMAND]\n\n" +
    "For more information, try '--help'.\n"
  const { result } = await signIn(async () => [
    process.execPath,
    ['-e', `process.stderr.write(${JSON.stringify(usage)}); process.exit(2)`],
  ])
  assert.deepEqual(result, { ok: false, error: "error: unexpected argument '--device-auth' found" })
})

test('off Windows, the PATH CLI reads the machine, and the own copy is only there once installed', async () => {
  if (process.platform === 'win32') return
  const bin = join(home, 'path-bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
  assert.deepEqual(await vendorCli('codex', { path: bin }), ['codex', []])
  // Not installed in this home, and not asked to install: none.
  assert.equal(await vendorCli('codex', { own: true, path: bin }), undefined)
})

test("a Mac without the claude command (only the Claude app) signs in with the harnesses' copy", async () => {
  if (process.platform === 'win32') return
  const empty = join(home, 'empty-path')
  await mkdir(empty, { recursive: true })
  // Was ['claude', []] whatever the PATH held, and the sign-in failed: spawn claude ENOENT.
  assert.equal(await vendorCli('claude', { path: empty }), undefined)
  // Installed by then (a turn's bootstrap, or the sign-in's own install): that copy.
  const cli = join(
    home,
    '.ai-sdk-harness',
    '.harness-bootstrap',
    'claude-code',
    'node_modules',
    '@anthropic-ai',
    'claude-code',
    'bin',
  )
  await mkdir(cli, { recursive: true })
  await writeFile(join(cli, 'claude.exe'), Buffer.alloc(8192), { mode: 0o755 })
  assert.deepEqual(await vendorCli('claude', { path: empty }), [join(cli, 'claude.exe'), []])
  // A command of their own on the PATH still comes first.
  await writeFile(join(empty, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
  assert.deepEqual(await vendorCli('claude', { path: empty }), ['claude', []])
})

test('a machine with no claude to ask installs its own copy to read the login', async () => {
  if (process.platform === 'win32') return
  const { missingCli } = await import('../src/vendor-cli.js')
  const empty = join(home, 'empty-path-2')
  await mkdir(empty, { recursive: true })
  // Installed in this home by the test above: not missing.
  assert.equal(missingCli('claude', empty), false)
  await rm(join(home, '.ai-sdk-harness'), { recursive: true, force: true })
  assert.equal(missingCli('claude', empty), true)
  await writeFile(join(empty, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(missingCli('claude', empty), false, 'one of their own on the PATH')
})

test('a partial Claude install is repaired once, even when two sign-ins retry together', async (t) => {
  // The actual wrapper ships a 500-byte shell script named claude.exe. If its optional native
  // package failed to download, even a successful second install leaves that file in place.
  const dir = join(bootstrapDir('claude'), 'node_modules', '@anthropic-ai', 'claude-code', 'bin')
  const cli = join(dir, 'claude.exe')
  await mkdir(dir, { recursive: true })
  await writeFile(cli, 'echo "Error: claude native binary not installed." >&2\nexit 1\n')
  const calls: string[] = []
  let downloaded = false
  const mock = t.mock.method(childProcess, 'execFile', (_node, args, _options, done) => {
    calls.push(args[1])
    if (args[1] === 'rebuild' && args[2] === '@anthropic-ai/claude-code' && downloaded)
      writeFileSync(cli, Buffer.alloc(8192), { mode: 0o755 })
    done(null, '', '')
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  const read = (install = false) => vendorCli('claude', { own: true, install })
  assert.equal(await read(), undefined, 'never spawn the placeholder, even to read a machine login')
  assert.deepEqual(calls, [])
  await assert.rejects(read(true), /Claude Code.*try again/i)
  calls.length = 0
  downloaded = true
  assert.deepEqual(await Promise.all([read(true), read(true)]), [
    [cli, []],
    [cli, []],
  ])
  assert.deepEqual(await read(true), [cli, []])
  assert.deepEqual(calls, ['install', 'rebuild'])
})

test('a Codex install without its native program is not taken for installed, and is repaired', async (t) => {
  // codex.js is there and exits at once: pnpm skipped the program, whose download failed.
  const dir = bootstrapDir('codex')
  const codex = join(dir, 'node_modules', '@openai', 'codex')
  const cli = join(codex, 'bin', 'codex.js')
  const partial = () => {
    mkdirSync(join(codex, 'bin'), { recursive: true })
    writeFileSync(
      join(codex, 'package.json'),
      '{"name":"@openai/codex","bin":{"codex":"bin/codex.js"}}',
    )
    writeFileSync(cli, '')
  }
  partial()
  const calls: string[] = []
  let downloaded = false
  const mock = t.mock.method(childProcess, 'execFile', (_node, args, _options, done) => {
    calls.push(args[1])
    // As pnpm does: a package it has already is left as it is.
    const fresh = !existsSync(codex)
    if (fresh) partial()
    void (fresh && downloaded ? fakeNativeProgram(dir, '@openai/codex') : Promise.resolve()).then(
      () => done(null, '', ''),
    )
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  const read = (install = false) => vendorCli('codex', { own: true, install })
  assert.equal(await read(), undefined)
  await assert.rejects(read(true), /Codex could not finish installing.*try again/i)
  calls.length = 0
  downloaded = true
  assert.deepEqual(await read(true), [process.execPath, [cli]])
  assert.deepEqual(calls, ['install', 'install'])
  assert.deepEqual(await read(true), [process.execPath, [cli]])
})

test("a member's machine's own Claude login signs in again with `claude auth login`, in its own place", async () => {
  const machine = { id: 'acct-machine', provider: 'claude_code', source: 'machine' } as never
  // What the CLI was run with: its arguments, and whether Brigade pointed it at a folder of its own.
  const seen = join(home, 'machine-seen.json')
  const script =
    `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(1), dir: process.env.CLAUDE_CONFIG_DIR ?? null }));` +
    'process.exit(1)'
  const { result } = await signIn(async () => [process.execPath, ['-e', script]], machine)
  assert.equal(result.ok, false)
  const { readFile } = await import('node:fs/promises')
  const ran = JSON.parse(await readFile(seen, 'utf8')) as { args: string[]; dir: string | null }
  assert.deepEqual(ran.args, ['auth', 'login', '--claudeai'])
  // The machine's usual login (a Mac's keychain), never a folder of Brigade's.
  assert.equal(ran.dir, process.env.CLAUDE_CONFIG_DIR ?? null)

  // Its Codex or Antigravity login is still signed in on the machine itself.
  const codexMachine = { id: 'acct-machine-codex', provider: 'codex', source: 'machine' } as never
  const accounts = new Accounts({ prompt: () => undefined, done: () => undefined })
  await assert.rejects(accounts.start('login-codex', codexMachine), /managed on the machine/)
})
