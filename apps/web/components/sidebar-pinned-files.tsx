'use client'
// The library files this member pinned (the pin on a Library card), under Pinned in the
// sidebar among the pinned threads and lists, where the member drags them (sidebar-threads.tsx):
// each opens where the Library opens it, a design in its viewer, an app in its window, any other
// file in its panel.
import {
  designFolderOf,
  designName,
  toolFolderOf,
  toolName,
  type LibraryFile,
} from '@brigade/contracts'
import { AppWindow, EllipsisVertical, Link2, Palette, PinOff, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState, type ComponentProps } from 'react'
import { fileIcon } from '@/components/file-icon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { SidebarMenuAction, SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar'
import { api, useApi } from '@/lib/api'

/** A pinned file, with when it was pinned and where it sits among the pinned threads and lists
 * (absent on one just pinned here, which goes last). */
export type PinnedFile = LibraryFile & { pinnedAt?: string; pinPosition?: number }

const PINNED = 'brigade:library-pin'
type PinDone = { id: string; ok: boolean }

/**
 * Pins and unpins clicked whose answer has not reached the sidebar yet: shown over whatever the
 * API last said, so an answer asked for before the click cannot hide them.
 */
const pending = new Map<string, { file: LibraryFile; pinned: boolean }>()
const changed = (detail?: PinDone) =>
  window.dispatchEvent(new CustomEvent<PinDone | undefined>(PINNED, { detail }))

/** A pin or unpin just clicked: the sidebar shows it before the API answers. */
export function pinLocally(file: LibraryFile, pinned: boolean) {
  pending.set(file.id, { file, pinned })
  changed()
}

/**
 * The API answered it: refused, the sidebar goes back to what it said; done, it is shown as clicked
 * until the sidebar has read the list again.
 */
export function pinDone(id: string, ok: boolean) {
  if (!ok) pending.delete(id)
  changed({ id, ok })
}

/** This member's pinned library files, in the order they pinned them; a new one last. */
export function usePinnedFiles() {
  const pins = useApi<PinnedFile[]>('/library/pinned', ['library.updated'])
  const [, setShown] = useState(0)
  const { reload } = pins
  useEffect(() => {
    const heard = (event: Event) => {
      const done = (event as CustomEvent<PinDone | undefined>).detail
      setShown((n) => n + 1)
      if (done?.ok)
        void reload().finally(() => {
          pending.delete(done.id)
          setShown((n) => n + 1)
        })
    }
    window.addEventListener(PINNED, heard)
    return () => window.removeEventListener(PINNED, heard)
  }, [reload])
  let data = pins.data
  for (const [id, { file, pinned }] of pending) {
    const rest = (data ?? []).filter((f) => f.id !== id)
    data = pinned ? [...rest, file] : rest
  }
  return { ...pins, data }
}

/** Where a pinned file opens, its name and its icon. */
export function pinnedFileLink(f: LibraryFile) {
  const design = designFolderOf(f.path)
  if (design)
    return {
      key: 'design',
      value: design,
      href: `/app/library?design=${encodeURIComponent(design)}`,
      name: designName(design),
      Icon: Palette,
    }
  const app = toolFolderOf(f.path)
  if (app)
    return {
      key: 'app',
      value: app,
      href: `/app/library?app=${encodeURIComponent(app)}`,
      name: toolName(app),
      Icon: AppWindow,
    }
  return {
    key: 'file',
    value: f.id,
    href: `/app/library?file=${f.id}`,
    name: f.path.split('/').pop() ?? f.path,
    Icon: fileIcon(f.contentType),
  }
}

/** One under Pinned, dragged like the threads and lists beside it; the address read inside a
 * Suspense boundary, as Next asks of search params. */
export function PinnedFileRow({ file, drag }: { file: LibraryFile; drag?: ComponentProps<'li'> }) {
  return (
    <Suspense>
      <Row file={file} drag={drag} />
    </Suspense>
  )
}

function Row({ file, drag }: { file: LibraryFile; drag?: ComponentProps<'li'> }) {
  const pathname = usePathname()
  const params = useSearchParams()
  const { key, value, href, name, Icon } = pinnedFileLink(file)
  const [open, setOpen] = useState(false)
  // A design or an app is its folder: its whole folder goes to the trash, as from the Library.
  const folder = key === 'file' ? undefined : value

  /** Out of Pinned at once (pinLocally), then the API; back if it refuses. */
  async function act(work: () => Promise<unknown>) {
    pinLocally(file, false)
    try {
      await work()
      pinDone(file.id, true)
    } catch (e) {
      pinDone(file.id, false)
      alert((e as Error).message)
    }
  }
  const unpin = () => act(() => api(`/library/${file.id}/pin`, { method: 'DELETE' }))
  const trash = () => {
    if (folder && !confirm(`Move ${name} and its files to the trash?`)) return
    void act(() =>
      folder
        ? api(`/library/folders?path=${encodeURIComponent(folder)}`, { method: 'DELETE' })
        : api(`/library/${file.id}`, { method: 'DELETE' }),
    )
  }
  return (
    <SidebarMenuItem {...drag}>
      <SidebarMenuButton
        asChild
        tooltip={name}
        isActive={pathname === '/app/library' && params.get(key) === value}
      >
        <Link href={href} aria-label={name} data-nav-stop="link">
          <Icon aria-hidden className="size-4 shrink-0" />
          <span className="truncate">{name}</span>
        </Link>
      </SidebarMenuButton>
      {/* Only on the hovered row, or while its menu is open, as on a thread's or a list's row. */}
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <SidebarMenuAction asChild>
          <DropdownMenuTrigger
            aria-label={`${name}: more`}
            className="group-hover/menu-item:opacity-100 focus-visible:opacity-100 data-[state=open]:bg-sidebar-accent data-[state=open]:opacity-100 md:opacity-0"
          >
            <EllipsisVertical />
          </DropdownMenuTrigger>
        </SidebarMenuAction>
        <DropdownMenuContent
          align="start"
          side="right"
          className="min-w-44"
          // With the menu open, its letter does it, as in a thread's menu.
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey || e.key.toUpperCase() !== 'P') return
            e.preventDefault()
            setOpen(false)
            void unpin()
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <DropdownMenuItem onSelect={() => void unpin()}>
            <PinOff />
            Unpin
            <DropdownMenuShortcut>P</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => void navigator.clipboard.writeText(`${location.origin}${href}`)}
          >
            <Link2 />
            Copy link
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={trash}>
            <Trash2 />
            Move to trash
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}
