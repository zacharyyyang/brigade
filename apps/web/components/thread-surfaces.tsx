'use client'
// The surfaces of a thread's tabs that are panels of their own here (components/side-tabs.tsx):
// its folder (Files), its computer's screen (Computer) and its shells (Terminal). The others
// are the panels the thread had before tabs: its preview and device, its changes, a file.
import { Columns2, Plus, Rows2, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { CodeTree } from '@/components/code-tree'
import { ComputerScreen } from '@/components/computer-panel'
import type { OpenFile } from '@/components/file-links'
import { SidePanel } from '@/components/side-panel'
import { Terminal } from '@/components/terminal'
import { Button } from '@/components/ui/button'
import type { Thread } from '@/lib/api'
import { useIsMac } from '@/lib/platform'
import { MAX_PANES, type TerminalSplit } from '@/lib/thread-side'
import { cn } from '@/lib/utils'

/**
 * The thread's folder on its computer, as an editor's file tree: folders load as they open, the
 * filter finds files by name (or lines, with "?"), and a file opens as a tab of its own. What
 * the thread made is listed in Details.
 */
export function FilesSurface({
  threadId,
  teammateId,
  active,
  onOpen,
  onClose,
}: {
  threadId: string
  /** Whose folder for the thread it is. */
  teammateId: string
  /** The file in front, if it is one of this folder's: marked, its folders open. */
  active?: string
  onOpen: OpenFile
  onClose: () => void
}) {
  return (
    <SidePanel aria-label="Files" onClose={onClose} rememberFull={`brigade:files-full:${threadId}`}>
      <CodeTree
        key={teammateId}
        threadId={threadId}
        teammateId={teammateId}
        {...(active && { active })}
        onOpen={({ path }) => onOpen({ path, teammateId })}
        className="min-h-0 flex-1 border-t"
      />
    </SidePanel>
  )
}

/** The cloud computer's screen, live: take control there, or open a terminal as a tab. */
export function ComputerSurface({
  thread,
  memberId,
  onChange,
  onTerminal,
  onClose,
}: {
  thread: Thread
  memberId: string
  onChange: () => void
  /** Its shell button: a terminal tab, beside it. */
  onTerminal?: () => void
  onClose: () => void
}) {
  return (
    <SidePanel
      aria-label="Computer"
      onClose={onClose}
      rememberFull={`brigade:computer-full:${thread.id}`}
    >
      <div className="group/terminals relative min-h-0 flex-1 border-t">
        <ComputerScreen
          thread={thread}
          memberId={memberId}
          shell={false}
          onShell={(open) => {
            if (open) onTerminal?.()
          }}
          onChange={onChange}
        />
      </div>
    </SidePanel>
  )
}

/**
 * The thread's terminals: every tab stays in the page while the thread shows, each its shells
 * side by side or stacked, so going to another tab and back finds them as they were left. Only
 * the tab in front shows. Their colours are the panel's, with no bar of their own: the tab bar
 * names them, a few buttons in the corner split, add and close.
 */
export function TerminalsSurface({
  thread,
  terminals,
  active,
  shown,
  room,
  onNew,
  onSplit,
  onClosePane,
  onClose,
}: {
  thread: Thread
  /** Each terminal tab: its id, and its shells in order. */
  terminals: { id: string; n: number; panes: string[]; split?: TerminalSplit }[]
  /** The terminal tab in front, if one is. */
  active?: string
  /** A terminal is the tab in front, the panel open beside the thread. */
  shown: boolean
  /** Another shell can open beside the thread (MAX_SHELLS). */
  room: boolean
  onNew: () => void
  /** A new shell (`pane`) beside `from` in the tab. */
  onSplit: (tab: string, from: string, pane: string, split: TerminalSplit) => void
  /** A shell closed, or ended (`exit`): its tab closes with its last. */
  onClosePane: (tab: string, pane: string) => void
  onClose: () => void
}) {
  const mac = useIsMac()
  // The shell of each tab that last had the keyboard: what the corner's buttons act on.
  const [focus, setFocus] = useState<Record<string, string>>({})
  // Shells just split off, which take the keyboard as they open.
  const fresh = useRef(new Set<string>())
  const slots = useRef(new Map<string, HTMLDivElement>())
  const front = terminals.find((t) => t.id === active)
  const focusedIn = (tab: (typeof terminals)[number]) => {
    const pane = focus[tab.id]
    return pane && tab.panes.includes(pane) ? pane : tab.panes[0]!
  }
  const split = (tab: (typeof terminals)[number], from: string, how: TerminalSplit) => {
    if (!room || tab.panes.length >= MAX_PANES) return
    const pane = crypto.randomUUID().slice(0, 8)
    fresh.current.add(pane)
    onSplit(tab.id, from, pane, how)
  }

  // A terminal tab brought in front takes the keyboard, unless something else has it (the
  // composer, a field): its shell is what was picked.
  useEffect(() => {
    if (!shown || !front) return
    const now = document.activeElement
    if (now && now !== document.body && !now.closest('[role="tablist"],[role="menu"]')) return
    slots.current.get(focusedIn(front))?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
    // Only as the tab comes in front, not as its shells change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, front?.id])

  if (!terminals.length) return null
  const full = !room || (front?.panes.length ?? 0) >= MAX_PANES
  return (
    <SidePanel
      aria-label="Terminal"
      hidden={!shown}
      onClose={onClose}
      rememberFull={`brigade:terminal-full:${thread.id}`}
    >
      <div className="group/terminals relative min-h-0 flex-1 border-t">
        {terminals.map((tab) => (
          <div
            key={tab.id}
            // Hidden by visibility, not display: a terminal measures its box to fit it.
            className={cn(
              'absolute inset-0 flex',
              tab.split === 'column' ? 'flex-col' : 'flex-row',
              tab.id !== active && 'invisible',
            )}
            aria-hidden={tab.id !== active}
          >
            {tab.panes.map((pane, i) => (
              <div
                key={pane}
                ref={(el) => {
                  if (el) slots.current.set(pane, el)
                  else slots.current.delete(pane)
                }}
                className={cn(
                  'relative min-h-0 min-w-0 flex-1 basis-0',
                  i > 0 && (tab.split === 'column' ? 'border-t' : 'border-l'),
                )}
                onFocusCapture={() =>
                  setFocus((f) => (f[tab.id] === pane ? f : { ...f, [tab.id]: pane }))
                }
              >
                <Terminal
                  sessionId={thread.id}
                  fill
                  autoFocus={fresh.current.has(pane)}
                  onShortcut={(how) => split(tab, pane, how === 'split-row' ? 'row' : 'column')}
                  onExit={() => onClosePane(tab.id, pane)}
                />
              </div>
            ))}
          </div>
        ))}
        {front && (
          <div
            className={cn(
              'absolute right-1.5 top-1 z-10 flex items-center rounded-md bg-card/90 transition-opacity',
              // Split, the shell on the right starts under it: it shows on hover only.
              front.panes.length > 1 &&
                'opacity-0 group-hover/terminals:opacity-100 focus-within:opacity-100',
            )}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-5 text-muted-foreground"
              aria-label="Split side by side"
              tooltip={mac ? 'Split side by side (⌘D)' : 'Split side by side'}
              disabled={full}
              onClick={() => split(front, focusedIn(front), 'row')}
            >
              <Columns2 aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-5 text-muted-foreground"
              aria-label="Split stacked"
              tooltip={mac ? 'Split stacked (⇧⌘D)' : 'Split stacked'}
              disabled={full}
              onClick={() => split(front, focusedIn(front), 'column')}
            >
              <Rows2 aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-5 text-muted-foreground"
              aria-label="New terminal"
              tooltip="New terminal"
              disabled={!room}
              onClick={onNew}
            >
              <Plus aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-5 text-muted-foreground"
              aria-label="Close terminal"
              tooltip={front.panes.length > 1 ? 'Close this shell' : 'Close terminal'}
              onClick={() => onClosePane(front.id, focusedIn(front))}
            >
              <Trash2 aria-hidden />
            </Button>
          </div>
        )}
      </div>
    </SidePanel>
  )
}
