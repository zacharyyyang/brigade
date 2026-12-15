// Terminals (src/terminals.ts): how a member's own computer starts their login shell under
// `script`, how a terminal is resized (stty on the shell's own terminal), and the Brigade note a
// thread gets of what was run in one while nobody had control. On Linux, a real terminal is
// opened as this user, as on a member's Linux computer.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { terminalNote, type AgentEvent, type ThreadSpec } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-terminals-'))
process.env.BRIGADE_HOME = home
const {
  RC_FILES,
  Terminals,
  changedFilesIn,
  loginShell,
  parseTty,
  scriptCommand,
  shellLaunch,
  INTO_REPOSITORY,
  sizedShell,
  sttyArgs,
} = await import('../src/terminals.js')
test.after(() => rm(home, { recursive: true, force: true }))

test("a shell's terminal name is taken only when it is one", () => {
  assert.equal(parseTty('/dev/pts/7\n'), '/dev/pts/7')
  assert.equal(parseTty('/dev/ttys003'), '/dev/ttys003')
  assert.equal(parseTty('not a tty\n'), undefined)
  assert.equal(parseTty('/dev/pts/1; rm -rf /'), undefined)
  assert.equal(parseTty('/etc/passwd'), undefined)
})

test('stty sizes another terminal with -F on Linux, -f on a Mac', () => {
  assert.deepEqual(sttyArgs('linux', '/dev/pts/3', 120, 40), [
    '-F',
    '/dev/pts/3',
    'cols',
    '120',
    'rows',
    '40',
  ])
  assert.deepEqual(sttyArgs('darwin', '/dev/ttys003', 80, 24).slice(0, 2), ['-f', '/dev/ttys003'])
})

test("the member's login shell: $SHELL, else their account's, else the system's", () => {
  assert.equal(loginShell('darwin', '/opt/homebrew/bin/fish', '/bin/zsh'), '/opt/homebrew/bin/fish')
  assert.equal(loginShell('darwin', undefined, '/bin/bash'), '/bin/bash')
  assert.equal(loginShell('darwin', '', undefined), '/bin/zsh')
  assert.equal(loginShell('linux', 'zsh', undefined), '/bin/bash')
})

test('zsh runs through Brigade’s startup files, bash through its rcfile, others plainly', () => {
  const zsh = shellLaunch('/bin/zsh', '/r', { HOME: '/Users/ada' })
  assert.deepEqual(zsh, {
    args: ['-l'],
    env: { ZDOTDIR: '/r', BRIGADE_USER_ZDOTDIR: '/Users/ada' },
  })
  assert.equal(
    shellLaunch('/bin/zsh', '/r', { HOME: '/Users/ada', ZDOTDIR: '/Users/ada/.config/zsh' }).env
      .BRIGADE_USER_ZDOTDIR,
    '/Users/ada/.config/zsh',
  )
  assert.deepEqual(shellLaunch('/usr/local/bin/bash', '/r', {}).args, [
    '--rcfile',
    join('/r', 'bashrc'),
    '-i',
  ])
  assert.deepEqual(shellLaunch('/usr/bin/fish', '/r', {}), { args: ['-l'], env: {} })
  // Each of the member's own files is run, and commands are recorded once theirs ran.
  for (const name of ['.zshenv', '.zprofile', '.zshrc', '.zlogin'])
    assert.ok(RC_FILES[name]!.includes(`. "$ZDOTDIR/${name}"`), name)
  assert.match(RC_FILES['.zshrc']!, /add-zsh-hook preexec _brigade_record/)
  assert.match(RC_FILES.bashrc!, /\. ~\/\.bash_profile/)
  assert.match(RC_FILES.bashrc!, /PROMPT_COMMAND="_brigade_record/)
})

test('script is BSD’s on a Mac and util-linux’s on Linux', () => {
  const inner = sizedShell(100, 30, '/bin/zsh', ['-l'])
  assert.deepEqual(inner.slice(3), ['sh', '/bin/zsh', '-l'])
  assert.ok(inner[2]!.startsWith(INTO_REPOSITORY))
  assert.match(inner[2]!, /stty cols 100 rows 30 2>\/dev\/null; tty >"\$BRIGADE_TERMINAL_TTY"/)
  const mac = scriptCommand('darwin', inner)
  // Through a real pipe: BSD's script quits on Node's socket stdin.
  assert.equal(mac.file, '/bin/sh')
  assert.equal(mac.args[0], '-c')
  assert.match(mac.args[1]!, /^cat \| \{ script -q \/dev\/null "\$@"; /)
  assert.equal(mac.args[2], 'sh')
  assert.deepEqual(mac.args.slice(3), inner)
  const linux = scriptCommand('linux', ['/bin/sh', '-c', "echo 'it''s'", 'sh'])
  assert.deepEqual(linux.args, [
    '-qfc',
    `'/bin/sh' '-c' 'echo '\\''it'\\'''\\''s'\\''' 'sh'`,
    '/dev/null',
  ])
  assert.deepEqual(linux.env, { SHELL: '/bin/sh' })
})

test("on a Mac, the shell's end ends the cat feeding script at once, with its status", async (t) => {
  if (process.platform === 'win32') return t.skip('Requires /bin/sh on a Unix terminal host')
  // The same wrapper around a command that exits on its own, no key sent after.
  const args = scriptCommand('darwin', ['x']).args[1]!.replace('script -q /dev/null ', '')
  const child = spawn('/bin/sh', ['-c', args, 'sh', '/bin/sh', '-c', 'exit 3'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const code = await new Promise((done) => child.on('close', done))
  assert.equal(code, 3)
})

test("a shell opens in the thread's repository when it has one only, else in its folder", async (t) => {
  if (process.platform === 'win32') return t.skip('Requires /bin/sh on a Unix terminal host')
  const dir = await mkdtemp(join(tmpdir(), 'brigade-into-'))
  const where = () =>
    execFileSync('/bin/sh', ['-c', `${INTO_REPOSITORY}pwd`], { cwd: dir })
      .toString()
      .trim()
  await mkdir(join(dir, 'attachments'))
  assert.equal(where(), await realpath(dir))
  await mkdir(join(dir, 'web', '.git'), { recursive: true })
  assert.equal(where(), await realpath(join(dir, 'web')))
  // A worktree's .git is a file.
  await mkdir(join(dir, 'api'))
  await writeFile(join(dir, 'api', '.git'), 'gitdir: elsewhere')
  assert.equal(where(), await realpath(dir))
  await rm(dir, { recursive: true, force: true })
})

test('files changed in a folder since a time, generated folders skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brigade-changed-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'node_modules', 'x'), { recursive: true })
    await writeFile(join(dir, 'old.txt'), 'old')
    const past = new Date(Date.now() - 60_000)
    await utimes(join(dir, 'old.txt'), past, past)
    const since = Date.now() - 5_000
    await writeFile(join(dir, 'src', 'new.ts'), 'new')
    await writeFile(join(dir, 'node_modules', 'x', 'index.js'), 'dep')
    assert.deepEqual(await changedFilesIn(dir, since), ['src/new.ts'])
    assert.deepEqual(await changedFilesIn(join(dir, 'missing'), since), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the note lists the commands run, clipped, and the files changed', () => {
  assert.equal(terminalNote({ commands: [' ', ''], files: [] }), null)
  const note = terminalNote({
    name: 'Ada',
    commands: ['npm test', 'x'.repeat(500)],
    files: ['src/a.ts'],
  })!
  assert.match(note, /^Ada used a terminal in this thread's folder alongside you/)
  assert.match(note, /- npm test\n/)
  assert.match(note, /- x{197}\.\.\.\n/)
  assert.match(note, /Files changed meanwhile:\n- src\/a\.ts/)
  const many = terminalNote({
    commands: Array.from({ length: 50 }, (_, i) => `echo ${i}`),
    files: Array.from({ length: 300 }, (_, i) => `f${i}`),
  })!
  assert.ok(many.length <= 2000)
  assert.match(many, /^A member used a terminal/)
  assert.match(many, /the last 20 of 50/)
  assert.doesNotMatch(many, /- echo 29\n/)
  assert.match(many, /- echo 49\n/)
  assert.match(terminalNote({ commands: ['ls'], files: [] })!, /No file changed/)
})

const hasScript = (() => {
  try {
    execFileSync('script', ['--version'], { stdio: 'ignore' })
    return process.platform === 'linux'
  } catch {
    return false
  }
})()

test(
  "on a member's Linux computer: bash in the thread's folder, resized, its commands noted",
  { skip: !hasScript && 'needs util-linux script', timeout: 30_000 },
  async () => {
    process.env.SHELL = '/bin/bash'
    const sessionId = 'sess-terminal-1'
    const spec = {
      sessionId,
      teammate: { id: 'tm-1', name: 'Riley' },
    } as unknown as ThreadSpec
    let output = ''
    const events: AgentEvent[] = []
    const notes: string[] = []
    let exited: (code: number | null) => void = () => {}
    const exit = new Promise<number | null>((resolve) => (exited = resolve))
    let control = false
    const terminals = new Terminals(
      {
        output: (_, data) => (output += data),
        exit: (_, code) => exited(code),
        event: (_, event) => events.push(event),
        note: (_, text) => void notes.push(text),
        inControl: () => control,
      },
      'linux',
    )
    const id = '11111111-2222-4333-8444-555555555555'
    const waitFor = async (pattern: RegExp) => {
      for (let i = 0; i < 100 && !pattern.test(output); i++) await sleep(100)
      assert.match(output, pattern)
    }
    await terminals.start(id, spec, 'mem-1', 90, 20, 'Ada')
    assert.equal(terminals.count, 1)
    terminals.input(id, 'stty size; pwd\n')
    await waitFor(/20 90/)
    await waitFor(/teammates\/tm-1\/threads\/sess-terminal-1/)
    terminals.resize(id, 132, 41)
    for (let i = 0; i < 50 && !/41 132/.test(output); i++) {
      if (i % 5 === 0) terminals.input(id, 'stty size\n')
      await sleep(100)
    }
    assert.match(output, /41 132/)
    terminals.input(id, 'echo made > made.txt\n')
    await sleep(300)
    terminals.input(id, 'exit\n')
    await exit
    assert.equal(terminals.count, 0)
    for (let i = 0; i < 50 && notes.length === 0; i++) await sleep(100)
    const commands = events.flatMap((e) => (e.type === 'terminal.command' ? [e.command] : []))
    assert.ok(commands.includes('echo made > made.txt'), JSON.stringify(commands))
    assert.equal(notes.length, 1)
    assert.match(notes[0]!, /^Ada used a terminal/)
    assert.match(notes[0]!, /- echo made > made\.txt/)
    assert.match(notes[0]!, /Files changed meanwhile:\n- made\.txt/)
    // Its startup files are gone with it.
    assert.throws(() => execFileSync('ls', [join(home, 'terminals', id)], { stdio: 'ignore' }))

    // With a person in control, the hand back tells instead: no note.
    control = true
    const second = '11111111-2222-4333-8444-666666666666'
    const ended = new Promise<void>((resolve) => (exited = () => resolve()))
    await terminals.start(second, spec, 'mem-1', 90, 20, 'Ada')
    terminals.input(second, 'echo again\n')
    await sleep(300)
    terminals.close(second)
    await ended
    await sleep(300)
    assert.equal(notes.length, 1)

    // Closed while its shell starts (the tab gone meanwhile): it ends as it starts.
    const third = '11111111-2222-4333-8444-888888888888'
    const gone = new Promise<void>((resolve) => (exited = () => resolve()))
    const starting = terminals.start(third, spec, 'mem-1', 90, 20, 'Ada')
    terminals.close(third)
    await starting
    await gone
    assert.equal(terminals.count, 0)
  },
)

test('a terminal closed before it starts (its folder still arriving) never starts', async () => {
  const exits: string[] = []
  const terminals = new Terminals(
    { output: () => {}, exit: (id) => void exits.push(id), event: () => {} },
    'linux',
  )
  const id = '11111111-2222-4333-8444-999999999999'
  terminals.opening(id)
  terminals.close(id)
  await terminals.start(id, { sessionId: 's', teammate: { id: 'tm' } } as ThreadSpec, 'm', 80, 24)
  assert.equal(terminals.count, 0)
  assert.deepEqual(exits, [])
})

test('Windows refuses a terminal', async () => {
  const terminals = new Terminals({ output: () => {}, exit: () => {}, event: () => {} }, 'win32')
  await assert.rejects(
    terminals.start('11111111-2222-4333-8444-777777777777', {} as ThreadSpec, 'm', 80, 24),
    /not available on Windows/,
  )
})
