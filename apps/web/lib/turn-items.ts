import { bareToolName, OFFER_CHOICES_TOOL, SUGGEST_REPLIES_TOOL } from '@brigade/contracts'

const CARD_TOOLS = new Set([SUGGEST_REPLIES_TOOL, OFFER_CHOICES_TOOL])

/**
 * Tracks assistant messages and tool calls while folding a thread's event log into items
 * (`useThreadItems` in `components/thread-view.tsx`).
 *
 * Some harnesses reuse per-turn block ids across turns (e.g. `@ai-sdk/harness-acp` resets
 * `acp-text-N` to 1 on every turn, which also makes synthetic `${id}:suggest_replies` and
 * `${id}:offer_choices` tool call ids collide across turns). Looking up items in a single
 * thread-wide map by harness id would overwrite an earlier turn's completed message or drop
 * the new turn's card.
 *
 * Instead:
 * - Only currently streaming (`done === false`) messages match subsequent `message.delta` /
 *   `message.done` events; once finished (or after a turn boundary), the same id starts a
 *   brand-new item.
 * - `message.images` attaches to the most recent message with that id, even after the turn
 *   completes (images are uploaded asynchronously after `message.done`).
 * - Duplicate `tool.started` events are still deduped within a turn, while finished tool
 *   calls are cleared at turn boundaries (and finished synthetic card tools never block a
 *   new card).
 */
export class TurnTracker<M extends { done: boolean }, T extends { finished: boolean }> {
  private readonly openMessages = new Map<string, { item: M; shown: boolean }>()
  private readonly lastMessages = new Map<string, M>()
  private readonly tools = new Map<string, { item: T; shown: boolean }>()

  constructor(private readonly push: (item: M | T) => void) {}

  messageDelta(idKey: string, shown: boolean, create: () => M, append: (item: M) => void) {
    const entry = this.openMessages.get(idKey)
    if (entry && !entry.item.done) {
      append(entry.item)
      if (!entry.shown && shown) {
        this.push(entry.item)
        entry.shown = true
      }
      return entry.item
    }
    const item = create()
    if (shown) this.push(item)
    this.openMessages.set(idKey, { item, shown })
    this.lastMessages.set(idKey, item)
    return item
  }

  messageDone(idKey: string, shown: boolean, create: () => M, finish: (item: M) => void) {
    const entry = this.openMessages.get(idKey)
    this.openMessages.delete(idKey)
    if (entry && !entry.item.done) {
      finish(entry.item)
      if (!entry.shown && shown) {
        this.push(entry.item)
        entry.shown = true
      }
      return entry.item
    }
    const item = create()
    if (shown) this.push(item)
    this.lastMessages.set(idKey, item)
    return item
  }

  messageImages(idKey: string): M | undefined {
    return this.lastMessages.get(idKey)
  }

  toolStarted(callKey: string, toolName: string, shown: boolean, create: () => T): T | undefined {
    const existing = this.tools.get(callKey)
    if (existing) {
      const reusable =
        existing.item.finished &&
        (CARD_TOOLS.has(bareToolName(toolName)) || (!existing.shown && shown))
      if (!reusable) return undefined
    }
    const item = create()
    if (shown) this.push(item)
    this.tools.set(callKey, { item, shown })
    return item
  }

  toolFinished(callKey: string): T | undefined {
    return this.tools.get(callKey)?.item
  }

  /** Ends the active turn: unfinished streams won't capture a later turn, and finished tools clear. */
  endTurn() {
    this.openMessages.clear()
    for (const [key, entry] of this.tools) {
      if (entry.item.finished) this.tools.delete(key)
    }
  }
}

/** A retry starts without a new prompt. Only a successful finish on that same
 * teammate settles the previous attempts. A gap can hide a different request. */
export function recoveredErrors(
  items: readonly {
    kind: string
    key: string
    teammateId?: string
    finishReason?: string
    steeredTo?: string
    side?: unknown
  }[],
) {
  const recovered = new Set<string>()
  const pending: string[] = []
  let teammate: string | undefined
  let started = false
  for (const item of items) {
    if (item.kind === 'gap' || (item.kind === 'user' && !item.steeredTo && !item.side)) {
      pending.length = 0
      teammate = undefined
      started = false
    } else if (item.kind === 'start') {
      if (teammate && teammate !== item.teammateId) pending.length = 0
      teammate = item.teammateId
      started = true
    } else if (item.kind === 'error') {
      pending.push(item.key)
      started = false
    } else if (item.kind === 'turn') {
      if (started && item.finishReason === 'stop') for (const key of pending) recovered.add(key)
      pending.length = 0
      teammate = undefined
      started = false
    }
  }
  return recovered
}
