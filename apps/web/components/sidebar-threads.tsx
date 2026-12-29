'use client'
// The sidebar's work: one list of the latest threads, each with its status, and below it
// the teammates and projects. A teammate opens a new thread with it and a project its page,
// and each narrows the list to theirs; the filter beside "Threads" narrows it by status,
// teammate or project without going anywhere. The list shows its first few threads (waiting
// on a person first, then working, then the rest) and folds the others into a "+N" row, so
// the teammates and projects stay in reach however many there are; older ones load on asking.
// Threads this member pinned sit above them, under Pinned, in the order they drag them to,
// with the lists they pinned (each with the threads on its items, which leave Threads);
// archived ones are out of both, and so are those the member snoozed, and the filter lists
// each (Snoozed with how many, each with when it comes back). The teammates and projects stay in the order the
// member drags them to, too (useSidebarOrder). Pinned, Threads, Teammates and Projects each
// fold to their label alone (what waits on a person is counted once, beside Home), and this
// browser remembers which are folded.
// Inside Threads, the latest thread waiting on a person shows first, and the others behind a
// "+N waiting on you".
// A thread's child threads stay out of the list: folded under it, unfolded by the caret
// after its title (SubThreads); a sub-thread folds its own the same way, one level further in
// (docs/sub-threads.md), and so does a list's thread. A row with sub-threads shows the most
// urgent state below it: waiting while one waits on a person, else working while one works.
import {
  Archive,
  EllipsisVertical,
  ChevronDown,
  Clock,
  ChevronUp,
  Globe,
  Laptop,
  ListChecks,
  ListFilter,
  MessagesSquare,
  Play,
  Plus,
  Settings,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { TeammateAvatar } from '@/components/dashboard'
import { TeammateTitle } from '@/components/teammate-title'
import { preloadProjectOnPoint } from '@/components/project-shell'
import { ProjectIcon } from '@/components/projects'
import { RailPanel } from '@/components/rail-menu'
import { preloadOnPoint } from '@/components/thread-conversation'
import { useThreadPanel } from '@/components/thread-panel'
import { FadeText } from '@/components/fade-text'
import { ListGroupRow } from '@/components/list-group-row'
import {
  PinnedFileRow,
  pinnedFileLink,
  usePinnedFiles,
  type PinnedFile,
} from '@/components/sidebar-pinned-files'
import { ThreadRow } from '@/components/thread-row'
import { renameThread, useThreadMenu } from '@/components/thread-menu'
import { pageAfterDeletingThread, SIDEBAR_FILTER_KEY } from '@/lib/sidebar-filter'
import { wakeLabel } from '@/lib/snooze'
import { WakeupIcon } from '@/components/wakeup-icon'
import { StreamedTitle } from '@/components/streamed-title'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar'
import { Hint } from '@/components/ui/tooltip'
import {
  answerOf,
  api,
  isList,
  useApi,
  type PinnedList,
  type ProjectSummary,
  type ExternalWork,
  type SidebarChild,
  type Teammate,
  type ThreadSummary,
} from '@/lib/api'
import { fetchFar, keepFar } from '@/lib/far-threads'
import { affectsSidebarRows, type ListRefresh } from '@/lib/thread-list-requests'
import { useLive } from '@/lib/use-live'
import { chatFirst } from '@/lib/project-chat'
import { latestSave } from '@/lib/latest-save'
import { useShownThreads, withShown } from '@/lib/optimistic-threads'
import { groupByList, isListRow, listRowId } from '@/lib/list-groups'
import { groupOf, groupWith, holds, subThreadRows, withAsks, type Group } from '@/lib/sub-threads'
import { useFlip } from '@/lib/use-flip'
import { clickInPlace } from '@/lib/thread-address'
import { cn } from '@/lib/utils'
import { TEAMMATE_CREATED } from '@/lib/teammate-dialog'

/** How many threads show before the "+N" row. */
const CAP = 5
/** Each "+N more" shows this many more; folding "Threads" goes back to the cap. */
const STEP = 20

/** How many of a thread's child threads show unfolded before their "+N more". */
const CHILD_CAP = 5

/** Whose child threads this browser unfolded, or folded while one of them was open. */
const CHILDREN_KEY = 'brigade:sidebar-children'
/** The most remembered: the latest set first. */
const CHILDREN_KEPT = 100

/** Which of the sidebar's sections this browser folded. */
const FOLDED_KEY = 'brigade:sidebar-folded'
const SECTIONS = ['pinned', 'threads', 'teammates', 'projects'] as const
type Folded = Record<(typeof SECTIONS)[number], boolean>

function useFolded() {
  const [folded, setFolded] = useState<Folded>({
    pinned: false,
    threads: false,
    teammates: false,
    projects: false,
  })
  // Read after the first render, so the server's page and the browser's agree.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? 'null') as Partial<Folded> | null
      setFolded(Object.fromEntries(SECTIONS.map((k) => [k, saved?.[k] === true])) as Folded)
    } catch {
      // Nothing saved, or not readable: both open.
    }
  }, [])
  const toggle = (key: keyof Folded) =>
    setFolded((f) => {
      const next = { ...f, [key]: !f[key] }
      try {
        localStorage.setItem(FOLDED_KEY, JSON.stringify(next))
      } catch {
        // Private mode or full: folded until the page reloads.
      }
      return next
    })
  return [folded, toggle] as const
}

/**
 * Whose child threads show under them. Folded unless the member unfolded them, or one of them
 * is open; what the member set wins, and this browser remembers it.
 */
function useOpenChildren() {
  const [set, setSet] = useState<Record<string, boolean>>({})
  // Read after the first render, so the server's page and the browser's agree.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(CHILDREN_KEY) ?? 'null') as unknown
      if (saved && typeof saved === 'object')
        setSet(
          Object.fromEntries(
            Object.entries(saved).filter((e): e is [string, boolean] => typeof e[1] === 'boolean'),
          ),
        )
    } catch {
      // Nothing saved, or not readable: all folded.
    }
  }, [])
  const toggle = (id: string, open: boolean) =>
    setSet((s) => {
      const { [id]: _, ...rest } = s
      const next = Object.fromEntries(
        [[id, !open] as const, ...Object.entries(rest)].slice(0, CHILDREN_KEPT),
      )
      try {
        localStorage.setItem(CHILDREN_KEY, JSON.stringify(next))
      } catch {
        // Private mode or full: as set until the page reloads.
      }
      return next
    })
  return [set, toggle] as const
}

/**
 * A child thread's branch: a line down from its parent, which the last one ends in a rounded
 * elbow at its own row, as in a tree, above any child threads of its own.
 */
const BRANCH =
  'relative pl-3.5 before:pointer-events-none before:absolute before:top-0 before:bottom-0 before:left-0 before:border-l before:border-sidebar-border last:before:bottom-auto last:before:h-4 last:before:w-2 last:before:rounded-bl-lg last:before:border-b'
/** A row under a thread: a child thread or a control, the height of the list's rows. */
const SUB_ROW =
  'flex h-8 w-full min-w-0 items-center gap-2 rounded-[10px] px-2 text-left text-sm text-sidebar-foreground outline-hidden ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground'

/** Which rows under a thread show their own child threads, and how to fold them. */
type Unfolded = { set: Record<string, boolean>; toggle: (id: string, open: boolean) => void }

/**
 * A thread's child threads, under it: folded, nothing but a button for the keyboard; unfolded, the first
 * of them (waiting on a person, then working, then the latest), the one open among them, and
 * a "+N more" for the rest. No dot on those rows: they are controls, not threads.
 */
function SubThreads({
  items,
  open,
  onToggle,
  activeId,
  needsYou,
  unfolded,
  menu,
  noun = 'sub-thread',
}: {
  items: SidebarChild[]
  open: boolean
  onToggle: () => void
  /** The thread open, here or deeper. */
  activeId: string | null
  needsYou: Record<string, string>
  unfolded: Unfolded
  menu: SubMenu
  /** What its rows are, for the keyboard's buttons: a list's threads are no sub-threads. */
  noun?: string
}) {
  return (
    // Folded, it takes no room: the caret after the parent's title unfolds it, and from the
    // keyboard a "Show N sub-threads" button, shown once focused.
    <SidebarMenuItem className={cn(!open && 'sr-only has-focus-visible:not-sr-only')}>
      <SubThreadList
        className="ml-[18px] group-data-[collapsible=icon]:hidden"
        items={items}
        open={open}
        onToggle={onToggle}
        activeId={activeId}
        needsYou={needsYou}
        unfolded={unfolded}
        menu={menu}
        noun={noun}
      />
    </SidebarMenuItem>
  )
}

/**
 * The rows of SubThreads. A row with child threads of its own (a list's thread) has a caret
 * after its title, which folds them under it, one level further in.
 */
function SubThreadList({
  className,
  items,
  open,
  onToggle,
  activeId,
  needsYou,
  unfolded,
  menu,
  noun,
}: {
  className: string
  items: SidebarChild[]
  open: boolean
  onToggle: () => void
  activeId: string | null
  needsYou: Record<string, string>
  unfolded: Unfolded
  menu: SubMenu
  noun: string
}) {
  const [all, setAll] = useState(false)
  // What waits on this member is more than its own status, as for the list's threads.
  const { shown, hidden } = subThreadRows(items, { needsYou, activeId, all, cap: CHILD_CAP })
  return (
    <ul className={cn('flex min-w-0 flex-col', className)}>
      {open ? (
        <>
          {/* Folds them again from the keyboard: the caret is a mouse's only. Shown once
              focused, so the list keeps no row for it. */}
          <li className={cn(BRANCH, 'sr-only has-focus-visible:not-sr-only')}>
            <button
              type="button"
              aria-expanded
              onClick={onToggle}
              className={cn(SUB_ROW, 'text-muted-foreground')}
            >
              Hide {noun}s
            </button>
          </li>
          {shown.map((c) => {
            const kids = c.children ?? []
            // Folded unless the member unfolded them, or one of them is open.
            const kidsOpen =
              kids.length > 0 &&
              (unfolded.set[c.id] ?? (!!activeId && kids.some((k) => holds(k, activeId))))
            const toggleKids = () => unfolded.toggle(c.id, kidsOpen)
            return (
              <li key={c.id} className={BRANCH}>
                <SubThreadRow
                  thread={c}
                  active={c.id === activeId}
                  menu={menu}
                  caret={
                    kids.length > 0
                      ? { open: kidsOpen, count: kids.length, onToggle: toggleKids }
                      : undefined
                  }
                />
                {kids.length > 0 && (
                  <SubThreadList
                    className={cn('ml-2.5', !kidsOpen && 'sr-only has-focus-visible:not-sr-only')}
                    items={kids}
                    open={kidsOpen}
                    onToggle={toggleKids}
                    activeId={activeId}
                    needsYou={needsYou}
                    unfolded={unfolded}
                    menu={menu}
                    noun="sub-thread"
                  />
                )}
              </li>
            )
          })}
          {hidden > 0 && (
            <li className={BRANCH}>
              <button
                type="button"
                data-nav-stop="toggle"
                onClick={() => setAll(true)}
                className={cn(SUB_ROW, 'text-muted-foreground')}
              >
                {`+${hidden} more`}
              </button>
            </li>
          )}
        </>
      ) : (
        <li className={BRANCH}>
          <button
            type="button"
            aria-expanded={false}
            onClick={onToggle}
            className={cn(SUB_ROW, 'text-muted-foreground')}
          >
            Show {items.length} {noun}
            {items.length === 1 ? '' : 's'}
          </button>
        </li>
      )}
    </ul>
  )
}

/** What a row under a thread needs for its menu: the same as a thread's own row (ThreadRow). */
type SubMenu = {
  memberId: string | null
  admin: boolean
  onChanged: () => void
  onDeleted: (id: string) => void
}

/**
 * A thread under another, or under a list: its title, the caret folding its own child threads,
 * its preview and wake-up, its dot. Its menu is a thread's (thread-menu.tsx), as on its own row
 * (ThreadRow): ⋮ on hover in place of its dot, a right-click on the row, or a double-click on
 * the title to rename it there.
 */
function SubThreadRow({
  thread: c,
  active,
  caret,
  menu,
}: {
  thread: SidebarChild & { ask?: string }
  active: boolean
  caret?: { open: boolean; count: number; onToggle: () => void }
  menu: SubMenu
}) {
  const { openPreview } = useThreadPanel()
  const [renaming, setRenaming] = useState(false)
  const href = `/app/threads/${c.id}`
  const status = { status: c.status, unread: c.unread, ask: c.ask }
  const group = groupOf(c.status)
  const state = group !== 'rest' || c.status === 'failed' || c.unread
  // From an API older than the menu, a row has none.
  const startedBy = c.startedBy
  const thread = {
    id: c.id,
    title: c.title,
    pinnedAt: c.pinnedAt ?? null,
    laterAt: c.laterAt ?? null,
    archivedAt: null,
    doneAt: c.doneAt ?? null,
    othersMayPrompt: c.othersMayPrompt,
    previewRunning: c.previewRunning,
    startedBy: startedBy ?? { id: '' },
    parent: c.parent ?? null,
  }
  const { title, open, setOpen, busy, onMenuKey, content, mayRename } = useThreadMenu({
    thread,
    memberId: menu.memberId,
    admin: menu.admin,
    onRename: () => setRenaming(true),
    onChanged: menu.onChanged,
    onDeleted: menu.onDeleted,
  })
  const hasMenu = !!startedBy

  async function rename(next: string) {
    setRenaming(false)
    if (await renameThread(c.id, c.title, next)) menu.onChanged()
  }

  if (renaming)
    return (
      <div className="flex h-8 items-center gap-2 rounded-[10px] px-2 ring-1 ring-sidebar-ring">
        <input
          autoFocus
          defaultValue={c.title}
          aria-label="Thread title"
          maxLength={200}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none"
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => void rename(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') {
              e.preventDefault()
              setRenaming(false)
            }
          }}
        />
      </div>
    )

  return (
    // Its own hover group: not the item's, which holds its child threads too.
    <div className="group/sub relative">
      <Link
        title={`${c.title} · ${state ? `${threadStatusLabel(status)} · ` : ''}${shortAgo(c.updatedAt)}`}
        href={href}
        data-active={active}
        data-nav-stop="link"
        {...preloadOnPoint(c.id, active)}
        onClick={(e) => clickInPlace(e, href)}
        onContextMenu={(e) => {
          if (!hasMenu) return
          e.preventDefault()
          setOpen(true)
        }}
        // The first click opened the thread; the second edits its title, as Rename does.
        onDoubleClick={(e) => {
          if (!hasMenu || !mayRename) return
          e.preventDefault()
          setRenaming(true)
        }}
        className={cn(SUB_ROW, busy && 'opacity-60')}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <FadeText textClassName={cn(group === 'working' && 'text-shimmer-dim')}>
            <StreamedTitle threadId={c.id} text={c.title} />
          </FadeText>
          {/* As after a thread's title in the list (ThreadRow). */}
          {caret && (
            <span
              aria-hidden
              // Folds in place: on a phone, the sidebar stays open (ui/sidebar.tsx).
              data-keeps-sidebar
              // Enter on the row does the same (sidebar-keys.tsx).
              data-nav-caret
              title={
                caret.open
                  ? 'Hide sub-threads'
                  : `Show ${caret.count} sub-thread${caret.count === 1 ? '' : 's'}`
              }
              className="text-muted-foreground hover:text-sidebar-foreground -m-1 flex shrink-0 p-1"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                caret.onToggle()
              }}
              // Two quick clicks fold and unfold it: not a double-click on the title, which renames.
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <Play
                className={cn(
                  'size-2 fill-current transition-transform',
                  caret.open && 'rotate-90',
                )}
              />
            </span>
          )}
        </span>
        {/* Its preview is up, as on its parent's row: a click opens it. */}
        {c.previewRunning && (
          <span
            title="Open preview"
            className="hover:text-sidebar-foreground -m-1 flex shrink-0 p-1"
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              openPreview(c.id)
            }}
            // A double-click on it does not rename the thread.
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Globe aria-hidden className="size-3 opacity-50" />
            <span className="sr-only">Preview running</span>
          </span>
        )}
        {/* On a member's own machine, as on a thread's own row (ThreadRow). */}
        {c.computer?.kind === 'member_machine' && (
          <span title={`Runs on ${c.computer.name}`} className="flex shrink-0">
            <Laptop aria-hidden className="size-3 opacity-50" />
            <span className="sr-only">Runs on {c.computer.name}</span>
          </span>
        )}
        {c.wakeAt && <WakeupIcon at={c.wakeAt} />}
        {/* ⋮ takes the dot's place on hover; on a phone ⋮ is always there, the dot beside it. */}
        <span
          className={cn(
            'flex shrink-0',
            hasMenu && 'max-md:mr-5 md:group-hover/sub:opacity-0',
            open && 'opacity-0',
          )}
        >
          {state ? (
            <ThreadStatusIcon {...status} />
          ) : (
            <span aria-hidden className="size-4 shrink-0" />
          )}
        </span>
      </Link>
      {hasMenu && (
        <DropdownMenu open={open} onOpenChange={setOpen}>
          {/* Only on the hovered row, or while its menu is open, as on a thread's row. */}
          <Hint label="More">
            <DropdownMenuTrigger
              aria-label={`${title}: more`}
              className={cn(
                'text-sidebar-foreground ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground absolute top-1.5 right-1 flex aspect-square w-5 items-center justify-center rounded-md p-0 outline-hidden focus-visible:ring-2 [&>svg]:size-4 [&>svg]:shrink-0',
                // A larger hit area on a phone.
                'after:absolute after:-inset-2 md:after:hidden',
                'data-[state=open]:bg-sidebar-accent focus-visible:opacity-100 data-[state=open]:opacity-100 md:opacity-0 md:group-hover/sub:opacity-100',
              )}
            >
              <EllipsisVertical />
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent
            align="start"
            side="right"
            className="min-w-44"
            onKeyDown={onMenuKey}
            // Not back to ⋮: focused, it would stay shown once the pointer has left the row.
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {content}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}

/**
 * A section's label, which folds it; with `href`, the label opens that page and its chevron
 * folds.
 */
function FoldButton({
  label,
  folded,
  onToggle,
  href,
  stop = false,
}: {
  label: string
  folded: boolean
  onToggle: () => void
  href?: string
  /** Folded, ⌥↑ / ⌥↓ stop on it, and Enter unfolds it (sidebar-keys.tsx). */
  stop?: boolean
}) {
  const Chevron = folded ? ChevronDown : ChevronUp
  const navStop = stop && folded ? 'toggle' : undefined
  if (href)
    return (
      <span className="-ml-1 flex items-center">
        <Link href={href} className="hover:text-sidebar-foreground rounded-md px-1">
          {label}
        </Link>
        <button
          type="button"
          data-nav-stop={navStop}
          onClick={onToggle}
          aria-expanded={!folded}
          aria-label={`${label}: ${folded ? 'show' : 'hide'}`}
          className="hover:text-sidebar-foreground -ml-1 rounded-md px-1"
        >
          <Chevron className="size-3.5" />
        </button>
      </span>
    )
  return (
    <button
      type="button"
      data-nav-stop={navStop}
      onClick={onToggle}
      aria-expanded={!folded}
      aria-label={`${label}: ${folded ? 'show' : 'hide'}`}
      className="hover:text-sidebar-foreground -ml-1 flex items-center gap-1 rounded-md px-1"
    >
      {label}
      <Chevron className="size-3.5" />
    </button>
  )
}

/** The sidebar's lists the member orders by dragging. */
export type SidebarList = 'teammates' | 'projects'

/**
 * The order this member dragged their teammates and projects to, in this workspace (the API
 * keeps it): `sort` puts a list in it, those not placed yet at the end as they came, and
 * `reorder` keeps a new one, shown at once.
 */
export function useSidebarOrder() {
  const { data, setData, reload } = useApi<Record<SidebarList, string[]>>('/me/sidebar-order')
  const sort = useCallback(
    <T extends { id: string }>(list: SidebarList, items: T[]) => {
      const ids = data?.[list]
      if (!ids?.length) return items
      const rank = (id: string) => {
        const i = ids.indexOf(id)
        return i < 0 ? ids.length : i
      }
      // Stable: those not placed keep the list's own order.
      return [...items].sort((a, b) => rank(a.id) - rank(b.id))
    },
    [data],
  )
  // A save per list at a time, the latest asked for: drags in quick succession reach the
  // server in order, so the last one stays. Failed, the list goes back to what it holds.
  const saves = useRef<Partial<Record<SidebarList, (ids: string[]) => Promise<void>>>>({})
  const reorder = useCallback(
    (list: SidebarList, ids: string[]) => {
      setData((d) => ({ teammates: [], projects: [], ...d, [list]: ids }))
      saves.current[list] ??= latestSave(
        (ids: string[]) => api('/me/sidebar-order', { method: 'PUT', body: { list, ids } }),
        (e) => {
          alert(e instanceof Error ? e.message : String(e))
          void reload()
        },
      )
      void saves.current[list](ids)
    },
    [setData, reload],
  )
  return { sort, reorder }
}

/** The lists whose rows drag to another place. */
type DragList = 'pinned' | SidebarList

/**
 * Under Pinned: a thread, a list (`list`) with its threads' row when any work on it, or a library
 * file (`file`, its id `file:<documentId>`).
 */
type PinnedEntry = {
  id: string
  pinnedAt: string
  position: number
  thread?: ThreadSummary
  list?: PinnedList
  file?: PinnedFile
}

const LABELS: Record<string, string> = {
  waiting: 'needs you',
  paused: 'paused',
  starting: 'working',
  running: 'working',
}

/**
 * A thread's status as a dot, its word on hover: violet while a teammate works, orange when
 * it waits on a person (the word is what it asks, when known), red when it failed or its
 * updates stopped reaching Brigade (stuck). Otherwise grey: filled while a reply is unread,
 * a ring once read.
 */
/** What a thread's dot says, in words. */
export function threadStatusLabel({
  status,
  unread = false,
  stuck = false,
  ask,
  external,
}: {
  status: string
  unread?: boolean
  stuck?: boolean
  ask?: string
  external?: ExternalWork | null
}) {
  const group = groupOf(status)
  const outside = external
    ? `Multica ${external.identifier} · ${external.status === 'in_review' ? 'in review' : external.status === 'queued' ? 'queued' : 'working'}`
    : null
  return stuck
    ? 'updates not arriving'
    : outside
      ? outside
      : status === 'failed' && ask && ask !== 'failed'
        ? `failed · ${ask}`
        : group === 'waiting' && ask
          ? ask
          : (LABELS[status] ?? status) + (group === 'rest' ? (unread ? ', unread' : ', read') : '')
}

export function ThreadStatusIcon({
  status,
  unread = false,
  stuck = false,
  ask,
  external,
  className,
}: {
  status: string
  unread?: boolean
  stuck?: boolean
  ask?: string
  external?: ExternalWork | null
  className?: string
}) {
  const group = groupOf(status)
  const label = threadStatusLabel({ status, unread, stuck, ask, external })
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn('flex size-4 shrink-0 items-center justify-center', className)}
    >
      {stuck ? (
        <span className="bg-destructive size-2 rounded-full" />
      ) : group === 'working' ? (
        <span className="bg-primary size-2 rounded-full" />
      ) : group === 'waiting' ? (
        <span className="bg-warning size-2 rounded-full" />
      ) : status === 'failed' ? (
        <span className="bg-destructive size-2 rounded-full" />
      ) : unread ? (
        <span className="bg-muted-foreground size-2 rounded-full" />
      ) : (
        <span className="border-muted-foreground/70 size-2 rounded-full border-[1.5px]" />
      )}
    </span>
  )
}

/** Minutes, hours, then the weekday or date: short, for the end of a row. */
function shortAgo(iso: string) {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (seconds < 60) return 'now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  const date = new Date(iso)
  if (seconds < 6 * 86400) return date.toLocaleDateString(undefined, { weekday: 'short' })
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const inThread = (t: ThreadSummary, teammateId: string) =>
  t.teammate.id === teammateId || !!t.teammates?.some((p) => p.teammate.id === teammateId)

function FilterChip({
  label,
  icon,
  onClear,
}: {
  label: string
  icon?: React.ReactNode
  onClear: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClear}
      aria-label={`Clear the filter: ${label}`}
      className="bg-primary/15 text-primary ml-1 inline-flex h-5 max-w-28 items-center gap-1 rounded-full pr-1 pl-2 text-[0.6875rem] font-semibold tracking-normal normal-case"
    >
      {icon}
      <span className="truncate">{label}</span>
      <X className="size-3 shrink-0" />
    </button>
  )
}

/** What the filter picks among: the dots the list shows, each with its word. */
const STATUSES = [
  { key: 'waiting', label: 'Needs you', icon: 'waiting', unread: false },
  { key: 'working', label: 'Working', icon: 'running', unread: false },
  { key: 'unread', label: 'Unread', icon: 'idle', unread: true },
  { key: 'failed', label: 'Failed', icon: 'failed', unread: false },
] as const
type StatusKey = (typeof STATUSES)[number]['key']
/** Which of them a thread is: idle or done ones read are none. */
const statusKey = (t: ThreadSummary): StatusKey | undefined => {
  const group = groupOf(t.status)
  if (group !== 'rest') return group
  if (t.status === 'failed') return 'failed'
  return t.unread ? 'unread' : undefined
}

/**
 * Where a row goes among those waiting, working and the rest: a failed thread that asks
 * something of the member waits on them, its dot still red; so does a list's row with one.
 */
const groupIn = (t: ThreadSummary, asks: Map<string, string>): Group =>
  isListRow(t)
    ? groupOf(t.status) === 'rest' &&
      !!t.children?.some((c) => c.status === 'failed' && asks.has(c.id))
      ? 'waiting'
      : groupOf(t.status)
    : groupWith(t.status, asks.get(t.id))

/** What the filter finds a thread under: a failed one waiting on the member under both. */
const statusKeys = (t: ThreadSummary, asks: Map<string, string>): StatusKey[] => {
  const key = statusKey(t)
  if (key === 'failed' && groupIn(t, asks) === 'waiting') return ['waiting', 'failed']
  return key ? [key] : []
}

/**
 * What the list shows. A teammate or project picked from its row (`byRow`) goes with the
 * page it opened: leaving for another page ends it. One picked from the menu stays.
 */
type Filter = {
  teammateId?: string
  projectId?: string
  statuses: StatusKey[]
  byRow?: 'teammate' | 'project'
}

/** The filter this browser last set, and whether it showed the archived or later threads. */
const FILTER_KEY = SIDEBAR_FILTER_KEY
type SavedFilter = Filter & { archived?: boolean; later?: boolean }

/** Whether `pathname` is the page a filter from a row goes with. */
function onOwnPage(filter: Filter, pathname: string) {
  if (!filter.byRow || pathname.startsWith('/app/threads')) return true
  return filter.byRow === 'teammate'
    ? pathname.startsWith(`/app/teammates/${filter.teammateId}`)
    : pathname.startsWith(`/app/projects/${filter.projectId}`)
}

function readFilter(pathname: string): SavedFilter | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_KEY) ?? 'null') as SavedFilter | null
    if (!saved) return
    const keys: readonly string[] = STATUSES.map((s) => s.key)
    const filter: Filter = {
      teammateId: typeof saved.teammateId === 'string' ? saved.teammateId : undefined,
      projectId: typeof saved.projectId === 'string' ? saved.projectId : undefined,
      statuses: Array.isArray(saved.statuses)
        ? saved.statuses.filter((k): k is StatusKey => keys.includes(k))
        : [],
      byRow: saved.byRow === 'teammate' || saved.byRow === 'project' ? saved.byRow : undefined,
    }
    // A filter from a row goes with its page: opened on another, it ends.
    if (!onOwnPage(filter, pathname)) {
      if (filter.byRow === 'teammate') filter.teammateId = undefined
      else filter.projectId = undefined
      filter.byRow = undefined
    }
    return { ...filter, archived: saved.archived === true, later: saved.later === true }
  } catch {
    // Nothing saved, or not readable: no filter.
  }
}

function saveFilter(saved: SavedFilter) {
  try {
    localStorage.setItem(FILTER_KEY, JSON.stringify(saved))
  } catch {
    // Private mode or full: the filter lasts until the page reloads.
  }
}

/**
 * Older threads are asked for this many at a time, the most the server gives: the status
 * filter narrows them here, so a page may hold few that match.
 */
const OLDER_PAGE = 100

// These rows are outside the main page. A new array of recent threads or a badge
// changing text does not invalidate them. An actual change, or missed messages, does.
function useSidebarRows(key: string, revision: number) {
  const ids = useMemo(() => (key ? key.split('\n') : []), [key])
  const [rows, setRows] = useState<ThreadSummary[]>([])
  const [failure, setFailure] = useState<{ ids: string[]; error: Error }>()
  const latest = useRef<symbol | null>(null)
  const lastRevision = useRef(revision)
  const load = useCallback(
    (refresh: ListRefresh) => {
      if (!ids.length) return
      const mine = Symbol()
      latest.current = mine
      void fetchFar(ids, (path) =>
        answerOf<ThreadSummary[]>(path, { accept: isList, refresh }),
      ).then(
        (value) => {
          if (mine !== latest.current) return
          setRows(value)
          setFailure(undefined)
        },
        (reason) => {
          if (mine !== latest.current) return
          setFailure({ ids, error: reason instanceof Error ? reason : new Error(String(reason)) })
        },
      )
    },
    [ids],
  )
  useEffect(() => {
    load(revision !== lastRevision.current)
    lastRevision.current = revision
    return () => {
      latest.current = null
    }
  }, [load, revision])
  useLive(
    (message) => {
      if (ids.length && affectsSidebarRows(message, ids, rows)) load(message)
    },
    (event) => load(event),
  )
  return { rows, error: failure?.ids === ids ? failure.error : undefined }
}

export function SidebarWork({
  teammates,
  projects,
  admin,
  memberId,
  onNewProject,
  onReorder,
  needsYou,
  rail,
}: {
  /** The teammates and projects in the member's order (useSidebarOrder). */
  teammates: Teammate[]
  projects: ProjectSummary[]
  admin: boolean
  memberId: string | null
  onNewProject: () => void
  /** The member dragged a teammate or project to another place: the list's ids, in order. */
  onReorder: (list: SidebarList, ids: string[]) => void
  /**
   * Threads with an open ticket waiting on this member or a task in Needs you, and what it
   * asks ("approve").
   */
  needsYou: Record<string, string>
  /** Folded, the menus beside the rail after Threads (projects, teammates). */
  rail?: ReactNode
}) {
  const router = useRouter()
  const pathname = usePathname()
  const { threads, reloadThreads, threadRevision, threadId, expanded, openTeammate } =
    useThreadPanel()
  const [filter, setFilter] = useState<Filter>({ statuses: [] })
  // The archived threads, while the list shows them instead (from the filter).
  const [archived, setArchived] = useState<ThreadSummary[]>()
  const loadArchived = () => {
    setLater(false)
    return answerOf<ThreadSummary[]>('/threads?archived=1', { accept: isList }).then(
      setArchived,
      () => setArchived([]),
    )
  }
  // Whether the list shows the threads this member snoozed instead (the filter's Snoozed).
  // They are in the panel's list, all of them, out of the usual one.
  const [later, setLater] = useState(false)
  const putAway = useMemo(() => (threads ?? []).filter((t) => t.laterAt), [threads])
  // How many more than the cap the list shows: a step at a time.
  const [extra, setExtra] = useState(0)
  const [folded, toggleFolded] = useFolded()
  const [childrenSet, toggleChildren] = useOpenChildren()
  const unfolded = { set: childrenSet, toggle: toggleChildren }
  // Whether the list shows every thread waiting on a person, not only the latest.
  const [allWaiting, setAllWaiting] = useState(false)
  // Threads older than the latest the panel loads, asked for from the end of the list; and
  // the filters that have none left, so the list stops offering more.
  const [older, setOlder] = useState<ThreadSummary[]>([])
  const [exhausted, setExhausted] = useState<string[]>([])
  const [loadingOlder, setLoadingOlder] = useState(false)
  // Pinned as just dragged, until the list comes back in that order; and the drag under way
  // (pinned, teammates or projects): the row dragged, and where it would land (before or after
  // the row under the pointer, in the same list).
  const [pinOrder, setPinOrder] = useState<string[]>()
  const [dragged, setDragged] = useState<{ list: DragList; id: string }>()
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean }>()
  const live = projects.filter((p) => !p.archivedAt)
  const teammate = teammates.find((t) => t.id === filter.teammateId)
  const project = live.find((p) => p.id === filter.projectId)
  const filtered = !!(
    filter.teammateId ||
    filter.projectId ||
    filter.statuses.length ||
    archived ||
    later
  )
  // The archived or later threads instead of the usual list: in one list, as they come.
  const instead = !!archived || later

  // The filter this browser last set comes back with the page: read after the first render,
  // so the server's page and the browser's agree, and saved from then on.
  const [restored, setRestored] = useState(false)
  useEffect(() => {
    const saved = readFilter(pathname)
    if (saved) {
      const { archived, later, ...rest } = saved
      setFilter(rest)
      if (archived) void loadArchived()
      else if (later) setLater(true)
    }
    setRestored(true)
    // Once, on load: later pages keep the filter as it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (restored) saveFilter({ ...filter, archived: !!archived, later })
  }, [restored, filter, archived, later])
  // A teammate or project since removed filters nothing in: it goes, once the lists are in.
  useEffect(() => {
    if (filter.teammateId && teammates.length && !teammate)
      setFilter((f) => ({ ...f, teammateId: undefined, byRow: undefined }))
  }, [filter.teammateId, teammates.length, teammate])
  useEffect(() => {
    if (filter.projectId && projects.length && !project)
      setFilter((f) => ({ ...f, projectId: undefined, byRow: undefined }))
  }, [filter.projectId, projects.length, project])

  // A filter from a row ends on a page that is not its own (or a thread).
  const latest = useRef(filter)
  latest.current = filter
  useEffect(() => {
    const { byRow } = latest.current
    if (byRow && !onOwnPage(latest.current, pathname))
      setFilter((f) => ({
        ...f,
        byRow: undefined,
        ...(byRow === 'teammate' ? { teammateId: undefined } : { projectId: undefined }),
      }))
  }, [pathname])

  // Threads waiting on this member that are older than those loaded (choices from last week, a
  // ticket in an old thread): asked for by id, so the list shows them with the others waiting
  // and agrees with the count beside Today.
  const farIds = useMemo(() => {
    const near = [...(threads ?? []), ...older]
    return Object.keys(needsYou)
      .filter((id) => !near.some((t) => holds(t, id)))
      .sort()
  }, [threads, older, needsYou])
  const { rows: far, error: farError } = useSidebarRows(
    threads ? farIds.join('\n') : '',
    threadRevision,
  )

  // Waiting on a person is more than the thread's own status: a ticket for this member, a task
  // in Needs you, or a pull request it opened that a person has to review or merge. Unless it is working: then
  // it shows as working, and waits once it stops. What each asks goes at the row's end.
  const changes = useShownThreads()
  const { all, asks, farOnes } = useMemo(() => {
    const latestIds = new Set((threads ?? []).map((t) => t.id))
    const olderOnes = older.filter((t) => !latestIds.has(t.id))
    const loadedIds = new Set([...latestIds, ...olderOnes.map((t) => t.id)])
    // Only those still waiting: an answer from before may bring one that waits no more.
    const farRows = keepFar(far, farIds, loadedIds)
    const farOnes = new Set(farRows.map((t) => t.id))
    // A pin, snooze, done or archive just clicked shows at once, ahead of the server
    // (lib/optimistic-threads.ts): archived, it leaves the list; unarchived, the archived one.
    const list = (archived ?? [...(threads ?? []), ...olderOnes, ...farRows])
      .map((t) => withShown(t, changes))
      .filter((t) => !!archived === !!t.archivedAt)
    return { ...withAsks(list, needsYou, threadId), farOnes }
  }, [threads, older, far, farIds, needsYou, archived, threadId, changes])
  // The lists this member pinned: under Pinned, each with the threads on its items (those not
  // pinned themselves), which leave Threads.
  const pinnedLists = useApi<PinnedList[]>('/lists/pins', ['lists.updated'])
  // The library files this member pinned: under Pinned too, below the threads and lists.
  const pinnedFilesApi = usePinnedFiles()
  const pinnedFiles = pinnedFilesApi.data
  const reloadPinnedFiles = pinnedFilesApi.reload
  const pinnedListIds = useMemo(
    () => new Set((pinnedLists.data ?? []).map((l) => l.documentId)),
    [pinnedLists.data],
  )
  const onPinnedList = useCallback(
    (t: ThreadSummary) => !!t.list && pinnedListIds.has(t.list.documentId),
    [pinnedListIds],
  )
  async function pinList(documentId: string, pinned: boolean) {
    await api(`/lists/${documentId}/pin`, { method: pinned ? 'DELETE' : 'POST' })
    // Threads on it from long ago come with the list's pin.
    await Promise.all([pinnedLists.reload(), reloadThreads()])
  }
  // Pinned threads, lists and files: where the member dragged them, else in the order they were
  // pinned, whatever the filter. Pinned since the last drag, at the end. A list is its row
  // with its threads under it, or alone while no thread works on it (`thread` unset).
  const pinned = useMemo((): PinnedEntry[] => {
    if (instead) return []
    const onList = new Map<string, ThreadSummary[]>()
    for (const t of all)
      if (!t.pinnedAt && !t.laterAt && onPinnedList(t))
        onList.set(t.list!.documentId, [...(onList.get(t.list!.documentId) ?? []), t])
    const entries: PinnedEntry[] = [
      ...all
        .filter((t) => t.pinnedAt && !t.laterAt)
        .map((t) => ({ id: t.id, pinnedAt: t.pinnedAt!, position: t.pinPosition ?? 0, thread: t })),
      ...(pinnedLists.data ?? []).map((l) => {
        const threads = onList.get(l.documentId)
        return {
          id: listRowId(l.documentId),
          pinnedAt: l.pinnedAt,
          position: l.position,
          list: l,
          thread: threads && groupByList(threads)[0],
        }
      }),
      // One just pinned, not yet answered: last.
      ...(pinnedFiles ?? []).map((f) => ({
        id: `file:${f.id}`,
        pinnedAt: f.pinnedAt ?? '9999',
        position: f.pinPosition ?? Number.MAX_SAFE_INTEGER,
        file: f,
      })),
    ]
    const rank = (e: PinnedEntry) => {
      const i = pinOrder?.indexOf(e.id) ?? -1
      return pinOrder ? (i < 0 ? pinOrder.length : i) : e.position
    }
    return entries.sort((a, b) => rank(a) - rank(b) || a.pinnedAt.localeCompare(b.pinnedAt))
  }, [all, instead, pinOrder, pinnedLists.data, pinnedFiles, onPinnedList])

  /** The list's ids with `id` moved before or after `to`; undefined when nothing moves. */
  function moved(list: { id: string }[], id: string, to: { id: string; after: boolean }) {
    const ids = list.map((t) => t.id).filter((x) => x !== id)
    const at = ids.indexOf(to.id)
    if (at < 0) return
    ids.splice(at + (to.after ? 1 : 0), 0, id)
    if (ids.every((x, i) => x === list[i]?.id)) return
    return ids
  }
  function move({ list, id }: { list: DragList; id: string }, to: { id: string; after: boolean }) {
    if (list === 'pinned') return void movePin(id, to)
    const ids = moved(list === 'teammates' ? teammates : live, id, to)
    if (ids) onReorder(list, ids)
  }
  async function movePin(id: string, to: { id: string; after: boolean }) {
    const ids = moved(pinned, id, to)
    if (!ids) return
    setPinOrder(ids)
    try {
      await api('/threads/pins/order', { method: 'PUT', body: { ids } })
      // Lists and files keep their place in their own lists: all of them, or a dragged one jumps
      // back.
      await Promise.all([reloadThreads(), pinnedLists.reload(), reloadPinnedFiles()])
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e))
    }
    // The list now has the order itself (or, failed, goes back to where it was).
    setPinOrder(undefined)
  }
  // A row's drag (pinned, a teammate or a project): picked up anywhere on it, it lands before
  // or after the row of its list last under the pointer, where the line shows. The whole sidebar takes the drop, so past the first or
  // last row it lands where the line still is; out of the sidebar, the line goes and so does
  // the drop. On the window, as the sidebar's padding and edge are in no row or group.
  const drop = useRef(dropAt)
  drop.current = dropAt
  useEffect(() => {
    if (!dragged) return
    const inSidebar = (e: DragEvent) =>
      e.target instanceof Element && !!e.target.closest('[data-slot="sidebar-inner"]')
    const over = (e: DragEvent) => {
      if (!inSidebar(e)) return setDropAt(undefined)
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = drop.current ? 'move' : 'none'
    }
    const dropped = (e: DragEvent) => {
      if (!inSidebar(e)) return
      e.preventDefault()
      const to = drop.current
      if (to && to.id !== dragged.id) move(dragged, to)
      setDragged(undefined)
      setDropAt(undefined)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('drop', dropped)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('drop', dropped)
    }
    // move reads the lists of this render; a drag starts and ends within one list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragged])
  const dragRow = (list: DragList, id: string): ComponentProps<'li'> => ({
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData(`application/x-brigade-${list}`, id)
      e.dataTransfer.setDragImage(e.currentTarget, 16, 16)
      setDragged({ list, id })
    },
    // The window's handler then accepts it and takes the drop. Over another list's row, the
    // line stays where it was.
    onDragOver: (e) => {
      if (dragged?.list !== list) return
      const box = e.currentTarget.getBoundingClientRect()
      const after = e.clientY > box.top + box.height / 2
      if (dropAt?.id !== id || dropAt.after !== after) setDropAt({ id, after })
    },
    onDragEnd: () => {
      setDragged(undefined)
      setDropAt(undefined)
    },
    className: cn(
      dragged?.id === id && 'opacity-50',
      dropAt?.id === id &&
        dragged?.list === list &&
        dragged.id !== id &&
        'before:bg-primary before:pointer-events-none before:absolute before:inset-x-2 before:z-10 before:h-0.5 before:rounded-full',
      dropAt?.id === id && (dropAt.after ? 'before:-bottom-px' : 'before:-top-px'),
    ),
  })
  const shown = useMemo(
    () =>
      all.filter(
        (t) =>
          (instead || (!t.pinnedAt && !onPinnedList(t))) &&
          (later ? !!t.laterAt : !t.laterAt) &&
          (!filter.teammateId || inThread(t, filter.teammateId)) &&
          (!filter.projectId || t.projectId === filter.projectId) &&
          (!filter.statuses.length || statusKeys(t, asks).some((k) => filter.statuses.includes(k))),
      ),
    [all, asks, filter, instead, later, onPinnedList],
  )
  // On one project's threads, the member's chat of it comes first, its threads under it.
  const chat = instead ? undefined : chatFirst(shown, filter.projectId, memberId)
  const groups = useMemo(() => {
    const by: Record<Group, ThreadSummary[]> = { waiting: [], working: [], rest: [] }
    // The threads on a list's items go under that list, one row for it (lib/list-groups.ts);
    // the archived or later threads stay as they come.
    for (const t of instead ? shown : groupByList(shown.filter((t) => t !== chat)))
      by[groupIn(t, asks)].push(t)
    return by
  }, [shown, instead, asks, chat])
  // Another filter starts from the cap again.
  useEffect(() => {
    setExtra(0)
    setAllWaiting(false)
  }, [filter])

  // Which older threads the server has for this filter: the teammate and project it can
  // narrow to; the status it cannot, so the list narrows what comes back.
  const query = `${filter.teammateId ? `&teammateId=${filter.teammateId}` : ''}${
    filter.projectId ? `&project=${filter.projectId}` : ''
  }`
  // Fewer than the panel's latest 100, unfiltered: there are none older.
  const mayHaveOlder =
    !instead && !!threads && !exhausted.includes(query) && (!!query || threads.length >= 100)
  async function loadOlder() {
    // From the end of the pages loaded: not from a thread asked for apart, which may be older.
    const matching = all.filter(
      (t) =>
        !farOnes.has(t.id) &&
        // A project chat is there however old: not the end of a page either.
        !t.chatOfProjectId &&
        (!filter.teammateId || inThread(t, filter.teammateId)) &&
        (!filter.projectId || t.projectId === filter.projectId),
    )
    const oldest = matching[matching.length - 1]
    setLoadingOlder(true)
    try {
      const page = await answerOf<ThreadSummary[]>(
        `/threads?limit=${OLDER_PAGE}&sort=activity${query}${oldest ? `&before=${oldest.id}` : ''}`,
        { accept: isList },
      )
      setOlder((o) => {
        const ids = new Set(o.map((t) => t.id))
        return [...o, ...page.filter((t) => !ids.has(t.id))]
      })
      if (page.length < OLDER_PAGE) setExhausted((e) => [...e, query])
    } catch {
      // Not reachable: the list stops asking, rather than asking again at once.
      setExhausted((e) => [...e, query])
    } finally {
      setLoadingOlder(false)
    }
  }

  // What the list shows: the latest thread waiting on a person, the others behind a "+N waiting on
  // you" until asked; then the first of the rest and a "+N more" past them. Its N counts only
  // threads already loaded and matching, so it never promises ones that may not exist.
  const waitingRows = instead ? [] : groups.waiting
  const waitingShown = allWaiting ? waitingRows : waitingRows.slice(0, 1)
  const ordered = [...(instead ? groups.waiting : []), ...groups.working, ...groups.rest]
  const visible = CAP + extra
  const hidden = Math.max(0, ordered.length - visible)
  const more =
    hidden > 0
      ? { label: `+${Math.min(STEP, hidden)} more`, onSelect: () => setExtra((e) => e + STEP) }
      : undefined
  // Fewer than a step loaded past the list: older threads, from the server, until there are
  // a step's worth or none left, so the next "+N more" is known before it shows.
  useEffect(() => {
    if (mayHaveOlder && hidden < STEP && !loadingOlder) void loadOlder()
    // loadOlder reads the filter and list of this render, which `hidden` and `query` follow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mayHaveOlder, hidden, loadingOlder, query])

  // The thread open, when the list does not show it (older than its threads, behind a "+N",
  // filtered out or snoozed): first under Threads while it stays open, so the
  // member sees where they are. Pinned, it is under Pinned already; a child thread brings
  // its parent, unfolded.
  const openId = expanded && !instead ? threadId : null
  // A child thread open: its parent, which shows it unfolded.
  const inView =
    !!openId &&
    (pinned.some((p) => !!p.thread && holds(p.thread, openId)) ||
      (!!chat && holds(chat, openId)) ||
      waitingShown.some((t) => holds(t, openId)) ||
      ordered.slice(0, visible).some((t) => holds(t, openId)))
  const loaded = openId ? all.find((t) => holds(t, openId)) : undefined
  // Apply the latest asks locally, even when the thread itself hasn't changed.
  const {
    rows: [selected],
    error: selectedError,
  } = useSidebarRows(openId && !inView && !loaded ? openId : '', threadRevision)
  const fetched =
    openId && selected && holds(selected, openId)
      ? withAsks([selected], needsYou, openId).all[0]
      : undefined
  const opened = inView ? undefined : (loaded ?? (fetched && withShown(fetched, changes)))
  // A thread moving in the list slides to its place; another filter is another list, shown at once.
  const listRef = useRef<HTMLUListElement>(null)
  useFlip(listRef, JSON.stringify([filter, !!archived, later]))

  function changed() {
    // Older pages may hold the thread as it was (snoozed, say): asked for again.
    setOlder([])
    setExhausted([])
    return Promise.all([reloadThreads(), archived && loadArchived()])
  }
  function deleted(id: string) {
    setOlder((o) => o.filter((t) => t.id !== id))
    if (threadId === id) router.push(pageAfterDeletingThread())
  }
  /** A sub-thread's or a list's thread's menu, as on a thread's own row. */
  const subMenu: SubMenu = { memberId, admin, onChanged: changed, onDeleted: deleted }
  /** `dated`: the thread opened from outside the list, which shows its date to say why it is
   * at the top. Other rows give it in their tooltip only. */
  function row(t: ThreadSummary, drag?: ComponentProps<'li'>, dated = false) {
    const href = `/app/threads/${t.id}`
    const status = {
      status: t.status,
      unread: t.unread,
      stuck: !!t.eventsWaitingSince,
      ask: asks.get(t.id),
      external: t.external,
    }
    // Working also shows on the title, a band passing over it. Stuck: its red dot alone.
    const working = statusKey(t) === 'working' && !t.eventsWaitingSince
    const state = !!(statusKey(t) || t.eventsWaitingSince)
    // Its child threads, folded under it unless the member unfolded them or one is open.
    const children = t.children ?? []
    // The thread open among them, here or under a list's thread.
    const activeChild =
      threadId &&
      (expanded || pathname === `/app/threads/${threadId}`) &&
      children.some((c) => holds(c, threadId))
        ? threadId
        : null
    const open = children.length > 0 && (childrenSet[t.id] ?? (!!activeChild || t === chat))
    const toggle = () => toggleChildren(t.id, open)
    const chatProject = t.chatOfProjectId && projects.find((p) => p.id === t.chatOfProjectId)
    if (isListRow(t)) {
      const documentId = t.list!.documentId
      const listHref = `/app/lists/${documentId}`
      const listPinned = pinnedListIds.has(documentId)
      return (
        <Fragment key={t.id}>
          <ListGroupRow
            title={t.title}
            href={listHref}
            active={pathname === listHref}
            pinned={listPinned}
            onPin={() => pinList(documentId, listPinned)}
            drag={drag}
            dot={state ? <ThreadStatusIcon {...status} /> : undefined}
            working={working}
            hint={
              state
                ? `${threadStatusLabel(status)} · ${shortAgo(t.updatedAt)}`
                : shortAgo(t.updatedAt)
            }
            caret={{ open, count: children.length, onToggle: toggle }}
          />
          <SubThreads
            items={children}
            open={open}
            onToggle={toggle}
            activeId={activeChild}
            needsYou={needsYou}
            unfolded={unfolded}
            menu={subMenu}
            noun="thread"
          />
        </Fragment>
      )
    }
    return (
      <Fragment key={t.id}>
        <ThreadRow
          caret={children.length ? { open, count: children.length, onToggle: toggle } : undefined}
          thread={t}
          href={href}
          active={threadId === t.id && (expanded || pathname === href)}
          dot={state ? <ThreadStatusIcon {...status} /> : undefined}
          working={working}
          hint={
            state
              ? `${threadStatusLabel(status)} · ${shortAgo(t.updatedAt)}`
              : shortAgo(t.updatedAt)
          }
          trailing={
            later && t.snoozedUntil ? (
              <span className="text-muted-foreground font-normal">{wakeLabel(t.snoozedUntil)}</span>
            ) : (
              dated && (
                <span className="text-muted-foreground font-normal">{shortAgo(t.updatedAt)}</span>
              )
            )
          }
          memberId={memberId}
          admin={admin}
          onChanged={changed}
          onDeleted={deleted}
          drag={drag}
          icon={
            chatProject && <ProjectIcon project={chatProject} className="size-4 text-[0.625rem]" />
          }
        />
        {children.length > 0 && (
          <SubThreads
            items={children}
            open={open}
            onToggle={toggle}
            activeId={activeChild}
            needsYou={needsYou}
            unfolded={unfolded}
            menu={subMenu}
          />
        )}
      </Fragment>
    )
  }

  /** The member's chat of a project, a click away from the project's row. */
  function chatAction(p: ProjectSummary) {
    const own = chatFirst(threads ?? [], p.id, memberId)
    return own
      ? {
          href: `/app/threads/${own.id}`,
          label: `${p.name}: open its chat`,
          icon: <MessagesSquare />,
        }
      : undefined
  }

  /** A pinned thread or list; a list no thread works on now, alone. */
  function pinnedRow(p: PinnedEntry, drag?: ComponentProps<'li'>) {
    if (p.file) return <PinnedFileRow key={p.id} file={p.file} drag={drag} />
    if (p.thread) return row(p.thread, drag)
    const href = `/app/lists/${p.list!.documentId}`
    return (
      <ListGroupRow
        key={p.id}
        title={p.list!.title}
        href={href}
        active={pathname === href}
        pinned
        onPin={() => pinList(p.list!.documentId, true)}
        drag={drag}
      />
    )
  }

  function clickTeammate(id: string) {
    if (filter.teammateId === id)
      return setFilter((f) => ({ ...f, teammateId: undefined, byRow: undefined }))
    narrowToTeammate(id)
    // A new thread with it: its threads are in the list, narrowed to them.
    openTeammate(id)
  }
  function narrowToTeammate(id: string) {
    setFilter((f) => ({
      ...f,
      teammateId: id,
      byRow: 'teammate',
      ...(f.byRow === 'project' ? { projectId: undefined } : {}),
    }))
  }
  // A teammate just made opens on a new thread with it (components/teammate-dialog.tsx): its
  // threads only, as a click on its row shows them.
  useEffect(() => {
    const onCreated = (e: Event) => {
      const id = (e as CustomEvent<string>).detail
      if (id) narrowToTeammate(id)
    }
    window.addEventListener(TEAMMATE_CREATED, onCreated)
    return () => window.removeEventListener(TEAMMATE_CREATED, onCreated)
  }, [])
  function clickProject(id: string) {
    setFilter((f) => ({
      ...f,
      projectId: id,
      byRow: 'project',
      ...(f.byRow === 'teammate' ? { teammateId: undefined } : {}),
    }))
    router.push(`/app/projects/${id}`)
  }

  // The list, here and folded in the panel beside the rail: its first threads and its
  // "+N more", which grows it in both.
  // One keyed array, so a thread moving between them (waiting, then done) keeps its row, which
  // the expanded list slides to its new place (useFlip).
  const list = [
    threads && shown.length === 0 && !opened && (instead || !pinned.length) && (
      <li key="empty" className="text-muted-foreground px-2 py-1.5 text-xs">
        {archived
          ? 'No archived threads.'
          : later
            ? 'Nothing snoozed.'
            : filtered
              ? 'No threads match.'
              : 'No threads yet.'}
      </li>
    ),
    chat && row(chat),
    opened && row(opened, undefined, true),
    ...waitingShown.map((t) => row(t)),
    // No dot: a control, not a thread; its text lines up with the titles.
    waitingShown.length < waitingRows.length && (
      <SidebarMenuItem key="more-waiting">
        <SidebarMenuButton
          size="sm"
          data-nav-stop="toggle"
          className="text-muted-foreground pl-8"
          onClick={() => setAllWaiting(true)}
        >
          <span>{`+${waitingRows.length - waitingShown.length} waiting on you`}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    ),
    ...ordered.slice(0, visible).map((t) => row(t)),
    more && (
      <SidebarMenuItem key="more">
        <SidebarMenuButton
          size="sm"
          data-nav-stop="toggle"
          className="text-muted-foreground pl-8"
          onClick={more.onSelect}
        >
          <span>{more.label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    ),
  ]

  return (
    <>
      {/* Folded: threads, then the other menus, beside the rail. */}
      <SidebarGroup className="hidden group-data-[collapsible=icon]:flex">
        <SidebarMenu>
          <RailPanel
            icon={MessagesSquare}
            label="Threads"
            href="/app/threads"
            active={pathname.startsWith('/app/threads') || (expanded && !!threadId)}
          >
            {pinned.length > 0 && (
              <>
                <SidebarGroupLabel className="h-6">Pinned</SidebarGroupLabel>
                <SidebarMenu>{pinned.map((p) => pinnedRow(p))}</SidebarMenu>
                <hr className="border-sidebar-border mx-2 my-1" />
              </>
            )}
            <SidebarMenu>{list}</SidebarMenu>
          </RailPanel>
          {rail}
          {/* The pinned threads in the rail itself: the teammate, and a dot when it has news. */}
          {pinned.length > 0 && (
            <li aria-hidden className="bg-sidebar-border mx-auto my-1 h-px w-4" />
          )}
          {pinned.map((p) => {
            // A library file: its icon.
            if (p.file) {
              const { href, name, Icon } = pinnedFileLink(p.file)
              return (
                <SidebarMenuItem key={p.id}>
                  <SidebarMenuButton asChild tooltip={name}>
                    <Link href={href} aria-label={name} data-nav-stop="link">
                      <Icon aria-hidden />
                      <span>{name}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )
            }
            const t = p.thread
            // A list: its icon, and its threads' dot.
            if (!t || isListRow(t)) {
              const href = `/app/lists/${p.list!.documentId}`
              return (
                <SidebarMenuItem key={p.id}>
                  <SidebarMenuButton asChild tooltip={p.list!.title} isActive={pathname === href}>
                    <Link href={href} aria-label={p.list!.title} data-nav-stop="link">
                      <span className="relative flex size-4 shrink-0 items-center justify-center">
                        <ListChecks aria-hidden className="size-4" />
                        {t && statusKey(t) && (
                          <ThreadStatusIcon
                            status={t.status}
                            unread={t.unread}
                            stuck={!!t.eventsWaitingSince}
                            className="absolute -right-1.5 -bottom-1.5 size-3"
                          />
                        )}
                      </span>
                      <span>{p.list!.title}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )
            }
            const href = `/app/threads/${t.id}`
            const title = t.title || 'New thread'
            return (
              <SidebarMenuItem key={t.id}>
                <SidebarMenuButton
                  asChild
                  tooltip={title}
                  isActive={threadId === t.id && (expanded || pathname === href)}
                >
                  <Link href={href} aria-label={title} data-nav-stop="link">
                    <span className="relative flex size-4 shrink-0 items-center justify-center">
                      <TeammateAvatar teammate={t.teammate} className="size-5" />
                      {statusKey(t) && (
                        <ThreadStatusIcon
                          status={t.status}
                          unread={t.unread}
                          stuck={!!t.eventsWaitingSince}
                          className="absolute -right-1.5 -bottom-1.5 size-3"
                        />
                      )}
                    </span>
                    <span>
                      <StreamedTitle threadId={t.id} text={title} />
                    </span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            )
          })}
        </SidebarMenu>
      </SidebarGroup>

      {pinned.length > 0 && (
        <SidebarGroup className="py-1 group-data-[collapsible=icon]:hidden">
          <SidebarGroupLabel>
            <FoldButton
              label="Pinned"
              stop
              folded={folded.pinned}
              onToggle={() => toggleFolded('pinned')}
            />
          </SidebarGroupLabel>
          {!folded.pinned && (
            <SidebarGroupContent>
              <SidebarMenu>
                {/* A file whose pin the API has not confirmed yet does not drag: its place, not
                    saved yet, would be lost to the pin's own, at the end. */}
                {pinned.map((p) =>
                  pinnedRow(
                    p,
                    p.file && p.file.pinPosition === undefined
                      ? undefined
                      : dragRow('pinned', p.id),
                  ),
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          )}
        </SidebarGroup>
      )}

      <SidebarGroup className="py-1 group-data-[collapsible=icon]:hidden">
        <SidebarGroupLabel className="pr-8">
          {/* Folding it also takes the list back to its first threads. */}
          <FoldButton
            label="Threads"
            stop
            folded={folded.threads}
            onToggle={() => {
              if (!folded.threads) {
                setExtra(0)
                setAllWaiting(false)
              }
              toggleFolded('threads')
            }}
          />
          {teammate && (
            <FilterChip
              label={teammate.name}
              onClear={() => setFilter((f) => ({ ...f, teammateId: undefined, byRow: undefined }))}
            />
          )}
          {project && (
            <FilterChip
              label={project.name}
              icon={
                <ProjectIcon
                  project={project}
                  className="-ml-1 size-3.5 rounded-[3px] text-[0.5rem]"
                />
              }
              onClear={() => setFilter((f) => ({ ...f, projectId: undefined, byRow: undefined }))}
            />
          )}
          {archived && <FilterChip label="Archived" onClear={() => setArchived(undefined)} />}
          {later && <FilterChip label="Snoozed" onClear={() => setLater(false)} />}
          {filter.statuses.length > 0 && (
            <FilterChip
              label={
                filter.statuses.length === 1
                  ? STATUSES.find((s) => s.key === filter.statuses[0])!.label
                  : `${filter.statuses.length} statuses`
              }
              onClear={() => setFilter((f) => ({ ...f, statuses: [] }))}
            />
          )}
        </SidebarGroupLabel>
        {/* Folded, Threads is only its label: no filter beside it. */}
        {!folded.threads && (
          <DropdownMenu>
            <Hint side="right" label="Filter threads">
              <SidebarGroupAction asChild>
                <DropdownMenuTrigger
                  aria-label="Filter threads"
                  className="data-[state=open]:bg-sidebar-accent"
                >
                  <ListFilter />
                  {filtered && (
                    <span
                      aria-hidden
                      className="bg-primary absolute top-0.5 right-0.5 size-1.5 rounded-full"
                    />
                  )}
                </DropdownMenuTrigger>
              </SidebarGroupAction>
            </Hint>
            <DropdownMenuContent align="start" side="right" className="min-w-56">
              <DropdownMenuLabel className="text-muted-foreground text-xs">
                Status
              </DropdownMenuLabel>
              {STATUSES.map((s) => (
                <DropdownMenuCheckboxItem
                  key={s.key}
                  checked={filter.statuses.includes(s.key)}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(on) =>
                    setFilter((f) => ({
                      ...f,
                      statuses: on ? [...f.statuses, s.key] : f.statuses.filter((k) => k !== s.key),
                    }))
                  }
                >
                  <ThreadStatusIcon status={s.icon} unread={s.unread} />
                  {s.label}
                </DropdownMenuCheckboxItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-muted-foreground text-xs">
                Teammate
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={filter.teammateId ?? ''}
                onValueChange={(id) =>
                  setFilter((f) => ({
                    ...f,
                    teammateId: id || undefined,
                    byRow: f.byRow === 'teammate' ? undefined : f.byRow,
                  }))
                }
              >
                <DropdownMenuRadioItem value="">Everyone</DropdownMenuRadioItem>
                {teammates.map((t) => (
                  <DropdownMenuRadioItem key={t.id} value={t.id}>
                    <TeammateAvatar teammate={t} className="size-4" />
                    {t.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {live.length > 0 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-muted-foreground text-xs">
                    Project
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={filter.projectId ?? ''}
                    onValueChange={(id) =>
                      setFilter((f) => ({
                        ...f,
                        projectId: id || undefined,
                        byRow: f.byRow === 'project' ? undefined : f.byRow,
                      }))
                    }
                  >
                    <DropdownMenuRadioItem value="">All projects</DropdownMenuRadioItem>
                    {live.map((p) => (
                      <DropdownMenuRadioItem key={p.id} value={p.id}>
                        <ProjectIcon project={p} />
                        {p.name}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </>
              )}
              <DropdownMenuSeparator />
              {/* How many: a plain count, so what was snoozed is not forgotten. */}
              <DropdownMenuCheckboxItem
                checked={later}
                onCheckedChange={(on) => {
                  setLater(on)
                  if (on) setArchived(undefined)
                }}
              >
                <Clock />
                Snoozed
                {putAway.length > 0 && (
                  <span className="text-muted-foreground ml-auto text-xs tabular-nums">
                    {putAway.length}
                  </span>
                )}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={!!archived}
                onCheckedChange={(on) => (on ? void loadArchived() : setArchived(undefined))}
              >
                <Archive />
                Archived
              </DropdownMenuCheckboxItem>
              {filtered && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => {
                      setFilter({ statuses: [] })
                      setArchived(undefined)
                      setLater(false)
                    }}
                  >
                    Clear filters
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {!folded.threads && (
          <SidebarGroupContent>
            {(farError || selectedError) && (
              <p role="alert" className="px-2 text-xs text-destructive">
                Could not load threads. {(farError ?? selectedError)?.message}
              </p>
            )}
            <SidebarMenu ref={listRef}>{list}</SidebarMenu>
          </SidebarGroupContent>
        )}
      </SidebarGroup>

      <SidebarGroup className="py-1 group-data-[collapsible=icon]:hidden">
        <SidebarGroupLabel>
          <FoldButton
            label="Teammates"
            folded={folded.teammates}
            onToggle={() => toggleFolded('teammates')}
          />
        </SidebarGroupLabel>
        {admin && (
          <Hint side="right" label="New teammate">
            <SidebarGroupAction asChild>
              <Link href="/app/teammates/new">
                <Plus />
                <span className="sr-only">New teammate</span>
              </Link>
            </SidebarGroupAction>
          </Hint>
        )}
        {!folded.teammates && (
          <SidebarGroupContent>
            <SidebarMenu>
              {teammates.map((t) => (
                <SidebarRow
                  key={t.id}
                  drag={dragRow('teammates', t.id)}
                  active={filter.teammateId === t.id}
                  title={`${t.name}: its latest thread, and only its threads above`}
                  onClick={() => clickTeammate(t.id)}
                  icon={<TeammateAvatar teammate={t} className="size-5" />}
                  label={t.name}
                  badge={
                    <TeammateTitle title={t.title} className="max-w-28 px-1.5 py-0 text-[11px]" />
                  }
                  action={{
                    href: `/app/teammates/${t.id}`,
                    label: `${t.name}'s settings`,
                    icon: <Settings />,
                  }}
                />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        )}
      </SidebarGroup>

      <SidebarGroup className="py-1 group-data-[collapsible=icon]:hidden">
        <SidebarGroupLabel>
          <FoldButton
            label="Projects"
            href="/app/projects"
            folded={folded.projects}
            onToggle={() => toggleFolded('projects')}
          />
        </SidebarGroupLabel>
        <Hint side="right" label="New project">
          <SidebarGroupAction onClick={onNewProject}>
            <Plus />
            <span className="sr-only">New project</span>
          </SidebarGroupAction>
        </Hint>
        {!folded.projects && (
          <SidebarGroupContent>
            <SidebarMenu>
              {live.map((p) => (
                <SidebarRow
                  key={p.id}
                  drag={dragRow('projects', p.id)}
                  active={
                    filter.projectId === p.id ||
                    pathname === `/app/projects/${p.id}` ||
                    pathname.startsWith(`/app/projects/${p.id}/`)
                  }
                  title={`${p.name}: its page, and only its threads above`}
                  onClick={() => clickProject(p.id)}
                  point={preloadProjectOnPoint(p.id, pathname === `/app/projects/${p.id}`)}
                  icon={<ProjectIcon project={p} />}
                  label={p.name}
                  action={chatAction(p)}
                />
              ))}
              {live.length === 0 && (
                <SidebarMenuItem>
                  <SidebarMenuButton className="text-muted-foreground" onClick={onNewProject}>
                    <Plus />
                    <span>New project</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        )}
      </SidebarGroup>
    </>
  )
}

/**
 * A teammate or project: opens its thread or page, and narrows the list above to it. Dragged,
 * it goes to another place in its list.
 */
function SidebarRow({
  drag,
  active,
  title,
  onClick,
  point,
  icon,
  label,
  badge,
  action,
}: {
  active: boolean
  title: string
  onClick: () => void
  /** Preload handlers on the row's button. */
  point?: Pick<ComponentProps<'button'>, 'onPointerEnter' | 'onPointerLeave' | 'onPointerDown'>
  icon: ReactNode
  label: string
  /** Beside the label: a teammate's title. */
  badge?: ReactNode
  action?: { href: string; label: string; icon: ReactNode }
  /** Its drag handlers and the drop line's class. */
  drag?: ComponentProps<'li'>
}) {
  return (
    <SidebarMenuItem {...drag}>
      <SidebarMenuButton isActive={active} title={title} onClick={onClick} {...point}>
        {icon}
        <span className="truncate">{label}</span>
        {badge}
      </SidebarMenuButton>
      {action && (
        <Hint side="right" label={action.label}>
          <SidebarMenuAction asChild showOnHover>
            <Link href={action.href} aria-label={action.label}>
              {action.icon}
            </Link>
          </SidebarMenuAction>
        </Hint>
      )}
    </SidebarMenuItem>
  )
}
