'use client'
// Files for a message: picked, dropped or pasted into the composer, uploaded
// right away, and sent with the message by their ids. In the thread, the files
// a message came with show under it: images, videos and audio open over the page,
// other files in the file panel.
import {
  ATTACHMENTS_PER_MESSAGE,
  UPLOAD_FILE_MAX,
  type AttachmentInfo,
  type MessageAttachment,
} from '@brigade/contracts'
import {
  ArrowRightLeft,
  AudioLines,
  Ban,
  Check,
  CircleDot,
  Cloud,
  FileText,
  Laptop,
  Paperclip,
  Play,
  Plus,
  X,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type ReactNode,
} from 'react'
import { EffortBars, type EffortPick, EffortSlider, effortShown } from '@/components/effort'
import { MODEL_LIST, ModelLine, ModelList, type ModelPick } from '@/components/thread-model'
import { useFileLinks } from '@/components/file-links'
import { RenewingAudio, RenewingVideo } from '@/components/renewing-media'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { api, attachmentUrl, uploadAttachment } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Hint } from '@/components/ui/tooltip'

const IMAGE = /^image\/(png|jpeg|gif|webp)$/
const VIDEO = /^video\/(mp4|webm|quicktime)$/
// Browsers name some files by older types (x-m4a, x-wav) before the API records its own.
const AUDIO = /^audio\/(mpeg|mp3|mp4|x-m4a|aac|wav|x-wav|wave|ogg|webm|flac|x-flac)$/

export type Media = { name: string; src: string; kind: 'image' | 'video' | 'audio' }

/** How a file of this type shows over the page, if it does. */
export const mediaKind = (contentType: string): Media['kind'] | undefined =>
  IMAGE.test(contentType)
    ? 'image'
    : VIDEO.test(contentType)
      ? 'video'
      : AUDIO.test(contentType)
        ? 'audio'
        : undefined

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`
}

export type Upload = {
  key: string
  name: string
  size: number
  /** 0 to 1 while uploading. */
  progress: number
  info?: AttachmentInfo
  error?: string
  controller: AbortController
  /** An image's, video's or audio's own bytes, shown before it finishes uploading (an object URL). */
  preview?: string
  media?: Media['kind']
}

/** The files of a message being written, outside the box: uploads go on while it is closed. */
type UploadDraft = {
  list: Upload[]
  listeners: Set<() => void>
  count: number
}

/** The files of each thread's reply, by thread: opening another thread keeps them, like its text. */
const drafts = new Map<string, UploadDraft>()

const newDraft = (): UploadDraft => ({ list: [], listeners: new Set(), count: 0 })

/**
 * The files of the message being written: each uploads as soon as it is added. With a
 * `draftKey` (a thread's id), they stay when the box closes and are back when it opens again.
 */
export function useUploads(draftKey?: string) {
  // The thread's files kept from before, else new ones, kept once there are some.
  const kept = useRef<{ key?: string; draft: UploadDraft }>(null)
  if (!kept.current || kept.current.key !== draftKey)
    kept.current = { key: draftKey, draft: (draftKey && drafts.get(draftKey)) || newDraft() }
  const draft = kept.current.draft
  const uploads = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        draft.listeners.add(listener)
        return () => {
          draft.listeners.delete(listener)
        }
      },
      [draft],
    ),
    () => draft.list,
    () => draft.list,
  )
  const commit = useCallback(
    (next: Upload[]) => {
      draft.list = next
      // An empty one is let go; the next file starts it again.
      if (draftKey && !next.length && drafts.get(draftKey) === draft) drafts.delete(draftKey)
      else if (draftKey && next.length) drafts.set(draftKey, draft)
      for (const listener of draft.listeners) listener()
    },
    [draft, draftKey],
  )
  const update = useCallback(
    (key: string, change: Partial<Upload>) =>
      commit(draft.list.map((u) => (u.key === key ? { ...u, ...change } : u))),
    [draft, commit],
  )

  /** Add files to the message; returns their keys, in order. */
  const add = useCallback(
    (files: Iterable<File>) => {
      const keys: string[] = []
      for (const file of files) {
        const key = `${Date.now()}-${draft.count++}`
        keys.push(key)
        const upload: Upload = {
          key,
          name: file.name || 'Pasted file',
          size: file.size,
          progress: 0,
          controller: new AbortController(),
          ...(mediaKind(file.type)
            ? { preview: URL.createObjectURL(file), media: mediaKind(file.type) }
            : {}),
        }
        const error =
          draft.list.filter((u) => !u.error).length >= ATTACHMENTS_PER_MESSAGE
            ? `A message takes up to ${ATTACHMENTS_PER_MESSAGE} files`
            : file.size > UPLOAD_FILE_MAX
              ? 'Larger than 500 MB'
              : undefined
        commit([...draft.list, error ? { ...upload, error } : upload])
        if (error) continue
        uploadAttachment(file, (progress) => update(key, { progress }), upload.controller.signal)
          .then((info) => update(key, { info, progress: 1 }))
          .catch((e: Error) => {
            if (e.name !== 'AbortError') update(key, { error: e.message })
          })
      }
      return keys
    },
    [draft, commit, update],
  )

  /** Take a file off the message; one already uploaded is deleted. */
  const remove = useCallback(
    (key: string) => {
      const upload = draft.list.find((u) => u.key === key)
      upload?.controller.abort()
      if (upload?.preview) URL.revokeObjectURL(upload.preview)
      if (upload?.info)
        void api(`/attachments/${upload.info.id}`, { method: 'DELETE' }).catch(() => undefined)
      commit(draft.list.filter((u) => u.key !== key))
    },
    [draft, commit],
  )

  /** After sending: the files went with the message. */
  const clear = useCallback(() => {
    for (const u of draft.list) if (u.preview) URL.revokeObjectURL(u.preview)
    commit([])
  }, [draft, commit])

  /**
   * Sending in the background: the files leave the box at once, and `put` brings them back to
   * one should the message not go; `done` lets their previews go once it has.
   */
  const take = useCallback(() => {
    const taken = draft.list
    commit([])
    return {
      uploads: taken,
      done: () => {
        for (const u of taken) if (u.preview) URL.revokeObjectURL(u.preview)
      },
    }
  }, [draft, commit])

  /** Files taken from a box (`take`) that has gone since, back on this one. */
  const put = useCallback(
    (uploads: Upload[]) => commit([...draft.list, ...uploads]),
    [draft, commit],
  )

  // Leaving the page with files still on a message no thread keeps: let their previews go.
  useEffect(
    () => () => {
      if (draftKey) return
      for (const u of draft.list) if (u.preview) URL.revokeObjectURL(u.preview)
    },
    [draft, draftKey],
  )

  return {
    uploads,
    add,
    remove,
    clear,
    take,
    put,
    ids: uploads.flatMap((u) => (u.info ? [u.info.id] : [])),
    /** Still uploading: the message waits. */
    busy: uploads.some((u) => !u.info && !u.error),
    /** A file that failed: remove it before sending. */
    failed: uploads.some((u) => u.error),
  }
}

/**
 * Drag files onto the composer's frame, or paste them. Paste is caught before
 * the editor sees it, so a pasted screenshot becomes a file, not nothing.
 */
export function useFileDrop(add: (files: File[]) => void, enabled = true) {
  const [dragging, setDragging] = useState(false)
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files')
  return {
    dragging,
    props: enabled
      ? {
          onDragOver: (e: DragEvent) => {
            if (!hasFiles(e)) return
            e.preventDefault()
            setDragging(true)
          },
          onDragLeave: (e: DragEvent) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
          },
          onDrop: (e: DragEvent) => {
            if (!hasFiles(e)) return
            e.preventDefault()
            setDragging(false)
            add([...e.dataTransfer.files])
          },
          onPasteCapture: (e: React.ClipboardEvent) => {
            const files = [...e.clipboardData.files]
            if (files.length === 0) return
            e.preventDefault()
            e.stopPropagation()
            add(files)
          },
        }
      : {},
  }
}

/** A computer a thread can continue on, for the + menu's Continue on…. */
export type MoveTarget = {
  id: string
  name: string
  cloud: boolean
  /** Where the thread runs now: shown checked, not to pick. */
  current?: boolean
  /** Why it cannot be picked (no account there), if so. */
  unavailable?: string
  /** Offline: picked, the message goes once it is back. */
  offline?: boolean
}

/** A setting the + menu offers, such as where a new thread runs: one submenu, one pick. */
export type ComposerSetting = {
  id: string
  label: string
  icon: ReactNode
  value: string | undefined
  options: { id: string; label: string; detail?: string; icon?: ReactNode }[]
  onPick: (id: string) => void
}

/** A computer's icon: a laptop for a member's machine, a cloud for the cloud computer. */
export function ComputerIcon({ cloud, className }: { cloud: boolean; className?: string }) {
  return cloud ? (
    <Cloud aria-hidden className={className} />
  ) : (
    <Laptop aria-hidden className={className} />
  )
}

/**
 * The composer's +, like Claude's: attach files, teach the teammate a task by
 * recording it on its computer, continue the thread on another computer, or
 * change its teammate's model or how hard its teammates think, or settings rarely changed (where a new
 * thread runs, on which account). `teach` is unset where teaching is not
 * offered (phones), and a reason where it is not possible yet; `move` is unset
 * where the thread cannot move.
 */
export function ComposerMenu({
  onFiles,
  teach,
  move,
  settings = [],
  model,
  effort,
  effortLater,
}: {
  onFiles: (files: File[]) => void
  teach?: (() => void) | string
  move?: { targets: MoveTarget[]; onPick: (target: MoveTarget) => void }
  settings?: ComposerSetting[]
  /** The harness and model the thread runs its teammate on (thread-model.tsx). */
  model?: ModelPick
  effort?: EffortPick
  /** A turn is running: a new effort waits for the next one. */
  effortLater?: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  // A computer picked: the cursor goes to the message, not back to the +.
  const picked = useRef(false)
  // Effort turns the menu itself into its slider: no second layer opening as the menu
  // closes, which closed again with it in some browsers.
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<'menu' | 'effort' | 'model'>('menu')
  const shown = effort ? effortShown(effort) : undefined
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          // Back to the list for next time, once the menu has faded out.
          if (!next) setTimeout(() => setView('menu'), 200)
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="rounded-full [&_svg:not([class*='size-'])]:size-5"
            aria-label="Add files and more"
            tooltip="Add files and more"
          >
            <Plus aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="top"
          className={cn(
            'min-w-52',
            view === 'effort' && 'rounded-xl p-3.5',
            view === 'model' && MODEL_LIST,
          )}
          onCloseAutoFocus={(e) => {
            if (!picked.current) return
            picked.current = false
            e.preventDefault()
          }}
        >
          {view === 'model' && model ? (
            <ModelList
              model={model}
              onPicked={() => {
                picked.current = true
              }}
            />
          ) : view === 'effort' && effort ? (
            <EffortSlider effort={effort} autoFocus {...(effortLater ? { later: true } : {})} />
          ) : (
            <>
              <DropdownMenuItem onSelect={() => input.current?.click()}>
                <Paperclip aria-hidden />
                Attach files
              </DropdownMenuItem>
              {teach !== undefined && (
                <DropdownMenuItem
                  disabled={typeof teach === 'string'}
                  onSelect={() => typeof teach === 'function' && teach()}
                  className="items-start"
                >
                  <CircleDot aria-hidden className="mt-0.5 text-destructive-text" />
                  <span className="flex flex-col">
                    Teach a task
                    {typeof teach === 'string' && (
                      <span className="text-xs text-muted-foreground">{teach}</span>
                    )}
                  </span>
                </DropdownMenuItem>
              )}
              {move && move.targets.length > 1 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <ArrowRightLeft aria-hidden />
                      Continue on…
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="min-w-56">
                      {move.targets.map((target) => (
                        <DropdownMenuItem
                          key={target.id}
                          disabled={target.current || !!target.unavailable}
                          onSelect={() => {
                            picked.current = true
                            move.onPick(target)
                          }}
                        >
                          <ComputerIcon cloud={target.cloud} />
                          <span className="min-w-0 flex-1 truncate">{target.name}</span>
                          {target.current ? (
                            <Check aria-label="Runs here now" className="ml-auto" />
                          ) : (
                            (target.unavailable || target.offline) && (
                              <span className="ml-auto text-xs text-muted-foreground">
                                {target.unavailable ?? 'Offline'}
                              </span>
                            )
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                </>
              )}
              {settings.length > 0 && <DropdownMenuSeparator />}
              {settings.map((setting) => (
                <DropdownMenuSub key={setting.id}>
                  <DropdownMenuSubTrigger>
                    {setting.icon}
                    {setting.label}
                    <span className="ml-auto max-w-32 truncate pl-3 text-xs text-muted-foreground">
                      {setting.options.find((o) => o.id === setting.value)?.label}
                    </span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-w-80 min-w-56">
                    {setting.options.map((option) => (
                      <DropdownMenuItem
                        key={option.id}
                        onSelect={() => {
                          picked.current = true
                          setting.onPick(option.id)
                        }}
                      >
                        {option.icon}
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">{option.label}</span>
                          {option.detail && (
                            <span className="truncate text-xs text-muted-foreground">
                              {option.detail}
                            </span>
                          )}
                        </span>
                        {option.id === setting.value && (
                          <Check aria-label="Picked" className="ml-auto" />
                        )}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ))}
              {model && (
                <>
                  {!(move && move.targets.length > 1) && settings.length === 0 && (
                    <DropdownMenuSeparator />
                  )}
                  <ModelLine model={model} onOpen={() => setView('model')} />
                </>
              )}
              {effort && (
                <>
                  {!(move && move.targets.length > 1) && settings.length === 0 && !model && (
                    <DropdownMenuSeparator />
                  )}
                  <DropdownMenuItem
                    onSelect={(e) => {
                      // Stay open: the slider takes the menu's place.
                      e.preventDefault()
                      setView('effort')
                    }}
                  >
                    <EffortBars
                      index={shown?.index ?? -1}
                      count={shown?.count}
                      className="mr-0.5"
                    />
                    Effort
                    <span className="ml-auto pl-3 text-xs text-muted-foreground">
                      {shown?.at.label}
                    </span>
                  </DropdownMenuItem>
                </>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) onFiles([...e.target.files])
          e.target.value = ''
        }}
      />
    </>
  )
}

/** What kind of file, from its name: "PDF", "ZIP"; empty when it has no extension. */
const extension = (name: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toUpperCase() ?? ''

/**
 * The files of the message being written, as tiles like Claude's: an image or video
 * shows itself and opens larger on a click (Esc closes it), audio opens a player there too,
 * any other file its name and kind.
 */
export function UploadList({
  uploads,
  onRemove,
}: {
  uploads: ReturnType<typeof useUploads>['uploads']
  onRemove: (key: string) => void
}) {
  const [viewing, setViewing] = useState<Media>()
  if (uploads.length === 0) return null
  return (
    <>
      <ul className="flex flex-wrap gap-2 px-1 pt-1" aria-label="Attached files">
        {uploads.map((u) => {
          const kind = u.media ?? (u.info && mediaKind(u.info.contentType))
          const src = u.preview ?? (u.info && kind ? attachmentUrl(u.info.id) : undefined)
          return (
            <li
              key={u.key}
              className={cn(
                'group relative size-24 shrink-0 overflow-hidden rounded-lg border bg-muted/40 text-xs',
                u.error && 'border-destructive/40',
              )}
            >
              {src && kind && !u.error ? (
                <Hint label={u.name}>
                  <button
                    type="button"
                    className={cn(
                      'relative block size-full',
                      kind === 'audio' ? 'cursor-pointer' : 'cursor-zoom-in',
                    )}
                    onClick={() => setViewing({ name: u.name, src, kind })}
                    aria-label={`Preview ${u.name}`}
                  >
                    <Thumbnail src={src} kind={kind} name={u.name} />
                  </button>
                </Hint>
              ) : (
                <div className="flex size-full flex-col justify-between gap-1 p-2" title={u.name}>
                  <span className="line-clamp-3 font-medium break-all">{u.name}</span>
                  {u.error ? (
                    <span className="line-clamp-2 text-destructive-text">{u.error}</span>
                  ) : (
                    <span className="flex items-center gap-1">
                      {extension(u.name) ? (
                        <span className="rounded bg-secondary px-1 font-mono text-[0.625rem] text-muted-foreground">
                          {extension(u.name)}
                        </span>
                      ) : (
                        <FileText aria-hidden className="size-3.5 text-muted-foreground" />
                      )}
                      <span className="truncate text-muted-foreground">
                        {u.info ? fileSize(u.size) : `${Math.round(u.progress * 100)}%`}
                      </span>
                    </span>
                  )}
                </div>
              )}
              <Button
                type="button"
                variant="secondary"
                size="icon-xs"
                onClick={() => onRemove(u.key)}
                aria-label={`Remove ${u.name}`}
                className="absolute top-1 right-1 rounded-full shadow-sm [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100"
              >
                <X aria-hidden />
              </Button>
              {!u.info && !u.error && (
                <span
                  aria-hidden
                  className="absolute bottom-0 left-0 h-0.5 bg-primary transition-[width]"
                  style={{ width: `${u.progress * 100}%` }}
                />
              )}
            </li>
          )
        })}
      </ul>
      <MediaPreview media={viewing} onClose={() => setViewing(undefined)} />
    </>
  )
}

/**
 * An image or a video's first frame, filling its tile; a video has a play mark. Audio
 * shows a sound mark, and in a large tile its name.
 */
export function Thumbnail({
  src,
  kind,
  name,
  small = false,
}: {
  src: string
  kind: Media['kind']
  name?: string
  small?: boolean
}) {
  if (kind === 'audio')
    return (
      <span className="flex size-full flex-col items-center justify-center gap-1 bg-secondary p-2 text-muted-foreground">
        <AudioLines aria-hidden className={small ? 'size-4' : 'size-6'} />
        {!small && name && (
          <span className="line-clamp-2 w-full text-center text-[0.625rem] break-all">{name}</span>
        )}
      </span>
    )
  if (kind === 'image')
    // eslint-disable-next-line @next/next/no-img-element
    return <img data-chat-image src={src} alt="" className="size-full object-cover" />
  return (
    <>
      {/* #t=0.1 makes Safari draw a frame instead of a blank box. */}
      <video
        src={`${src}#t=0.1`}
        muted
        playsInline
        preload="metadata"
        className="pointer-events-none size-full object-cover"
      />
      <span className="absolute inset-0 grid place-items-center">
        <span
          className={cn(
            'grid place-items-center rounded-full bg-black/60 text-white',
            small ? 'size-4' : 'size-6',
          )}
        >
          <Play aria-hidden className={cn('fill-current', small ? 'size-2' : 'size-3')} />
        </span>
      </span>
    </>
  )
}

/**
 * An image or a video at full size over the page, or audio in a player; Esc, a click outside
 * or × closes it.
 */
export function MediaPreview({
  media,
  onClose,
  unavailable = 'This image can’t be shown: it is no longer on the computer, or outside the teammate’s folder.',
}: {
  media?: Media
  onClose: () => void
  /** Why an image that does not load is missing. */
  unavailable?: string
}) {
  // The src that failed to load: a file gone from the computer, or one it does not show.
  const [failed, setFailed] = useState<string>()
  return (
    <Dialog open={!!media} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="block w-auto max-w-none overflow-hidden p-0 sm:max-w-none"
      >
        <DialogTitle className="sr-only">{media?.name}</DialogTitle>
        <DialogClose asChild>
          <Button
            variant="secondary"
            size="icon-sm"
            aria-label="Close"
            tooltip="Close (Esc)"
            className="absolute top-2 right-2 rounded-full shadow-md"
          >
            <X aria-hidden />
          </Button>
        </DialogClose>
        {media?.kind === 'image' &&
          (failed === media.src ? (
            <p className="flex items-center gap-2 py-6 pr-14 pl-6 text-sm text-muted-foreground">
              <Ban aria-hidden className="size-4 shrink-0" />
              {unavailable}
            </p>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={media.src}
              alt={media.name}
              onError={() => setFailed(media.src)}
              className="max-h-[calc(100vh-4rem)] max-w-[calc(100vw-4rem)] object-contain"
            />
          ))}
        {media?.kind === 'video' && (
          <RenewingVideo
            src={media.src}
            aria-label={media.name}
            controls
            autoPlay
            playsInline
            className="max-h-[calc(100vh-4rem)] max-w-[calc(100vw-4rem)] bg-black"
          />
        )}
        {media?.kind === 'audio' && (
          <div className="flex w-[min(28rem,calc(100vw-4rem))] flex-col gap-3 p-4">
            <p className="flex min-w-0 items-center gap-2 pr-10 text-sm font-medium">
              <AudioLines aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate" title={media.name}>
                {media.name}
              </span>
            </p>
            <RenewingAudio
              src={media.src}
              aria-label={media.name}
              controls
              autoPlay
              className="w-full"
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * The files of a message whose thread is starting (components/pending-thread.tsx), as
 * MessageAttachments will show them once it has: from this browser's own copies.
 */
export function SentAttachments({
  uploads,
  className,
}: {
  uploads: Pick<Upload, 'key' | 'name' | 'size' | 'preview' | 'media'>[]
  className?: string
}) {
  return (
    <ul className={cn('flex flex-wrap gap-2', className)} aria-label="Attached files">
      {uploads.map((u) => (
        <li
          key={u.key}
          className="flex max-w-64 items-center gap-2 rounded-lg border bg-card py-1.5 pr-3 pl-2 text-xs"
          title={u.name}
        >
          {u.preview && u.media ? (
            <span className="relative size-8 shrink-0 overflow-hidden rounded">
              <Thumbnail src={u.preview} kind={u.media} small />
            </span>
          ) : (
            <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="flex min-w-0 flex-col text-left">
            <span className="truncate font-medium">{u.name}</span>
            <span className="truncate text-muted-foreground">{fileSize(u.size)}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * The files a message came with, under it: an image, video or audio opens over the page
 * like in the composer, any other file in the file panel.
 */
export function MessageAttachments({
  attachments,
  className,
}: {
  attachments: MessageAttachment[]
  className?: string
}) {
  const links = useFileLinks()
  const [viewing, setViewing] = useState<Media>()
  return (
    <>
      <ul className={cn('flex flex-wrap gap-2', className)} aria-label="Attached files">
        {attachments.map((a) => {
          const kind = a.status === 'ready' ? mediaKind(a.contentType) : undefined
          const body = (
            <>
              {kind ? (
                <span className="relative size-8 shrink-0 overflow-hidden rounded">
                  <Thumbnail src={attachmentUrl(a.id)} kind={kind} small />
                </span>
              ) : a.status === 'ready' ? (
                <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <Ban aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="flex min-w-0 flex-col text-left">
                <span className="truncate font-medium">{a.name}</span>
                <span className="truncate text-muted-foreground">
                  {a.status === 'ready' ? fileSize(a.size) : (a.note ?? 'Not kept')}
                </span>
              </span>
            </>
          )
          const chip =
            'flex max-w-64 items-center gap-2 rounded-lg border bg-card py-1.5 pr-3 pl-2 text-xs'
          return (
            <li key={a.id} data-chat-path={a.status === 'ready' ? a.path : undefined}>
              {a.status !== 'ready' ? (
                <Hint label={a.note}>
                  <span className={cn(chip, 'opacity-70')}>{body}</span>
                </Hint>
              ) : kind ? (
                <Hint label={a.name}>
                  <button
                    type="button"
                    className={cn(
                      chip,
                      kind === 'audio' ? 'cursor-pointer' : 'cursor-zoom-in',
                      'hover:border-ring',
                    )}
                    onClick={() => setViewing({ name: a.name, src: attachmentUrl(a.id), kind })}
                    aria-label={`Preview ${a.name}`}
                  >
                    {body}
                  </button>
                </Hint>
              ) : links ? (
                <Hint label={a.path}>
                  <button
                    type="button"
                    className={cn(chip, 'hover:border-ring')}
                    onClick={() => links.open({ path: a.path })}
                  >
                    {body}
                  </button>
                </Hint>
              ) : (
                <a href={attachmentUrl(a.id)} target="_blank" rel="noreferrer" className={chip}>
                  {body}
                </a>
              )}
            </li>
          )
        })}
      </ul>
      <MediaPreview media={viewing} onClose={() => setViewing(undefined)} />
    </>
  )
}
