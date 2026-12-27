import { hasVisibleText, type SequencedEvent } from '@brigade/contracts'

type Events = SequencedEvent[]
type Frames = Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'>

/**
 * While one visible reply streams, the fold of the first snapshot of that reply stays valid
 * except for its text. Keep that snapshot, never a chain of all of its intermediate versions.
 * Other consumers still get the full event log with every original sequence number.
 */
const continuations = new WeakMap<Events, { base: Events; text: string }>()

export function continuedReply(events: Events, visibleFrom: number) {
  const tail = continuations.get(events)
  return tail && tail.base.at(-1)!.seq >= visibleFrom ? tail : undefined
}

function append(previous: Events, incoming: Events) {
  const next = previous.concat(incoming)
  const last = previous.at(-1)!
  const message = last.event
  if (message.type !== 'message.delta') return next
  const earlier = continuations.get(previous)
  // A blank assistant bubble is filtered out. Fold through the first visible text normally.
  if (!earlier && !hasVisibleText(message.text)) return next
  let text = earlier?.text ?? ''
  let seq = last.seq
  for (const piece of incoming) {
    const e = piece.event
    if (
      piece.seq !== ++seq ||
      e.type !== 'message.delta' ||
      e.id !== message.id ||
      e.teammateId !== message.teammateId
    )
      return next
    text += e.text
  }
  continuations.set(next, { base: earlier?.base ?? previous, text })
  return next
}

/** Incoming is owned by this buffer, unique and disjoint from the immutable previous snapshot. */
function merge(previous: Events, incoming: Events) {
  for (let i = 1; i < incoming.length; i++) {
    if (incoming[i]!.seq < incoming[i - 1]!.seq) {
      incoming.sort((a, b) => a.seq - b.seq)
      break
    }
  }
  if (!previous.length) return incoming
  if (previous.at(-1)!.seq < incoming[0]!.seq) return append(previous, incoming)
  if (incoming.at(-1)!.seq < previous[0]!.seq) return incoming.concat(previous)
  // A backfilled gap or page can interleave with older context events.
  const merged: Events = []
  let i = 0
  for (const e of incoming) {
    while (i < previous.length && previous[i]!.seq < e.seq) merged.push(previous[i++]!)
    merged.push(e)
  }
  while (i < previous.length) merged.push(previous[i++]!)
  return merged
}

/** One subscription's receipt index is current even while its next paint is pending. */
export function threadEventBuffer(
  sessionId: string,
  publish: (events: Events) => void,
  frames: Frames,
) {
  const seen = new Set<number>()
  let shown: Events = []
  let pending: Events = []
  let frame: number | undefined
  let visible = true

  function cancelFrame() {
    if (frame !== undefined) frames.cancelAnimationFrame(frame)
    frame = undefined
  }
  function snapshot() {
    cancelFrame()
    if (pending.length) {
      shown = merge(shown, pending)
      pending = []
    }
    return shown
  }
  function flush() {
    if (pending.length) publish(snapshot())
  }
  return {
    has: (seq: number) => seen.has(seq),
    add(list: Events, live = false) {
      let textOnly = live
      for (const e of list) {
        if (e.sessionId !== sessionId || seen.has(e.seq)) continue
        seen.add(e.seq)
        pending.push(e)
        if (e.event.type !== 'message.delta') textOnly = false
      }
      if (!textOnly) return flush()
      if (visible && pending.length && frame === undefined) {
        frame = frames.requestAnimationFrame(() => {
          frame = undefined
          flush()
        })
      }
    },
    flush,
    snapshot,
    setVisible(next: boolean) {
      visible = next
      if (visible) flush()
      else cancelFrame()
    },
    reset() {
      cancelFrame()
      seen.clear()
      pending = []
      shown = []
    },
  }
}
