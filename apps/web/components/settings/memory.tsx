'use client'
// Settings → Memory: what teammates know. The workspace's memory, each project's and each
// teammate's, with the lines removed from them, and the summaries written when a thread goes
// quiet. Editing one opens it in the document editor beside the page, Settings closed. The
// Library's search still finds all of it.
import Link from 'next/link'
import { timeAgo } from '@/components/dashboard'
import { MemoryCard } from '@/components/memory-card'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { useApi, type MemoryOverview } from '@/lib/api'
import { closeSettings } from '@/lib/settings-dialog'

export default function MemorySettings() {
  const memory = useApi<MemoryOverview>('/library/memory', ['library.updated'])
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <MemoryOverviewCards overview={memory.data} reload={memory.reload} />
    </div>
  )
}

function MemoryOverviewCards({
  overview,
  reload,
}: {
  overview: MemoryOverview | undefined
  reload: () => Promise<void>
}) {
  if (!overview) return <p className="text-sm text-muted-foreground">Loading…</p>
  return (
    <>
      <MemoryCard
        title="Workspace"
        description="People, terms, decisions and where things live. Every teammate loads it."
        file={overview.workspace}
        target={{ kind: 'workspace_memory' }}
        onSaved={reload}
        onEdit={closeSettings}
      />
      {/* A project's empty memory is on its own page; here it would only add an empty card. */}
      {overview.projects
        .filter(
          (p) =>
            p.memory.documentId &&
            (p.memory.archived > 0 || p.memory.text.replace(/^#[^\n]*\n+/, '').trim()),
        )
        .map((p) => (
          <MemoryCard
            key={p.projectId}
            title={p.name}
            description={`What teammates know about this project. Every thread in it loads the core; topics, when its work touches them.`}
            file={p.memory}
            target={{ kind: 'project_memory', projectId: p.projectId }}
            onSaved={reload}
            onEdit={closeSettings}
          />
        ))}
      {overview.teammates.map((t) => (
        <MemoryCard
          key={t.teammateId}
          title={t.name}
          description={`What ${t.name} has learned about its job. Only ${t.name} loads it.`}
          file={t.memory}
          target={{ kind: 'teammate_memory', teammateId: t.teammateId }}
          onSaved={reload}
          onEdit={closeSettings}
        />
      ))}
      <Card className="gap-0 overflow-hidden pb-0">
        <CardHeader className="pb-4">
          <CardTitle>
            <h2 className="text-base font-bold">Thread summaries</h2>
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            Written when a thread goes quiet. Teammates find them with search.
          </p>
        </CardHeader>
        <CardContent className="px-0">
          {overview.summaries.length === 0 ? (
            <p className="border-t px-6 py-3 text-sm text-muted-foreground">None yet.</p>
          ) : (
            overview.summaries.map((s) => (
              <div key={s.sessionId} className="flex flex-col gap-1 border-t px-6 py-3">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3">
                  <Link
                    href={`/app/threads/${s.sessionId}`}
                    onClick={closeSettings}
                    className="truncate text-sm font-semibold hover:underline"
                  >
                    {s.title}
                  </Link>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {timeAgo(s.updatedAt)}
                  </span>
                </div>
                <p className="text-sm text-muted-foreground">
                  {s.text.replace(/^#[^\n]*\n+/, '').trim()}
                </p>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </>
  )
}
