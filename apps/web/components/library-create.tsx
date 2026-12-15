'use client'
// "Make something new" at the top of the Library: a tile per kind (a doc, a list, a design, an
// app) and one to upload. A doc or a list starts blank in the folder shown and opens in the
// editor; a design or an app, which a teammate makes, opens a new thread with the request
// started for the teammate.
import { AppWindow, FileText, ListChecks, Palette, Upload } from 'lucide-react'
import { useEffect, type ComponentType } from 'react'
import { kindStyle, type CardKind } from '@/components/library-cards'
import { NewThread, useLastTeammate, useThreadDraft } from '@/components/new-thread'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Teammate } from '@/lib/api'
import { cn } from '@/lib/utils'

export type MakeKind = 'doc' | 'list' | 'design' | 'app'

type Kind = {
  kind: MakeKind
  name: string
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  /** What the teammate is asked, with the request and where it goes. */
  ask: (request: string, folder: string) => string
  beta?: boolean
}

const where = (folder: string) => (folder ? ` in the library folder ${folder}` : ' in the library')

export const MAKE_KINDS: Kind[] = [
  {
    kind: 'doc',
    name: 'Doc',
    icon: FileText,
    ask: (r, f) => `Write a doc${where(f)}: ${r}`,
  },
  {
    kind: 'list',
    name: 'List',
    icon: ListChecks,
    ask: (r, f) => `Make a checklist${where(f)}: ${r}`,
  },
  {
    kind: 'design',
    name: 'Design',
    icon: Palette,
    ask: (r, f) => `Make a design${where(f)}: ${r}`,
  },
  {
    kind: 'app',
    name: 'App',
    icon: AppWindow,
    ask: (r, f) => `Make an app${where(f)}: ${r}`,
    beta: true,
  },
]

/** A coloured tile with its dot grid (globals.css, [data-library-tile]) and its icon. */
function Tile({
  kind,
  icon: Icon,
  name,
  beta,
  ...rest
}: {
  kind: CardKind
  icon: Kind['icon']
  name: string
  beta?: boolean
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...rest}
      style={kindStyle(kind)}
      className="group/tile flex w-28 shrink-0 flex-col gap-2 text-left outline-none"
    >
      <span
        data-library-tile
        className="relative grid h-[4.75rem] w-full place-items-center overflow-hidden rounded-[calc(var(--radius)-4px)] border border-[color-mix(in_oklch,var(--kind)_30%,transparent)] bg-[color-mix(in_oklch,var(--kind)_18%,var(--card))] text-[var(--kind)] transition group-hover/tile:-translate-y-0.5 group-hover/tile:shadow-md group-focus-visible/tile:ring-2 group-focus-visible/tile:ring-ring/50"
      >
        <Icon aria-hidden className="relative size-7 stroke-[1.75]" />
      </span>
      <span className="flex items-center gap-1.5 text-sm font-semibold">
        {name}
        {beta && (
          <span className="rounded-full bg-secondary px-1.5 text-[0.6875rem] font-semibold text-muted-foreground">
            Beta
          </span>
        )}
      </span>
    </button>
  )
}

export function CreateTiles({
  folder,
  apps,
  onBlank,
  onUpload,
  onAsk,
}: {
  /** The folder shown: what is made goes there. */
  folder: string
  /** Apps (docs/apps.md), for people who have them. */
  apps: boolean
  /** Starts a blank doc or list in the folder shown. */
  onBlank: (kind: 'doc' | 'list') => void
  onUpload: () => void
  /** Opens a new thread with this message. */
  onAsk: (message: string) => void
}) {
  // No List tile for now: a blank list looks like a blank doc. Lists start from the + menu.
  const kinds = MAKE_KINDS.filter((k) => k.kind !== 'list' && (apps || k.kind !== 'app'))
  return (
    <section aria-labelledby="make-something-new" className="flex flex-col gap-2.5">
      <h2 id="make-something-new" className="text-sm font-semibold">
        Make something new
      </h2>
      {/* Room around the tiles: the row scrolls sideways, which clips a lifted tile and its shadow. */}
      <div className="-m-2 flex gap-4 overflow-x-auto p-2">
        {kinds.map((k) => (
          <Tile
            key={k.kind}
            kind={k.kind}
            icon={k.icon}
            name={k.name}
            beta={k.beta}
            onClick={() =>
              k.kind === 'doc' || k.kind === 'list' ? onBlank(k.kind) : onAsk(k.ask('', folder))
            }
          />
        ))}
        <Tile kind="file" icon={Upload} name="Upload" onClick={onUpload} />
      </div>
    </section>
  )
}

/** A new thread with a message written for the teammate: change it if you like, then send. */
export function AskDialog({
  message,
  teammates,
  title = 'Ask a teammate',
  onClose,
}: {
  message: string
  teammates: Teammate[]
  title?: string
  onClose: () => void
}) {
  const draft = useThreadDraft()
  const [lastId, setLastId] = useLastTeammate()
  const teammate = teammates.find((t) => t.id === lastId) ?? teammates[0]
  const set = draft.setText
  useEffect(() => set(message), [message, set])
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className={cn('max-h-[90vh] overflow-y-auto sm:max-w-xl')}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {teammate ? (
          <NewThread
            teammate={teammate}
            picker={{ teammates, onChange: setLastId }}
            draft={draft}
            rows={5}
            openAtOnce
            autoFocus
            onStarted={onClose}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Add a teammate first.</p>
        )}
      </DialogContent>
    </Dialog>
  )
}
