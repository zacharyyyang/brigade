'use client'
// The library's files by folder: open a folder, drag files and folders into
// another, drop files from the computer to upload them here. Each file says
// who made it and who changed it last; its versions and a preview open beside
// the page. Admins decide which teammates reach a folder.
import {
  DESIGN_OPTIONS_SUFFIX,
  DESIGN_SYSTEM_PREVIEW,
  DESIGN_THUMBNAIL,
  designFolderOf,
  designName,
  designOptionsOf,
  folderAccessFor,
  TOOL_ENTRY,
  toolFolderOf,
  toolName,
  type DesignSystem,
  type FolderAccess,
  type FolderRule,
  type LibraryAccess,
} from '@brigade/contracts'
import {
  ChevronRight,
  Clock,
  Copy,
  Download,
  Ellipsis,
  File,
  FileText,
  Folder,
  FolderLock,
  Globe,
  History,
  House,
  Library,
  Link2,
  MessageSquare,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
  AppWindow,
} from 'lucide-react'
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { timeAgo, useDashboard } from '@/components/dashboard'
import { DesignPanel } from '@/components/design-view'
import { libraryDocument, useDocumentPanel } from '@/components/document-panel'
import {
  fileKind,
  FolderThumb,
  IconThumb,
  ImageThumb,
  LibraryCard,
  MarkdownCard,
  VideoThumb,
} from '@/components/library-cards'
import { PUBLIC_LINK, ShareDialog } from '@/components/share-button'
import { pinDone, pinLocally } from '@/components/sidebar-pinned-files'
import { ActorName, size } from '@/components/library-history'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Hint, Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  api,
  uploadNewToLibrary,
  useApi,
  type LibraryFile,
  type LibraryFolder,
  type LibraryTree,
  type Teammate,
} from '@/lib/api'
import { fileView } from '@/lib/file-view'
import { contentUrl } from '@/lib/library-urls'
import { openIntent } from '@/lib/prepare-document'
import { fileIcon } from '@/components/file-icon'
import { folderSuggestions, splitTyped } from '@/lib/library-path'
import { cn } from '@/lib/utils'

export { contentUrl }

const DRAG_TYPE = 'application/x-brigade-library'
type Dragged = { kind: 'file'; id: string; path: string } | { kind: 'folder'; path: string }

/**
 * A row lays out only once near the screen. Recent lists every file of the library,
 * hundreds of rows each with fading names (truncate): without this, resizing the side
 * panel beside it laid all of them out again on each frame of the drag.
 */
const LAZY_ROW = '[content-visibility:auto] [contain-intrinsic-size:auto_4rem]'

/** How many entries show at first, and how many more each Load more adds. */
const PAGE = 48
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)

/** Every folder: the ones with a row, and the ones that exist through their files. */
function allFolders(tree: LibraryTree) {
  const folders = new Map<string, LibraryFolder>()
  const add = (path: string) => {
    for (let p = path; p; p = parentOf(p))
      if (!folders.has(p))
        folders.set(p, { path: p, explicit: false, restricted: false, grants: [] })
  }
  for (const f of tree.folders) {
    add(parentOf(f.path))
    folders.set(f.path, f)
  }
  for (const f of tree.files) add(parentOf(f.path))
  return folders
}

const rulesOf = (folders: LibraryFolder[]): FolderRule[] =>
  folders
    .filter((f) => f.restricted || f.grants.length > 0)
    .map((f) => ({
      path: f.path,
      restricted: f.restricted,
      grants: Object.fromEntries(f.grants.map((g) => [g.teammateId, g.access])),
    }))

const ACCESS_LABEL: Record<FolderAccess, string> = {
  none: 'No access',
  read: 'Reads',
  read_write: 'Reads and saves',
}

type Upload = { file: File; path: string }

export type LibraryLayout = 'cards' | 'list'

/** What the Library's toolbar narrows its entries to. */
export type LibraryFilter = {
  /** Who made it: anyone, this member, or a teammate. */
  scope: 'all' | 'mine' | 'teammates'
  type: 'any' | 'docs' | 'designs' | 'apps' | 'media' | 'other'
  pinnedOnly: boolean
  /** Only what anyone with its public link can open (docs/public-links.md). */
  publicOnly: boolean
  /** Cards: the folders here among the files. */
  folders: boolean
}

export const ALL: LibraryFilter = {
  scope: 'all',
  type: 'any',
  pinnedOnly: false,
  publicOnly: false,
  folders: true,
}

/** Whether a filter hides anything. */
export const filterOn = (f: LibraryFilter) =>
  f.scope !== 'all' || f.type !== 'any' || f.pinnedOnly || f.publicOnly

export function LibraryBrowser({
  tree,
  folder,
  setFolder,
  home = '',
  focus,
  focusDesign,
  focusBoard,
  focusScreen,
  focusTool,
  reload,
  upload,
  teammates,
  admin,
  creating,
  setCreating,
  view,
  layout = 'list',
  filter,
  onAsk,
  onDesignSystems,
}: {
  tree: LibraryTree | undefined
  /** The folder shown; '' for the top. */
  folder: string
  setFolder: (folder: string) => void
  /** The folder the browser opens at: the member's pinned files in it show there, on top. */
  home?: string
  /** A file asked for by the address: opened, and scrolled to. */
  focus?: string
  /** A design asked for by the address (its folder): opened beside the page. */
  focusDesign?: string
  /** With focusDesign: the board it opens on alone, by its file. */
  focusBoard?: string | undefined
  /** With focusBoard: the board's place in the design's list. */
  focusScreen?: number | undefined
  /** A tool asked for by the address (its folder): opened beside the page. */
  focusTool?: string
  reload: () => Promise<void>
  upload: (files: Upload[]) => Promise<void>
  teammates: Teammate[] | undefined
  admin: boolean
  creating: 'file' | 'folder' | null
  setCreating: (what: 'file' | 'folder' | null) => void
  /** Recent or Folders, when the page shows its switch itself (useLibrarySort, LibraryViewSwitch). */
  view?: [LibrarySort, (sort: LibrarySort) => void]
  /** Cards with a picture of each entry, or rows. */
  layout?: LibraryLayout
  /** What the page narrows the entries to (who made them, their kind, pinned only). */
  filter?: LibraryFilter
  /** Opens a new thread with this message, e.g. to ask a teammate about a file. */
  onAsk?: (message: string) => void
  /** Opens the design systems' settings: where each applies, the default. */
  onDesignSystems?: () => void
}) {
  const documents = useDocumentPanel()
  // A design system shows as a design: its preview, under its own name.
  const designSystems = useApi<DesignSystem[]>('/design-systems')
  const systemOf = (designFolder: string) =>
    designSystems.data?.find((s) => `${s.path}/${DESIGN_SYSTEM_PREVIEW}` === designFolder)
  /** The design open beside the page: its folder. */
  const [design, setDesign] = useState<string>()
  const { me } = useDashboard()
  /** Tools (docs/apps.md) show as tools for people who have them; as folders for the others. */
  const tools = me.features?.includes('apps') ?? false
  const isTool = (path: string) => tools && toolFolderOf(path) === path
  const [renaming, setRenaming] = useState<string>()
  const [access, setAccess] = useState<string>()
  /** The file whose public link a dialog shows: a design's or an app's page for those. */
  const [sharing, setSharing] = useState<{
    id: string
    name: string
    about?: string
    app?: boolean
  }>()
  const [error, setError] = useState<string>()
  const [over, setOver] = useState<string | null>(null)
  const own = useLibrarySort()
  const [sort, chooseSort] = view ?? own
  const recent = sort === 'updated'

  const folders = useMemo(
    () => (tree ? allFolders(tree) : new Map<string, LibraryFolder>()),
    [tree],
  )
  const rules = useMemo(() => (tree ? rulesOf(tree.folders) : []), [tree])
  /** The folders a new file or folder can go in: not a design's own, nor its options'. */
  const places = useMemo(
    () =>
      [...folders.keys()].filter(
        (p) => !designFolderOf(p) && !p.split('/').some((s) => s.endsWith(DESIGN_OPTIONS_SUFFIX)),
      ),
    [folders],
  )
  const subfolders = [...folders.values()]
    .filter((f) => parentOf(f.path) === folder)
    .sort((a, b) => a.path.localeCompare(b.path))
  const files = (tree?.files ?? [])
    .filter((f) => parentOf(f.path) === folder)
    .sort((a, b) => a.path.localeCompare(b.path))
  const cards = layout === 'cards'
  // Pins as just clicked, until the API has answered: the card and the sidebar show them at once.
  const [pinMarks, setPinMarks] = useState<Record<string, boolean>>({})
  const pinned = new Set(tree?.pinned)
  for (const [id, on] of Object.entries(pinMarks)) {
    if (on) pinned.add(id)
    else pinned.delete(id)
  }
  /** A design's or an app's page: what its pin, link and maker are. */
  const entryFileOf = (path: string) =>
    tree?.files.find((f) => f.path === `${path}/${isTool(path) ? TOOL_ENTRY : 'index.html'}`)
  /** Whether an entry stays under the page's filter: who made it, its kind, pinned only. */
  const passes = (e: Entry) => {
    if (!filter) return true
    const plainFolder =
      e.kind === 'folder' &&
      !isTool(e.folder.path) &&
      designFolderOf(e.folder.path) !== e.folder.path &&
      optionsIn(tree?.files ?? [], e.folder.path).length === 0
    const file = e.kind === 'file' ? e.file : entryFileOf(e.folder.path)
    if (plainFolder) return !filterOn(filter)
    if (filter.pinnedOnly && (!file || !pinned.has(file.id))) return false
    // A design's or an app's public link is its page's: the entry file's.
    if (filter.publicOnly && !file?.shared) return false
    if (filter.scope !== 'all') {
      const by = file?.createdBy
      const mine = by?.type === 'member' && by.id === me.memberId
      if (filter.scope === 'mine' ? !mine : by?.type !== 'teammate') return false
    }
    if (filter.type !== 'any') {
      const kind =
        e.kind === 'folder'
          ? isTool(e.folder.path)
            ? 'apps'
            : 'designs'
          : fileKind(e.file) === 'doc'
            ? 'docs'
            : fileKind(e.file) === 'image' || fileKind(e.file) === 'video'
              ? 'media'
              : 'other'
      if (kind !== filter.type) return false
    }
    return true
  }
  const entries = (
    recent
      ? cards && filter?.folders !== false
        ? // Cards: the folders here among the latest files under them, each as of its newest file.
          [
            ...subfolders
              .filter(
                (f) =>
                  !isTool(f.path) &&
                  designFolderOf(f.path) !== f.path &&
                  !f.path.endsWith(DESIGN_OPTIONS_SUFFIX),
              )
              .map((f) => ({
                kind: 'folder' as const,
                folder: f,
                at: latestIn(tree?.files ?? [], f.path),
              })),
            ...recentIn(tree, folder, folders, tools).map((e) => ({
              ...e,
              at: e.kind === 'file' ? e.file.updatedAt : latestIn(tree?.files ?? [], e.folder.path),
            })),
          ]
            .sort((a, b) => b.at.localeCompare(a.at))
            .map(({ at: _, ...e }) => e as Entry)
        : recentIn(tree, folder, folders, tools)
      : [
          ...subfolders.map((f) => ({ kind: 'folder' as const, folder: f })),
          ...files.map((f) => ({ kind: 'file' as const, file: f })),
        ]
  ).filter(passes)
  // A first page of entries, then more on asking: a library of thousands stays quick to show.
  const [limit, setLimit] = useState(PAGE)
  const paging = JSON.stringify([folder, sort, layout, filter])
  useEffect(() => setLimit(PAGE), [paging])
  const shownEntries = entries.slice(0, limit)
  const pinnedFiles =
    folder === home
      ? [...pinned]
          .map((id) => tree?.files.find((f) => f.id === id))
          .filter((f): f is LibraryFile => !!f && (!home || f.path.startsWith(`${home}/`)))
      : []

  // A file asked for by the address: its folder, then the file itself.
  const loaded = Boolean(tree)
  useEffect(() => {
    if (!focus || !tree) return
    const file = tree.files.find((f) => f.id === focus)
    if (!file) return
    const inTool = tools ? toolFolderOf(file.path) : undefined
    if (inTool && file.contentType !== 'text/markdown') {
      setFolder(parentOf(inTool))
      openTool(inTool)
      return
    }
    const inDesign = designFolderOf(file.path)
    if (inDesign) {
      setFolder(parentOf(inDesign))
      openDesign(inDesign)
      return
    }
    setFolder(parentOf(file.path))
    open(file)
    setTimeout(
      () => document.getElementById(`library-file-${focus}`)?.scrollIntoView({ block: 'center' }),
      50,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the list is in, not on each reload
  }, [focus, loaded])
  useEffect(() => {
    if (!focusDesign || !tree) return
    setFolder(parentOf(focusDesign))
    openDesign(focusDesign)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the list is in, not on each reload
  }, [focusDesign, loaded])
  useEffect(() => {
    if (!focusTool || !tree || !tools) return
    setFolder(parentOf(focusTool))
    openTool(focusTool)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the list is in, not on each reload
  }, [focusTool, loaded, tools])
  // A design whose files all went away closes.
  const designFiles = design ? tree?.files.filter((f) => f.path.startsWith(`${design}/`)) : []
  useEffect(() => {
    if (design && tree && designFiles?.length === 0) setDesign(undefined)
  }, [design, tree, designFiles?.length])

  // Any file opens in the file panel (components/document-panel.tsx), beside whatever page shows.
  function open(file: LibraryFile, show: 'file' | 'history' = 'file') {
    setDesign(undefined)
    documents.open(libraryDocument(file), { history: show === 'history' })
  }

  function openDesign(path: string) {
    documents.close()
    setDesign(path)
  }

  // A tool opens in the document panel too, as the tool (its page): it stays open from page to
  // page, and minimizes into the panel's button as a document does.
  function openTool(path: string) {
    const page = tree?.files.find((f) => f.path === `${path}/${TOOL_ENTRY}`)
    if (!page) return
    setDesign(undefined)
    documents.open(libraryDocument(page))
  }

  async function act(work: () => Promise<unknown>) {
    setError(undefined)
    try {
      await work()
      await reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const move = (what: Dragged, into: string) =>
    act(async () => {
      if (what.kind === 'file') {
        if (parentOf(what.path) === into) return
        await api(`/library/${what.id}`, {
          method: 'PATCH',
          body: { path: join(into, nameOf(what.path)) },
        })
      } else {
        if (parentOf(what.path) === into || into === what.path || into.startsWith(`${what.path}/`))
          return
        await api('/library/folders', {
          method: 'PATCH',
          body: { path: what.path, to: join(into, nameOf(what.path)) },
        })
        if (folder === what.path || folder.startsWith(`${what.path}/`))
          setFolder(join(into, nameOf(what.path)) + folder.slice(what.path.length))
      }
    })

  /** A folder (or the top, '') that takes dropped rows and files from the computer. */
  const dropTarget = (target: string) => ({
    onDragOver: (e: DragEvent) => {
      if (![...e.dataTransfer.types].some((t) => t === DRAG_TYPE || t === 'Files')) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = e.dataTransfer.types.includes('Files') ? 'copy' : 'move'
      setOver(target)
    },
    onDragLeave: () => setOver((o) => (o === target ? null : o)),
    onDrop: (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setOver(null)
      const raw = e.dataTransfer.getData(DRAG_TYPE)
      if (raw) return void move(JSON.parse(raw) as Dragged, target)
      const list = Array.from(e.dataTransfer.files)
      if (list.length) void upload(list.map((file) => ({ file, path: join(target, file.name) })))
    },
  })
  const draggable = (what: Dragged) => ({
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(what))
      e.dataTransfer.effectAllowed = 'move'
    },
  })

  if (!tree) return <p className="text-sm text-muted-foreground">Loading…</p>

  const folderRow = (f: LibraryFolder, flat = false) => {
    const inside = tree.files.filter((file) => file.path.startsWith(`${f.path}/`)).length
    const guarded = f.restricted || f.grants.length > 0
    const isDesign = designFolderOf(f.path) === f.path
    const toolRow = isTool(f.path)
    // The options offered for a design: one row, opening them side by side.
    const set = isDesign || toolRow ? [] : optionsIn(tree.files, f.path)
    const isSet = set.length > 0
    const Icon = toolRow ? AppWindow : isDesign || isSet ? Palette : guarded ? FolderLock : Folder
    return (
      <div key={f.path} className={LAZY_ROW}>
        <div
          {...draggable({ kind: 'folder', path: f.path })}
          {...dropTarget(f.path)}
          className={cn(
            'flex items-center gap-4 px-5 py-3',
            over === f.path && 'bg-primary/10',
            design === f.path && 'bg-primary/5',
          )}
        >
          <span
            aria-hidden
            className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
          >
            <Icon className="size-4" />
          </span>
          <button
            type="button"
            onClick={() =>
              toolRow
                ? openTool(f.path)
                : isDesign
                  ? openDesign(f.path)
                  : isSet
                    ? openDesign(set[0]!)
                    : setFolder(f.path)
            }
            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
          >
            <span className="truncate text-sm font-semibold hover:underline">
              {toolRow
                ? toolName(f.path)
                : isDesign
                  ? (systemOf(f.path)?.name ?? designName(f.path))
                  : isSet
                    ? nameOf(f.path).slice(0, -DESIGN_OPTIONS_SUFFIX.length)
                    : nameOf(f.path)}
            </span>
            <span className="text-xs text-muted-foreground">
              {flat && `${parentOf(f.path) || 'Library'} · `}
              {isDesign && 'Design · '}
              {toolRow && 'App · '}
              {isDesign &&
                tree.files.some((file) => file.shared && file.path === `${f.path}/index.html`) &&
                `${PUBLIC_LINK} · `}
              {isSet
                ? `${set.length} design option${set.length === 1 ? '' : 's'}`
                : inside === 0
                  ? 'Empty'
                  : `${inside} file${inside === 1 ? '' : 's'}`}
              {(isDesign || isSet || toolRow) && updatedIn(tree.files, f.path)}
            </span>
          </button>
          {f.restricted ? (
            <Badge variant="secondary">Restricted</Badge>
          ) : (
            f.grants.length > 0 && <Badge variant="secondary">Custom access</Badge>
          )}
          <RowMenu label={`Actions for folder ${nameOf(f.path)}`}>{folderMenu(f)}</RowMenu>
        </div>
        {renaming === `folder:${f.path}` && (
          <Rename
            path={f.path}
            onCancel={() => setRenaming(undefined)}
            onSave={(to) =>
              act(async () => {
                await api('/library/folders', {
                  method: 'PATCH',
                  body: { path: f.path, to },
                })
                setRenaming(undefined)
              })
            }
          />
        )}
      </div>
    )
  }

  const fileRow = (f: LibraryFile, where: 'list' | 'pinned', flat = false) => {
    const Icon = fileIcon(f.contentType)
    const isOpen =
      documents.current?.target.kind === 'library' && documents.current.target.id === f.id
    return (
      <div
        key={f.id}
        id={where === 'list' ? `library-file-${f.id}` : undefined}
        className={cn(LAZY_ROW, 'scroll-mt-20', (f.id === focus || isOpen) && 'bg-primary/5')}
      >
        <div
          {...draggable({ kind: 'file', id: f.id, path: f.path })}
          className="flex items-center gap-4 px-5 py-3"
        >
          <span
            aria-hidden
            className="flex size-9 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground"
          >
            <Icon className="size-4" />
          </span>
          <button
            type="button"
            {...openIntent(
              fileView(f.path, f, f) === 'editor' ? { kind: 'library', id: f.id } : null,
            )}
            onClick={() => open(f)}
            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
          >
            <span className="truncate text-sm font-semibold hover:underline">
              {nameOf(f.path)}
              {where === 'list' && pinned.has(f.id) && (
                <Pin aria-label="Pinned" className="ml-1.5 inline size-3 text-muted-foreground" />
              )}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {flat && `${parentOf(f.path) || 'Library'} · `}
              {size(f.size)} · {timeAgo(f.updatedAt)}
              {f.updatedBy && (
                <>
                  {' by '}
                  <ActorName actor={f.updatedBy} />
                </>
              )}
              {!f.indexed && ' · not searchable'}
              {f.shared && ` · ${PUBLIC_LINK}`}
            </span>
          </button>
          <RowMenu label={`Actions for ${nameOf(f.path)}`}>{fileMenu(f, where)}</RowMenu>
        </div>
        {renaming === `${where}:file:${f.id}` && (
          <Rename
            path={f.path}
            onCancel={() => setRenaming(undefined)}
            onSave={(path) =>
              act(async () => {
                await api(`/library/${f.id}`, { method: 'PATCH', body: { path } })
                setRenaming(undefined)
              })
            }
          />
        )}
      </div>
    )
  }

  /** The dashboard's address of an entry, to paste anywhere a member reads. */
  const copyLink = (query: string) =>
    void navigator.clipboard.writeText(`${location.origin}/app/library?${query}`)
  /** Pins or unpins it here and in the sidebar at once, then asks the API; undone if it refuses. */
  const togglePin = (id: string) => {
    const file = tree?.files.find((f) => f.id === id)
    if (!file) return
    const on = !pinned.has(id)
    setPinMarks((marks) => ({ ...marks, [id]: on }))
    pinLocally(file, on)
    void (async () => {
      setError(undefined)
      try {
        await api(`/library/${id}/pin`, { method: on ? 'POST' : 'DELETE' })
        pinDone(id, true)
        await reload()
      } catch (e) {
        pinDone(id, false)
        setError((e as Error).message)
      } finally {
        setPinMarks(({ [id]: _, ...rest }) => rest)
      }
    })()
  }
  /** A copy beside it, named "… copy". */
  const duplicate = (f: LibraryFile) =>
    void act(async () => {
      const response = await fetch(contentUrl(f.id), { credentials: 'include' })
      if (!response.ok) throw new Error('This file could not be read to copy it.')
      const name = nameOf(f.path)
      const dot = name.lastIndexOf('.')
      const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
      // "notes copy.md", else "notes copy 2.md"…: never over a file there, even one made meanwhile.
      const copyAt = (n: number) =>
        join(parentOf(f.path), `${stem} copy${n === 1 ? '' : ` ${n}`}${ext}`)
      const file = new globalThis.File([await response.blob()], nameOf(copyAt(1)), {
        type: f.contentType,
      })
      await uploadNewToLibrary(file, copyAt, new Set(tree.files.map((t) => t.path)))
    })
  const ask = (what: string) => onAsk?.(`Look at ${what} in the library. `)

  /** A folder's actions; a design's and an app's too, which are folders. */
  const folderMenu = (f: LibraryFolder) => {
    const inside = tree.files.filter((file) => file.path.startsWith(`${f.path}/`)).length
    const guarded = f.restricted || f.grants.length > 0
    const isDesign = designFolderOf(f.path) === f.path
    const toolRow = isTool(f.path)
    const set = isDesign || toolRow ? [] : optionsIn(tree.files, f.path)
    const isSet = set.length > 0
    const entry = toolRow || isDesign ? entryFileOf(f.path) : undefined
    const label = toolRow
      ? toolName(f.path)
      : isDesign
        ? (systemOf(f.path)?.name ?? designName(f.path))
        : nameOf(f.path)
    return (
      <>
        {toolRow && (
          <DropdownMenuItem onSelect={() => openTool(f.path)}>
            <AppWindow aria-hidden />
            Open app
          </DropdownMenuItem>
        )}
        {(isDesign || isSet) && (
          <DropdownMenuItem onSelect={() => openDesign(isSet ? set[0]! : f.path)}>
            <Palette aria-hidden />
            {isSet
              ? 'View options'
              : isDesign && systemOf(f.path)
                ? 'View design system'
                : 'View design'}
          </DropdownMenuItem>
        )}
        {isDesign && systemOf(f.path) && onDesignSystems && (
          <DropdownMenuItem onSelect={onDesignSystems}>
            <Settings2 aria-hidden />
            Design system settings
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => setFolder(f.path)}>
          <Folder aria-hidden />
          {isDesign || isSet || toolRow ? 'Its files' : 'Open'}
        </DropdownMenuItem>
        {entry && (
          <DropdownMenuItem onSelect={() => togglePin(entry.id)}>
            {pinned.has(entry.id) ? <PinOff aria-hidden /> : <Pin aria-hidden />}
            {pinned.has(entry.id) ? 'Unpin' : 'Pin to sidebar'}
          </DropdownMenuItem>
        )}
        {onAsk && (
          <DropdownMenuItem
            onSelect={() =>
              ask(`the ${toolRow ? 'app' : isDesign ? 'design' : 'folder'} ${f.path}`)
            }
          >
            <MessageSquare aria-hidden />
            Ask a teammate about it
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setRenaming(`folder:${f.path}`)}>
          <Pencil aria-hidden />
          Rename or move
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            copyLink(
              toolRow && entry
                ? `app-id=${entry.id}`
                : isDesign
                  ? `design=${encodeURIComponent(f.path)}`
                  : `folder=${encodeURIComponent(f.path)}`,
            )
          }
        >
          <Link2 aria-hidden />
          Copy link
        </DropdownMenuItem>
        {entry && (
          <DropdownMenuItem
            onSelect={() =>
              setSharing({
                id: entry.id,
                name: label,
                about: toolRow
                  ? 'The link opens the app, live, without signing in: it reads with your accounts, and changes nothing.'
                  : 'The link shows every board of the design, read only, without signing in.',
                ...(toolRow && { app: true }),
              })
            }
          >
            <Globe aria-hidden />
            Share publicly…
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => setAccess(f.path)}>
          <ShieldCheck aria-hidden />
          Teammate access
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onSelect={() =>
            confirm(
              inside > 0
                ? `Move the ${inside} file${inside === 1 ? '' : 's'} in ${f.path} to the trash?` +
                    (guarded ? ' Restored files follow the access of where they land.' : '')
                : `Remove the folder ${f.path}?`,
            ) &&
            void act(() =>
              api(`/library/folders?path=${encodeURIComponent(f.path)}`, {
                method: 'DELETE',
              }),
            )
          }
        >
          <Trash2 aria-hidden />
          {inside > 0 ? 'Move to trash' : 'Delete'}
        </DropdownMenuItem>
      </>
    )
  }

  const fileMenu = (f: LibraryFile, where: 'list' | 'pinned' | 'card') => (
    <>
      <DropdownMenuItem onSelect={() => open(f)}>
        <FileText aria-hidden />
        Open
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => togglePin(f.id)}>
        {pinned.has(f.id) ? <PinOff aria-hidden /> : <Pin aria-hidden />}
        {pinned.has(f.id) ? 'Unpin' : 'Pin to sidebar'}
      </DropdownMenuItem>
      {onAsk && (
        <DropdownMenuItem onSelect={() => ask(f.path)}>
          <MessageSquare aria-hidden />
          Ask a teammate about it
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => setRenaming(`${where}:file:${f.id}`)}>
        <Pencil aria-hidden />
        Rename or move
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => duplicate(f)}>
        <Copy aria-hidden />
        Duplicate
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => copyLink(`file=${f.id}`)}>
        <Link2 aria-hidden />
        Copy link
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => setSharing({ id: f.id, name: nameOf(f.path) })}>
        <Globe aria-hidden />
        Share publicly…
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => open(f, 'history')}>
        <History aria-hidden />
        History
      </DropdownMenuItem>
      <DropdownMenuItem asChild>
        <a href={contentUrl(f.id, true)}>
          <Download aria-hidden />
          Download
        </a>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        variant="destructive"
        onSelect={() =>
          void act(async () => {
            await api(`/library/${f.id}`, { method: 'DELETE' })
            documents.remove({ kind: 'library', id: f.id })
          })
        }
      >
        <Trash2 aria-hidden />
        Move to trash
      </DropdownMenuItem>
    </>
  )

  /** Who changed it last, then when. */
  const changed = (file: LibraryFile | undefined, at: string) => (
    <>
      {file?.updatedBy && (
        <>
          <ActorName actor={file.updatedBy} />
          {' · '}
        </>
      )}
      {at ? timeAgo(at) : 'Empty'}
    </>
  )
  const latestFile = (path: string) =>
    tree.files
      .filter((file) => file.path.startsWith(`${path}/`))
      .reduce<LibraryFile | undefined>(
        (a, b) => (!a || b.updatedAt > a.updatedAt ? b : a),
        undefined,
      )
  const thumbnailOf = (path: string) =>
    tree.files.find((file) => file.path === `${path}/${DESIGN_THUMBNAIL}`)

  const folderCard = (f: LibraryFolder) => {
    const guarded = f.restricted || f.grants.length > 0
    const isDesign = designFolderOf(f.path) === f.path
    const toolCard = isTool(f.path)
    const set = isDesign || toolCard ? [] : optionsIn(tree.files, f.path)
    const isSet = set.length > 0
    const entry = toolCard || isDesign ? entryFileOf(f.path) : undefined
    const latest = latestFile(f.path)
    const at = latest?.updatedAt ?? ''
    const system = isDesign ? systemOf(f.path) : undefined
    const opens = () =>
      toolCard
        ? openTool(f.path)
        : isDesign
          ? openDesign(f.path)
          : isSet
            ? openDesign(set[0]!)
            : setFolder(f.path)
    const common = {
      menu: folderMenu(f),
      onOpen: opens,
      ...(entry && { pinned: pinned.has(entry.id), onPin: () => togglePin(entry.id) }),
      trailing: guarded ? (
        <FolderLock aria-label="Restricted" className="size-3.5 shrink-0" />
      ) : entry?.shared ? (
        <Globe aria-label={PUBLIC_LINK} className="size-3.5 shrink-0" />
      ) : undefined,
      selected: design === f.path,
    }
    if (toolCard)
      return (
        <LibraryCard
          {...common}
          kind="app"
          title={toolName(f.path)}
          meta={changed(latest, at)}
          thumb={
            <ImageThumb file={thumbnailOf(f.path)} fallback={<IconThumb icon={AppWindow} />} />
          }
        />
      )
    if (isDesign || isSet)
      return (
        <LibraryCard
          {...common}
          kind="design"
          {...(system && { label: 'Design system' })}
          title={
            isSet
              ? nameOf(f.path).slice(0, -DESIGN_OPTIONS_SUFFIX.length)
              : (system?.name ?? designName(f.path))
          }
          meta={
            isSet ? (
              <>
                {set.length} options · {timeAgo(at)}
              </>
            ) : (
              changed(latest, at)
            )
          }
          thumb={
            <>
              <ImageThumb
                file={thumbnailOf(isSet ? set[0]! : f.path)}
                fallback={<IconThumb icon={Palette} />}
              />
              {isSet && (
                <span className="absolute top-2 left-2.5 z-[1] rounded-full border bg-card px-2 py-0.5 text-[0.6875rem] font-semibold text-muted-foreground">
                  {set.length} options
                </span>
              )}
            </>
          }
        />
      )
    const inside = tree.files.filter((file) => file.path.startsWith(`${f.path}/`))
    const pictures = inside
      .filter(
        (file) =>
          file.contentType.startsWith('image/') &&
          (!designFolderOf(file.path) || file.path.endsWith(`/${DESIGN_THUMBNAIL}`)),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 4)
    return (
      <LibraryCard
        {...common}
        {...draggable({ kind: 'folder', path: f.path })}
        {...dropTarget(f.path)}
        className={cn(over === f.path && 'ring-2 ring-primary/50')}
        kind="folder"
        label={false}
        title={nameOf(f.path)}
        meta={
          <>
            {inside.length} file{inside.length === 1 ? '' : 's'}
            {at && ` · ${timeAgo(at)}`}
          </>
        }
        thumb={<FolderThumb pictures={pictures} />}
      />
    )
  }

  const fileCard = (f: LibraryFile) => {
    const kind = fileKind(f)
    const isOpen =
      documents.current?.target.kind === 'library' && documents.current.target.id === f.id
    const card = {
      id: `library-file-${f.id}`,
      title: nameOf(f.path).replace(/\.md$/i, ''),
      meta: changed(f, f.updatedAt),
      menu: fileMenu(f, 'card'),
      onOpen: () => open(f),
      pinned: pinned.has(f.id),
      onPin: () => togglePin(f.id),
      selected: f.id === focus || isOpen,
      trailing: f.shared ? (
        <Globe aria-label={PUBLIC_LINK} className="size-3.5 shrink-0" />
      ) : undefined,
      ...draggable({ kind: 'file', id: f.id, path: f.path }),
    }
    if (kind === 'doc') return <MarkdownCard {...card} file={f} />
    return (
      <LibraryCard
        {...card}
        kind={kind}
        thumb={
          kind === 'image' ? (
            <ImageThumb file={f} wide />
          ) : kind === 'video' ? (
            <VideoThumb file={f} />
          ) : (
            <IconThumb contentType={f.contentType} />
          )
        }
      />
    )
  }

  const crumbs = folder ? folder.split('/') : []
  const empty = entries.length === 0
  return (
    <>
      {(crumbs.length > 0 || !view) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {crumbs.length > 0 && (
            <nav aria-label="Folder" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
              <Hint label="Library">
                <button
                  type="button"
                  onClick={() => setFolder('')}
                  {...dropTarget('')}
                  aria-label="Library"
                  className={cn(
                    'rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground',
                    over === '' && 'bg-primary/15',
                  )}
                >
                  <House aria-hidden className="size-4" />
                </button>
              </Hint>
              {crumbs.map((name, i) => {
                const path = crumbs.slice(0, i + 1).join('/')
                return (
                  <span key={path} className="flex items-center gap-1">
                    <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
                    <button
                      type="button"
                      onClick={() => setFolder(path)}
                      aria-current={path === folder ? 'page' : undefined}
                      {...dropTarget(path)}
                      className={cn(
                        'rounded-md px-1.5 py-0.5 hover:bg-muted',
                        path === folder && 'font-semibold',
                        over === path && 'bg-primary/15',
                      )}
                    >
                      {name}
                    </button>
                  </span>
                )
              })}
            </nav>
          )}
          {!view && (
            <Tabs
              value={sort}
              onValueChange={(v) => chooseSort(v as LibrarySort)}
              className="ml-auto"
            >
              <TabsList aria-label="View">
                <TabsTrigger value="updated">Recent</TabsTrigger>
                <TabsTrigger value="name">Folders</TabsTrigger>
              </TabsList>
            </Tabs>
          )}
        </div>
      )}

      {creating && (
        <NewItem
          kind={creating}
          folder={folder}
          folders={places}
          onCancel={() => setCreating(null)}
          onCreated={async (made) => {
            setCreating(null)
            await reload()
            if (made.kind === 'folder') setFolder(made.path)
            else open(made.file)
          }}
        />
      )}
      {error && <p className="text-sm text-destructive-text">{error}</p>}

      {!cards && pinnedFiles.length > 0 && (
        <section aria-label="Pinned" className="flex flex-col gap-2">
          <h2 className="text-xs font-medium text-muted-foreground">Pinned</h2>
          <Card className="gap-0 divide-y py-0">
            {pinnedFiles.map((f) => fileRow(f, 'pinned', true))}
          </Card>
        </section>
      )}

      <div
        {...dropTarget(folder)}
        className={cn('rounded-xl', over === folder && 'ring-2 ring-primary/40')}
      >
        {cards && !empty ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] gap-4">
            {shownEntries.map((e) =>
              e.kind === 'folder' ? (
                <Fragment key={e.folder.path}>{folderCard(e.folder)}</Fragment>
              ) : (
                <Fragment key={e.file.id}>{fileCard(e.file)}</Fragment>
              ),
            )}
          </div>
        ) : empty ? (
          <EmptyFolder top={!folder} filtered={Boolean(filter && filterOn(filter))} />
        ) : (
          <Card className="gap-0 divide-y py-0">
            {shownEntries.map((e) =>
              e.kind === 'folder' ? folderRow(e.folder, recent) : fileRow(e.file, 'list', recent),
            )}
          </Card>
        )}
      </div>
      {entries.length > limit && (
        <div className="flex flex-col items-center gap-1.5">
          <Button variant="outline" className="rounded-full" onClick={() => setLimit(limit + PAGE)}>
            Load more
          </Button>
          <span className="text-xs text-muted-foreground">
            {limit} of {entries.length}
          </span>
        </div>
      )}
      {!cards && (
        <p className="text-xs text-muted-foreground">
          Drag files and folders onto a folder to move them, or drop files from your computer to
          upload them here.
        </p>
      )}
      {sharing && (
        <ShareDialog
          documentId={sharing.id}
          name={sharing.name}
          about={sharing.about}
          app={sharing.app}
          onClose={() => setSharing(undefined)}
        />
      )}

      {design && (
        <DesignPanel
          folder={design}
          version={designFiles?.reduce((v, f) => (f.updatedAt > v ? f.updatedAt : v), '')}
          libraryLink={false}
          {...(focusBoard && design === focusDesign
            ? {
                board: focusBoard,
                ...(focusScreen !== undefined && Number.isInteger(focusScreen)
                  ? { boardAt: focusScreen }
                  : {}),
              }
            : {})}
          onClose={() => setDesign(undefined)}
          {...(designOptionsOf(design)
            ? { options: optionsIn(tree.files, designOptionsOf(design)!) }
            : {})}
        />
      )}
      {access !== undefined && (
        <FolderAccessDialog
          path={access}
          folder={folders.get(access)}
          rules={rules}
          teammates={teammates ?? []}
          admin={admin}
          onClose={() => setAccess(undefined)}
          onSaved={reload}
        />
      )}
    </>
  )
}

const SORT_KEY = 'brigade.library.sort'

export type LibrarySort = 'name' | 'updated'

/** Recent or Folders: each member's choice, kept in this browser. */
export function useLibrarySort(): [LibrarySort, (sort: LibrarySort) => void] {
  const [sort, setSort] = useState<LibrarySort>('updated')
  useEffect(() => {
    try {
      if (localStorage.getItem(SORT_KEY) === 'name') setSort('name')
    } catch {}
  }, [])
  function chooseSort(next: LibrarySort) {
    setSort(next)
    try {
      localStorage.setItem(SORT_KEY, next)
    } catch {}
  }
  return [sort, chooseSort]
}

/** Recent or Folders as two icons, to sit on a row of tabs. */
export function LibraryViewSwitch({
  view: [sort, chooseSort],
  className,
}: {
  view: [LibrarySort, (sort: LibrarySort) => void]
  className?: string
}) {
  return (
    <Tabs value={sort} onValueChange={(v) => chooseSort(v as LibrarySort)} className={className}>
      <TabsList aria-label="View">
        {/* The tab is the tooltip's trigger, not the other way round: a trigger wrapped in
            the tooltip's would take its data-state and lose the active tab's look. */}
        <Tooltip>
          <TabsTrigger value="updated" aria-label="Recent" asChild>
            <TooltipTrigger>
              <Clock aria-hidden />
            </TooltipTrigger>
          </TabsTrigger>
          <TooltipContent>Recent</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TabsTrigger value="name" aria-label="Folders" asChild>
            <TooltipTrigger>
              <Folder aria-hidden />
            </TooltipTrigger>
          </TabsTrigger>
          <TooltipContent>Folders</TooltipContent>
        </Tooltip>
      </TabsList>
    </Tabs>
  )
}

type Entry = { kind: 'folder'; folder: LibraryFolder } | { kind: 'file'; file: LibraryFile }

/** The designs offered in an options folder ("a/x.options"), in the order offered. */
function optionsIn(files: LibraryFile[], folder: string) {
  const designs = new Set<string>()
  for (const file of files) {
    const design = designFolderOf(file.path)
    if (design && designOptionsOf(design) === folder) designs.add(design)
  }
  return [...designs].sort()
}

/**
 * Everything under the folder, at any depth, newest change first: so a file is found
 * without opening each folder on the way. A design counts as one entry, as of its
 * newest file, unless the folder shown is inside it; the options offered for a
 * design count as one, unless the folder shown is theirs.
 */
function recentIn(
  tree: LibraryTree | undefined,
  folder: string,
  folders: Map<string, LibraryFolder>,
  tools = false,
): Entry[] {
  const under = folder ? `${folder}/` : ''
  const designs = new Map<string, string>()
  const entries: (Entry & { at: string })[] = []
  for (const file of tree?.files ?? []) {
    if (!file.path.startsWith(under)) continue
    // A tool counts as one entry too, for people who have tools.
    const tool = tools ? toolFolderOf(file.path) : undefined
    if (tool && tool.startsWith(under) && tool !== folder) {
      if ((designs.get(tool) ?? '') < file.updatedAt) designs.set(tool, file.updatedAt)
      continue
    }
    const design = designFolderOf(file.path)
    if (design && design.startsWith(under) && design !== folder) {
      const options = designOptionsOf(design)
      const entry = options && options.startsWith(under) && options !== folder ? options : design
      if ((designs.get(entry) ?? '') < file.updatedAt) designs.set(entry, file.updatedAt)
    } else entries.push({ kind: 'file', file, at: file.updatedAt })
  }
  for (const [path, at] of designs)
    entries.push({
      kind: 'folder',
      folder: folders.get(path) ?? { path, explicit: false, restricted: false, grants: [] },
      at,
    })
  return entries.sort((a, b) => b.at.localeCompare(a.at))
}

/** When a folder's newest file changed; '' when it holds none. */
function latestIn(files: LibraryFile[], folder: string) {
  return files
    .filter((f) => f.path.startsWith(`${folder}/`))
    .reduce((v, f) => (f.updatedAt > v ? f.updatedAt : v), '')
}

/** When a folder's newest file changed, as " · 5 minutes ago". */
function updatedIn(files: LibraryFile[], folder: string) {
  const latest = files
    .filter((f) => f.path.startsWith(`${folder}/`))
    .reduce((v, f) => (f.updatedAt > v ? f.updatedAt : v), '')
  return latest ? ` · ${timeAgo(latest)}` : ''
}

function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} tooltip="Actions">
          <Ellipsis aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  )
}

function EmptyFolder({ top, filtered }: { top: boolean; filtered?: boolean }) {
  if (filtered)
    return (
      <Card className="items-center gap-2 border-dashed px-6 py-12 text-center shadow-none">
        <p className="font-semibold">Nothing here matches the filter.</p>
        <p className="text-sm text-muted-foreground">Change the filter to see the other files.</p>
      </Card>
    )
  return (
    <Card className="items-center gap-3 border-dashed px-6 py-12 text-center shadow-none">
      <span
        aria-hidden
        className="flex size-11 items-center justify-center rounded-md bg-primary/15 text-primary"
      >
        {top ? <Library className="size-5" /> : <Upload className="size-5" />}
      </span>
      <p className="font-semibold">{top ? 'The library is empty.' : 'This folder is empty.'}</p>
      <p className="max-w-md text-sm text-muted-foreground">
        {top
          ? 'Add guides, price lists, policies or anything your teammates should know. Drop files here to upload them. Text, PDF and Office files are searchable.'
          : 'Drop files here to upload them, or drag files from another folder.'}
      </p>
    </Card>
  )
}

function Rename({
  path,
  onCancel,
  onSave,
}: {
  path: string
  onCancel: () => void
  onSave: (path: string) => Promise<void>
}) {
  return (
    <form
      className="mx-5 mb-3 flex flex-wrap items-end gap-2 rounded-lg border bg-muted/50 p-3"
      action={(form) => onSave(String(form.get('path') ?? '').trim())}
    >
      <div className="flex flex-1 basis-64 flex-col gap-2">
        <Label htmlFor={`rename-${path}`}>Path</Label>
        <Input
          id={`rename-${path}`}
          name="path"
          defaultValue={path}
          required
          autoFocus
          className="bg-card font-mono text-sm"
        />
      </div>
      <Button type="button" variant="outline" onClick={onCancel}>
        Cancel
      </Button>
      <Button>Save</Button>
    </form>
  )
}

/**
 * A new folder, or a new file named here and written in the editor (Markdown without an extension).
 * Its place is typed with the name: each folder gone into shows as a chip, the
 * folders matching what is typed are offered below, and it starts in the folder shown.
 */
function NewItem({
  kind,
  folder,
  folders,
  onCancel,
  onCreated,
}: {
  kind: 'file' | 'folder'
  folder: string
  /** Every folder a new item can go in. */
  folders: string[]
  onCancel: () => void
  onCreated: (
    made: { kind: 'folder'; path: string } | { kind: 'file'; file: LibraryFile },
  ) => Promise<void>
}) {
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [segments, setSegments] = useState(() => (folder ? folder.split('/') : []))
  const [text, setText] = useState('')
  /** Folders are offered once the member types or goes into one, until Esc or leaving the field. */
  const [offering, setOffering] = useState(false)
  const [active, setActive] = useState(0)
  /** Moved to a folder with the arrows: Enter goes into it rather than creating. */
  const [picked, setPicked] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  const base = segments.join('/')
  const offered = offering ? folderSuggestions(folders, base, text) : []
  // The folder it starts in exists, even when it is not offered (a design's files).
  const known = new Set([
    ...folders,
    ...(folder ? folder.split('/') : []).map((_, i, all) => all.slice(0, i + 1).join('/')),
  ])
  const isNew = (i: number) => !known.has(segments.slice(0, i + 1).join('/'))
  const name = text.trim()
  const named = kind === 'file' && name && !/\.[a-z0-9]+$/i.test(name) ? `${name}.md` : name
  const made = segments.filter((_, i) => isNew(i))

  function show(next: string[], typed: string) {
    setSegments(next)
    setText(typed)
    setOffering(true)
    setActive(0)
    setPicked(false)
    input.current?.focus()
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && offered.length) {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActive((active + step + offered.length) % offered.length)
      setPicked(true)
    } else if (
      offered.length &&
      ((e.key === 'Tab' && !e.shiftKey && text) || (e.key === 'Enter' && picked))
    ) {
      e.preventDefault()
      show([...segments, offered[active]!], '')
    } else if (e.key === 'Backspace' && segments.length && e.currentTarget.selectionEnd === 0) {
      e.preventDefault()
      show(segments.slice(0, -1), text)
    } else if (e.key === 'Escape' && offered.length) {
      e.preventDefault()
      setOffering(false)
    }
  }

  async function create() {
    setBusy(true)
    setError(undefined)
    try {
      if (kind === 'folder') {
        const path = join(base, name)
        await api('/library/folders', { body: { path } })
        await onCreated({ kind: 'folder', path })
      } else {
        const file = await api<LibraryFile>('/library/text', {
          body: { path: join(base, named), text: '' },
        })
        await onCreated({ kind: 'file', file })
      }
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <form action={create} className="flex flex-col gap-4 rounded-xl border bg-card p-5 shadow-sm">
      <div className="flex flex-col gap-2">
        <Label htmlFor="new-name">{kind === 'folder' ? 'Folder name' : 'File name'}</Label>
        <div
          className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input px-3 py-1 font-mono text-sm shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30"
          onClick={() => input.current?.focus()}
        >
          {segments.map((s, i) => (
            <span key={i} className="flex items-center gap-1">
              <Hint label={isNew(i) ? 'New folder: go back to it' : 'Go back to this folder'}>
                <button
                  type="button"
                  onClick={() => show(segments.slice(0, i + 1), '')}
                  className={cn(
                    'rounded-md bg-muted px-2 py-0.5 font-sans hover:bg-accent',
                    isNew(i) && 'border border-dashed border-muted-foreground/50 bg-transparent',
                  )}
                >
                  {s}
                </button>
              </Hint>
              <span className="text-muted-foreground">/</span>
            </span>
          ))}
          <input
            ref={input}
            id="new-name"
            required
            autoFocus
            autoComplete="off"
            role="combobox"
            aria-expanded={offered.length > 0}
            aria-controls="new-name-folders"
            aria-activedescendant={offered.length ? `new-name-folder-${active}` : undefined}
            value={text}
            onChange={(e) => {
              const next = splitTyped(folders, segments, e.target.value)
              show(next.segments, next.text)
            }}
            onKeyDown={onKeyDown}
            onBlur={() => setOffering(false)}
            placeholder={kind === 'folder' ? 'policies' : 'refunds.md'}
            className="h-7 min-w-24 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
          />
        </div>
        {offered.length > 0 && (
          <ul
            id="new-name-folders"
            role="listbox"
            aria-label="Folders"
            className="flex flex-col rounded-md border bg-background p-1 text-sm"
          >
            {offered.map((f, i) => (
              <li
                key={f}
                id={`new-name-folder-${i}`}
                role="option"
                aria-selected={i === active}
                // Keep the field focused: leaving it would close the list before the click.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => show([...segments, f], '')}
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded px-2 py-1.5',
                  i === active && 'bg-accent text-accent-foreground',
                )}
              >
                <Folder className="size-4 text-muted-foreground" aria-hidden />
                <span className="flex-1 truncate">{f}</span>
                {i === active && (
                  <kbd className="rounded border px-1 font-mono text-xs text-muted-foreground">
                    {picked ? 'Enter' : 'Tab'}
                  </kbd>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">
          {name ? (
            <>
              Creates <span className="font-mono text-foreground">{join(base, named)}</span>
              {made.length > 0 &&
                ` and the new folder${made.length === 1 ? '' : 's'} ${made.join(', ')}`}
            </>
          ) : (
            'Type a folder name to go into it, or / after a new one. ⌫ goes back up.'
          )}
        </p>
      </div>
      {error && <p className="text-sm text-destructive-text">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={busy || !name}>
          {kind === 'folder' ? 'Create folder' : 'Create and open'}
        </Button>
      </div>
    </form>
  )
}

/**
 * Which teammates reach a folder. Restricted: only those listed. Otherwise
 * each keeps its library access unless set here. Shows what each ends up with.
 */
function FolderAccessDialog({
  path,
  folder,
  rules,
  teammates,
  admin,
  onClose,
  onSaved,
}: {
  path: string
  folder: LibraryFolder | undefined
  rules: FolderRule[]
  teammates: Teammate[]
  admin: boolean
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [restricted, setRestricted] = useState(folder?.restricted ?? false)
  const [grants, setGrants] = useState<Record<string, LibraryAccess>>(() =>
    Object.fromEntries((folder?.grants ?? []).map((g) => [g.teammateId, g.access])),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  // The rules with this folder's as drafted, to show what each teammate gets.
  const drafted = [...rules.filter((r) => r.path !== path), { path, restricted, grants }]
  const unset = restricted ? 'none' : 'default'

  async function save() {
    setBusy(true)
    setError(undefined)
    try {
      await api('/library/folders/access', {
        method: 'PUT',
        body: {
          path,
          restricted,
          grants: Object.entries(grants).map(([teammateId, access]) => ({ teammateId, access })),
        },
      })
      await onSaved()
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderLock aria-hidden className="size-4" />
            Teammate access to {nameOf(path)}
          </DialogTitle>
          <DialogDescription>
            Applies to <span className="font-mono">{path}/</span> and every folder in it, unless a
            folder inside has its own. Teammates without access don&apos;t see it on their computer
            or in search. People in the workspace always see everything.
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-start justify-between gap-4 rounded-lg border p-3">
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-semibold">Restricted</span>
            <span className="text-xs text-muted-foreground">
              Only the teammates you give access to below reach this folder, including teammates
              added later.
            </span>
          </span>
          <Switch
            checked={restricted}
            disabled={!admin}
            onCheckedChange={setRestricted}
            aria-label="Restricted"
          />
        </label>
        <ul className="flex flex-col divide-y rounded-lg border">
          {teammates.length === 0 && (
            <li className="p-3 text-sm text-muted-foreground">No teammates yet.</li>
          )}
          {teammates.map((t) => {
            const library = t.libraryAccess ?? 'read'
            const effective = folderAccessFor(path, { id: t.id, library }, drafted)
            return (
              <li key={t.id} className="flex flex-wrap items-center gap-3 p-3">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium">{t.name}</span>
                  <span
                    className={cn(
                      'text-xs',
                      effective === 'none' ? 'text-muted-foreground' : 'text-foreground',
                    )}
                  >
                    {ACCESS_LABEL[effective]}
                  </span>
                </span>
                <Select
                  value={grants[t.id] ?? unset}
                  disabled={!admin}
                  onValueChange={(v) =>
                    setGrants((g) => {
                      const next = { ...g }
                      if (v === 'none' || v === 'default') delete next[t.id]
                      else next[t.id] = v as LibraryAccess
                      return next
                    })
                  }
                >
                  <SelectTrigger size="sm" aria-label={`${t.name}'s access to ${path}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {restricted ? (
                      <SelectItem value="none">No access</SelectItem>
                    ) : (
                      <SelectItem value="default">As in the rest of the library</SelectItem>
                    )}
                    <SelectItem value="read">Reads</SelectItem>
                    <SelectItem value="read_write">Reads and saves</SelectItem>
                  </SelectContent>
                </Select>
              </li>
            )
          })}
        </ul>
        {!admin && (
          <p className="text-sm text-muted-foreground">Only admins change teammate access.</p>
        )}
        {error && <p className="text-sm text-destructive-text">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {admin ? 'Cancel' : 'Close'}
          </Button>
          {admin && (
            <Button disabled={busy} onClick={() => void save()}>
              Save access
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
