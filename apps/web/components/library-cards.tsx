'use client'
// The Library's cards: a picture of what each entry holds (a design's thumbnail, a page of a
// document, a checklist, an image, a video's first frame, a folder's first pictures), its name,
// and who changed it when. The menu and the pin show on hover, as on Claude's artifacts.
import type { LibraryFile } from '@brigade/contracts'
import { Ellipsis, Pin } from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { fileIcon } from '@/components/file-icon'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { contentUrl } from '@/lib/library-urls'
import { cn } from '@/lib/utils'

/** What an entry is, for its colour and its label. */
export type CardKind =
  'doc' | 'list' | 'design' | 'app' | 'image' | 'video' | 'folder' | 'memory' | 'file'

export const KIND_LABEL: Record<CardKind, string> = {
  doc: 'Doc',
  list: 'List',
  design: 'Design',
  app: 'App',
  image: 'Image',
  video: 'Video',
  folder: 'Folder',
  memory: 'Memory',
  file: 'File',
}

/** Each kind's colour, from the theme's chart series: tints only. */
export const KIND_COLOR: Record<CardKind, string> = {
  doc: 'var(--chart-4)',
  list: 'var(--chart-1)',
  design: 'var(--chart-2)',
  app: 'color-mix(in oklch, var(--chart-1), var(--chart-4))',
  image: 'var(--chart-5)',
  video: 'var(--chart-5)',
  folder: 'var(--chart-5)',
  memory: 'var(--primary)',
  file: 'var(--chart-5)',
}

export const kindStyle = (kind: CardKind) => ({ '--kind': KIND_COLOR[kind] }) as CSSProperties

/** A file's kind by its type and name; a Markdown file is a list once its text shows checkboxes. */
export function fileKind(file: Pick<LibraryFile, 'contentType' | 'path'>): CardKind {
  if (file.contentType.startsWith('image/')) return 'image'
  if (file.contentType.startsWith('video/')) return 'video'
  if (file.contentType === 'text/markdown' || /\.md$/i.test(file.path)) return 'doc'
  return 'file'
}

export function LibraryCard({
  kind,
  label = KIND_LABEL[kind],
  title,
  meta,
  thumb,
  trailing,
  pinned,
  onPin,
  menu,
  menuLabel,
  onOpen,
  selected,
  className,
  ...rest
}: {
  kind: CardKind
  /** Said first on the meta line; false for none (a folder). */
  label?: string | false
  title: string
  /** The line under the title, after the kind: who, when. */
  meta: ReactNode
  thumb: ReactNode
  /** At the end of the meta line: a globe for a public link, a lock for a restricted folder. */
  trailing?: ReactNode
  pinned?: boolean
  onPin?: () => void
  menu?: ReactNode
  menuLabel?: string
  onOpen: () => void
  selected?: boolean
  className?: string
} & Omit<React.HTMLAttributes<HTMLDivElement>, 'title' | 'onClick'>) {
  return (
    <div
      {...rest}
      style={kindStyle(kind)}
      className={cn(
        'group/card relative flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-card shadow-xs transition [content-visibility:auto] [contain-intrinsic-size:auto_13rem] hover:-translate-y-px hover:shadow-md',
        selected && 'ring-2 ring-primary/50',
        className,
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 flex-col text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span className="relative block h-36 overflow-hidden border-b bg-[color-mix(in_oklch,var(--kind)_13%,var(--card))]">
          {thumb}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5 px-3.5 pt-2.5 pb-3">
          <span className="truncate text-sm font-semibold">{title}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {label && `${label} · `}
              {meta}
            </span>
            {trailing}
          </span>
        </span>
      </button>
      {(menu || onPin) && (
        <div className="absolute top-2 right-2 z-10 flex gap-1">
          {menu && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={menuLabel ?? `Actions for ${title}`}
                  className={cn('size-7 rounded-full bg-popover shadow-xs', REVEAL)}
                >
                  <Ellipsis aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {menu}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onPin && (
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={pinned ? `Unpin ${title}` : `Pin ${title}`}
              aria-pressed={pinned}
              onClick={onPin}
              className={cn(
                'size-7 rounded-full bg-popover shadow-xs',
                pinned ? 'text-primary' : REVEAL,
              )}
            >
              <Pin aria-hidden className={cn(pinned && 'fill-current')} />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

/** Shown while the card is hovered or focused, or its menu is open. */
const REVEAL =
  'opacity-0 transition group-focus-within/card:opacity-100 group-hover/card:opacity-100 data-[state=open]:opacity-100'

/** A sheet rising from the bottom of the picture, as a page seen from above. */
function Sheet({ children, wide, dark }: { children: ReactNode; wide?: boolean; dark?: boolean }) {
  return (
    <span
      className={cn(
        'absolute top-4 -bottom-2 overflow-hidden rounded-t-lg shadow-sm',
        wide ? 'inset-x-[8%]' : 'inset-x-[14%]',
        dark ? 'bg-background' : 'bg-white text-neutral-800',
      )}
    >
      {children}
    </span>
  )
}

/** A picture from the library, or the kind's icon when there is none. */
export function ImageThumb({
  file,
  wide,
  fallback,
}: {
  file?: LibraryFile
  wide?: boolean
  /** Shown without a picture. */
  fallback?: ReactNode
}) {
  if (!file) return <>{fallback ?? <IconThumb />}</>
  return (
    <Sheet wide={wide}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a library file through the API */}
      <img
        src={contentUrl(file.id)}
        alt=""
        loading="lazy"
        className="size-full object-cover object-top-left"
      />
    </Sheet>
  )
}

export function VideoThumb({ file }: { file: LibraryFile }) {
  return (
    <Sheet wide dark>
      <video
        src={`${contentUrl(file.id, false, file.updatedAt)}#t=0.5`}
        muted
        playsInline
        preload="metadata"
        className="size-full object-cover"
      />
      <span className="absolute inset-0 grid place-items-center">
        <span className="grid size-8 place-items-center rounded-full bg-black/55 text-white">
          <svg viewBox="0 0 24 24" className="size-3.5 fill-current" aria-hidden>
            <path d="M7 4v16l13-8z" />
          </svg>
        </span>
      </span>
    </Sheet>
  )
}

export function IconThumb({
  contentType,
  icon,
}: {
  contentType?: string
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
}) {
  const Icon = icon ?? fileIcon(contentType ?? 'application/octet-stream')
  return (
    <span className="absolute inset-0 grid place-items-center text-[var(--kind)]">
      <Icon aria-hidden className="size-9 stroke-[1.5]" />
    </span>
  )
}

/** Up to four pictures of what a folder holds; dashed places for the rest. */
export function FolderThumb({ pictures }: { pictures: LibraryFile[] }) {
  return (
    <span className="absolute inset-x-3.5 top-3.5 -bottom-px grid grid-cols-2 grid-rows-2 gap-2">
      {[0, 1, 2, 3].map((i) =>
        pictures[i] ? (
          <span key={i} className="overflow-hidden rounded-lg border bg-muted">
            {/* eslint-disable-next-line @next/next/no-img-element -- a library file through the API */}
            <img
              src={contentUrl(pictures[i]!.id)}
              alt=""
              loading="lazy"
              className="size-full object-cover object-top-left"
            />
          </span>
        ) : (
          <span key={i} className="rounded-lg border-[1.5px] border-dashed" />
        ),
      )}
    </span>
  )
}

const texts = new Map<string, string>()

/** How much of a file a card reads: enough for its first lines, whatever the file's size. */
const START_BYTES = 4096

/**
 * The first START_BYTES of a file: asked for as a range, and the read stopped there in case the
 * answer is the whole file.
 */
async function readStart(url: string, size: number, signal: AbortSignal) {
  if (size === 0) return ''
  const response = await fetch(url, {
    credentials: 'include',
    // A range only past it: one of a smaller file, an empty one above all, can be refused (416).
    ...(size > START_BYTES && { headers: { Range: `bytes=0-${START_BYTES - 1}` } }),
    signal,
  })
  if (!response.ok || !response.body) return ''
  const reader = response.body.getReader()
  const bytes = new Uint8Array(START_BYTES)
  let read = 0
  while (read < START_BYTES) {
    const { done, value } = await reader.read()
    if (done) break
    const take = value.subarray(0, START_BYTES - read)
    bytes.set(take, read)
    read += take.length
  }
  void reader.cancel().catch(() => {})
  // A character cut at the end decodes as one replacement mark, past what the card shows.
  return new TextDecoder().decode(bytes.subarray(0, read))
}

/** The start of a Markdown file, read once it nears the screen, kept for the session. */
function useTextStart(file: LibraryFile) {
  const key = `${file.id}:${file.updatedAt}`
  const [text, setText] = useState(() => texts.get(key))
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (texts.has(key)) return setText(texts.get(key))
    const node = ref.current
    if (!node) return
    let live = true
    // Stopped when the card goes: a long list of cards scrolled past leaves no reads behind.
    const reading = new AbortController()
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        seen.disconnect()
        readStart(contentUrl(file.id), file.size, reading.signal)
          .then((t) => {
            const start = t.slice(0, 1200)
            texts.set(key, start)
            if (live) setText(start)
          })
          .catch(() => {})
      },
      { rootMargin: '200px' },
    )
    seen.observe(node)
    return () => {
      live = false
      seen.disconnect()
      reading.abort()
    }
  }, [key, file.id, file.size])
  return { text, ref }
}

/** Whether a Markdown text is a checklist: most of its lines are boxes. */
export const isChecklist = (text: string) => /^\s*[-*] \[[ xX]\]/m.test(text)

/** A document's first lines, or a list's first boxes, on a page. */
export function TextThumb({
  file,
  title,
  onKind,
}: {
  file: LibraryFile
  title: string
  /** Once read: a list or a doc. */
  onKind?: (kind: 'doc' | 'list') => void
}) {
  const { text, ref } = useTextStart(file)
  const list = text !== undefined && isChecklist(text)
  useEffect(() => {
    if (text !== undefined) onKind?.(list ? 'list' : 'doc')
  }, [text, list, onKind])
  const lines = (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const heading = lines.find((l) => l.startsWith('# '))?.slice(2) ?? title
  const body = lines.filter((l) => !l.startsWith('#') && !/^[-*_]{3,}$/.test(l))
  return (
    <Sheet>
      <span ref={ref} className="flex h-full flex-col gap-1 overflow-hidden px-3.5 py-3">
        <span className="line-clamp-2 text-[11px] leading-tight font-extrabold tracking-tight text-neutral-950">
          {heading}
        </span>
        {text === undefined
          ? [90, 100, 70, 85].map((w, i) => (
              <span
                key={i}
                className="h-1 rounded-full bg-neutral-200"
                style={{ width: `${w}%` }}
              />
            ))
          : list
            ? body
                .filter((l) => /^[-*] \[[ xX]\]/.test(l))
                .slice(0, 6)
                .map((l, i) => {
                  const done = /^[-*] \[[xX]\]/.test(l)
                  return (
                    <span key={i} className="flex items-center gap-1.5 text-[7.5px] leading-tight">
                      <span
                        className={cn(
                          'size-[7px] shrink-0 rounded-[2px] border',
                          done ? 'border-transparent bg-emerald-500' : 'border-neutral-400',
                        )}
                      />
                      <span className={cn('truncate', done && 'text-neutral-400 line-through')}>
                        {plain(l.replace(/^[-*] \[[ xX]\]\s*/, ''))}
                      </span>
                    </span>
                  )
                })
            : body.slice(0, 5).map((l, i) => (
                <span key={i} className="line-clamp-2 text-[7px] leading-snug text-neutral-600">
                  {plain(l)}
                </span>
              ))}
      </span>
    </Sheet>
  )
}

/** Markdown as plain words: no marks, links as their text, hidden markers gone. */
const plain = (line: string) =>
  line
    .replace(/<!--.*?-->/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[-*+>]\s+|^\d+\.\s+/g, '')
    .replace(/[*_`~]/g, '')
    .replace(/\\$/, '')

/** A Markdown file's card: a doc, or a list once its text shows boxes. */
export function MarkdownCard({
  file,
  ...card
}: { file: LibraryFile } & Omit<Parameters<typeof LibraryCard>[0], 'kind' | 'thumb'>) {
  const [kind, setKind] = useState<'doc' | 'list'>(() => {
    const text = texts.get(`${file.id}:${file.updatedAt}`)
    return text !== undefined && isChecklist(text) ? 'list' : 'doc'
  })
  return (
    <LibraryCard
      {...card}
      kind={kind}
      thumb={<TextThumb file={file} title={card.title} onKind={setKind} />}
    />
  )
}
