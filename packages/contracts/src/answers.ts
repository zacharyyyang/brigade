// A connected App's answer too large to pass through its workspace's hub: the API puts it in the
// thread's bucket folder in parts, as it arrives, and the runner puts it together again
// (ANSWERS_PROTOCOL). Both ends read a small one the same way: what an MCP tool's result gives a
// teammate is here.
import { z } from 'zod'
import { redact } from './secrets.js'

/** An answer larger than this goes through storage, in parts of about this many characters. */
export const ANSWER_PART_CHARS = 1024 * 1024
/** An answer may have at most this many parts: a teammate could not read a larger one. */
export const ANSWER_PARTS_MAX = 64

/** An answer kept in storage, for the runner whose call it is. */
export const StoredAnswer = z.object({
  id: z.uuid(),
  parts: z.number().int().positive().max(ANSWER_PARTS_MAX),
  /** Its size, in characters. */
  size: z.number().int().nonnegative(),
  /** rpc: the server's JSON-RPC message, as it came. json: the output itself. */
  kind: z.enum(['rpc', 'json']),
})
export type StoredAnswer = z.infer<typeof StoredAnswer>

export type McpToolResult = {
  content?: { type: string; text?: string }[]
  structuredContent?: unknown
  isError?: boolean
}

/** A text that is JSON, as its value (a JSON string of JSON, unwrapped too); else the text. */
export function parsedText(text: string): unknown {
  let value: unknown = text
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    const trimmed = value.trim()
    if (!/^[[{"]/.test(trimmed)) break
    try {
      value = JSON.parse(trimmed)
    } catch {
      break
    }
  }
  return value
}

/**
 * A tool result as the teammate's output: its structured content when the server
 * sends one, else its one text block's value, else every block's text together.
 * An error result's text is thrown by mcpAnswer.
 */
export function mcpOutput(result: McpToolResult): { output: unknown; text: string } {
  const blocks = result.content ?? []
  const text = blocks.map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`)).join('\n')
  if (result.structuredContent !== undefined) return { output: result.structuredContent, text }
  if (blocks.length === 1 && blocks[0]!.type === 'text') return { output: parsedText(text), text }
  return { output: text, text }
}

/** A tool result's output; an error result throws its text. */
export function mcpAnswer(result: McpToolResult): unknown {
  const { output, text } = mcpOutput(result)
  if (result.isError) throw new Error(redact(text || 'The tool failed'))
  return output
}

/** The most of a stored answer's error a teammate reads. */
const ERROR_CHARS = 10_000

/** The output a stored answer's text holds; throws the error it is when it is one. */
export function outputOfStored(text: string, kind: StoredAnswer['kind']): unknown {
  const value = JSON.parse(text) as unknown
  if (kind === 'json') return value
  const message = value as { result?: McpToolResult; error?: { message?: string } } | null
  if (message?.error)
    throw new Error(redact(message.error.message ?? 'The server refused').slice(0, ERROR_CHARS))
  if (!message?.result) throw new Error('The server sent something else than its answer')
  try {
    return mcpAnswer(message.result)
  } catch (error) {
    throw new Error((error as Error).message.slice(0, ERROR_CHARS))
  }
}
