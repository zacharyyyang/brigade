'use client'
// Markdown in the thread: teammates' replies, thinking and questions. Raw HTML
// is never rendered (react-markdown escapes it), remote images are not loaded
// (a link instead), an image in a teammate's folder shows inline for `![](path)`
// (opening full size on click) and opens over the page from a link,
// mentions a teammate echoes back show as chips (a video or a sound of the library
// also plays under its paragraph), and code blocks are highlighted
// (highlight.js's common languages: JSON, YAML, XML/HTML, CSS, JS/TS, Python,
// shell, SQL, diff and more; colors in globals.css).
import {
  DESIGN_THUMBNAIL,
  designName,
  MENTION_KINDS,
  STORED_FILE,
  STORED_FILE_NAME,
  type LibraryFile,
  type MentionKind,
} from '@brigade/contracts'
import { Check, Copy, ImageIcon, Monitor } from 'lucide-react'
import {
  createContext,
  memo,
  useContext,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'
import { MediaPreview } from '@/components/attachments'
import { MermaidDiagram } from '@/components/mermaid-diagram'
import { ImageActions } from '@/components/image-actions'
import { useRenewingMedia } from '@/hooks/use-renewing-media'
import {
  FileLinksProvider,
  looksLikeFile,
  relativeFile,
  useFileLinks,
} from '@/components/file-links'
import { MentionChip, MentionIcon, MessageText } from '@/components/mention'
import { Hint } from '@/components/ui/tooltip'
import { storedFileUrl, threadImageUrl, useApi } from '@/lib/api'
import { API_URL } from '@/lib/config'
import { playedFiles, type PlayedFile } from '@/lib/played-files'
import { cn } from '@/lib/utils'

const MENTION_HREF = new RegExp(`^(${MENTION_KINDS.join('|')}):([^\\s]+)$`)
/** `@[Label](kind:id)` is a link once its `@` goes: the link renderer turns it into a chip. */
const MENTION = new RegExp(
  `@\\[([^\\]\\n]+)\\]\\(((?:${MENTION_KINDS.join('|')}):[^)\\s]+)\\)`,
  'g',
)

const urlTransform = (url: string) => (MENTION_HREF.test(url) ? url : defaultUrlTransform(url))

/** The plain text inside rendered children, for copying a code block. */
function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object' && 'props' in node)
    return textOf((node.props as { children?: ReactNode }).children)
  return ''
}

// A streaming reply can contain a closing fence supplied by closeOpenMarkdown.
// Wait for the real message to finish before parsing a diagram.
const Streaming = createContext(false)

function CodeBlock({ children, ...props }: ComponentProps<'pre'>) {
  const [copied, setCopied] = useState(false)
  const code = (Array.isArray(children) ? children[0] : children) as
    { props?: { className?: string } } | undefined
  const language = code?.props?.className?.match(/language-([\w+-]+)/)?.[1]
  const streaming = useContext(Streaming)
  if (language?.toLowerCase() === 'mermaid') {
    if (streaming)
      return (
        <div role="status" className="my-3 rounded-lg bg-muted p-4 text-sm text-muted-foreground">
          Receiving Mermaid diagram…
        </div>
      )
    const source = textOf(children).replace(/\n$/, '')
    return <MermaidDiagram key={source} source={source} />
  }
  return (
    <div className="group/code relative my-3 first:mt-0 last:mb-0">
      {language && (
        <span
          data-code-language
          className="absolute top-2 left-3 font-mono text-[0.6875rem] text-muted-foreground uppercase"
        >
          {language}
        </span>
      )}
      <Hint label={copied ? 'Copied' : 'Copy'}>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(textOf(children).replace(/\n$/, '')).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className="absolute top-1.5 right-1.5 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity group-hover/code:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100"
          aria-label={copied ? 'Copied' : 'Copy code'}
        >
          {copied ? (
            <Check className="size-3.5" aria-hidden />
          ) : (
            <Copy className="size-3.5" aria-hidden />
          )}
        </button>
      </Hint>
      <pre
        {...props}
        data-look="code-block"
        className={cn(
          'overflow-x-auto rounded-lg bg-muted px-4 py-3 font-mono text-[0.8125rem] leading-relaxed',
          language && 'pt-7',
          '[&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit',
        )}
      >
        {children}
      </pre>
    </div>
  )
}

const codeClass = 'rounded bg-muted px-1.5 py-0.5 font-mono text-[0.875em] wrap-anywhere'

/** Inline code in a ticket: something a person pastes elsewhere, so it has a copy button. */
const CopyInline = createContext(false)

/** Inline code under it gets a copy button, and an address in it opens as a link. */
export function CopyableCode({ children }: { children: ReactNode }) {
  return <CopyInline.Provider value>{children}</CopyInline.Provider>
}

/**
 * Overrides how external http(s) links behave under a subtree (e.g. a browser-action
 * ticket ask, where links belong to the teammate's browser rather than Brigade.app's
 * embedded browser or the person's own browser).
 * - With `open`: clicking an external link runs `open(url)` with a computer icon and
 *   optional tooltip, never navigating locally or triggering `openLinkInTab`.
 * - Without `open`: external links render as non-clickable text/code so they never
 *   open the wrong browser.
 */
export type ExternalLinkOverride = {
  /** Tooltip shown on hover when clickable, e.g. "Open in Neon's browser". */
  label?: string
  /** Called instead of opening the link locally; omit to render external links non-clickable. */
  open?: (url: string) => void
}

const ExternalLinksContext = createContext<ExternalLinkOverride | undefined>(undefined)

/** Changes how external http(s) links inside it render and open. */
export function ExternalLinks({
  value,
  children,
}: {
  value: ExternalLinkOverride | undefined
  children: ReactNode
}) {
  return <ExternalLinksContext.Provider value={value}>{children}</ExternalLinksContext.Provider>
}

const HTTP_URL = /^https?:\/\//i

function CopyChip({ text, children }: { text: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const external = useContext(ExternalLinksContext)
  const url = /^https?:\/\/\S+$/i.test(text)
  const link = url ? (
    external ? (
      external.open ? (
        <Hint label={external.label}>
          <button
            type="button"
            onClick={() => external.open!(text)}
            className="inline min-w-0 cursor-pointer text-left font-mono text-[0.875em] wrap-anywhere text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {children}
            <Monitor className="ml-1 inline size-3 align-[-0.125em]" aria-hidden />
          </button>
        </Hint>
      ) : (
        <code className="min-w-0 font-mono text-[0.875em] wrap-anywhere">{children}</code>
      )
    ) : (
      <a
        href={text}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="min-w-0 font-mono text-[0.875em] wrap-anywhere text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
      >
        {children}
      </a>
    )
  ) : (
    <code className="min-w-0 font-mono text-[0.875em] wrap-anywhere">{children}</code>
  )
  return (
    <span className="inline-flex max-w-full items-baseline gap-0.5 rounded bg-muted py-0.5 pr-0.5 pl-1.5 align-baseline">
      {link}
      <Hint label={copied ? 'Copied' : 'Copy'}>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(text).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className="flex-none self-center rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
          aria-label={copied ? 'Copied' : `Copy ${text}`}
        >
          {copied ? (
            <Check className="size-3" aria-hidden />
          ) : (
            <Copy className="size-3" aria-hidden />
          )}
        </button>
      </Hint>
    </span>
  )
}

/** Inline code; a file path opens in the panel beside the thread. */
function InlineCode({ className, children, ...props }: ComponentProps<'code'>) {
  const links = useFileLinks()
  const copyable = useContext(CopyInline)
  const text = textOf(children)
  if (copyable && !className && !(links && looksLikeFile(text)))
    return <CopyChip text={text}>{children}</CopyChip>
  if (!links || className || !looksLikeFile(text))
    return (
      <code className={cn(codeClass, className)} {...props}>
        {children}
      </code>
    )
  return (
    <Hint label={`Open ${text}`}>
      <button
        type="button"
        data-chat-path={text}
        onClick={() => links.open({ path: text, teammateId: links.teammateId })}
        className={cn(
          codeClass,
          'cursor-pointer text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:bg-primary/15 hover:decoration-primary',
        )}
      >
        {children}
      </button>
    </Hint>
  )
}

const linkClass = 'font-medium text-primary underline underline-offset-2 hover:no-underline'

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i

/**
 * Where an image the message names shows from: its copy kept with the thread when
 * there is one (message.images), else the teammate's computer, as it is now.
 */
function imageSrc(links: NonNullable<ReturnType<typeof useFileLinks>>, path: string) {
  const kept = links.images?.[path]
  const name = kept?.startsWith(STORED_FILE) && kept.slice(STORED_FILE.length)
  if (name && STORED_FILE_NAME.test(name)) return storedFileUrl(links.threadId!, name)
  return threadImageUrl(links.threadId!, path, links.teammateId)
}

/**
 * An image in a teammate's folder, named by a relative link or `![](path)`:
 * a link opens over the page like an attached one; `![](path)` (`inline`) shows
 * the image in place, bounded, and opens full size on click (falling back to
 * the chip if it cannot load). Its path is no address on the web.
 */
function FileImage({
  path,
  inline,
  alt,
  children,
}: {
  path: string
  inline?: boolean
  alt?: string
  children: ReactNode
}) {
  const links = useFileLinks()
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState<string>()
  if (!links?.threadId) return <>{children}</>
  const name = path.split('/').pop() ?? path
  const src = imageSrc(links, path)
  const showInline = inline && failed !== src
  return (
    <>
      {showInline ? (
        <span className="group/image relative my-2 block w-fit max-w-full first:mt-0 last:mb-0">
          <Hint label={`Preview ${name}`}>
            <button
              type="button"
              aria-label={`Preview ${name}`}
              data-chat-path={path}
              onClick={() => setOpen(true)}
              className="block cursor-zoom-in overflow-hidden rounded-lg border bg-muted/40"
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- a file in a teammate's folder through the API */}
              <img
                data-chat-image
                src={src}
                alt={alt || name}
                loading="lazy"
                onError={() => setFailed(src)}
                className="block max-h-[min(28rem,60vh)] max-w-full object-contain"
              />
            </button>
          </Hint>
          <ImageActions src={src} name={name} />
        </span>
      ) : (
        <Hint label={`Preview ${name}`}>
          <button
            type="button"
            data-chat-path={path}
            onClick={() => setOpen(true)}
            className={cn(linkClass, 'inline-flex cursor-zoom-in items-center gap-1')}
          >
            {children}
          </button>
        </Hint>
      )}
      <MediaPreview
        media={open ? { name, src, kind: 'image' } : undefined}
        onClose={() => setOpen(false)}
      />
    </>
  )
}

/** A link; a relative one (a file next to this one) opens in the panel, or over the page for an image. */
function Anchor({ href, children, ...props }: ComponentProps<'a'>) {
  const links = useFileLinks()
  const external = useContext(ExternalLinksContext)
  const file = links ? relativeFile(href, links.base) : undefined
  if (links?.threadId && file && IMAGE_FILE.test(file))
    return <FileImage path={file}>{children}</FileImage>
  if (links && file)
    return (
      <Hint label={`Open ${file}`}>
        <button
          type="button"
          data-chat-path={file}
          onClick={() => links.open({ path: file, teammateId: links.teammateId })}
          className={cn(linkClass, 'cursor-pointer')}
        >
          {children}
        </button>
      </Hint>
    )
  if (external && href && HTTP_URL.test(href)) {
    if (!external.open) return <span className="font-medium wrap-anywhere">{children}</span>
    return (
      <Hint label={external.label}>
        <button
          type="button"
          onClick={() => external.open!(href)}
          className={cn(linkClass, 'inline cursor-pointer text-left wrap-anywhere')}
        >
          {children}
          <Monitor className="ml-1 inline size-3.5 align-[-0.15em]" aria-hidden />
        </button>
      </Hint>
    )
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className={linkClass}
      {...props}
    >
      {children}
    </a>
  )
}

/**
 * `![alt](src)`. Loading a remote image would tell its host who reads the thread:
 * a link to it instead. One in a teammate's folder shows inline and opens full
 * size on click; elsewhere its name stays plain text, as its path leads nowhere
 * in the browser.
 */
function MarkdownImage({ src, alt }: { src?: unknown; alt?: string }) {
  const links = useFileLinks()
  const external = useContext(ExternalLinksContext)
  if (typeof src !== 'string' || !src) return null
  const label = (
    <>
      <ImageIcon className="size-3.5" aria-hidden />
      {alt || 'Image'}
    </>
  )
  const file = relativeFile(src, links?.base)
  if (file)
    return links?.threadId && IMAGE_FILE.test(file) ? (
      <FileImage path={file} inline alt={alt}>
        {label}
      </FileImage>
    ) : (
      <span className="inline-flex items-center gap-1 font-medium">{label}</span>
    )
  if (external && HTTP_URL.test(src)) {
    if (!external.open)
      return <span className="inline-flex items-center gap-1 font-medium">{label}</span>
    return (
      <Hint label={external.label}>
        <button
          type="button"
          onClick={() => external.open!(src)}
          className={cn(linkClass, 'inline-flex cursor-pointer items-center gap-1')}
        >
          {label}
          <Monitor className="size-3.5" aria-hidden />
        </button>
      </Hint>
    )
  }
  return (
    <a
      href={src}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className={cn(linkClass, 'inline-flex items-center gap-1')}
    >
      {label}
    </a>
  )
}

/**
 * A video or a sound of the library, played in the thread under the text that names it. Only its
 * start loads until it plays; the bytes come from the bucket, by ranges. One that cannot load
 * (gone, or not this person's to read) leaves just its chip; one left open past its signed
 * address's minutes asks for it again (hooks/use-renewing-media.ts).
 */
function LibraryPlayer({ file }: { file: PlayedFile }) {
  const [failed, setFailed] = useState(false)
  // Its first frame shows before it plays.
  const base = `${API_URL}/api/library/${encodeURIComponent(file.id)}/content`
  const media = useRenewingMedia(file.kind === 'audio' ? base : `${base}#t=0.1`, () =>
    setFailed(true),
  )
  if (failed) return null
  const name = file.name.split('/').pop() ?? file.name
  if (file.kind === 'audio')
    return (
      <audio
        {...media}
        controls
        preload="metadata"
        aria-label={name}
        className="my-2 block w-full max-w-md first:mt-0 last:mb-0"
      />
    )
  return (
    <span className="my-3 block w-fit max-w-full overflow-hidden rounded-lg border bg-black first:mt-0 last:mb-0">
      <video
        {...media}
        controls
        playsInline
        preload="metadata"
        aria-label={name}
        // Bounded like an image in a chat: a 16:9 film stays about 36rem wide, a vertical one
        // about 20rem tall, so a reply never turns into a wall of video. Full screen is a click away.
        className="block max-h-[min(20rem,50vh)] max-w-[min(100%,36rem)]"
      />
    </span>
  )
}

const libraryContent = (id: string) => `${API_URL}/api/library/${encodeURIComponent(id)}/content`

/** How many images of one block show as tiles; the last says how many more there are. */
const IMAGE_TILES = 4

/**
 * The library images a block mentions, under it. One shows whole, within the same bounds as a
 * video; several show as a row of tiles. A click opens one over the page. One that cannot load
 * (gone, or not this person's to read) leaves just its chip.
 */
function LibraryImages({ files }: { files: PlayedFile[] }) {
  const [open, setOpen] = useState<PlayedFile>()
  const [failed, setFailed] = useState<string[]>([])
  const shown = files.filter((f) => !failed.includes(f.id))
  if (shown.length === 0) return null
  const fail = (id: string) => setFailed((f) => [...f, id])
  const nameOf = (f: PlayedFile) => f.name.split('/').pop() ?? f.name
  const single = shown.length === 1
  const tiles = shown.slice(0, IMAGE_TILES)
  const more = shown.length - tiles.length
  return (
    <span className="my-3 flex flex-wrap gap-2 first:mt-0 last:mb-0">
      {tiles.map((f, i) => (
        <span key={f.id} className="group/image relative block">
          <Hint label={`Preview ${nameOf(f)}`}>
            <button
              type="button"
              aria-label={`Preview ${nameOf(f)}`}
              onClick={() => setOpen(f)}
              className={cn(
                'relative block cursor-zoom-in overflow-hidden rounded-lg border bg-muted/40',
                !single && 'size-32',
              )}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- a library file through the API */}
              <img
                data-chat-image
                src={libraryContent(f.id)}
                alt={nameOf(f)}
                loading="lazy"
                onError={() => fail(f.id)}
                className={cn(
                  'block',
                  single
                    ? 'max-h-[min(20rem,50vh)] max-w-[min(100%,36rem)]'
                    : 'size-full object-cover',
                )}
              />
              {more > 0 && i === tiles.length - 1 && (
                <span className="absolute inset-0 grid place-items-center bg-black/55 text-lg font-semibold text-white">
                  +{more}
                </span>
              )}
            </button>
          </Hint>
          {(single || !(more > 0 && i === tiles.length - 1)) && (
            <ImageActions
              src={libraryContent(f.id)}
              name={nameOf(f)}
              className={single ? undefined : 'top-1 right-1'}
            />
          )}
        </span>
      ))}
      <MediaPreview
        media={
          open ? { name: nameOf(open), src: libraryContent(open.id), kind: 'image' } : undefined
        }
        onClose={() => setOpen(undefined)}
      />
    </span>
  )
}

/**
 * The designs a block mentions, under it: a card each with the picture save_design renders and
 * the design's name; it opens beside the thread. A design without a picture yet shows its name.
 */
function LibraryDesigns({ designs }: { designs: PlayedFile[] }) {
  const links = useFileLinks()
  const library = useApi<LibraryFile[]>('/library')
  return (
    <span className="my-3 flex flex-wrap gap-3 first:mt-0 last:mb-0">
      {designs.map((d) => {
        const thumbnail = library.data?.find((f) => f.path === `${d.id}/${DESIGN_THUMBNAIL}`)
        const name = designName(d.id)
        const card = (
          <>
            <span className="flex aspect-[16/10] items-center justify-center overflow-hidden border-b bg-muted/50">
              {thumbnail ? (
                // eslint-disable-next-line @next/next/no-img-element -- a library file through the API
                <img
                  data-chat-image
                  src={libraryContent(thumbnail.id)}
                  alt=""
                  loading="lazy"
                  className="size-full object-cover object-top"
                />
              ) : (
                <MentionIcon kind="design" />
              )}
            </span>
            <span className="block truncate px-3 py-2 text-left text-sm font-medium">{name}</span>
          </>
        )
        const box = 'block w-64 max-w-full overflow-hidden rounded-lg border bg-card'
        return links ? (
          <Hint key={d.id} label={`Open ${d.id}`}>
            <button
              type="button"
              aria-label={`Open ${name}`}
              onClick={() => links.open({ path: d.id })}
              className={cn(box, 'cursor-pointer transition-colors hover:border-primary/50')}
            >
              {card}
            </button>
          </Hint>
        ) : (
          <span key={d.id} className={box}>
            {card}
          </span>
        )
      })}
    </span>
  )
}

/** A block, then what its text mentions of the library: images, designs, videos and sounds. */
function withPlayers(node: unknown, block: ReactNode) {
  const files = playedFiles(node as Parameters<typeof playedFiles>[0])
  if (files.length === 0) return block
  const images = files.filter((f) => f.kind === 'image')
  const designs = files.filter((f) => f.kind === 'design')
  return (
    <>
      {block}
      {images.length > 0 && <LibraryImages files={images} />}
      {designs.length > 0 && <LibraryDesigns designs={designs} />}
      {files
        .filter((f) => f.kind === 'video' || f.kind === 'audio')
        .map((file) => (
          <LibraryPlayer key={file.id} file={file} />
        ))}
    </>
  )
}

const components: Components = {
  p: ({ node, ...props }) =>
    withPlayers(node, <p className="my-2 first:mt-0 last:mb-0" {...props} />),
  h1: ({ node: _, ...props }) => (
    <h1 className="mt-5 mb-2 text-xl font-bold first:mt-0" {...props} />
  ),
  h2: ({ node: _, ...props }) => (
    <h2 className="mt-5 mb-2 text-lg font-bold first:mt-0" {...props} />
  ),
  h3: ({ node: _, ...props }) => (
    <h3 className="mt-4 mb-1.5 text-base font-bold first:mt-0" {...props} />
  ),
  h4: ({ node: _, ...props }) => <h4 className="mt-4 mb-1 font-semibold first:mt-0" {...props} />,
  h5: ({ node: _, ...props }) => <h5 className="mt-3 mb-1 font-semibold first:mt-0" {...props} />,
  h6: ({ node: _, ...props }) => (
    <h6 className="mt-3 mb-1 font-semibold text-muted-foreground first:mt-0" {...props} />
  ),
  ul: ({ node: _, className, ...props }) => (
    <ul
      className={cn(
        'my-2 list-disc space-y-1 pl-6 first:mt-0 last:mb-0 marker:text-muted-foreground',
        // GFM task lists: the checkbox is the marker.
        className?.includes('contains-task-list') && 'list-none pl-1',
      )}
      {...props}
    />
  ),
  ol: ({ node: _, ...props }) => (
    <ol
      className="my-2 list-decimal space-y-1 pl-6 first:mt-0 last:mb-0 marker:text-muted-foreground"
      {...props}
    />
  ),
  // A tight list's item holds its text itself: its players go inside it, after the text.
  li: ({ node, children, ...props }) => (
    <li className="pl-1 [&>input]:mr-2 [&>input]:align-middle [&>ol]:my-1 [&>ul]:my-1" {...props}>
      {withPlayers(node, children)}
    </li>
  ),
  blockquote: ({ node: _, ...props }) => (
    <blockquote
      className="my-3 border-l-2 border-border pl-4 text-muted-foreground first:mt-0 last:mb-0"
      {...props}
    />
  ),
  hr: ({ node: _, ...props }) => <hr className="my-4 border-border" {...props} />,
  a: ({ node: _, href, children, ...props }) => {
    const mention = href?.match(MENTION_HREF)
    if (mention)
      return (
        <MentionChip
          mention={{ kind: mention[1] as MentionKind, id: mention[2]!, label: textOf(children) }}
        />
      )
    return (
      <Anchor href={href} {...props}>
        {children}
      </Anchor>
    )
  },
  img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
  code: ({ node: _, ...props }) => <InlineCode {...props} />,
  // A code block's text is code, not links; it has its own copy button.
  pre: ({ node: _, ...props }) => (
    <FileLinksProvider value={null}>
      <CopyInline.Provider value={false}>
        <CodeBlock {...props} />
      </CopyInline.Provider>
    </FileLinksProvider>
  ),
  // The reply wraps long words anywhere (wrap-anywhere), which lets a column shrink to one
  // letter wide: a table wraps between words only, and scrolls sideways when it is too wide.
  table: ({ node: _, ...props }) => (
    <div className="my-3 overflow-x-auto first:mt-0 last:mb-0">
      <table className="w-full border-collapse text-sm wrap-break-word" {...props} />
    </div>
  ),
  th: ({ node: _, ...props }) => (
    <th
      className="border border-border bg-muted px-2 py-1.5 text-left font-semibold sm:px-3"
      {...props}
    />
  ),
  td: ({ node: _, ...props }) => (
    <td className="border border-border px-2 py-1.5 align-top sm:px-3" {...props} />
  ),
}

// Only fenced blocks that name their language: guessing is slow and often wrong.
type HastNode = {
  type: string
  tagName?: string
  value?: string
  children?: HastNode[]
  properties?: Record<string, unknown>
}

/**
 * Each word of a reply streaming in, in a span that fades in as it mounts (.stream-word): the
 * words already shown keep theirs, so only the new ones fade. Not inside code, which shows as
 * it comes.
 */
function rehypeStreamWords() {
  const wrap = (node: HastNode) => {
    if (!node.children || node.tagName === 'code' || node.tagName === 'pre') return
    node.children = node.children.flatMap((child): HastNode[] => {
      if (child.type !== 'text') {
        wrap(child)
        return [child]
      }
      return (child.value?.match(/\s+|\S+\s*/g) ?? []).map((word) =>
        /^\s+$/.test(word)
          ? { type: 'text', value: word }
          : {
              type: 'element',
              tagName: 'span',
              properties: { className: ['stream-word'] },
              children: [{ type: 'text', value: word }],
            },
      )
    })
  }
  return (tree: HastNode) => wrap(tree)
}

const rehypePlugins = [
  [rehypeHighlight, { plainText: ['text', 'txt', 'plain', 'mermaid'] }],
] satisfies ComponentProps<typeof ReactMarkdown>['rehypePlugins']
const streamingPlugins = [...rehypePlugins, rehypeStreamWords] satisfies ComponentProps<
  typeof ReactMarkdown
>['rehypePlugins']

/**
 * Each text's elements once parsed, the least recently used going first: a thread opened again
 * shows its replies without parsing and highlighting them all again, most of what opening a
 * long thread cost. Not while streaming, when each render's text is new.
 */
const parsed = new Map<string, ReactElement>()
const PARSED_KEPT = 500

function markdownTree(source: string, streaming: boolean) {
  const render = () =>
    ReactMarkdown({
      children: source,
      remarkPlugins,
      rehypePlugins: streaming ? streamingPlugins : rehypePlugins,
      components,
      urlTransform,
    })
  if (streaming) return render()
  let tree = parsed.get(source)
  if (tree) parsed.delete(source)
  else tree = render()
  parsed.set(source, tree)
  if (parsed.size > PARSED_KEPT) parsed.delete(parsed.keys().next().value!)
  return tree
}

const remarkPlugins = [remarkGfm]

/** Markdown text, styled with the theme. Memoised: streaming re-renders only the message that grows. */
export const Markdown = memo(function Markdown({
  text,
  className,
  streaming = false,
}: {
  text: string
  className?: string
  /** Still coming in: its new words fade in as they show. */
  streaming?: boolean
}) {
  return (
    <div className={cn('min-w-0 leading-relaxed wrap-anywhere', className)}>
      <Streaming.Provider value={streaming}>
        {markdownTree(text.replace(MENTION, '[$1]($2)'), streaming)}
      </Streaming.Provider>
    </div>
  )
})

type Segment = { text: string } | { code: string; language: string }

/** A message's fenced code blocks (``` or ~~~, closed or running to the end) and the text around them. */
function splitFences(text: string): Segment[] {
  const segments: Segment[] = []
  const lines = text.split('\n')
  let prose: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i]!.match(/^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/)
    if (!open) {
      prose.push(lines[i]!)
      continue
    }
    const fence = open[1]!
    const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`)
    const code: string[] = []
    while (++i < lines.length && !close.test(lines[i]!)) code.push(lines[i]!)
    if (prose.length) segments.push({ text: prose.join('\n') })
    prose = []
    segments.push({ code: code.join('\n'), language: open[2]!.toLowerCase() })
  }
  if (prose.length) segments.push({ text: prose.join('\n') })
  return segments
}

/** JSON that parses, as an object or array: pretty-printed when it came in one line. */
function asJson(text: string) {
  const trimmed = text.trim()
  if (!/^[[{]/.test(trimmed)) return undefined
  try {
    const value: unknown = JSON.parse(trimmed)
    return trimmed.includes('\n') ? trimmed : JSON.stringify(value, null, 2)
  } catch {
    return undefined
  }
}

/** One code block, through the same renderer as a teammate's. `bare`: without its language over it. */
export function CodeSnippet({
  code,
  language,
  bare,
}: {
  code: string
  language: string
  bare?: boolean
}) {
  const json = (!language || language === 'json') && asJson(code)
  if (json) [code, language] = [json, 'json']
  // A fence longer than any run of backticks inside, so the code cannot close it.
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return (
    <Markdown
      text={`${fence}${language}\n${code}\n${fence}`}
      className={cn(
        'text-foreground [&_pre]:bg-background',
        bare && '[&_[data-code-language]]:hidden [&_pre]:pt-3',
      )}
    />
  )
}

/**
 * What a person wrote: plain text with mention chips, except its fenced code
 * blocks (or the whole message, when it is just JSON) show as code. Plain text
 * stays plain: a person's `*` or `#` is not formatting.
 */
export const MessageWithCode = memo(function MessageWithCode({ text }: { text: string }) {
  const json = asJson(text)
  const segments = json ? [{ code: json, language: 'json' }] : splitFences(text)
  if (segments.every((s) => 'text' in s)) return <MessageText copyUrls text={text} />
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {segments.map((s, i) =>
        'text' in s ? (
          // The blank lines around a fence are the gap.
          s.text.trim() && (
            <div key={i}>
              <MessageText copyUrls text={s.text.replace(/^\n+|\n+$/g, '')} />
            </div>
          )
        ) : (
          <CodeSnippet key={i} code={s.code} language={s.language} />
        ),
      )}
    </div>
  )
})
