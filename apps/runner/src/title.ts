// Naming a new thread: the prompt for a short harness run on its first
// message, and reading its answer. The API keeps the title unless a person renamed it.
import {
  antigravityModelId,
  loginOf,
  mentionsToText,
  type HarnessId,
  type TeammateHarness,
} from '@brigade/contracts'

/**
 * A small, fast model per login: a title is a few words. Not a member's setting. None on an
 * OpenRouter key or an endpoint, which run it on the teammate's own model: one the person picked
 * and knows the account may use (a key or its account can be limited to some models and providers).
 * None on Antigravity either (see titleModel): Google offers different Gemini models per account
 * (some no longer have gemini-3.8-flash), so a fixed id fails with "Unknown model ID".
 */
export const TITLE_MODEL: Partial<Record<HarnessId, string>> = {
  claude_code: 'claude-haiku-5-5',
  codex: 'gpt-6-luna',
}

/**
 * The model a title run asks for: the login's small model where one is fixed (TITLE_MODEL), the
 * teammate's own model at low effort on Antigravity (so it uses a Gemini model the account
 * actually has, without heavy thinking), and undefined elsewhere so runOnce runs the teammate's
 * own model.
 */
export function titleModel(harness: TeammateHarness, model: string | null): string | undefined {
  const login = loginOf(harness, model)
  if (login === 'antigravity') return antigravityModelId(model, 'low')
  return TITLE_MODEL[login]
}

/** How much of the first message a title run reads. */
const MESSAGE_CHARS = 4_000
const TITLE_CHARS = 60

export function titlePrompt(text: string) {
  const message = mentionsToText(text).trim()
  return [
    // A misspelled word is no sign of another language: "clasify" in an English message once
    // got a Spanish title.
    'Write a title for a conversation that starts with the message below: 2 to 6 words saying what it is about, in the language most of the message is written in. A misspelled word does not make it another language.',
    'Reply with only the title: no quotes, no trailing period, no tools, no questions.',
    `Message:\n${message.length > MESSAGE_CHARS ? `${message.slice(0, MESSAGE_CHARS)}…` : message}`,
  ].join('\n\n')
}

/** The title in a run's answer, or undefined when it gave none worth keeping. */
export function parseTitle(text: string): string | undefined {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)
  const title = line
    ?.replace(/^(title:\s*)/i, '')
    .replace(/^["'`*#\s]+|["'`*\s]+$/g, '')
    .replace(/\.$/, '')
    .trim()
  if (!title || title.length > TITLE_CHARS) return undefined
  return title
}
