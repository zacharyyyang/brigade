'use client'
// A file the thread mentions, beside it: the thread's attachments, or the
// teammate's working folder on its computer. Takes the desktop panel's place.
// Text shows as text, images and PDFs as themselves. A library file opens in the
// file panel instead (components/document-panel.tsx), and a design as the design.
// A Markdown file opens in the file panel too, as a document (lib/thread-files.ts); in a
// thread's side tab, a Markdown file (the library's too) stays in the tab, shown as Documents
// shows it (DocumentView, docs/side-panel.md). Another
// text file of the working folder opens in the code editor (components/code-file.tsx), to edit
// for whoever may write to the thread.
// While the thread's preview runs, it opens beside it too; when the preview runs
// another teammate's copy, the panel says that edits here will not show in it.
import {
  designFolderOf,
  designOptionsOf,
  toolFolderOf,
  type DesignWhere,
  type ThreadFile,
} from '@brigade/contracts'
import {
  Globe,
  Check,
  Copy,
  Download,
  FileText,
  Library,
  Palette,
  Pencil,
  TriangleAlert,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { CodeFile, editableFile } from '@/components/code-file'
import { DesignPanel } from '@/components/design-view'
import { useDashboard } from '@/components/dashboard'
import { ToolPanel } from '@/components/tool-view'
import { FileLinksProvider, type OpenFile } from '@/components/file-links'
import { FilePreview, PdfView } from '@/components/file-preview'
import { Markdown } from '@/components/markdown'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import {
  DocumentView,
  libraryDocument,
  threadFileDocument,
  useDocumentPanel,
  type OpenDocument,
} from '@/components/document-panel'
import { PanelExpandButton, SidePanel, useInSideTabs } from '@/components/side-panel'
import { Button } from '@/components/ui/button'
import { api, attachmentUrl, threadImageUrl } from '@/lib/api'
import { draftKey, getDraft, setDraft } from '@/lib/code-drafts'
import { opensAsDocument } from '@/lib/thread-files'
import { API_URL } from '@/lib/config'

const IMAGE = /^image\/(png|jpeg|gif|webp)$/

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`
}

type FilePanelProps = {
  threadId: string
  path: string
  teammateId?: string
  /** Names whose working folder a file came from. */
  teammateName: (id: string | undefined) => string
  /** The person may write to the thread: a text file of a working folder opens to edit. */
  mayEdit?: boolean
  /**
   * The thread's running preview: whose copy it runs, and how to open a path of it in
   * the code beside it. A file of another copy says its edits will not show there.
   */
  previewCopy?: { teammateId: string; name: string; open: (path: string) => void }
  onOpen: OpenFile
  onClose: () => void
  /** A library document renamed or moved from its menu, in a tab: its new path. */
  onMoved?: (path: string) => void
}

/**
 * A library design's folder ("acme/pricing.design") shows as the design, a tool's
 * ("acme/review.webapp") as the app, for people who have apps; anything else as a file.
 */
export function FilePanel(props: FilePanelProps) {
  const { me } = useDashboard()
  const folder = props.path.trim().replace(/\/+$/, '')
  const tools = me.features?.includes('apps') ?? false
  if (tools && !folder.startsWith('/') && toolFolderOf(folder) === folder)
    return <ToolPanel folder={folder} threadId={props.threadId} onClose={props.onClose} />
  if (!folder.startsWith('/') && designFolderOf(folder) === folder)
    return <DesignFolderPanel folder={folder} threadId={props.threadId} onClose={props.onClose} />
  return <ThreadFilePanel {...props} />
}

/**
 * A design's folder beside a thread: the design, or one of its options as an earlier message
 * named it. Kept while another thread shows (components/kept-previews.tsx), hidden.
 */
export function DesignFolderPanel({
  folder,
  threadId,
  onClose,
  hidden = false,
}: {
  folder: string
  threadId: string
  onClose: () => void
  hidden?: boolean
}) {
  return designOptionsOf(folder) ? (
    <OptionPanel folder={folder} threadId={threadId} onClose={onClose} hidden={hidden} />
  ) : (
    <DesignPanel folder={folder} threadId={threadId} onClose={onClose} hidden={hidden} />
  )
}

/**
 * One of a design's options, as an earlier message named it: once one is
 * picked, it has become the design, and the others are in the trash.
 */
function OptionPanel({
  folder,
  threadId,
  onClose,
  hidden = false,
}: {
  folder: string
  threadId: string
  onClose: () => void
  hidden?: boolean
}) {
  const [where, setWhere] = useState<DesignWhere>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    let live = true
    setWhere(undefined)
    setError(undefined)
    api<DesignWhere>('/designs/where', { body: { path: folder } }).then(
      (w) => live && setWhere(w),
      (e: Error) => live && setError(e.message),
    )
    return () => {
      live = false
    }
  }, [folder])

  if (where && !where.trashed)
    return <DesignPanel folder={where.path} threadId={threadId} onClose={onClose} hidden={hidden} />

  const slash = folder.lastIndexOf('/')
  return (
    <SidePanel
      aria-label={`Design ${folder.slice(slash + 1)}`}
      hidden={hidden}
      onClose={onClose}
      raiseKey={folder}
    >
      <div className="flex flex-nowrap items-center gap-2 border-b px-3 py-2.5">
        <Palette aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col">
          <strong className="truncate text-sm font-semibold">{folder.slice(slash + 1)}</strong>
          <span
            className="truncate font-mono text-xs text-muted-foreground"
            title={folder.slice(0, slash)}
          >
            {folder.slice(0, slash)}
          </span>
        </div>
        <CloseInPanel label="Close design" onClick={onClose} />
      </div>
      {error ? (
        <p className="p-4 text-sm text-destructive-text">{error}</p>
      ) : where ? (
        <p className="p-4 text-sm text-muted-foreground">
          Another option was picked, so this one is in the trash.{' '}
          <Link href="/app/library?tab=trash" className="font-medium text-primary hover:underline">
            Open the trash
          </Link>
        </p>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">Opening {folder}…</p>
      )}
    </SidePanel>
  )
}

function ThreadFilePanel({
  threadId,
  path,
  teammateId,
  teammateName,
  mayEdit = false,
  previewCopy,
  onOpen,
  onClose: close,
  onMoved,
}: FilePanelProps) {
  const [file, setFile] = useState<ThreadFile>()
  /** A file of a library design: the design shows instead, on that page's board when it is one. */
  const [design, setDesign] = useState<string>()
  const [designBoard, setDesignBoard] = useState<string>()
  /** A file of a library tool: the tool shows instead, for people who have tools. */
  const [tool, setTool] = useState<string>()
  const { me } = useDashboard()
  const tools = me.features?.includes('apps') ?? false
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)
  // A tab: its name is in the tab bar already, so its row says only where it is, smaller.
  const inTabs = useInSideTabs()
  const [editOpen, setEditOpen] = useState(false)
  const documents = useDocumentPanel()
  /** A Markdown file in a tab: the document it is, in the editor here rather than in Documents. */
  const [doc, setDoc] = useState<OpenDocument>()
  const name = path
    .replace(/:\d+(:\d+)?$/, '')
    .split('/')
    .pop()
  const draft = file?.teammateId ? draftKey(threadId, file.teammateId, file.path) : undefined
  // Unsaved edits are not dropped without asking.
  const onClose = useCallback(() => {
    if (draft && getDraft(draft)) {
      if (!window.confirm(`Discard your unsaved changes to ${name}?`)) return
      setDraft(draft, undefined)
    }
    close()
  }, [draft, name, close])

  useEffect(() => {
    let live = true
    setFile(undefined)
    setDoc(undefined)
    setError(undefined)
    const query = new URLSearchParams({
      path: path.replace(/:\d+(:\d+)?$/, ''),
      ...(teammateId ? { teammateId } : {}),
    })
    api<ThreadFile>(`/threads/${threadId}/file?${query}`).then(
      (f) => {
        if (!live) return
        const toolFolder = f.source === 'library' && tools ? toolFolderOf(f.path) : undefined
        if (toolFolder && f.contentType !== 'text/markdown') return setTool(toolFolder)
        const folder = f.source === 'library' ? designFolderOf(f.path) : undefined
        // A library file opens in the file panel (components/document-panel.tsx), as from the
        // library: a document to edit, a text file, a preview. A design's own files show as the
        // design, but its Markdown as a document, as before.
        const asDocument = opensAsDocument(f)
        // In a tab, a Markdown file stays in it, in the same editor, the library's too.
        if (inTabs && (asDocument || (f.documentId && f.contentType === 'text/markdown'))) {
          setFile(f)
          return setDoc(
            asDocument
              ? threadFileDocument(threadId, f, path.replace(/:\d+(:\d+)?$/, ''))
              : libraryDocument({ id: f.documentId!, path: f.path, contentType: f.contentType }),
          )
        }
        if (
          f.source === 'library' &&
          f.documentId &&
          (!folder || f.contentType === 'text/markdown')
        ) {
          documents.open(
            libraryDocument({ id: f.documentId, path: f.path, contentType: f.contentType }),
          )
          onClose()
          return
        }
        // A Markdown file of a working folder, or given to the thread, opens there too, in the
        // same editor, saved back to the computer (components/thread-file-view.tsx).
        if (asDocument) {
          documents.open(threadFileDocument(threadId, f, path.replace(/:\d+(:\d+)?$/, '')))
          onClose()
          return
        }
        if (folder) {
          const file = f.path.slice(folder.length + 1)
          setDesignBoard(file.endsWith('.html') ? file : undefined)
          return setDesign(folder)
        }
        setFile(f)
      },
      (e: Error) => live && setError(e.message),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per file, not when callbacks change
  }, [threadId, path, teammateId])

  if (design)
    return (
      <DesignPanel
        folder={design}
        threadId={threadId}
        onClose={onClose}
        {...(designBoard ? { board: designBoard } : {})}
      />
    )
  if (tool) return <ToolPanel folder={tool} threadId={threadId} onClose={onClose} />

  const shown = file?.path ?? path
  const slash = shown.lastIndexOf('/')
  const folder = slash >= 0 ? shown.slice(0, slash) : ''
  // The library's copy, or the file as given to the thread; a working folder's own only through the computer.
  const content = file?.documentId
    ? `${API_URL}/api/library/${file.documentId}/content`
    : file?.attachmentId
      ? attachmentUrl(file.attachmentId)
      : undefined
  // An image or PDF in the teammate's folder shows as itself; other binary files only from storage.
  const own = file && (content ?? threadImageUrl(threadId, file.path, file.teammateId))
  const image = file && IMAGE.test(file.contentType) ? own : undefined
  const pdf = file?.contentType === 'application/pdf' ? own : undefined
  // `src/app.tsx:42` opens at line 42.
  const line = Number(/:(\d+)(?::\d+)?$/.exec(path)?.[1]) || undefined
  const code = editableFile(file)
  const editable = mayEdit && code
  const markdown = file?.contentType === 'text/markdown'
  // Markdown shows rendered, until edited (or left with unsaved edits).
  const editing = code && (!markdown || editOpen || (!!draft && !!getDraft(draft)))
  // Another teammate's copy than the one the preview runs: edits here will not show in it.
  const otherCopy =
    previewCopy && file?.source === 'thread' && file.teammateId !== previewCopy.teammateId
      ? previewCopy
      : undefined

  // What the row offers besides the file's name; in a tab, while it is edited, the editor's
  // own row takes them, so the tab has one row under the bar.
  const actions = (
    <>
      {file && (
        <Badge
          variant="secondary"
          className={cn('shrink-0 text-muted-foreground', inTabs && 'h-5 px-1.5 text-[11px]')}
        >
          {file.source === 'library'
            ? 'Library'
            : file.source === 'attachment'
              ? 'Attached'
              : `${teammateName(file.teammateId)}'s folder`}
        </Badge>
      )}
      <Button
        type="button"
        variant="ghost"
        size={inTabs ? 'icon-xs' : 'icon-sm'}
        aria-label={copied ? 'Copied' : 'Copy path'}
        tooltip={copied ? 'Copied' : 'Copy path'}
        onClick={() =>
          void navigator.clipboard.writeText(shown).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </Button>
      {editable && !editing && (
        <Button
          type="button"
          variant="ghost"
          size={inTabs ? 'icon-xs' : 'icon-sm'}
          aria-label="Edit"
          tooltip="Edit the file"
          onClick={() => setEditOpen(true)}
        >
          <Pencil aria-hidden />
        </Button>
      )}
      {previewCopy && !otherCopy && code && file && (
        <Button
          type="button"
          variant="ghost"
          size={inTabs ? 'icon-xs' : 'icon-sm'}
          aria-label="Open it with the preview"
          tooltip="Open it in the code beside the preview, to see your edits as you save"
          onClick={() => previewCopy.open(file.path)}
        >
          <Globe aria-hidden />
        </Button>
      )}
      {content && (
        <Button asChild variant="ghost" size={inTabs ? 'icon-xs' : 'icon-sm'} tooltip="Download">
          <a href={`${content}?download`} aria-label="Download">
            <Download aria-hidden />
          </a>
        </Button>
      )}
      {file?.source === 'library' && (
        <Button
          asChild
          variant="ghost"
          size={inTabs ? 'icon-xs' : 'icon-sm'}
          tooltip="Open the library"
        >
          <Link
            href={file.documentId ? `/app/library?file=${file.documentId}` : '/app/library'}
            aria-label="Open the library"
          >
            <Library aria-hidden />
          </Link>
        </Button>
      )}
    </>
  )
  const oneRow = inTabs && editing && !!file?.teammateId && file.text !== undefined

  // In a tab, a document shows as Documents shows it, nothing of its own around it.
  if (doc)
    return (
      <SidePanel aria-label={`File ${shown}`} onClose={onClose} raiseKey={shown}>
        <DocumentView
          key={JSON.stringify(doc.target)}
          current={doc}
          inTab={{
            onClose,
            onOpen: (path) => onOpen({ path }),
            onMoved: (path) => onMoved?.(path),
          }}
        />
      </SidePanel>
    )

  return (
    <SidePanel aria-label={`File ${shown}`} onClose={onClose} raiseKey={shown}>
      <div
        className={cn(
          'flex flex-nowrap items-center gap-2 px-3',
          inTabs ? 'h-9 gap-1 border-y text-xs' : 'border-b py-2.5',
          oneRow && 'hidden',
        )}
      >
        {inTabs ? (
          // Its folder only: the tab names it.
          <>
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={shown}>
              {folder}
            </span>
          </>
        ) : (
          <>
            <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 flex-col">
              <strong className="truncate text-sm font-semibold">{shown.slice(slash + 1)}</strong>
              {folder && (
                <span className="truncate font-mono text-xs text-muted-foreground" title={folder}>
                  {folder}
                </span>
              )}
            </div>
          </>
        )}
        {actions}
        <PanelExpandButton />
        <CloseInPanel label="Close file" onClick={onClose} />
      </div>
      {otherCopy && file && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b bg-warning/8 px-3 py-2 text-xs"
        >
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">
            The preview runs {otherCopy.name}&rsquo;s copy: edits here won&rsquo;t show in it.
          </span>
          <button
            type="button"
            className="font-medium underline-offset-2 hover:underline"
            onClick={() => otherCopy.open(file.path)}
          >
            Open {otherCopy.name}&rsquo;s copy
          </button>
        </div>
      )}
      <div
        className={cn(
          'min-h-0 flex-1',
          editing ? 'overflow-hidden' : 'overflow-auto',
          // Under the tab bar, a line as under the file's own row.
          oneRow && 'border-t',
        )}
      >
        {error ? (
          <p className="p-4 text-sm text-destructive-text">{error}</p>
        ) : !file ? (
          <p className="p-4 text-sm text-muted-foreground">Opening {path}…</p>
        ) : pdf ? (
          <PdfView url={pdf} name={shown.slice(slash + 1)} />
        ) : file.documentId && content && file.text === undefined ? (
          // A library file: whatever it is, shown as the library shows it.
          <FilePreview
            url={content}
            previewUrl={`/library/${file.documentId}/preview`}
            name={shown.slice(slash + 1)}
            contentType={file.contentType}
            download={`${content}?download`}
          />
        ) : file.text === undefined ? (
          image ? (
            <div className="flex justify-center bg-muted p-4">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={image} alt={shown} className="max-w-full" />
            </div>
          ) : (
            <p className="p-4 text-sm text-muted-foreground">
              {size(file.size)}, not a text file.{' '}
              {content ? (
                <a
                  href={`${content}?download`}
                  className="font-medium text-primary hover:underline"
                >
                  Download it
                </a>
              ) : (
                'Take over the computer to open it there.'
              )}
            </p>
          )
        ) : editing && file.teammateId ? (
          <CodeFile
            threadId={threadId}
            teammateId={file.teammateId}
            path={file.path}
            file={file}
            teammateName={teammateName(file.teammateId)}
            mayEdit={editable}
            line={line}
            className="h-full"
            {...(oneRow && { actions })}
          />
        ) : file.contentType === 'text/markdown' ? (
          // Its own relative links open next to it, and relative images load from the thread's folder.
          <FileLinksProvider
            value={{ open: onOpen, base: folder, threadId, teammateId: file.teammateId }}
          >
            <Markdown text={file.text} className="px-5 py-4 text-sm" />
          </FileLinksProvider>
        ) : (
          <pre className="px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
            {file.text}
          </pre>
        )}
        {file?.truncated && (
          <p className="border-t px-4 py-2 text-xs text-muted-foreground">
            Showing the first 1 MB of {size(file.size)}.
          </p>
        )}
      </div>
    </SidePanel>
  )
}

/** A panel's own ×: none in the thread's tabs, whose bar closes them. */
function CloseInPanel({ label, onClick }: { label: string; onClick: () => void }) {
  if (useInSideTabs()) return null
  return (
    <Button type="button" variant="ghost" size="icon-sm" onClick={onClick} aria-label={label}>
      <X aria-hidden />
    </Button>
  )
}
