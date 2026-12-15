'use client'
// A side chat beside a thread (docs/side-panel.md, Side chat): a thread of its own, forked from
// this one's conversation, shown in a tab of its panel with its own composer. It runs while the
// thread does. "Mention in thread" puts a mention of it in the thread's composer; the trash deletes it.
import { formatMention } from '@brigade/contracts'
import { CornerUpLeft, MessageCircle, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useMemo, useState } from 'react'
import { SidePanel } from '@/components/side-panel'
import { ThreadConversation } from '@/components/thread-conversation'
import { Button } from '@/components/ui/button'
import type { SideChatSummary } from '@/lib/api'
import type { SideTab } from '@/lib/thread-side'

/** The mention of a side chat in its thread's composer: its agent reads the side chat itself. */
export const sideChatMention = (chat: Pick<SideChatSummary, 'id' | 'title'>) =>
  formatMention({ kind: 'thread', id: chat.id, label: chat.title })

export function SideChatSurface({
  chat,
  onAddToChat,
  onDelete,
  onOpenTab,
  onClose,
}: {
  chat: SideChatSummary
  /** Its mention, into the thread's composer. */
  onAddToChat?: () => void
  /** For good: absent for who may not. */
  onDelete?: () => Promise<unknown>
  /** What it opens (a file, a page): a tab of the thread's panel. */
  onOpenTab: (tab: SideTab) => void
  onClose: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const embedded = useMemo(() => ({ openTab: onOpenTab }), [onOpenTab])
  return (
    <SidePanel aria-label={chat.title} onClose={onClose}>
      <div className="flex h-10 shrink-0 items-center gap-1 border-t px-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{chat.title}</span>
        {onAddToChat && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs"
            tooltip="Mention this side chat in the thread's next message"
            onClick={onAddToChat}
          >
            <MessageCircle aria-hidden className="size-3.5" />
            Mention in thread
          </Button>
        )}
        {onDelete &&
          (confirming ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={deleting}
              onBlur={() => !deleting && setConfirming(false)}
              autoFocus
              onClick={() => {
                setDeleting(true)
                void onDelete().finally(() => {
                  setDeleting(false)
                  setConfirming(false)
                })
              }}
            >
              {deleting ? 'Deleting…' : 'Delete side chat'}
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Delete this side chat"
              tooltip="Delete this side chat"
              onClick={() => setConfirming(true)}
            >
              <Trash2 aria-hidden className="size-3.5" />
            </Button>
          ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col border-t">
        <ThreadConversation
          id={chat.id}
          expanded={false}
          embedded={embedded}
          onExpand={() => {}}
          onHeading={() => {}}
        />
      </div>
    </SidePanel>
  )
}

/** At the top of a side chat: where its conversation comes from, a link to that thread. */
export function SideChatContext({ parent }: { parent: { id: string; title: string } }) {
  return (
    <div className="mb-4 flex items-center gap-3 text-xs text-muted-foreground">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <Link
        href={`/app/threads/${parent.id}`}
        className="flex min-w-0 items-center gap-1.5 hover:text-foreground"
      >
        <CornerUpLeft aria-hidden className="size-3 shrink-0" />
        <span className="truncate">Context from · {parent.title}</span>
      </Link>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  )
}
