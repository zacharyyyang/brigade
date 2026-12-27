'use client'
// Replies being written, per thread: closing the panel or opening another thread
// keeps them. Other places add to one (a document's Ask, with the file and a
// passage), and the thread shows it in its box, focused, whether open already or next.
import { useCallback, useEffect, useSyncExternalStore, type SetStateAction } from 'react'

// Owned by the panel so inline and quick compose share a message. Only the boxes
// subscribe to keystrokes. Publishing text through panel context refreshes the whole app.
export function createMessageDraft() {
  let text = ''
  const subscribers = new Set<() => void>()
  return {
    get: () => text,
    set(update: SetStateAction<string>) {
      const next = typeof update === 'function' ? update(text) : update
      if (text === next) return
      text = next
      for (const notify of subscribers) notify()
    },
    subscribe(notify: () => void) {
      subscribers.add(notify)
      return () => {
        subscribers.delete(notify)
      }
    },
  }
}

const drafts = new Map<string, string>()
const listeners = new Set<(threadId: string) => void>()
/** Threads with text added while they were not open: their box takes the cursor as it opens. */
const pendingFocus = new Set<string>()

/** Adds `text` on a line of its own after what the thread's reply holds. */
export function addToReply(threadId: string, text: string) {
  const current = (drafts.get(threadId) ?? '').trimEnd()
  drafts.set(threadId, current ? `${current}\n${text}` : text)
  pendingFocus.add(threadId)
  for (const listener of listeners) listener(threadId)
}

/** What the thread's reply holds now, e.g. to leave out what it has already. */
export const replyDraft = (threadId: string) => drafts.get(threadId) ?? ''

function useReplySubscription(id: string) {
  return useCallback(
    (notify: () => void) => {
      const listener = (changed: string) => {
        if (changed === id) notify()
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    [id],
  )
}

/** Only the editor and its document chip need the actual text on each key. */
export function useReplyText(id: string) {
  return useSyncExternalStore(
    useReplySubscription(id),
    () => replyDraft(id),
    () => '',
  )
}

function replyStatus(id: string) {
  const text = replyDraft(id)
  return text === '' ? 'empty' : text.trim() ? 'ready' : 'blank'
}

/** The conversation needs only send eligibility and whether a suggestion still fits. */
export function useReplyDraft(id: string, onAdded?: () => void) {
  const status = useSyncExternalStore(
    useReplySubscription(id),
    () => replyStatus(id),
    () => 'empty' as const,
  )
  const setText = useCallback(
    (update: SetStateAction<string>) => {
      const current = replyDraft(id)
      const next = typeof update === 'function' ? update(current) : update
      if (current === next) return
      if (next) drafts.set(id, next)
      else drafts.delete(id)
      for (const listener of listeners) listener(id)
    },
    [id],
  )
  useEffect(() => {
    const take = (threadId: string) => {
      if (threadId !== id || !pendingFocus.delete(id)) return
      onAdded?.()
    }
    // Added just before this thread opened.
    take(id)
    listeners.add(take)
    return () => {
      listeners.delete(take)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the callback as it was first given
  }, [id])
  return [status, setText] as const
}

// A side chat has its own event sequence, so carry excerpts as text, without a reply link.
const excerpts = new Map<string, string[]>()
const empty: string[] = []
const subscribers = new Set<() => void>()
function subscribe(listener: () => void) {
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
  }
}
export function useExcerpts(id: string) {
  return useSyncExternalStore(
    subscribe,
    () => excerpts.get(id) ?? empty,
    () => empty,
  )
}
export function setExcerpts(id: string, next: string[]) {
  if (next.length) excerpts.set(id, next)
  else excerpts.delete(id)
  for (const notify of subscribers) notify()
}
export function addExcerpt(id: string, text: string) {
  setExcerpts(id, [...(excerpts.get(id) ?? []), text])
}

// An in-flight send owns only the prefix present when the person pressed Send.
export function takeExcerpts(id: string, submitted: string[]) {
  const current = excerpts.get(id) ?? empty
  if (!submitted.every((text, index) => current[index] === text)) return false
  if (submitted.length) setExcerpts(id, current.slice(submitted.length))
  return true
}
