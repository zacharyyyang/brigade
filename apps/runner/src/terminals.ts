// Terminals in a thread's folder (docs/decisions.md, Takeover): on a cloud computer a shell as the
// teammate's Linux user; on a member's own computer (TERMINAL_PROTOCOL) their login shell, as
// them. Output streams to the API over the runner's own socket; nothing connects in. Each command
// run is recorded for the run log, and when nobody had control of the thread, the thread gets a
// Brigade note of what was run and changed, which its teammates read with their next turn.
import { spawn, type ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { terminalNote, type AgentEvent, type ThreadSpec } from '@brigade/contracts'
import { CLOUD, HOME, paths } from './config.js'
import { harnessEnv } from './harness/env.js'
import { gitEnv } from './repos.js'
import { containerEnv, ensureUser, teammateHome, teammateUser } from './teammates.js'
import { asTeammate, threadNet } from './thread-net.js'

const execFileAsync = promisify(execFile)
/** Commands as a teammate run from /, since the runner's own directory is not theirs to enter. */
const run = (file: string, args: string[]) => execFileAsync(file, args, { cwd: '/' })
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const threadDir = (spec: ThreadSpec) =>
  `${teammateHome(teammateUser(spec.teammate.id))}/threads/${spec.sessionId}`

type Terminal = {
  child: ChildProcess
  /** On a cloud computer: the teammate's user, who runs the shell. */
  user?: string
  /** The thread's folder, where it opened. */
  dir: string
  /** Where its shell writes each command run. */
  history: string
  /** Where its shell writes the name of its terminal, for resizing it. */
  ttyFile: string
  /** That name, once read. */
  tty?: string
  /** On a member's computer: the startup files made for its shell, removed once it ends. */
  rcDir?: string
  spec: ThreadSpec
  memberId: string
  memberName?: string
  openedAt: number
  /** The size asked last and not yet set. */
  size?: { cols: number; rows: number }
  resizing?: boolean
}

export type TerminalDeps = {
  output: (terminalId: string, data: string) => void
  exit: (terminalId: string, code: number | null) => void
  event: (sessionId: string, event: AgentEvent) => void
  /** A Brigade note in the thread (thread.note): a line people see, read with the next turn. */
  note?: (sessionId: string, text: string) => Promise<void> | void
  /** Whether a person has control of the thread now (a takeover): its hand back tells instead. */
  inControl?: (sessionId: string) => boolean
}

export class Terminals {
  private open = new Map<string, Terminal>()
  /**
   * Asked for, not started yet (its folder arriving, its shell starting), and of those, closed
   * meanwhile: such a one ends as it starts, rather than run with no tab left to close it.
   */
  private starting = new Set<string>()
  private cancelled = new Set<string>()

  constructor(
    private readonly send: TerminalDeps,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  /** A terminal asked for: closed before it starts, it never does (see `starting`). */
  opening(terminalId: string) {
    this.starting.add(terminalId)
  }

  /** One that could not start (its folder did not arrive): no longer waited for. */
  abandon(terminalId: string) {
    this.starting.delete(terminalId)
    this.cancelled.delete(terminalId)
  }

  /** Whether it was closed while it started. */
  private dropped(terminalId: string) {
    const closed = this.cancelled.delete(terminalId)
    if (closed) this.starting.delete(terminalId)
    return closed
  }

  async start(
    terminalId: string,
    spec: ThreadSpec,
    memberId: string,
    cols: number,
    rows: number,
    memberName?: string,
  ) {
    this.starting.add(terminalId)
    try {
      if (!/^[0-9a-f-]{36}$/.test(terminalId)) throw new Error('Invalid terminal id')
      if (this.platform === 'win32')
        throw new Error('Terminals are not available on Windows computers yet')
      if (this.dropped(terminalId)) return
      const openedAt = Date.now()
      const opened = CLOUD
        ? await this.cloudShell(terminalId, spec, cols, rows)
        : await this.memberShell(terminalId, spec, cols, rows)
      this.register(terminalId, { ...opened, spec, memberId, memberName, openedAt })
      // Closed while its shell started: it ends now.
      if (this.dropped(terminalId)) this.close(terminalId)
    } finally {
      this.starting.delete(terminalId)
      this.cancelled.delete(terminalId)
    }
  }

  private register(terminalId: string, terminal: Terminal) {
    this.open.set(terminalId, terminal)
    const { child } = terminal
    child.stdout!.on('data', (d: Buffer) => this.send.output(terminalId, d.toString('utf8')))
    child.stderr!.on('data', (d: Buffer) => this.send.output(terminalId, d.toString('utf8')))
    child.on('error', (error) => this.send.output(terminalId, `\r\n${String(error)}\r\n`))
    // SIGHUP may close the shell before the final write. stdin emits its own error.
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') this.send.output(terminalId, `\r\n${String(error)}\r\n`)
    })
    child.on('close', (code) => {
      this.open.delete(terminalId)
      this.send.exit(terminalId, code)
      void this.ended(terminal)
    })
  }

  /** On a cloud computer: bash as the teammate, in the thread's own network. */
  private async cloudShell(terminalId: string, spec: ThreadSpec, cols: number, rows: number) {
    const user = teammateUser(spec.teammate.id)
    await ensureUser(user)
    const dir = threadDir(spec)
    await run('sudo', [
      '-n',
      '-u',
      user,
      'mkdir',
      '-p',
      dir,
      `${teammateHome(user)}/.brigade-history`,
    ])
    const history = `${teammateHome(user)}/.brigade-history/${terminalId}`
    const ttyFile = `${history}.tty`
    const env = harnessEnv({
      ...(await containerEnv(user, spec.sessionId)),
      HOME: teammateHome(user),
      USER: user,
      LOGNAME: user,
      SHELL: '/bin/bash',
      TERM: 'xterm-256color',
      HISTFILE: history,
      PROMPT_COMMAND: 'history -a',
      // A person in control pushes as the teammate would: through Brigade, to brigade/ branches.
      ...gitEnv(spec.git),
    })
    // `script` gives the shell a real terminal without a native module. The shell takes back
    // the usual OOM score from the runner's low one, as a turn does. It writes its terminal's
    // name for resizes; that path in script's command line is also what close() ends it by.
    const shell = `{ echo 0 >/proc/self/oom_score_adj; } 2>/dev/null; stty cols ${cols} rows ${rows} 2>/dev/null; tty >${quote(ttyFile)} 2>/dev/null; cd ${quote(dir)} && { ${INTO_REPOSITORY}exec bash --login; }`
    // In the thread's own network, as its teammates' commands are (thread-net.ts).
    const as = asTeammate(user, await threadNet(spec.sessionId))
    const child = spawn(as.file, [...as.args, 'script', '-qfc', shell, '/dev/null'], {
      cwd: '/',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    return { child, user, dir, history, ttyFile }
  }

  /**
   * On a member's own computer: their login shell, as them (the runner runs as them), in the
   * thread's folder, or its repository (INTO_REPOSITORY). Startup files of Brigade's run theirs, then record each command.
   */
  private async memberShell(terminalId: string, spec: ThreadSpec, cols: number, rows: number) {
    const dir = paths.threadDir(spec.teammate.id, spec.sessionId)
    await mkdir(dir, { recursive: true })
    const rcDir = join(HOME, 'terminals', terminalId)
    await mkdir(rcDir, { recursive: true, mode: 0o700 })
    const history = join(rcDir, 'history')
    const ttyFile = join(rcDir, 'tty')
    await writeFile(history, '', { mode: 0o600 })
    for (const [name, content] of Object.entries(RC_FILES))
      await writeFile(join(rcDir, name), content, { mode: 0o600 })
    const shell = loginShell(this.platform, process.env.SHELL, passwdShell())
    const launch = shellLaunch(shell, rcDir, process.env)
    const command = scriptCommand(this.platform, sizedShell(cols, rows, shell, launch.args))
    const env = harnessEnv({
      TERM: 'xterm-256color',
      ...gitEnv(spec.git),
      ...launch.env,
      BRIGADE_TERMINAL_HISTORY: history,
      BRIGADE_TERMINAL_TTY: ttyFile,
      ...command.env,
    })
    const child = spawn(command.file, command.args, {
      cwd: dir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // A group of its own, so close() hangs up all of it: on a Mac, the sh that feeds script
      // through cat, script and cat.
      detached: true,
    })
    return { child, dir, history, ttyFile, rcDir }
  }

  input(terminalId: string, data: string) {
    this.open.get(terminalId)?.child.stdin?.write(data)
  }

  /** Its shell's terminal takes the new size; the kernel tells the program in front (SIGWINCH). */
  resize(terminalId: string, cols: number, rows: number) {
    const terminal = this.open.get(terminalId)
    if (!terminal) return
    terminal.size = { cols, rows }
    if (terminal.resizing) return
    terminal.resizing = true
    void this.applySize(terminal).finally(() => {
      terminal.resizing = false
    })
  }

  /** The latest size asked, until none is left: one stty at a time, the last size wins. */
  private async applySize(terminal: Terminal) {
    // Its name comes once the shell started: a resize right after opening waits for it.
    for (let tries = 0; terminal.size && this.isOpen(terminal);) {
      terminal.tty ??= await this.readTty(terminal)
      if (!terminal.tty) {
        if (++tries > 20) return void (terminal.size = undefined)
        await sleep(250)
        continue
      }
      const { cols, rows } = terminal.size
      terminal.size = undefined
      const args = sttyArgs(this.platform, terminal.tty, cols, rows)
      await (
        terminal.user
          ? run('sudo', ['-n', '-u', terminal.user, 'stty', ...args])
          : run('stty', args)
      ).catch(() => undefined)
    }
  }

  private isOpen(terminal: Terminal) {
    return [...this.open.values()].includes(terminal)
  }

  private async readTty(terminal: Terminal) {
    const text = await (
      terminal.user
        ? run('sudo', ['-n', '-u', terminal.user, 'cat', terminal.ttyFile]).then((r) => r.stdout)
        : readFile(terminal.ttyFile, 'utf8')
    ).catch(() => '')
    return parseTty(text)
  }

  close(terminalId: string) {
    const terminal = this.open.get(terminalId)
    if (!terminal) {
      // Not started yet, or its open still on the way (a close can overtake it): it never
      // starts. Ids are never reused, and one not asked for is forgotten after a minute.
      this.cancelled.add(terminalId)
      if (!this.starting.has(terminalId))
        setTimeout(() => this.cancelled.delete(terminalId), 60_000).unref()
      return
    }
    if (terminal.user) {
      // The shell runs as the teammate: end it as the teammate.
      void run('sudo', ['-n', '-u', terminal.user, 'pkill', '-HUP', '-f', terminal.history]).catch(
        () => undefined,
      )
    } else {
      // Ours: script hangs up its terminal as it goes, which ends the shell. Its whole group
      // (memberShell), else what is left of it.
      try {
        if (!terminal.child.pid) throw new Error('not started')
        process.kill(-terminal.child.pid, 'SIGHUP')
      } catch {
        terminal.child.kill('SIGHUP')
      }
    }
    terminal.child.stdin?.end('exit\n')
  }

  get count() {
    return this.open.size
  }

  closeAll() {
    for (const id of this.starting) this.cancelled.add(id)
    for (const id of this.open.keys()) this.close(id)
  }

  /**
   * Once it ended: each command run goes into the thread's run log, under the member's name.
   * Opened while nobody had control, the thread gets a Brigade note of them and of the files
   * changed since it opened; with control, the hand back tells what changed, as before.
   */
  private async ended(terminal: Terminal) {
    const commands = await this.recordCommands(terminal)
    const sessionId = terminal.spec.sessionId
    try {
      if (this.send.note && !this.send.inControl?.(sessionId)) {
        const files = await (
          terminal.user
            ? changedFilesSince(terminal.spec, terminal.openedAt)
            : changedFilesIn(terminal.dir, terminal.openedAt)
        ).catch(() => [])
        const text = terminalNote({ name: terminal.memberName, commands, files })
        if (text) await this.send.note(sessionId, text)
      }
    } catch (error) {
      console.warn(`could not tell the thread what was run in its terminal: ${String(error)}`)
    }
    if (terminal.user)
      await run('sudo', ['-n', '-u', terminal.user, 'rm', '-f', terminal.ttyFile]).catch(
        () => undefined,
      )
    if (terminal.rcDir) await rm(terminal.rcDir, { recursive: true, force: true }).catch(() => {})
  }

  /** Put each command run in the terminal into the thread's run log, under the member's name. */
  private async recordCommands(terminal: Terminal): Promise<string[]> {
    try {
      const text = terminal.user
        ? (await run('sudo', ['-n', '-u', terminal.user, 'cat', terminal.history])).stdout
        : await readFile(terminal.history, 'utf8')
      const commands = text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      for (const command of commands) {
        this.send.event(terminal.spec.sessionId, {
          at: new Date().toISOString(),
          type: 'terminal.command',
          command,
          memberId: terminal.memberId,
        })
      }
      if (terminal.user)
        await run('sudo', ['-n', '-u', terminal.user, 'rm', '-f', terminal.history])
      return commands
    } catch {
      // no commands were run
      return []
    }
  }
}

/** The terminal a shell said it has (`tty`), when it is one: /dev/pts/N on Linux, /dev/ttysN on a Mac. */
export function parseTty(text: string) {
  const tty = text.trim()
  return /^\/dev\/(pts\/\d+|ttys\d+)$/.test(tty) ? tty : undefined
}

/** stty's arguments to size another terminal: -F on Linux (GNU), -f on a Mac (BSD). */
export function sttyArgs(platform: NodeJS.Platform, tty: string, cols: number, rows: number) {
  return [platform === 'darwin' ? '-f' : '-F', tty, 'cols', String(cols), 'rows', String(rows)]
}

/** The login shell from /etc/passwd (or the Mac's directory), when the OS says. */
function passwdShell() {
  try {
    return userInfo().shell ?? undefined
  } catch {
    return undefined
  }
}

/** The member's login shell: $SHELL, else their account's, else the system's usual one. */
export function loginShell(
  platform: NodeJS.Platform,
  shellEnv: string | undefined,
  passwd?: string,
) {
  for (const shell of [shellEnv, passwd]) if (shell && shell.startsWith('/')) return shell
  return platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

/**
 * How to start that shell as a login shell whose commands are recorded. zsh: Brigade's startup
 * files (ZDOTDIR) each run the member's own, then add a preexec hook. bash: its rcfile does what
 * a login shell reads (/etc/profile, then ~/.bash_profile, ~/.bash_login or ~/.profile), then
 * appends to the history file at each prompt. Any other shell: a plain login shell, with
 * nothing recorded (the note still says what changed).
 */
export function shellLaunch(
  shell: string,
  rcDir: string,
  env: Record<string, string | undefined>,
): { args: string[]; env: Record<string, string> } {
  const name = basename(shell)
  if (name === 'zsh')
    return {
      args: ['-l'],
      env: { ZDOTDIR: rcDir, BRIGADE_USER_ZDOTDIR: env.ZDOTDIR || env.HOME || '' },
    }
  if (name === 'bash') return { args: ['--rcfile', join(rcDir, 'bashrc'), '-i'], env: {} }
  return { args: ['-l'], env: {} }
}

/**
 * The command `script` runs in its terminal: sized first, its terminal's name written for
 * resizes, then the shell itself (with SHELL set back to it: Linux's script runs this through
 * /bin/sh).
 */
/**
 * Into the repository checked out in the thread's folder, when it has one only, as an editor's
 * terminal opens in its project: the repository's own tools (an .nvmrc, the prompt's branch)
 * take it from the start. With none or several, the shell stays in the thread's folder.
 */
export const INTO_REPOSITORY =
  'n=0; for g in */.git; do [ -e "$g" ] && n=$((n+1)) && r=${g%/.git}; done; ' +
  '[ "$n" = 1 ] && cd -- "$r"; unset n g r; '

export function sizedShell(cols: number, rows: number, shell: string, args: string[]) {
  const setup =
    INTO_REPOSITORY +
    `stty cols ${cols} rows ${rows} 2>/dev/null; ` +
    'tty >"$BRIGADE_TERMINAL_TTY" 2>/dev/null; ' +
    'unset BRIGADE_TERMINAL_TTY; SHELL="$1"; export SHELL; exec "$@"'
  return ['/bin/sh', '-c', setup, 'sh', shell, ...args]
}

/**
 * `script` around a command, for a real terminal with no native module: BSD's on a Mac
 * (`script -q /dev/null cmd…`), util-linux's on Linux (`script -qfc "cmd" /dev/null`, which runs
 * the command with $SHELL -c: /bin/sh here, whatever the member's shell). On a Mac its input
 * comes through `cat`: Node's stdin pipe is a socket, on which BSD's script quits at once
 * ("tcgetattr/ioctl: Operation not supported on socket"); a real pipe it takes. Once script
 * ends (`exit`), cat would wait for one more key before it saw the pipe closed: it is ended
 * then, so the shell's end shows at once, with its status.
 */
const MAC_SCRIPT = 'cat | { script -q /dev/null "$@"; s=$?; pkill -P $$ -x cat; exit $s; }'

export function scriptCommand(
  platform: NodeJS.Platform,
  command: string[],
): { file: string; args: string[]; env: Record<string, string> } {
  if (platform === 'darwin')
    return {
      file: '/bin/sh',
      args: ['-c', MAC_SCRIPT, 'sh', ...command],
      env: {},
    }
  return {
    file: 'script',
    args: ['-qfc', command.map(quote).join(' '), '/dev/null'],
    env: { SHELL: '/bin/sh' },
  }
}

/**
 * Startup files for the member's shell (shellLaunch). Each zsh one runs the member's own from
 * their ZDOTDIR (as zsh would, following one that moves it), then the last puts it back.
 */
const zshFile = (name: string, after = '') =>
  [
    '_brigade_dot=$ZDOTDIR',
    'ZDOTDIR=${BRIGADE_USER_ZDOTDIR:-$HOME}',
    // A Mac's /etc/zshrc names the history file after ZDOTDIR, Brigade's then: theirs again.
    '[[ $HISTFILE == "$_brigade_dot"/* ]] && HISTFILE=$ZDOTDIR/${HISTFILE:t}',
    `[[ -r "$ZDOTDIR/${name}" ]] && . "$ZDOTDIR/${name}"`,
    'BRIGADE_USER_ZDOTDIR=$ZDOTDIR',
    'ZDOTDIR=$_brigade_dot',
    'unset _brigade_dot',
    after,
  ]
    .filter(Boolean)
    .join('\n') + '\n'

export const RC_FILES: Record<string, string> = {
  '.zshenv': zshFile('.zshenv'),
  '.zprofile': zshFile('.zprofile'),
  '.zshrc': zshFile(
    '.zshrc',
    [
      '_brigade_record() { print -r -- "$1" >>"$BRIGADE_TERMINAL_HISTORY"; }',
      'autoload -Uz add-zsh-hook && add-zsh-hook preexec _brigade_record',
    ].join('\n'),
  ),
  '.zlogin': zshFile(
    '.zlogin',
    'ZDOTDIR=$BRIGADE_USER_ZDOTDIR\n[[ $ZDOTDIR == "$HOME" ]] && unset ZDOTDIR\nunset BRIGADE_USER_ZDOTDIR',
  ),
  bashrc: [
    '[ -r /etc/profile ] && . /etc/profile',
    'if [ -r ~/.bash_profile ]; then . ~/.bash_profile',
    'elif [ -r ~/.bash_login ]; then . ~/.bash_login',
    'elif [ -r ~/.profile ]; then . ~/.profile',
    'fi',
    '_brigade_record() { history -a "$BRIGADE_TERMINAL_HISTORY"; }',
    'PROMPT_COMMAND="_brigade_record${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
    '',
  ].join('\n'),
}

/** Folders that hold what tools generate, not what a person changed: dependencies, builds, caches. */
const GENERATED = [
  '.git',
  'node_modules',
  '.next',
  '.turbo',
  '.cache',
  '.preview',
  '.venv',
  '__pycache__',
]

/** Files in the thread's directory modified since a time, as the teammate's user. */
export async function changedFilesSince(spec: ThreadSpec, since: number): Promise<string[]> {
  const user = teammateUser(spec.teammate.id)
  const dir = threadDir(spec)
  const seconds = Math.floor(since / 1000)
  const { stdout } = await run('sudo', [
    '-n',
    '-u',
    user,
    'find',
    dir,
    // Not even walked: node_modules alone can hold hundreds of thousands of files.
    '(',
    ...GENERATED.flatMap((name, i) => [...(i ? ['-o'] : []), '-name', name]),
    ')',
    '-prune',
    '-o',
    '-type',
    'f',
    '-newermt',
    `@${seconds}`,
    '-print',
  ])
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((f) => f.slice(dir.length + 1))
    .slice(0, 200)
}

/**
 * Files in a folder of the runner's own user modified since a time (a member's computer, where
 * BSD find reads no `@seconds`), as changedFilesSince: generated folders skipped, at most 200,
 * and at most `budget` entries looked at.
 */
export async function changedFilesIn(dir: string, since: number, budget = 50_000) {
  const found: string[] = []
  const pending = ['']
  let seen = 0
  while (pending.length && found.length < 200 && seen < budget) {
    const rel = pending.shift()!
    const entries = await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (++seen > budget || found.length >= 200) break
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!GENERATED.includes(entry.name)) pending.push(path)
      } else if (entry.isFile()) {
        const info = await stat(join(dir, path)).catch(() => null)
        // To the second, as find's -newermt: a file saved in the same second counts.
        if (info && info.mtimeMs >= Math.floor(since / 1000) * 1000) found.push(path)
      }
    }
  }
  return found.sort()
}
