// pnpm takes a CLI's native program for optional: when its download fails, the install still ends
// well, and the CLI exits at once on each turn. Brigade's patch of @ai-sdk/harness checks that the
// program is there before it notes the install as done, and repairs the installs noted before.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fakeNativeProgram } from './fixtures/native-program.js'

const scratch = await mkdtemp(join(tmpdir(), 'native-install-'))
process.env.BRIGADE_SHIM_DIR = join(scratch, 'shims')
test.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5 }))
const { createHarnessSandboxTemplate, findNativePrograms } = await import('@ai-sdk/harness/agent')
const { createClaudeCode } = await import('@ai-sdk/harness-claude-code')
const { createCodex } = await import('@ai-sdk/harness-codex')
const { harnessEnv } = await import('../src/harness/env.js')
const { createLocalSandboxSession } = await import('../src/harness/local-sandbox.js')
const { bootstrapDir } = await import('../src/vendor-cli.js')

const SDK = '@anthropic-ai/claude-agent-sdk'
const CLAUDE = '@anthropic-ai/claude-code'
const CODEX = '@openai/codex'

/** A home, and the adapter's own recipe run in it with pnpm stood in for. */
async function computer(t: TestContext, harness: 'codex' | 'claude-code') {
  const home = await mkdtemp(join(scratch, 'home-'))
  const dir = bootstrapDir(harness === 'codex' ? 'codex' : 'claude', home)
  const packages = harness === 'codex' ? [CODEX] : [SDK, CLAUDE]
  /** For each install: the packages whose native program does not download. */
  const failing: string[][] = []
  const commands: string[] = []
  let installs = 0
  /** pnpm's store keeps what an install script made, here a Claude Code without its program. */
  let brokenBuild = false
  const local = createLocalSandboxSession({
    id: 'native-install',
    workingDirectory: home,
    port: 0,
    env: harnessEnv({ HOME: home }),
  })
  t.after(() => local.destroy())
  const session: typeof local = {
    ...local,
    run: async (options) => {
      commands.push(options.command)
      if (options.command.startsWith('pnpm install')) {
        installs++
        const missing = failing.shift() ?? []
        for (const name of packages) {
          // As pnpm does, a package it has already is left as it is.
          if (existsSync(join(dir, 'node_modules', name))) continue
          await mkdir(join(dir, 'node_modules', name), { recursive: true })
          await writeFile(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name }))
          await fakeNativeProgram(dir, name)
          const reused =
            name === CLAUDE && brokenBuild && options.env?.npm_config_side_effects_cache !== 'false'
          if (name === CLAUDE && missing.includes(name)) brokenBuild = true
          if (reused || missing.includes(name))
            await rm(join(dir, 'node_modules', `${name}-${process.platform}-${process.arch}`), {
              recursive: true,
            })
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (options.command.includes('claude --version')) {
        const ok = findNativePrograms(dir, [CLAUDE]).missing.length === 0
        return { exitCode: ok ? 0 : 1, stdout: '', stderr: ok ? '' : 'native binary not installed' }
      }
      return local.run(options)
    },
  }
  const adapter = harness === 'codex' ? createCodex({ auth: {} }) : createClaudeCode({ auth: {} })
  const template = await createHarnessSandboxTemplate({ harnesses: [adapter] })
  return {
    dir,
    failing,
    commands,
    installs: () => installs,
    /** What each turn does first. */
    prepare: () => template!.prepare({ session, abortSignal: AbortSignal.timeout(30_000) }),
    marker: async () => {
      const name = (await readdir(dir)).find((file) => /^\.bootstrap-.*\.ok$/.test(file))
      return name && join(dir, name)
    },
    missing: () => findNativePrograms(dir, packages).missing,
  }
}

for (const [harness, native] of [
  ['codex', CODEX],
  ['claude-code', SDK],
  ['claude-code', CLAUDE],
] as const) {
  test(`${harness}: a download of ${native} that fails once is made again in the same turn`, async (t) => {
    const on = await computer(t, harness)
    on.failing.push([native])
    await on.prepare()
    assert.equal(on.installs(), 2)
    assert.deepEqual(on.missing(), [])
    assert.ok(await on.marker())
  })

  test(`${harness}: without ${native}'s program after two tries, the turn says so, and a later one recovers`, async (t) => {
    const on = await computer(t, harness)
    on.failing.push([native], [native])
    await assert.rejects(on.prepare(), (error: Error) => {
      assert.match(
        error.message,
        /^(Codex|Claude Code) is not fully installed on this computer: .* try again\.$/,
      )
      return true
    })
    assert.equal(on.installs(), 2, 'no more than two tries in a turn')
    assert.equal(await on.marker(), undefined, 'never noted as done')
    await on.prepare()
    assert.deepEqual(on.missing(), [])
    assert.ok(await on.marker())
  })

  test(`${harness}: an older runner's marker over an install without ${native}'s program is repaired`, async (t) => {
    const on = await computer(t, harness)
    await on.prepare()
    // As older runners left it: an empty marker, whatever was there.
    await writeFile((await on.marker())!, '')
    await rm(join(on.dir, 'node_modules', `${native}-${process.platform}-${process.arch}`), {
      recursive: true,
    })
    assert.deepEqual(on.missing(), [native])
    await on.prepare()
    assert.deepEqual(on.missing(), [])
    assert.notEqual(await readFile((await on.marker())!, 'utf8'), '')
  })

  test(`${harness}: ${native}'s program gone since is installed again`, async (t) => {
    const on = await computer(t, harness)
    await on.prepare()
    await rm(join(on.dir, 'node_modules', `${native}-${process.platform}-${process.arch}`), {
      recursive: true,
    })
    await on.prepare()
    assert.deepEqual(on.missing(), [])
  })
}

test('a script put back over the program is installed again', async (t) => {
  const on = await computer(t, 'claude-code')
  await on.prepare()
  const [program] = (await readFile((await on.marker())!, 'utf8')).split('\n')
  await writeFile(join(on.dir, program!), 'echo "native binary not installed"\n')
  await on.prepare()
  assert.equal(on.installs(), 3, 'once at first, then again, then from nothing')
  assert.deepEqual(on.missing(), [])
})

test("a healthy install: an older runner's marker is checked once, then each turn runs one command", async (t) => {
  const on = await computer(t, 'codex')
  await on.prepare()
  await writeFile((await on.marker())!, '')
  await on.prepare()
  assert.equal(on.installs(), 1, 'nothing installed again')
  on.commands.length = 0
  await on.prepare()
  // As many as before the check: where the home is, then the marker's own. No Node to start.
  assert.equal(on.commands.length, 2)
  assert.match(on.commands[0]!, /\$HOME/)
  assert.doesNotMatch(on.commands[1]!, /node/)
})

test('a script in place of the program does not count (Claude Code ships one)', async () => {
  const dir = await mkdtemp(join(scratch, 'stub-'))
  const folder = join(dir, 'node_modules', CLAUDE)
  await mkdir(join(folder, 'bin'), { recursive: true })
  await writeFile(
    join(folder, 'package.json'),
    JSON.stringify({ name: CLAUDE, bin: { claude: 'bin/claude.exe' } }),
  )
  const bin = join(folder, 'bin', 'claude.exe')
  await writeFile(bin, 'echo "native binary not installed"\n')
  assert.deepEqual(findNativePrograms(dir, [CLAUDE]), { programs: [], missing: [CLAUDE] })
  await truncate(bin, 2_000_000)
  assert.deepEqual(findNativePrograms(dir, [CLAUDE]).missing, [])
})
