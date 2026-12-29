'use client'
import type { ProjectWorkRow, TaskPriority } from '@brigade/contracts'
import {
  ChevronRight,
  ListOrdered,
  MessageSquare,
  RotateCcw,
  Square,
  Pause,
  Play,
} from 'lucide-react'
import Link from 'next/link'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { isAdmin, TeammateAvatar, useDashboard } from '@/components/dashboard'
import { PullCard } from '@/components/pull-card'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { api, isList, useApi } from '@/lib/api'
import { useLive } from '@/lib/use-live'
import { workGroups, workSummary } from '@/lib/project-chat'
import { duration } from '@/lib/thread-times'
import { cn } from '@/lib/utils'

export function useChatHold(enabled: boolean) {
  return useApi<{ paused: boolean }>(enabled ? '/projects/chat/hold' : null, ['projects.updated'])
}

/** Available even before this member has a chat. A workspace hold never resumes an individual stop. */
export function WorkspaceHold({ hold }: { hold: ReturnType<typeof useChatHold> }) {
  const { me } = useDashboard()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const paused = hold.data?.paused
  if (paused === undefined || !isAdmin(me)) return null
  const toggle = async () => {
    if (
      busy ||
      !confirm(
        paused
          ? 'Resume project chats for everyone in this workspace? Individually stopped chats stay stopped.'
          : 'Pause all project chats in this workspace? Leads stop and reports wait. Threads already doing the work continue.',
      )
    )
      return
    setBusy(true)
    setNotice('')
    try {
      const result = await api<{ unreachable: number }>('/projects/chat/hold', {
        method: 'PUT',
        body: { paused: !paused },
      })
      if (result.unreachable)
        setNotice('Some computers did not confirm the stop. New work is on hold.')
    } catch (e) {
      setNotice((e as Error).message)
    } finally {
      await hold.reload()
      setBusy(false)
    }
  }
  return (
    <div className="text-xs text-muted-foreground">
      <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={toggle}>
        {paused ? <Play /> : <Pause />}
        <span>{paused ? 'Resume all project chats' : 'Pause all project chats'}</span>
      </Button>
      {notice && (
        <p role="status" className="px-2 pt-1">
          {notice}
        </p>
      )}
    </div>
  )
}

function ComputerWait({ wait }: { wait: NonNullable<ProjectWorkRow['queue']> }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <span className="block text-xs wrap-anywhere">
      Waiting for {wait.reason === 'memory' ? 'memory' : 'a free slot'} on {wait.computer}
      <span className="whitespace-nowrap text-muted-foreground tabular-nums">
        {' · '}
        {duration(Math.max(0, now - Date.parse(wait.since)))}
      </span>
    </span>
  )
}

function WorkRow({
  row,
  held,
  rows,
  reload,
  close,
}: {
  row: ProjectWorkRow
  held: boolean
  rows: ProjectWorkRow[]
  reload: () => unknown
  close: () => void
}) {
  const [guide, setGuide] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState(false)
  const [messageId, setMessageId] = useState('')
  const work = row.work
  const task = row.task
  const manage = async (change: { action: 'pause' | 'resume' } | { priority: TaskPriority }) => {
    if (!task || busy || held) return
    setBusy(true)
    setError('')
    try {
      await api('/threads/' + row.parentId + '/chat/tasks/' + task.id, {
        body: { version: task.version, ...change },
      })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      await reload()
      setBusy(false)
    }
  }
  const dependency = (id: string) =>
    rows.find((r) => (r.task?.id ?? r.id) === id)?.title ?? 'Detached task'
  const editTask = !!task && row.mayManage && task.state !== 'done'
  const paused = task?.state === 'paused'
  const wait = paused ? work?.wait : undefined
  const run = async (action: 'interrupt' | 'retry' | 'messages') => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api('/threads/' + row.id + '/' + action, {
        body: action === 'messages' ? { text, messageId } : {},
      })
      if (action === 'messages') {
        setGuide(false)
        setText('')
        setSent(true)
      }
      await reload()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const retry = row.status === 'failed'
  const running = !row.queue && ['running', 'starting'].includes(row.status)
  const status = {
    review: 'Waiting for verification',
    queued: '',
    ready: '',
    paused: '',
    blocked: '',
    failed: 'Failed',
    needs_parent: 'Waiting for the lead',
    waiting: row.lead ? 'Waiting for the lead' : 'Waiting for sub-threads',
    cancelled: 'Cancelled',
    idle: 'Idle',
    needs_you: '',
    scheduled: '',
    suggested: '',
    done: '',
    working: '',
  }[row.state]
  return (
    <li className="py-2">
      <div className="flex items-center gap-1">
        <Link
          href={'/app/threads/' + (row.lead ? row.parentId : row.id)}
          onClick={close}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-1 hover:bg-accent"
        >
          <TeammateAvatar teammate={row.teammate} className="size-6 shrink-0" />
          <span className="min-w-0">
            <span className="block text-sm font-medium wrap-anywhere">{row.title}</span>
            {row.queue && <ComputerWait wait={row.queue} />}
            <span className="block truncate text-xs text-muted-foreground">
              {[
                row.teammate.name,
                row.lead && 'Project lead',
                status,
                task?.priority === 'high' && 'High priority',
                task?.priority === 'low' && 'Low priority',
                sent && 'Message sent',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {!!task?.blockedBy.length && (
              <span className="block truncate text-xs text-muted-foreground">
                Waiting for {task.blockedBy.map(dependency).join(', ')}
              </span>
            )}
            {wait?.kind === 'person' && <span className="line-clamp-2 text-xs">{wait.ask}</span>}
            {wait?.kind === 'event' && (
              <span className="line-clamp-2 text-xs text-muted-foreground">
                Until{' '}
                {new Date(wait.until).toLocaleString(undefined, {
                  weekday: 'short',
                  day: 'numeric',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                })}{' '}
                · {wait.for}
              </span>
            )}
            {work?.next && !wait && !task?.blockedBy.length && (
              <span className="line-clamp-2 text-xs text-muted-foreground">Next · {work.next}</span>
            )}
          </span>
        </Link>
        {/* A question of its lead's is answered, not resumed. */}
        {editTask && (task.state === 'queued' || paused) && wait?.kind !== 'person' && (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={busy || held}
            tooltip={paused ? 'Resume task' : 'Pause task'}
            aria-label={(paused ? 'Resume ' : 'Pause ') + row.title}
            onClick={() => void manage({ action: paused ? 'resume' : 'pause' })}
          >
            {paused ? <Play /> : <Pause />}
          </Button>
        )}
        {row.mayWrite && (
          <>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              tooltip="Send instructions"
              aria-label={'Message ' + row.title}
              disabled={busy}
              onClick={() => {
                setGuide(!guide)
                setSent(false)
              }}
            >
              <MessageSquare />
            </Button>
            {(running || retry) && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                disabled={busy}
                tooltip={retry ? 'Retry' : 'Stop'}
                aria-label={(retry ? 'Retry ' : 'Stop ') + row.title}
                onClick={() => void run(retry ? 'retry' : 'interrupt')}
              >
                {retry ? <RotateCcw /> : <Square />}
              </Button>
            )}
          </>
        )}
      </div>
      {guide && (
        <form
          className="mt-1 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim()) void run('messages')
          }}
        >
          <textarea
            autoFocus
            aria-label={'Instructions for ' + row.title}
            className="min-w-0 flex-1 resize-none rounded-xl bg-muted p-2 text-sm"
            disabled={busy}
            value={text}
            placeholder={'Message ' + row.teammate.name + ' directly'}
            onChange={(e) => {
              setText(e.target.value)
              setMessageId(crypto.randomUUID?.() ?? 'guide-' + Date.now().toString(36))
            }}
          />
          <Button size="sm" disabled={busy || !text.trim()}>
            Send
          </Button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive-text">
          {error}
        </p>
      )}
      {(work || row.report) && (
        <details className="mt-1 ml-9 text-xs text-muted-foreground">
          <summary className="cursor-pointer hover:text-foreground">
            {work?.result ? 'Verified result' : row.report ? 'Report and details' : 'Task details'}
          </summary>
          <div className="mt-2 space-y-1.5 wrap-anywhere">
            {work && (
              <>
                {editTask && !row.queue && (
                  <label className="flex items-center gap-2">
                    Priority
                    <select
                      className="rounded-md bg-muted px-2 py-1 text-foreground"
                      aria-label={'Priority for ' + row.title}
                      value={task.priority}
                      disabled={busy || held}
                      onChange={(e) => void manage({ priority: e.target.value as TaskPriority })}
                    >
                      <option value="high">High</option>
                      <option value="normal">Normal</option>
                      <option value="low">Low</option>
                    </select>
                  </label>
                )}
                {row.lead && task?.threadId && (
                  <Link
                    className="underline"
                    href={'/app/threads/' + task.threadId}
                    onClick={close}
                  >
                    Open earlier thread
                  </Link>
                )}
                {work.goal !== row.title && <p>Goal · {work.goal}</p>}
                {work.checkpoint && <p>Checkpoint · {work.checkpoint}</p>}
                <p>Expected · {work.expected}</p>
                {work.decisions.map((v, i) => (
                  <p key={i}>Decision · {v}</p>
                ))}
                {work.dependsOn.map((id) => (
                  <p key={id}>Depends on · {dependency(id)}</p>
                ))}
              </>
            )}
            {(work?.result || row.report) && (
              <p className="text-foreground">{work?.result || row.report}</p>
            )}
          </div>
        </details>
      )}
      {row.pulls.map((p) => (
        <div key={p.repository + p.number} className="mt-2">
          <PullCard {...p} />
        </div>
      ))}
    </li>
  )
}

export function useProjectWork(threadId: string | null) {
  const work = useApi<ProjectWorkRow[]>(
    threadId ? '/threads/' + threadId + '/chat/work' : null,
    ['tickets.updated', 'pulls.updated'],
    isList,
  )
  // Reports often arrive together. One refresh covers a burst, and unrelated threads
  // elsewhere in the workspace should not reload a project's full history.
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      timer.current = undefined
    },
    [threadId],
  )
  useLive((m) => {
    if (!threadId || m.type !== 'thread.updated' || timer.current) return
    if (
      m.sessionId !== threadId &&
      m.rootId !== threadId &&
      !work.data?.some((r) => r.id === m.sessionId)
    )
      return
    timer.current = setTimeout(() => {
      timer.current = undefined
      void work.reload()
    }, 200)
  })
  const groups = useMemo(() => workGroups(threadId ? (work.data ?? []) : []), [threadId, work.data])
  const childStates = useMemo(() => {
    const labels = new Map<string, string>()
    for (const { rows, label } of groups)
      for (const row of rows)
        if (!row.lead) labels.set(row.id, row.state === 'failed' ? 'failed' : label.toLowerCase())
    return labels
  }, [groups])
  const goals = useMemo(
    () => (threadId ? (work.data ?? []) : []).flatMap((r) => (r.goal ? [r.goal] : [])),
    [threadId, work.data],
  )
  const asking = groups.some((g) => g.rows.some((r) => r.state === 'needs_you'))
  return { ...work, groups, goals, asking, childStates }
}

export function ProjectWork({
  work,
  hold,
  children,
}: {
  work: ReturnType<typeof useProjectWork>
  children: ReactNode
  hold: ReturnType<typeof useChatHold>
}) {
  const [open, setOpen] = useState(false)
  const { groups } = work
  const paused = hold.data?.paused
  const summaryId = useId()
  const { queue, visible, more } = workSummary(groups)
  const first = queue[0]?.rows[0]
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          className="mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent"
          aria-label="Show project work"
          aria-describedby={summaryId}
        >
          <span id={summaryId} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {paused && <span className="text-warning">Workspace paused</span>}
            {visible.map(({ label, rows }, i) => (
              <span key={label} className={cn(label === 'Needs you' && 'font-medium text-warning')}>
                {i > 0 && <span className="mr-2 text-muted-foreground">·</span>}
                {rows.length}{' '}
                {label === 'Needs you'
                  ? rows.length === 1
                    ? 'needs you'
                    : 'need you'
                  : label.toLowerCase()}
              </span>
            ))}
            {more > 0 && <span>· {more} more</span>}
            {!groups.length && 'Project work'}
            {first && (
              <span className="flex min-w-0 basis-full items-center gap-2">
                <ListOrdered aria-hidden className="size-3.5 shrink-0" />
                <span className="shrink-0 font-medium text-foreground">
                  {queue.map((g) => g.rows.length + ' ' + g.label.toLowerCase()).join(' · ')}
                </span>
                <span className="truncate" title={first.title}>
                  {first.title}
                </span>
              </span>
            )}
          </span>
          <ChevronRight className="ml-auto size-3.5 shrink-0" />
        </button>
      </SheetTrigger>
      <SheetContent className="w-full gap-0 sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Project work</SheetTitle>
          <SheetDescription>Manage the queue or message a teammate directly.</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-2">
          {open && children}
          {work.error ? (
            <p role="alert" className="text-sm">
              {work.error.message}
            </p>
          ) : (
            !groups.length && (
              <p className="text-sm text-muted-foreground">
                {work.data ? 'No tasks yet.' : 'Loading…'}
              </p>
            )
          )}
          {/* Keep each row under one parent so a live status change preserves its draft. */}
          <ul>
            {groups.flatMap(({ label, rows }) => [
              <li key={label} className="mt-5 first:mt-0">
                <h3 className="px-1 text-[13px] font-semibold">
                  {label} <span className="ml-1 text-muted-foreground">{rows.length}</span>
                </h3>
                {label === 'Ready' && (
                  <p className="px-1 text-xs text-muted-foreground">
                    For the project lead, in priority order
                  </p>
                )}
                {label === 'Queued' && rows.length > 1 && (
                  <p className="px-1 text-xs text-muted-foreground">Longest wait first</p>
                )}
              </li>,
              ...rows.map((row) => (
                <WorkRow
                  key={row.task?.id ?? row.id}
                  held={!!paused}
                  row={row}
                  rows={work.data ?? []}
                  reload={work.reload}
                  close={() => setOpen(false)}
                />
              )),
            ])}
          </ul>
        </div>
        <div className="flex justify-end p-3">
          <WorkspaceHold hold={hold} />
        </div>
      </SheetContent>
    </Sheet>
  )
}
