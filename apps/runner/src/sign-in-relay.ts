// What a sign-in says to Brigade (its install step, its link, its outcome), said again on each
// connection for a while. A connection that drops (a laptop's Wi-Fi, a sleep) no longer loses the
// link a member waits for, or a sign-in that succeeded meanwhile: a frame the socket took may
// still never arrive, so nothing counts as heard. Each sign-in's latest word is kept for KEEP_MS
// and said again once the runner is welcomed again, and its hello names those sign-ins (`waiting`)
// so the API keeps them (apps/api/src/logins.ts loginsLost). Said twice is harmless: the API takes
// a sign-in's progress, link or outcome only while it waits on it, and an outcome once.
import type { RunnerToApi } from '@brigade/contracts'

export type SignInMessage = Extract<
  RunnerToApi,
  { type: 'account.login.progress' | 'account.login.prompt' | 'account.login.done' }
>

/** Past the API's own wait for a computer that went away (LOGIN_AWAY_MS, 20 minutes). */
export const KEEP_MS = 30 * 60_000
/**
 * The most kept: hello names them all, and takes at most 100. Past it, a link or install step
 * goes first (its sign-in, still running, is named in hello anyway), then the oldest outcome.
 */
export const KEEP_MAX = 50

export class SignInRelay {
  /** Each sign-in's latest word: only the latest matters (a link, then its outcome). */
  private kept = new Map<string, { message: SignInMessage; at: number }>()

  /** `send`: true when handed to a connection the API welcomed. */
  constructor(
    private readonly send: (message: SignInMessage) => boolean,
    private readonly now: () => number = Date.now,
  ) {}

  post(message: SignInMessage) {
    this.prune()
    // Nothing comes after its outcome.
    if (this.kept.get(message.loginId)?.message.type === 'account.login.done') return
    // Latest last, so the oldest goes first past KEEP_MAX.
    this.kept.delete(message.loginId)
    this.kept.set(message.loginId, { message, at: this.now() })
    while (this.kept.size > KEEP_MAX) {
      const entries = [...this.kept]
      const [loginId] =
        entries.find(([, { message }]) => message.type !== 'account.login.done') ?? entries[0]!
      this.kept.delete(loginId)
    }
    this.send(message)
  }

  /**
   * A code came for it: its link arrived, and said again it would show over the code being
   * checked. Its outcome, if any, is still kept.
   */
  answered(loginId: string) {
    if (this.kept.get(loginId)?.message.type !== 'account.login.done') this.kept.delete(loginId)
  }

  /** Sign-ins with something said lately, which may not have arrived. */
  get waiting() {
    this.prune()
    return [...this.kept.keys()]
  }

  /** Welcomed again: each sign-in's latest word, said again. */
  flush() {
    this.prune()
    for (const { message } of this.kept.values()) this.send(message)
  }

  private prune() {
    const old = this.now() - KEEP_MS
    for (const [loginId, { at }] of this.kept) if (at < old) this.kept.delete(loginId)
  }
}
