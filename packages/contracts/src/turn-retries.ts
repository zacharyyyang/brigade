// A turn that failed on an error that passes is tried again by the runner on its own
// (apps/runner/src/threads.ts, failed), a few times: until those tries are over, its failed
// thread waits on nobody, and the API counts it as waiting on a person only after them
// (apps/api/src/failed.ts).

/**
 * Errors that pass (a full disk, the network, Claude's API down or overloaded, the harness's
 * process gone, as the kernel kills it when the computer runs out of memory, or so slow to
 * start that it said nothing within its 2 minutes): a turn that failed on one is tried again
 * on its own, after RETRY_AFTER_MS. Out of usage is not one
 * of them: that turn moves to another account, or pauses (but see RATE_LIMITED).
 */
export const PASSING_ERROR =
  /ENOSPC|no space left|EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network error|overloaded|internal server error|api_error|service unavailable|bad gateway|gateway time-?out|\b(500|502|503|504|529)\b|bridge closed before the turn finished|bridge did not emit a turn event|bridge did not become ready in time/i

// Only during folder preparation, before a turn starts. Older runners printed a null exit
// code for a signal. A regular tar failure (e.g. a damaged archive) still needs attention.
const INTERRUPTED_RESTORE =
  /^Could not put .*? files for this thread back on this computer, so its turn did not start \(Error: tar (?:exited with null|stopped by SIG(?:KILL|TERM)|timed out after \d+ms)\b/

/** What a turn's error starts with once the runner's memory guard stopped it: tried again too. */
export const MEMORY_STOPPED = /^Stopped to give the computer memory back/

/**
 * What a turn's error starts with (RATE_LIMITED_ERROR) when its account's provider refused it on a limit without
 * saying when it ends, and no other account could take it (HarnessThread.run): tried again too,
 * further apart (RATE_LIMIT_RETRY_AFTER_MS), and paused once those tries are over. A third-party
 * endpoint behind Claude Code (Qwen, say) answers so to a rate limit that passes within the
 * hour; Claude's and Codex's own limits say when they reset, and pause the thread at once.
 */
export const RATE_LIMITED_ERROR = "Rate limited by the account's provider"
export const RATE_LIMITED = new RegExp(`^${RATE_LIMITED_ERROR}`)

/**
 * Passed as `thread.retry`'s error when resuming a thread paused for a usage limit:
 * older runners still read it as a clear reason, and newer ones phrase the prompt for a pause.
 */
export const USAGE_LIMIT_RESUMED =
  'All accounts had reached their usage limit. Usage is available again.'

/** How long before each try of a turn that failed on a passing error; then a person tries again. */
export const RETRY_AFTER_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000]

/** How long before each try of a rate-limited turn (RATE_LIMITED); then the thread pauses. */
export const RATE_LIMIT_RETRY_AFTER_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
]

/**
 * How long after a passing error its thread may still be tried again on its own: the longest
 * wait before a try, and a minute for the try to start. Past it, a person tries again.
 */
export const RETRY_GRACE_MS = Math.max(...RETRY_AFTER_MS) + 60_000

/**
 * How far back a failed thread whose latest error says `retrying: true` is picked up again
 * after a runner or computer restart (src/recovery.ts): long enough to cover a slow restore,
 * backoffs and an outage or sleep, without waking ancient dead threads.
 */
export const RETRY_RECOVER_WINDOW_MS = 24 * 60 * 60_000

/** Prefix of the runner note emitted when resuming an automatic retry cut off by a restart. */
export const RESTART_RETRY_NOTE = 'The computer restarted before the retry finished.'

/** Whether the runner tries a turn that failed on this error again on its own. */
export const retriedOnItsOwn = (error: string) =>
  MEMORY_STOPPED.test(error) ||
  RATE_LIMITED.test(error) ||
  PASSING_ERROR.test(error) ||
  INTERRUPTED_RESTORE.test(error)

/** The waits before the tries of a turn that failed on this error (retriedOnItsOwn). */
export const retryWaits = (error: string) =>
  RATE_LIMITED.test(error) ? RATE_LIMIT_RETRY_AFTER_MS : RETRY_AFTER_MS

/** How long after this error its thread may still be tried again on its own (RETRY_GRACE_MS). */
export const retryGrace = (error: string) => Math.max(...retryWaits(error)) + 60_000
