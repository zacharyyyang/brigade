// Guards thread context against single giant tool results (external MCP Apps, large API dumps,
// huge browser_snapshot trees). Payloads above the budget are written to a scratch file inside the
// thread's own working directory (`.brigade-tool-outputs/`), and the model receives a head+tail
// preview plus the path so nothing is lost and smaller context windows never blow up.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Folder inside the thread's working directory holding spooled oversized tool outputs. */
export const TOOL_OUTPUTS_DIR = '.brigade-tool-outputs'

/**
 * Default character budget for a single tool result (~6k tokens). Override with
 * `BRIGADE_TOOL_OUTPUT_MAX_CHARS` when needed.
 */
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS =
  Number(process.env.BRIGADE_TOOL_OUTPUT_MAX_CHARS) || 24_000

/** Tighter budget for small-context models (<= 64k context window). */
export const SMALL_CONTEXT_TOOL_OUTPUT_MAX_CHARS = 14_000

/** Sanitize a tool name into a safe filename prefix. */
const safeName = (toolName: string) =>
  toolName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'tool'

/** Write `content` to `file` (creating parent directories), as `runAs` on cloud computers. */
async function writeOutputFile(file: string, content: string, runAs?: string): Promise<void> {
  if (!runAs) {
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content, 'utf8')
    return
  }
  const script = 'set -e; mkdir -p "$(dirname "$1")"; cat >"$1"'
  await new Promise<void>((resolve, reject) => {
    const child = spawn('sudo', ['-n', '-u', runAs, 'sh', '-c', script, 'sh', file], {
      cwd: '/',
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(stderr.trim() || `exit ${code}`)),
    )
    child.stdin.on('error', () => undefined)
    child.stdin.end(content)
  })
}

/** Build a head+tail preview of `text` fitting comfortably inside `maxChars`. */
export function truncateHeadTail(text: string, maxChars: number, savedPath?: string): string {
  if (text.length <= maxChars) return text
  const note = savedPath
    ? `\n\n[Output truncated: ${text.length.toLocaleString('en-US')} chars total; full output saved to \`${savedPath}\` — use read/grep on that file for the rest.]`
    : `\n\n[Output truncated: ${text.length.toLocaleString('en-US')} chars total (showing start and end).]`
  const budget = Math.max(400, maxChars - note.length - 40)
  const headLen = Math.floor(budget * 0.8)
  const tailLen = budget - headLen
  const omitted = text.length - headLen - tailLen
  return `${text.slice(0, headLen)}\n\n… (${omitted.toLocaleString('en-US')} chars omitted) …\n\n${text.slice(text.length - tailLen)}${note}`
}

export type CapOptions = {
  workDir: string
  toolName: string
  runAs?: string
  maxChars?: number
}

/**
 * Cap a text tool result (e.g. from Pi's `tool_result` hook for MCP/browser calls). If `text`
 * exceeds `maxChars`, writes the full text to `.brigade-tool-outputs/` and returns a head+tail
 * preview pointing to the file.
 */
export async function capTextOutput(
  text: string,
  options: CapOptions & { ext?: 'txt' | 'json' },
): Promise<{ text: string; truncated: boolean; savedPath?: string }> {
  const maxChars = options.maxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS
  if (text.length <= maxChars) return { text, truncated: false }
  const rel = `${TOOL_OUTPUTS_DIR}/${safeName(options.toolName)}-${randomBytes(4).toString('hex')}.${options.ext ?? 'txt'}`
  const abs = join(options.workDir, rel)
  let savedPath: string | undefined
  try {
    await writeOutputFile(abs, text, options.runAs)
    savedPath = rel
  } catch {
    // Fall back to inline head+tail truncation if the scratch folder cannot be written.
  }
  return {
    text: truncateHeadTail(text, maxChars, savedPath),
    truncated: true,
    ...(savedPath ? { savedPath } : {}),
  }
}

/**
 * Cap an arbitrary JSON/string connector output before it enters the model's context. Outputs
 * within `maxChars` are returned verbatim so normal structured results keep their exact shape.
 */
export async function capToolOutput(output: unknown, options: CapOptions): Promise<unknown> {
  if (output === null || output === undefined) return output
  const maxChars = options.maxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS
  if (typeof output === 'string') {
    if (output.length <= maxChars) return output
    return (await capTextOutput(output, { ...options, maxChars, ext: 'txt' })).text
  }
  let serialized: string
  try {
    serialized = JSON.stringify(output, null, 2)
  } catch {
    return output
  }
  if (!serialized || serialized.length <= maxChars) return output
  const { text, savedPath } = await capTextOutput(serialized, {
    ...options,
    maxChars,
    ext: 'json',
  })
  return {
    truncated: true,
    totalChars: serialized.length,
    ...(savedPath ? { savedTo: savedPath } : {}),
    preview: text,
  }
}
