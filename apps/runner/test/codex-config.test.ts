import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountEnv, machineLogins } from '../src/accounts.js'
import { errorMessage, EventMapper } from '../src/harness/events.js'

// A new Windows install has no bundled Codex yet. Neither discovery nor the
// next reconnect should adopt an unusable login or change the person's files.
test('Windows file discovery checks the machine config and recovers after a repair', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'brigade-codex-discovery-'))
  const keys = ['HOME', 'USERPROFILE', 'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']
  const env = keys.map((key) => [key, process.env[key]] as const)
  t.after(async () => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  Object.assign(process.env, { HOME: home, USERPROFILE: home, PATH: home })
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  const discover = async () =>
    (await machineLogins(home, true)).find((a) => a.provider === 'codex')?.loggedIn
  for (const custom of [false, true]) {
    const dir = join(home, custom ? 'custom home' : '.codex')
    if (custom) process.env.CODEX_HOME = dir
    await mkdir(dir)
    const auth = join(dir, 'auth.json')
    const config = join(dir, 'config.toml')
    assert.equal(await discover(), false)
    await writeFile(auth, '{}')
    assert.equal(await discover(), true)
    // A non-UTF-8 comment still makes Codex reject the whole file.
    const comment = '# café\r\nmodel = "gpt-5.4"\r\n'
    const bytes = Buffer.from(comment, 'latin1')
    await writeFile(config, bytes)
    assert.equal(await discover(), false)
    assert.deepEqual(await readFile(config), bytes)
    await writeFile(config, '\ufeff' + comment)
    assert.equal(await discover(), true)
    for (const broken of [
      'model = "first"\r\nmodel = "second"\r\n',
      '[projects."work"]\n[projects."work"]\n',
      'features = { memories = false, memories = true }',
    ]) {
      await writeFile(config, broken)
      assert.equal(await discover(), false)
      assert.equal(await readFile(config, 'utf8'), broken)
      assert.equal(await readFile(auth, 'utf8'), '{}')
      const separate = accountEnv({ id: 'separate', provider: 'codex', source: 'brigade' })
      assert.ok(separate.CODEX_HOME && separate.CODEX_HOME !== dir)
    }
    await writeFile(
      config,
      '[projects."one"]\ntrust_level="trusted"\n[projects."two"]\ntrust_level="untrusted"\n',
    )
    assert.equal(await discover(), true)
  }
})

test('Codex duplicate keys give a recovery path without sending the local path or stack', () => {
  const message = String.raw`Codex app-server thread/start failed: failed to load configuration: C:\Users\private\.codex\config.toml:28:18: duplicate key`
  const quoted =
    'Codex app-server thread/resume failed: failed to load configuration: /Users/private/Codex "Work"/config.toml:28:18: duplicate key'
  for (const detail of [message, quoted]) {
    const bridge = { name: 'Error', message: detail, stack: 'private' }
    for (const error of [bridge, JSON.stringify(bridge), new Error(detail), detail]) {
      const errors: string[] = []
      const mapper = new EventMapper((event) => {
        if (event.type === 'error') errors.push(event.message)
      })
      mapper.map({ type: 'error', error } as never)
      assert.deepEqual(errors, [errorMessage(error)])
      assert.match(errors[0]!, /config\.toml.*line 28/)
      assert.match(errors[0]!, /AI Accounts/)
      assert.doesNotMatch(errors[0]!, /private/)
    }
  }
  assert.equal(errorMessage('database: duplicate key'), 'database: duplicate key')
})

test('invalid UTF-8 after discovery gives a recovery message without the local path', () => {
  const message =
    'Codex app-server thread/start failed: failed to load configuration: Failed to read config file /private/config.toml: invalid utf-8 sequence of 1 bytes from index 5'
  const visible = errorMessage({ message, stack: 'private' })
  assert.match(visible, /config.toml.*UTF-8/)
  assert.doesNotMatch(visible, /private/)
})
