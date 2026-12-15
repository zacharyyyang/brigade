'use client'
// Replies being written, per thread: closing the panel or opening another thread
// keeps them. Other places add to one (a document's Ask, with the file and a
// passage), and the thread shows it in its box, focused, whether open already or next.
import { useEffect, useState, useSyncExternalStore } from 'react'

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

/** The reply being written in a thread; `onAdded` when text is added to it from elsewhere. */
export function useReplyDraft(id: string, onAdded?: () => void) {
  const [text, setText] = useState(() => drafts.get(id) ?? '')
  useEffect(() => {
    if (text) drafts.set(id, text)
    else drafts.delete(id)
  }, [id, text])
  useEffect(() => {
    const take = (threadId: string) => {
      if (threadId !== id || !pendingFocus.delete(id)) return
      setText(drafts.get(id) ?? '')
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
  return [text, setText] as const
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
