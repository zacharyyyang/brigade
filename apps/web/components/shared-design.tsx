'use client'
// A design behind its public link (app/s/[token]): every screen of it on a canvas, as in the
// library, to look at only. Its screens in rows by section, one opened alone (picked from the
// list, or stepped through with ← →), fitted or filling the width, the zoom and the minimap;
// Play uses the pages as in a browser. Nothing is edited, commented or asked here. A design of
// one screen is its page alone, as wide as the window, as before. The pages come from the
// sandbox origin under the link (`/s/<token>/…`), each with the bridge the canvas talks to, for
// as long as the link is on.
import { designBoards, DESIGN_ENTRY, type DesignManifest } from '@brigade/contracts'
import { Hand, Play } from 'lucide-react'
import { useMemo, useState } from 'react'
import { DesignCanvas, type CanvasGroup, type CanvasMode } from '@/components/design-canvas'
import { FitFill, ScreenNav, stepScreen, stepsScreens } from '@/components/design-screen-nav'
import { Hint } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

const KEY = 'shared'
const none = () => {}

export function SharedDesign({
  url,
  manifest,
  name,
}: {
  /** The design's index.html under the link: its other pages are beside it. */
  url: string
  manifest: DesignManifest | null
  name: string
}) {
  const [mode, setMode] = useState<CanvasMode>('hand')
  const [focus, setFocus] = useState<string | null>(null)
  const [fill, setFill] = useState(false)

  const groups: CanvasGroup[] = useMemo(() => {
    const base = url.slice(0, -DESIGN_ENTRY.length)
    return [
      {
        key: KEY,
        title: name,
        boards: designBoards(manifest).map((b) => ({
          ...b,
          key: `${KEY}#${b.index}`,
          folder: KEY,
          src: base + b.file.split('/').map(encodeURIComponent).join('/'),
        })),
      },
    ]
  }, [url, manifest, name])
  const boards = groups[0]!.boards
  const focused = focus ? boards.find((b) => b.key === focus) : undefined

  // One screen (or a design from before boards): the page itself, as wide as the window, as
  // links showed it before the canvas, so a page made for the window's width keeps its layout.
  if (boards.length < 2)
    return (
      <iframe
        // Its one screen, which may not be index.html; none listed: index.html.
        src={boards[0]?.src ?? url}
        title={name}
        // The page's own rules (its CSP) sandbox it too: no cookies, no forms, no calls out.
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    )

  return (
    <div
      className="relative flex min-h-0 flex-1"
      // A screen open alone: ← and → from anywhere on the page, as from the canvas.
      onKeyDown={(e) => {
        if (e.defaultPrevented || !focus) return
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !stepsScreens(e.target)) return
        const next = stepScreen(boards, focus, e.key === 'ArrowRight' ? 1 : -1)
        if (!next) return
        e.preventDefault()
        setFocus(next)
      }}
    >
      <div className="pointer-events-none absolute inset-x-2 top-2 z-10 flex items-start gap-2">
        {boards.length > 1 && <ScreenNav groups={groups} focus={focus} onOpen={setFocus} />}
        <div className="pointer-events-none ml-auto flex shrink-0 items-center gap-0.5 rounded-full border bg-background p-1 shadow-sm [&>*]:pointer-events-auto">
          {focused && <FitFill fill={fill} onFill={setFill} />}
          <Hint label={mode === 'play' ? 'Stop playing' : 'Play: use the pages as in a browser'}>
            <button
              type="button"
              aria-label="Play"
              aria-pressed={mode === 'play'}
              onClick={() => setMode(mode === 'play' ? 'hand' : 'play')}
              className={cn(
                'flex size-7 items-center justify-center rounded-full',
                mode === 'play'
                  ? 'bg-accent text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {mode === 'play' ? (
                <Hand aria-hidden className="size-3.5" />
              ) : (
                <Play aria-hidden className="size-3.5" />
              )}
            </button>
          </Hint>
        </div>
      </div>
      <DesignCanvas
        groups={groups}
        mode={mode}
        selection={[]}
        onSelect={none}
        onMessage={none}
        focus={focus}
        fill={fill}
        onOpenBoard={setFocus}
        className="min-h-0 flex-1"
      />
    </div>
  )
}
