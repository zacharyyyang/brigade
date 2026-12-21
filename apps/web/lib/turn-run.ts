// What a teammate's turn ran on (turn.started), so the thread can mark where that changes:
// "Now on Opus 5.5 · High" above the first turn on another model or effort.
import {
  HARNESS_MODELS,
  modelLabel,
  type Effort,
  type HarnessModel,
  type TeammateHarness,
} from '@brigade/contracts'

export type TurnRun = {
  harness: string
  /** The model it asked for; null: the account's own (Claude Code on Default). */
  model: string | null
  /** The model its first stream ran, as the harness named it (usage.updated): the account's own on Default. */
  ran?: string
  /** The effort it ran at; null: the model's own, not known; unset: from an older runner. */
  effort?: Effort | null
}

const HARNESSES = Object.keys(HARNESS_MODELS) as TeammateHarness[]
const asHarness = (h: string): TeammateHarness | undefined => HARNESSES.find((known) => known === h)

/** A model id as people know it: a dated one (claude-opus-5-5-20261101) as the model it names. */
function idLabel(harness: string, id: string) {
  const known = asHarness(harness)
  if (!known) return id
  const models = HARNESS_MODELS[known] as readonly HarnessModel[]
  const model = models.find((m) => id === m.id) ?? models.find((m) => id.startsWith(`${m.id}-`))
  return model?.label ?? modelLabel(known, id)
}

/**
 * Its model as people know it: the one it ran once its usage names it (a Codex account on a Free
 * plan runs GPT-6 Luna for Default's GPT-6.2 Sol), else the one asked for; none until either is known.
 */
export function turnModelLabel(run: TurnRun): string | undefined {
  const id = run.ran ?? run.model
  return id ? idLabel(run.harness, id) : undefined
}

/**
 * The turn runs on another harness, model or effort than the teammate's turn before: only what both
 * name counts, so an older runner (no effort) or a model not known yet marks nothing. Models compare
 * as both ran them once both are known, else as both asked for them.
 */
export function runChanged(before: TurnRun, now: TurnRun): boolean {
  // Its model's name is what it says: without it, nothing shows yet.
  if (!turnModelLabel(now)) return false
  if (before.harness !== now.harness) return true
  const [was, is] =
    before.ran && now.ran
      ? [before.ran, now.ran]
      : [before.model ?? before.ran, now.model ?? now.ran]
  if (was && is && idLabel(before.harness, was) !== idLabel(now.harness, is)) return true
  return before.effort !== undefined && now.effort !== undefined && before.effort !== now.effort
}

/**
 * Which teammates' turns are their first in the thread: known only while every event so far is
 * loaded (from seq 1, none missing), since a page that starts later may leave an earlier turn out.
 */
export class FirstTurns {
  private started = new Set<string>()
  private whole = true
  private expected = 1

  /** Each event, in order; `missing`: one in a gap, not loaded. */
  see(seq: number, missing = false) {
    if (seq !== this.expected || missing) this.whole = false
    this.expected = seq + 1
  }

  /** A teammate's turn starts (not one resumed): whether it is its first in the thread. */
  start(teammateId: string): boolean {
    const first = this.whole && !this.started.has(teammateId)
    this.started.add(teammateId)
    return first
  }
}
