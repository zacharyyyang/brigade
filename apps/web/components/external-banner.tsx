'use client'

// What a thread waits on outside Brigade (a Multica issue): shown at its top while it runs
// there, so a thread that handed work to Multica does not look stopped. The same state marks
// its row in the sidebar (sidebar-threads.tsx); it comes from POST /hooks/note.
import { Clock, LoaderCircle } from 'lucide-react'
import type { ExternalWork } from '@/lib/api'

const LABELS: Record<ExternalWork['status'], string> = {
  queued: '排队中',
  in_progress: '执行中',
  in_review: '审查中',
}

export function ExternalBanner({ external }: { external?: ExternalWork | null }) {
  if (!external) return null
  return (
    <div className="bg-card mb-4 flex min-w-0 items-center gap-2.5 rounded-2xl border px-4 py-3 shadow-sm">
      {external.status === 'queued' ? (
        <Clock className="text-muted-foreground size-4 shrink-0" />
      ) : (
        <LoaderCircle className="text-primary size-4 shrink-0 animate-spin" />
      )}
      <span className="shrink-0 text-sm font-medium">Multica {external.identifier}</span>
      <span className="text-muted-foreground shrink-0 text-sm">· {LABELS[external.status]}</span>
      {external.title ? (
        <span className="text-muted-foreground truncate text-sm">{external.title}</span>
      ) : null}
    </div>
  )
}