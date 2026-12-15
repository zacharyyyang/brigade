'use client'
import { useState } from 'react'
import { Folder, Library } from 'lucide-react'
import type { Ask, AskReply } from '@brigade/contracts'
import { useDashboard } from '@/components/dashboard'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { isAdmin } from '@/lib/api'

export type LibraryAsk = Extract<Ask, { type: 'access' }>

function targetTeammateName(
  ask: LibraryAsk,
  askerName: string,
  teammates: { id: string; name: string }[],
) {
  return ask.library?.teammate
    ? (teammates.find((t) => t.id === ask.library?.teammate)?.name ?? ask.library.teammate)
    : askerName
}

/** Icon for a library access ticket: folder for one folder, library for the whole library. */
export function LibraryAccessIcon({ ask, className }: { ask: LibraryAsk; className?: string }) {
  const Icon = ask.library?.path ? Folder : Library
  return <Icon aria-hidden className={className} />
}

/** One-sentence title: who, what and where ("Sam wants to save in Projects/Support/"). */
export function LibraryAccessTitle({
  ask,
  askerName,
  teammates,
}: {
  ask: LibraryAsk
  askerName: string
  teammates: { id: string; name: string }[]
}) {
  const who = targetTeammateName(ask, askerName, teammates)
  const readOnly = ask.library?.scope === 'read'
  const folder = ask.library?.path
  if (folder)
    return (
      <>
        {who} wants to {readOnly ? 'read' : 'save in'}{' '}
        <code className="font-mono text-[0.92em] font-medium">{folder}/</code>
      </>
    )
  return (
    <>
      {who} wants to {readOnly ? 'read the library' : 'save in the library'}
    </>
  )
}

/** Document library access ask in a ticket: Allow, one-click Something else, and Decline on the right. */
export function LibraryAccessAsk({
  ask,
  onReply,
  onSomethingElse,
}: {
  ask: LibraryAsk
  onReply: (reply: AskReply) => void
  onSomethingElse?: (note: string) => void
}) {
  const { me } = useDashboard()
  const admin = isAdmin(me)
  const scope = ask.library?.scope ?? 'read_write'
  const folder = ask.library?.path
  const [elseOpen, setElseOpen] = useState(false)
  const [elseText, setElseText] = useState('')

  if (elseOpen && onSomethingElse) {
    const send = () => {
      const note = elseText.trim()
      if (note) onSomethingElse(note)
    }
    return (
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        <Textarea
          autoFocus
          rows={2}
          placeholder="What to do instead"
          aria-label="What to do instead"
          value={elseText}
          onChange={(e) => setElseText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={!elseText.trim()}>
            Send
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setElseOpen(false)}>
            Cancel
          </Button>
        </div>
      </form>
    )
  }

  if (!admin)
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">
          Only an owner or admin can change library access.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {onSomethingElse && (
            <Button
              size="sm"
              variant="outline"
              className="whitespace-nowrap"
              onClick={() => setElseOpen(true)}
            >
              Something else
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto whitespace-nowrap"
            onClick={() => onReply({ type: 'access', granted: false })}
          >
            Decline
          </Button>
        </div>
      </div>
    )

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          className="whitespace-nowrap"
          onClick={() =>
            onReply({
              type: 'access',
              granted: true,
              libraryScope: folder ? 'folder' : 'library',
            })
          }
        >
          Allow
        </Button>
        {onSomethingElse && (
          <Button
            size="sm"
            variant="outline"
            className="whitespace-nowrap"
            onClick={() => setElseOpen(true)}
          >
            Something else
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto whitespace-nowrap"
          onClick={() => onReply({ type: 'access', granted: false })}
        >
          Decline
        </Button>
      </div>
      {folder && scope === 'read_write' && (
        <button
          type="button"
          onClick={() => onReply({ type: 'access', granted: true, libraryScope: 'library' })}
          className="cursor-pointer self-start text-xs text-muted-foreground underline decoration-muted-foreground/40 underline-offset-[3px] transition-colors hover:text-foreground hover:decoration-foreground"
        >
          or allow the whole library
        </button>
      )}
    </div>
  )
}
