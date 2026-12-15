import { EFFORT_PROTOCOL, type ApiToRunner, type Effort, type ThreadSpec } from '@brigade/contracts'

/**
 * The thread's effort as its runner takes it: Ultra and Persistent go to a runner older than
 * EFFORT_PROTOCOL as Max, the highest it knows, which its spec would refuse otherwise. An unknown
 * protocol passes, as for the other gates of thread-spec.ts.
 */
export const runnerEffort = (effort: Effort | null, protocol: number | undefined): Effort | null =>
  (effort === 'ultra' || effort === 'persistent') &&
  protocol !== undefined &&
  protocol < EFFORT_PROTOCOL
    ? 'max'
    : effort

const specFor = (spec: ThreadSpec, protocol: number) => {
  const effort = runnerEffort(spec.effort, protocol)
  return effort === spec.effort ? spec : { ...spec, effort }
}

/**
 * A message as the runner on this connection takes it: every spec in it (`thread`, `then`,
 * `resume`) at an effort it knows. Specs are built for the runner connected then; a command kept
 * while its computer was away, or replayed after an update was rolled back, goes to whichever
 * runner connects, so the hub checks it again as it sends (WorkspaceHub.send).
 */
export function forRunnerProtocol<M extends ApiToRunner>(
  message: M,
  protocol: number | undefined,
): M {
  if (protocol === undefined || protocol >= EFFORT_PROTOCOL) return message
  const m = message as M & { thread?: unknown; then?: unknown; resume?: unknown }
  let out: M | undefined
  const set = (key: 'thread' | 'then' | 'resume', value: unknown) => {
    out = { ...(out ?? message), [key]: value }
  }
  const isSpec = (v: unknown): v is ThreadSpec =>
    !!v && typeof v === 'object' && 'effort' in v && 'teammate' in v
  if (isSpec(m.thread)) {
    const spec = specFor(m.thread, protocol)
    if (spec !== m.thread) set('thread', spec)
  }
  for (const key of ['then', 'resume'] as const) {
    const list = m[key]
    if (!Array.isArray(list) || !list.some(isSpec)) continue
    const next = list.map((s: unknown) => (isSpec(s) ? specFor(s, protocol) : s))
    if (next.some((s, i) => s !== list[i])) set(key, next)
  }
  return out ?? message
}
