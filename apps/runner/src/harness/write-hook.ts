import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { protectBeforeWrite } from './write-protection.js'

const mode = '--brigade-guard-file'
const tools = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']

// Only runner-owned constants go into the command. Tool input travels through stdin.
// Claude's default command shell is Bash, including Git Bash on Windows.
function quote(value: string) {
  const path = process.platform === 'win32' ? value.replaceAll('\\', '/') : value
  return "'" + path.replaceAll("'", "'\\''") + "'"
}

export function claudeWriteHooks(
  store = join(process.env.BRIGADE_HOME ?? join(homedir(), '.brigade'), 'write-protection'),
  checkShell = false,
  checkFiles = true,
) {
  const script = fileURLToPath(import.meta.url)
  // A development runner executes TypeScript directly. Its published bundle contains JS.
  const loader = script.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : []
  const command = [process.execPath, ...loader, script, mode, store].map(quote).join(' ')
  const hook = (matcher: string) => ({
    matcher,
    hooks: [{ type: 'command', command, timeout: 120, onFailure: 'block' }],
  })
  return {
    PreToolUse: [
      ...(checkFiles ? [hook('^(' + tools.join('|') + ')$')] : []),
      ...(checkShell ? [hook('^(Bash|PowerShell)$')] : []),
    ],
  }
}

export async function protectClaudeTool(input: unknown, store: string) {
  const event = input as {
    hook_event_name?: string
    tool_name?: string
    tool_input?: { file_path?: unknown; notebook_path?: unknown }
    cwd?: string
  }
  if (event?.hook_event_name !== 'PreToolUse' || typeof event.tool_name !== 'string')
    throw new Error('Invalid write hook event')
  if (!tools.includes(event.tool_name)) return
  const path =
    event.tool_name === 'NotebookEdit'
      ? event.tool_input?.notebook_path
      : event.tool_input?.file_path
  if (typeof path !== 'string' || typeof event.cwd !== 'string')
    throw new Error('Missing write target or working directory')
  await protectBeforeWrite([path], event.cwd, store)
}

export function checkWorktreeShell(input: unknown) {
  const e = input as {
    hook_event_name?: string
    tool_name?: string
    tool_input?: { command?: unknown }
  }
  if (
    e?.hook_event_name !== 'PreToolUse' ||
    (e.tool_name !== 'Bash' && e.tool_name !== 'PowerShell') ||
    typeof e.tool_input?.command !== 'string'
  )
    throw new Error('Invalid worktree command check')
  // Check direct shell commands before execution. Shell text is not a substitute
  // for comparing the actual Git registration on both sides of the turn.
  const direct =
    /(?:^|[;\r\n|&()])\s*(?:(?:command|exec|call)\s+)?(?:["']?(?:[^\s;&|\r\n]*[\\/])?git(?:\.exe)?["']?)\s+(?:(?:-[Cc]|--git-dir|--work-tree|--namespace)\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;&|]+)\s+|--?[^\s;&|]+\s+)*["']?worktree["']?\s+["']?(add|remove|move|prune|repair|lock|unlock)["']?(?=\s|[;&|)]|$)/i
  if (direct.test(e.tool_input.command.replace(/\\\r?\n/g, ' ')))
    throw new Error(
      'Local worktree: use the managed project tool for checkout changes. Existing checkouts must be reused.',
    )
}

async function runHook() {
  const store = process.argv[3]
  let payload = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) payload += chunk
  let event: unknown
  try {
    event = JSON.parse(payload)
  } catch {
    throw new Error('Malformed write hook input')
  }
  if (!store) throw new Error('Missing private snapshot directory')
  const name = (event as { tool_name?: string } | null)?.tool_name
  if (name === 'Bash' || name === 'PowerShell') checkWorktreeShell(event)
  else await protectClaudeTool(event, store)
  // A successful check does not grant permission or override any other policy.
  process.stdout.write('{}\n')
}

if (process.argv[2] === mode) {
  runHook().catch((error: unknown) => {
    const reason =
      error instanceof Error &&
      /^(Write protection |Local worktree: |Invalid worktree |Invalid write hook|Missing |Malformed write hook)/.test(
        error.message,
      )
        ? error.message
        : 'Write protection could not verify the original file'
    process.stderr.write(reason + '\n')
    process.exitCode = 2
  })
}
