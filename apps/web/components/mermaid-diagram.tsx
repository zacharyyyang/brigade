'use client'

import { Check, Copy, Download, Minus, Plus, Workflow } from 'lucide-react'
import { useTheme } from 'next-themes'
import { useEffect, useRef, useState } from 'react'
import type { DiagramRequest, DiagramResponse } from '@/lib/mermaid-render'

let worker: Worker | undefined
let nextId = 0
let users = 0

// One worker for the visible conversation, released when its last diagram unmounts.
// The renderer and its diagram-specific chunks stay out of ordinary chat and typing.
function requestDiagram(source: string, dark: boolean, done: (reply: DiagramResponse) => void) {
  const id = ++nextId
  const client = (worker ??= new Worker(new URL('../lib/mermaid.worker.ts', import.meta.url), {
    type: 'module',
  }))
  const detach = () => {
    client.removeEventListener('message', receive)
    client.removeEventListener('error', failed)
    client.removeEventListener('messageerror', unreadable)
  }
  function receive({ data }: MessageEvent<DiagramResponse>) {
    if (data.id !== id) return
    detach()
    done(data)
  }
  function failed(event: ErrorEvent) {
    detach()
    done({ id, error: `Mermaid worker failed. ${event.message}` })
  }
  function unreadable() {
    detach()
    done({ id, error: 'The Mermaid worker response could not be read.' })
  }
  client.addEventListener('message', receive)
  client.addEventListener('error', failed)
  client.addEventListener('messageerror', unreadable)
  client.postMessage({ id, source, dark } satisfies DiagramRequest)
  users++
  return () => {
    detach()
    if (--users === 0) {
      client.terminate()
      worker = undefined
    }
  }
}

type ImageResult = { url: string; width: number; height: number; warnings: string[] }
const button =
  'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40'
const problem = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function MermaidDiagram({ source }: { source: string }) {
  const frame = useRef<HTMLElement>(null)
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === 'dark'
  const [showSource, setShowSource] = useState(false)
  const [zoom, setZoom] = useState(100)
  const [copyState, setCopyState] = useState<'ready' | 'copied'>('ready')
  const [copyError, setCopyError] = useState<string>()
  const [result, setResult] = useState<{ dark: boolean; image?: ImageResult; error?: string }>()

  useEffect(() => {
    const node = frame.current!
    let release: (() => void) | undefined
    let url: string | undefined
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return
        observer.disconnect()
        try {
          release = requestDiagram(source, dark, (reply) => {
            if ('error' in reply) {
              setResult({ dark, error: reply.error })
              return
            }
            // Use the browser's inert image context. Never inject SVG into the chat DOM.
            url = URL.createObjectURL(new Blob([reply.svg], { type: 'image/svg+xml' }))
            const { width, height, warnings } = reply
            setResult({ dark, image: { url, width, height, warnings } })
          })
        } catch (error) {
          setResult({ dark, error: problem(error) })
        }
      },
      { rootMargin: '320px' },
    )
    observer.observe(node)
    return () => {
      observer.disconnect()
      release?.()
      if (url) URL.revokeObjectURL(url)
    }
  }, [source, dark])

  useEffect(() => {
    if (copyState !== 'copied') return
    const timer = setTimeout(() => setCopyState('ready'), 1500)
    return () => clearTimeout(timer)
  }, [copyState])

  async function copySource() {
    setCopyError(undefined)
    try {
      await navigator.clipboard.writeText(source)
      setCopyState('copied')
    } catch (error) {
      setCopyError(problem(error))
    }
  }

  const current = result?.dark === dark ? result : undefined
  const image = current?.image
  return (
    <figure
      ref={frame}
      data-mermaid
      className="my-3 min-w-0 max-w-full overflow-hidden rounded-xl border bg-background text-foreground whitespace-normal first:mt-0 last:mb-0"
    >
      <figcaption className="flex flex-wrap items-center gap-1 border-b bg-muted/30 px-2 py-1.5 text-xs">
        <Workflow className="ml-1 size-4 text-primary" aria-hidden />
        <span className="mr-auto px-1 font-medium">Mermaid</span>
        {image && !showSource && (
          <div className="flex items-center">
            <button
              type="button"
              className={button}
              aria-label="Zoom out"
              disabled={zoom <= 25}
              onClick={() => setZoom(zoom - 25)}
            >
              <Minus className="size-3.5" />
            </button>
            <button
              type="button"
              className="w-11 tabular-nums"
              title="Reset zoom"
              onClick={() => setZoom(100)}
            >
              {zoom}%
            </button>
            <button
              type="button"
              className={button}
              aria-label="Zoom in"
              disabled={zoom >= 300}
              onClick={() => setZoom(zoom + 25)}
            >
              <Plus className="size-3.5" />
            </button>
          </div>
        )}
        <button
          type="button"
          className="rounded-md border bg-background px-2 py-1 font-medium hover:bg-muted"
          onClick={() => setShowSource(!showSource)}
        >
          {showSource ? 'Diagram' : 'Source'}
        </button>
        {image && (
          <a
            className={button}
            href={image.url}
            download="diagram.svg"
            aria-label="Download SVG"
            title="Download SVG"
          >
            <Download className="size-4" />
          </a>
        )}
        <button
          type="button"
          className={button}
          aria-label="Copy Mermaid source"
          title="Copy Mermaid source"
          onClick={copySource}
        >
          {copyState === 'copied' ? (
            <Check className="size-4 text-primary" />
          ) : (
            <Copy className="size-4" />
          )}
        </button>
      </figcaption>
      {copyError && (
        <p role="alert" className="p-3 text-sm text-destructive-text">
          {copyError}
        </p>
      )}
      {current?.error && (
        <p role="alert" className="p-3 text-sm whitespace-pre-wrap text-destructive-text">
          Mermaid could not render this diagram. {current.error}
        </p>
      )}
      {showSource ? (
        <pre className="max-h-[65vh] overflow-auto p-4 font-mono text-[0.8125rem] leading-relaxed">
          <code>{source}</code>
        </pre>
      ) : image ? (
        <>
          <div className="max-h-[70vh] overflow-auto p-4">
            {/* eslint-disable-next-line @next/next/no-img-element -- local SVG, no network request */}
            <img
              src={image.url}
              width={image.width}
              height={image.height}
              alt="Mermaid diagram"
              className="mx-auto block h-auto max-w-none"
              style={{ width: (image.width * zoom) / 100 }}
              onError={() =>
                setResult({ dark, error: 'The generated SVG could not be displayed.' })
              }
            />
          </div>
          {image.warnings.length > 0 && (
            <p
              role="status"
              className="border-t p-3 text-xs whitespace-pre-wrap text-muted-foreground"
            >
              {image.warnings.join('\n')}
            </p>
          )}
        </>
      ) : (
        !current?.error && (
          <div role="status" className="p-5 text-center text-sm text-muted-foreground">
            Drawing diagram…
          </div>
        )
      )}
    </figure>
  )
}
