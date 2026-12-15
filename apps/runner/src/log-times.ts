// The runner's lines, each with when it was written. On a Mac or Windows, Brigade.app writes the
// runner's output to a file (~/.brigade/logs/runner.log) as it comes, without a time: on Nov 28 a
// turn hung 53 minutes, and nothing in that log said what happened when. On a cloud computer the
// journal stamps each line already (systemd sets JOURNAL_STREAM), and a terminal shows it live.

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const

/** Whether the runner's lines need a time of their own: written to a file or pipe, not to the journal. */
export const needsTimes = (env: NodeJS.ProcessEnv = process.env, tty = !!process.stdout.isTTY) =>
  !tty && !env.JOURNAL_STREAM

/** Each console line from now on starts with its time (ISO 8601, UTC). */
export function stampLogs(
  target: Pick<Console, (typeof METHODS)[number]> = console,
  now = () => new Date(),
) {
  for (const method of METHODS) {
    const write = target[method].bind(target)
    target[method] = (...args: unknown[]) => {
      const at = now().toISOString()
      // Kept as the first argument when it is text, so a format string (%s) still works.
      if (typeof args[0] === 'string') write(`${at} ${args[0]}`, ...args.slice(1))
      else write(at, ...args)
    }
  }
}
