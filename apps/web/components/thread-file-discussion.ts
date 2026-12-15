'use client'
// Ask about a thread's file (lib/thread-files.ts) from the document panel: the thread it came
// from is the one that knows it, so Ask opens that thread with the file's path, and the passage
// asked about, in its reply box, as a library document's Ask does (components/document-discussion.tsx).
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useDashboard } from '@/components/dashboard'
import { quote, type DocumentDiscussion } from '@/components/document-discussion'
import { useThreadPanel } from '@/components/thread-panel'
import { api, type Thread } from '@/lib/api'
import { addToReply, replyDraft } from '@/lib/reply-drafts'
import type { ThreadFileTarget } from '@/lib/thread-files'

/** What the person may do with the thread a file came from, once known. */
export type ThreadAccess = { mayPrompt: boolean; teammate: { id: string; name: string } }

/** Asked lately, by thread: the editor and its panel both ask as a file opens. */
const asked = new Map<string, { at: number; access: Promise<ThreadAccess | null> }>()
const ASKED_MS = 60_000

function threadAccess(threadId: string) {
  const kept = asked.get(threadId)
  if (kept && Date.now() - kept.at < ASKED_MS) return kept.access
  const access = api<Thread>(`/threads/${threadId}`).then(
    (t): ThreadAccess => ({
      mayPrompt: t.mayPrompt,
      teammate: { id: t.teammate.id, name: t.teammate.name },
    }),
    () => null,
  )
  asked.set(threadId, { at: Date.now(), access })
  return access
}

/** The thread's access; undefined until it answers, null when it could not be read. */
export function useThreadAccess(threadId: string | null) {
  const [state, setState] = useState<{ threadId: string; access: ThreadAccess | null }>()
  useEffect(() => {
    if (!threadId) return
    let live = true
    void threadAccess(threadId).then((access) => live && setState({ threadId, access }))
    return () => {
      live = false
    }
  }, [threadId])
  return state?.threadId === threadId ? state.access : undefined
}

/** Null until the thread says the person may write in it, and for anyone who may not. */
export function useThreadFileDiscussion(
  target: ThreadFileTarget | null,
): DocumentDiscussion | null {
  const { teammates } = useDashboard()
  const { openThread } = useThreadPanel()
  const access = useThreadAccess(target?.threadId ?? null)
  // Whose folder it is in: they wrote it. A file given to the thread: the thread's teammate.
  const ownerId = target?.teammateId
  const fallback = access?.teammate
  const teammate = useMemo(() => {
    const owner = teammates.find((t) => t.id === ownerId)
    return owner ? { id: owner.id, name: owner.name } : (fallback ?? null)
  }, [teammates, ownerId, fallback])
  const ask = useCallback(
    async (passage?: string) => {
      if (!target) return
      const name = `\`${target.path}\``
      // The file once per message; a passage on its own lines, the cursor on the next.
      const has = replyDraft(target.threadId)
      const named = has.includes(name)
      const added = passage
        ? [...(named ? [] : [name]), quote(passage)].join('\n') + '\n'
        : named
          ? ''
          : `${name} `
      if (added) addToReply(target.threadId, added)
      openThread(target.threadId)
    },
    [target, openThread],
  )
  return useMemo(
    () => (target && access?.mayPrompt ? { teammate, ask } : null),
    [target, access?.mayPrompt, teammate, ask],
  )
}
