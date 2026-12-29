'use client'
// A thread's menu: Pin, Snooze, Rename, Mark done, Archive and Delete, each with its letter, as
// in Claude: with the menu open, the letter does it (Snooze's opens its times, picked by their
// number). The same in its sidebar row and in its details panel, so a thread out of the sidebar
// (filtered, past "+N more", archived, snoozed) can be changed from inside.
import { snoozeOptions, type SnoozeOption } from '@brigade/contracts'
import {
  Archive,
  ArchiveRestore,
  CircleCheck,
  Clock,
  CornerDownRight,
  CornerLeftUp,
  EllipsisVertical,
  Globe,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
  Undo2,
} from 'lucide-react'
import { useRouter } from 'next/navigation'
import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { useDashboard, isAdmin } from '@/components/dashboard'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Hint } from '@/components/ui/tooltip'
import { renamedHere } from '@/components/streamed-title'
import { useThreadPanel } from '@/components/thread-panel'
import { api, type Thread, type ThreadSummary } from '@/lib/api'
import { changeThread, setPinned, useShownThreads } from '@/lib/optimistic-threads'
import { pageAfterDeletingThread } from '@/lib/sidebar-filter'
import { wakeLabel } from '@/lib/snooze'

type Action = 'preview' | 'pin' | 'later' | 'rename' | 'chat' | 'done' | 'archive' | 'delete'

export type MenuThread = Pick<
  ThreadSummary,
  | 'id'
  | 'title'
  | 'pinnedAt'
  | 'laterAt'
  | 'archivedAt'
  | 'othersMayPrompt'
  | 'previewRunning'
  | 'doneAt'
> & {
  startedBy: { id: string }
  parent?: { id: string } | null
  projectId?: string | null
  chatOfProjectId?: string | null
  origin?: ThreadSummary['origin']
}

/** What the menu shows for this member, and what each item does. */
export function useThreadMenu({
  thread,
  memberId,
  admin,
  onRename,
  onChanged,
  onDeleted,
}: {
  thread: MenuThread
  memberId: string | null
  admin: boolean
  /** Rename picked: where the title is edited is the caller's. */
  onRename: () => void
  /**
   * Something changed: ask for the lists again. Pin, Snooze, Done and Archive wait for it before
   * they stop showing ahead.
   */
  onChanged: () => unknown
  onDeleted: (id: string) => void
}) {
  const title = thread.title || 'New thread'
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  // Snooze's times, open beside the menu: by its letter, or the pointer on it.
  const [snoozing, setSnoozing] = useState(false)
  const { openPreview, threads } = useThreadPanel()

  const starter = thread.startedBy.id === memberId
  // As the API decides (routes/threads.ts): who may write in it renames, marks done and
  // archives it, its starter deletes it, and admins do all of them.
  const mayChange = starter || !!thread.othersMayPrompt || admin
  const mayDelete = starter || admin
  // This member's project chats (docs/project-chat.md): one of them leads the thread, or could.
  const chats = (threads ?? []).filter((t) => t.chatOfProjectId && t.startedBy.id === memberId)
  const led = starter && chats.some((t) => t.id === thread.parent?.id)
  const mayHand =
    starter &&
    !thread.parent &&
    !thread.chatOfProjectId &&
    thread.origin === 'member' &&
    !!thread.projectId &&
    chats.some((t) => t.chatOfProjectId === thread.projectId)
  // Pin, Snooze, Done and Archive show at once (lib/optimistic-threads.ts): as clicked, while
  // their requests go.
  const state = { ...thread, ...useShownThreads().get(thread.id) }
  const pinned = !!state.pinnedAt
  const archived = !!state.archivedAt
  const later = !!state.laterAt
  const done = !!state.doneAt

  async function run(action: Action, until?: Date) {
    setOpen(false)
    setSnoozing(false)
    if (action === 'preview') return openPreview(thread.id)
    if (action === 'rename') return onRename()
    if (
      action === 'delete' &&
      !confirm(await deleteQuestion(thread.id, title, !!thread.chatOfProjectId))
    )
      return
    const path = `/threads/${thread.id}`
    const refused = (e: unknown) => alert(e instanceof Error ? e.message : String(e))
    const now = new Date().toISOString()
    if (action === 'pin')
      return setPinned(
        thread.id,
        !pinned,
        (pin) => api(`${path}/pin`, { method: pin ? 'POST' : 'DELETE' }),
        onChanged,
      ).catch(refused)
    // Snoozed until a time, or woken: the wish is that time, or null.
    if (action === 'later') {
      const wake = later ? null : (until?.toISOString() ?? '')
      return changeThread(
        thread.id,
        'later',
        wake,
        wake === null
          ? { laterAt: null, snoozedUntil: null }
          : { laterAt: now, snoozedUntil: wake || null },
        (wish) =>
          api(`${path}/later`, {
            method: wish === null ? 'DELETE' : 'POST',
            ...(wish === null ? {} : { body: { until: wish || undefined } }),
          }),
        onChanged,
      ).catch(refused)
    }
    if (action === 'done')
      return changeThread(
        thread.id,
        'done',
        !done,
        { doneAt: done ? null : now },
        (on) => api(`${path}/done`, { method: on ? 'POST' : 'DELETE' }),
        onChanged,
      ).catch(refused)
    if (action === 'archive')
      return changeThread(
        thread.id,
        'archive',
        !archived,
        { archivedAt: archived ? null : now },
        (on) => api(`${path}/archive`, { method: on ? 'POST' : 'DELETE' }),
        onChanged,
      ).catch(refused)
    setBusy(true)
    try {
      if (action === 'chat') {
        await api(`${path}/chat`, { method: 'PUT', body: { on: !led } })
        return void onChanged()
      }
      await api(path, { method: 'DELETE' })
      onDeleted(thread.id)
      onChanged()
    } catch (e) {
      refused(e)
    } finally {
      setBusy(false)
    }
  }

  const items: { action: Action; label: string; icon: ReactNode; key: string; show: boolean }[] = [
    {
      action: 'preview',
      label: 'Open preview',
      icon: <Globe />,
      key: 'O',
      show: !!thread.previewRunning,
    },
    {
      action: 'pin',
      label: pinned ? 'Unpin' : 'Pin',
      icon: pinned ? <PinOff /> : <Pin />,
      key: 'P',
      show: true,
    },
    // Each member's own, like a pin: out of their list and of what waits on them until the time
    // picked, or until something new happens in it. An archived thread is already put away.
    {
      action: 'later',
      label: later ? 'Wake now' : 'Snooze',
      icon: later ? <Undo2 /> : <Clock />,
      key: 'S',
      show: later || (!archived && !thread.parent),
    },
    { action: 'rename', label: 'Rename', icon: <Pencil />, key: 'R', show: mayChange },
    {
      action: 'chat',
      label: led ? 'Take back from the project chat' : 'Hand to the project chat',
      icon: led ? <CornerLeftUp /> : <CornerDownRight />,
      key: 'C',
      show: led || mayHand,
    },
    // The work asked in it is delivered, as its teammate declares it; a child shows in its parent.
    {
      action: 'done',
      label: done ? 'Reopen' : 'Mark done',
      icon: done ? <RotateCcw /> : <CircleCheck />,
      key: 'M',
      show: mayChange && !thread.parent && !thread.chatOfProjectId,
    },
    {
      action: 'archive',
      label: archived ? 'Unarchive' : 'Archive',
      icon: archived ? <ArchiveRestore /> : <Archive />,
      key: 'A',
      show: mayChange,
    },
    { action: 'delete', label: 'Delete', icon: <Trash2 />, key: 'D', show: mayDelete },
  ]
  const shown = items.filter((i) => i.show)
  // From now, each time the menu shows: "Tomorrow" is the member's own tomorrow.
  const times: SnoozeOption[] = open ? snoozeOptions() : []

  function onMenuKey(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const time = snoozing ? times[Number(e.key) - 1] : undefined
    if (time) {
      e.preventDefault()
      return void run('later', time.until)
    }
    const item = shown.find((i) => i.key === e.key.toUpperCase())
    if (!item) return
    e.preventDefault()
    if (item.action === 'later' && !later) return setSnoozing(true)
    void run(item.action)
  }

  const content = shown.map((item) => (
    <Fragment key={item.action}>
      {item.action === 'delete' && <DropdownMenuSeparator />}
      {item.action === 'later' && !later ? (
        <DropdownMenuSub open={snoozing} onOpenChange={setSnoozing}>
          <DropdownMenuSubTrigger className="[&>svg:last-child]:ml-1">
            {item.icon}
            {item.label}
            <DropdownMenuShortcut>{item.key}</DropdownMenuShortcut>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-52">
            {times.map((time, i) => (
              <DropdownMenuItem key={time.key} onSelect={() => void run('later', time.until)}>
                {time.label}
                <span className="text-muted-foreground ml-auto pl-4 text-xs tabular-nums">
                  {wakeLabel(time.until)}
                </span>
                <DropdownMenuShortcut className="ml-2">{i + 1}</DropdownMenuShortcut>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <DropdownMenuItem
          variant={item.action === 'delete' ? 'destructive' : 'default'}
          onSelect={() => void run(item.action)}
        >
          {item.icon}
          {item.label}
          <DropdownMenuShortcut>{item.key}</DropdownMenuShortcut>
        </DropdownMenuItem>
      )}
    </Fragment>
  ))

  return { title, open, setOpen, busy, onMenuKey, content, mayRename: mayChange }
}

/** A new title for it, from the sidebar row's field or the panel's dialog. */
export async function renameThread(id: string, current: string, next: string) {
  const value = next.trim()
  if (!value || value === current) return false
  try {
    renamedHere(id, value)
    await api(`/threads/${id}/title`, { method: 'PUT', body: { title: value } })
    return true
  } catch (e) {
    alert(e instanceof Error ? e.message : String(e))
    return false
  }
}

/**
 * In the thread's details panel, beside its "Thread" heading, quiet as the sidebar row's ⋮:
 * that row's menu, for the thread open. Deleted, the thread is gone: back to Home.
 */
export function ThreadMenu({ thread, onChanged }: { thread: Thread; onChanged: () => unknown }) {
  const { me } = useDashboard()
  const { reloadThreads } = useThreadPanel()
  const router = useRouter()
  const [renaming, setRenaming] = useState(false)
  // The dialog has no trigger of its own: closed, it gives the focus back to this ⋮.
  const more = useRef<HTMLButtonElement>(null)
  function changed() {
    return Promise.all([onChanged(), reloadThreads()])
  }
  const menu = useThreadMenu({
    thread,
    memberId: me.memberId,
    admin: isAdmin(me),
    // A dialog of the app's own: Electron has no window.prompt, so Brigade.app could not rename.
    onRename: () => setRenaming(true),
    onChanged: changed,
    onDeleted: () => router.push(pageAfterDeletingThread()),
  })
  return (
    <>
      {renaming && (
        <RenameDialog
          title={thread.title}
          returnFocus={() => more.current?.focus()}
          onClose={() => setRenaming(false)}
          onSave={async (next) => {
            // Refused (renameThread said why): stays open with what was typed, to try again.
            if (!(await renameThread(thread.id, thread.title, next))) return
            setRenaming(false)
            void changed()
          }}
        />
      )}
      <ThreadMenuButton menu={menu} triggerRef={more} />
    </>
  )
}

function ThreadMenuButton({
  menu,
  triggerRef,
}: {
  menu: ReturnType<typeof useThreadMenu>
  triggerRef: Ref<HTMLButtonElement>
}) {
  return (
    <DropdownMenu open={menu.open} onOpenChange={menu.setOpen}>
      <Hint label="More">
        <DropdownMenuTrigger
          ref={triggerRef}
          aria-label={`${menu.title}: more`}
          disabled={menu.busy}
          className="-my-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 data-[state=open]:bg-accent data-[state=open]:text-foreground [&>svg]:size-4"
        >
          <EllipsisVertical aria-hidden />
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="min-w-44" onKeyDown={menu.onMenuKey}>
        {menu.content}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The thread's new title, typed in a dialog of the app's own (works in Brigade.app too). */
function RenameDialog({
  title,
  onSave,
  onClose,
  returnFocus,
}: {
  title: string
  returnFocus: () => void
  onSave: (next: string) => Promise<void>
  onClose: () => void
}) {
  const [value, setValue] = useState(title)
  const [busy, setBusy] = useState(false)
  const unchanged = !value.trim() || value.trim() === title
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="sm:max-w-md"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          returnFocus()
        }}
      >
        <DialogHeader>
          <DialogTitle>Rename the thread</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (unchanged) return onClose()
            setBusy(true)
            void onSave(value).finally(() => setBusy(false))
          }}
        >
          <Input
            autoFocus
            aria-label="Thread title"
            maxLength={200}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
          />
          <DialogFooter className="mt-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || unchanged}>
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Delete's confirmation: the schedules reporting to the thread go with it, so it says so. */
async function deleteQuestion(id: string, title: string, chat: boolean) {
  const schedules = await api<Thread>(`/threads/${id}`)
    .then((t) => t.reportingSchedules)
    .catch(() => [])
  const names = schedules.map((s) => `“${s.title}”`).join(', ')
  const also =
    schedules.length === 0
      ? ''
      : schedules.length === 1
        ? `\n\nThe schedule ${names} reports here: it will be deleted too, with its runs.`
        : `\n\nThe schedules ${names} report here: they will be deleted too, with their runs.`
  // A project's chat: the threads it led are the person's, not its own (src/project-chat.ts).
  const led = chat ? '\n\nThe threads it started stay, each on its own.' : ''
  return `Delete “${title}” for good, with its files? This can't be undone.${led}${also}`
}
