// Context limits of shell models (GenUR's claude-mythos-* names): Claude Code does not know the
// model behind a shell id, so it neither auto-compacts nor stops near that model's window. Two
// guardrails here: a compaction window for shells on a 1M-token model, and a size past which a
// thread's Claude Code transcript is rotated (kept aside) so a turn starts on a fresh session.
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Gemini 4 shells (gen-optima / GenUR CC Multi): hydrogen, neon, argon, and 3.8 flash: 1M tokens. */
const ONE_MILLION_SHELLS = /^claude-mythos-(2|4|8|9)$/

/**
 * Where Claude Code compacts a shell session, well under its 1M window: room is left for the
 * reply, the tools, and the summary the compaction itself writes.
 */
export const SHELL_COMPACT_WINDOW = 800_000

/** The window a shell model's Claude Code session auto-compacts at, or undefined to leave it. */
export const autoCompactWindow = (model: string | null | undefined) =>
  model && ONE_MILLION_SHELLS.test(model) ? SHELL_COMPACT_WINDOW : undefined

/**
 * A Claude Code transcript past this size is rotated: the thread keeps its history in Brigade,
 * the turn starts on a fresh session, and nothing near a provider's hard limit is sent.
 */
export const TRANSCRIPT_ROTATE_BYTES = 10 * 1024 * 1024

/**
 * Claude Code's folder for a working directory: every character it cannot keep in a folder name
 * becomes '-', as it names the project's folder under projects/ itself.
 */
export const claudeProjectDir = (
  workDir: string,
  configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
) => join(configDir, 'projects', workDir.replace(/[^A-Za-z0-9]/g, '-'))
