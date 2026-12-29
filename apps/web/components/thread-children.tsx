'use client'
// Child threads, shown in their parent: they are out of the sidebar. A line each
// where a teammate started one, the runs of a schedule that reports here, those at
// work and the asks of a child waiting on a person at the end of the conversation,
// and in a child, the way back to its parent.
import {
  childNote,
  type NoteThread,
  noteThreads,
  type QueuedMessageAction,
} from '@brigade/contracts'
import { ChevronRight, Clock, CornerDownRight, CornerUpLeft, Eye, Send } from 'lucide-react'
import Link from 'next/link'
import { useLayoutEffect, useRef, useState } from 'react'
import { Markdown } from '@/components/markdown'
import { TeammateAvatar } from '@/components/dashboard'
import { ThreadStatusIcon } from '@/components/sidebar-threads'
import type { QueuedMessage } from '@/components/thread-view'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Hint } from '@/components/ui/tooltip'
import { api, type ThreadChild } from '@/lib/api'
import { cn } from '@/lib/utils'

const REPORTS: Record<string, string> = {
  nothing: 'nothing new',
  report: 'reported',
  needs_person: 'needs you',
  needs_parent: 'needs parent',
  failed: 'failed',
  cancelled: 'cancelled',
}

/** What it is at, in a few words. */
function stateText(child: ThreadChild) {
  if (child.tickets.length) return 'needs you'
  if (child.report) return REPORTS[child.report.status] ?? child.report.status
  if (child.status === 'starting' || child.status === 'running') return 'working'
  if (child.reportDueAt) return 'in conversation'
  if (child.status === 'failed') return 'failed'
  return child.awaited ? 'working' : 'idle'
}

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

const when = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })

/**
 * Send a child's last message to its parent now, as its report: a person talked with it there
 * and is done, rather than waiting until they have been quiet a while.
 */
export function SendToParent({ threadId, className }: { threadId: string; className?: string }) {
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle')
  if (state === 'sent')
    return <span className={cn('text-xs text-muted-foreground', className)}>Sent</span>
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={className}
      disabled={state === 'sending'}
      tooltip="Send its last message to the parent thread now, as its report"
      onClick={() => {
        setState('sending')
        api(`/threads/${threadId}/report`, { body: {} }).then(
          () => setState('sent'),
          () => setState('failed'),
        )
      }}
    >
      <Send aria-hidden />
      {state === 'failed' ? 'Try again' : 'Send to parent'}
    </Button>
  )
}

/** The color of its state's label: reported, working, needs you and failed stand out; the rest is grey. */
const STATE_TONES: Record<string, string> = {
  reported: 'bg-success/15 text-success',
  working: 'bg-primary/15 text-primary',
  'needs you': 'bg-warning/15 text-warning',
  'needs parent': 'bg-primary/15 text-primary',
  failed: 'bg-destructive/15 text-destructive-text',
}

/** One child as a line: who, its title, where it is at as a label. Opens it. */
export function ChildLine({ child, className }: { child: ThreadChild; className?: string }) {
  const summary = child.report && child.report.status !== 'nothing' ? child.report.summary : null
  const sendable = !!child.reportDueAt && !child.report && child.mayPrompt
  const state = stateText(child)
  const line = (
    <Link
      href={`/app/threads/${child.id}`}
      className={cn(
        'flex min-w-0 flex-col rounded-lg px-2 py-1.5 text-sm hover:bg-accent',
        sendable ? 'flex-1' : className,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {/* Marks it as a child of this thread; its state stays the label at the end. */}
        <CornerDownRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">{child.teammate.name}</span>
        <span className="min-w-0 flex-1 truncate font-medium">{child.title}</span>
        <span
          className={cn(
            'shrink-0 rounded-md px-1.5 py-0.5 text-xs leading-none font-medium',
            STATE_TONES[state] ?? 'bg-muted text-muted-foreground',
          )}
        >
          {state}
        </span>
      </span>
      {summary && (
        <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{plain(summary)}</span>
      )}
    </Link>
  )
  if (!sendable) return line
  return (
    <div className={cn('flex min-w-0 items-center gap-1', className)}>
      {line}
      {/* A new conversation offers it again. */}
      <SendToParent key={child.reportDueAt} threadId={child.id} className="shrink-0" />
    </div>
  )
}

/** Its dot in a report note: as it was when the note was written. */
const NOTE_DOTS: Record<string, string> = {
  failed: 'failed',
  needs_person: 'waiting',
}

/** Markdown as the line it reads as, for an excerpt: without its marks. */
const plain = (markdown: string) =>
  markdown
    .replace(/^```.*$/gm, '')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .trim()

/**
 * "Verdict posted on GitHub: changes requested (#698, commit 945a87d)." or "No verdict posted
 * on GitHub (#698)." (verdictLine): what Brigade puts ahead of a review's report.
 */
const VERDICT =
  /^(?:Verdict posted on GitHub: (approved|changes requested) \([^)]*\)|No verdict posted on GitHub \([^)]*\))\.\s*/

/** What a review's line says happened, by how it ended. */
const REVIEW_ENDS: Record<string, string> = {
  report: 'came in',
  nothing: 'came in',
  needs_person: 'needs you',
  needs_parent: 'needs its parent',
  failed: 'failed',
  cancelled: 'was cancelled',
}

/**
 * A review's report, as a plain grey line like Worked's: its pull request's card says the
 * verdict already, so the line only says the review came in, and unfolds what it said.
 */
function ReviewReported({ thread, summary }: { thread: NoteThread; summary: string }) {
  const who = thread.teammate ? `${thread.teammate}'s review` : 'The review'
  const end = thread.status ? (REVIEW_ENDS[thread.status] ?? thread.status) : 'is under way'
  return (
    <Collapsible className="flex flex-col gap-2">
      <CollapsibleTrigger
        disabled={!summary}
        className="group flex items-center gap-1 self-start text-left text-xs text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground"
      >
        {who} {end}
        {summary && (
          <ChevronRight
            className="size-3 flex-none transition-transform group-data-[state=open]:rotate-90"
            aria-hidden
          />
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2">
        <Markdown text={summary} className="text-sm text-muted-foreground" />
        <Link
          href={`/app/threads/${thread.id}`}
          className="flex items-center gap-1 self-start text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          Open the review
          <ChevronRight aria-hidden className="size-3" />
        </Link>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * A thread a report note tells about: a review as a grey line, any other as a card that opens
 * it (ReportCard).
 */
export function ReportedThread({ thread }: { thread: NoteThread }) {
  // A review's verdict, which Brigade puts ahead of its report (verdictLine), says it is one.
  const verdict = VERDICT.exec(thread.summary.trim())
  const summary = (verdict ? thread.summary.trim().slice(verdict[0].length) : thread.summary).trim()
  if (verdict) return <ReviewReported thread={thread} summary={summary} />
  return <ReportCard thread={thread} summary={summary} />
}

/**
 * Any other thread a report note tells about, as one card that opens it: its dot, who, its
 * title, then the start of what it said, which Show more unfolds in place.
 */
function ReportCard({ thread, summary }: { thread: NoteThread; summary: string }) {
  const [open, setOpen] = useState(false)
  // Show more only when the report runs past its two lines.
  const [long, setLong] = useState(false)
  const clamped = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = clamped.current
    if (!el) return
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [summary, open])
  // Reported is the usual end: only another one is said in words.
  const state = !thread.status
    ? 'working'
    : thread.status === 'report'
      ? null
      : (REPORTS[thread.status] ?? thread.status)
  return (
    <div
      className={cn(
        'relative flex min-w-0 flex-col gap-1.5 rounded-xl border bg-card px-3.5 py-3 text-sm',
        // Folded, the whole card opens the thread; unfolded, only its top line, so the
        // report can be selected and its code copied.
        !open && 'hover:bg-accent',
      )}
    >
      <Link
        href={`/app/threads/${thread.id}`}
        className={cn(
          'flex min-w-0 items-center gap-2',
          !open && 'after:absolute after:inset-0 after:rounded-xl',
        )}
      >
        {thread.status === 'report' ? (
          <Hint label="reported">
            <span
              role="img"
              aria-label="reported"
              className="flex size-4 shrink-0 items-center justify-center"
            >
              <span className="size-2 rounded-full bg-success" />
            </span>
          </Hint>
        ) : (
          <ThreadStatusIcon
            status={thread.status ? (NOTE_DOTS[thread.status] ?? 'done') : 'running'}
            unread={false}
          />
        )}
        {thread.teammate && (
          <span className="shrink-0 text-muted-foreground">{thread.teammate}</span>
        )}
        <span className="min-w-0 flex-1 truncate font-medium">{thread.title}</span>
        {state && <span className="shrink-0 text-xs text-muted-foreground">{state}</span>}
        <ChevronRight aria-label="Open" className="size-4 shrink-0 text-muted-foreground" />
      </Link>
      {summary &&
        (open ? (
          <Markdown text={summary} className="pl-6 text-muted-foreground" />
        ) : (
          <span
            ref={clamped}
            className="line-clamp-2 pl-6 leading-relaxed wrap-anywhere text-muted-foreground"
          >
            {plain(summary)}
          </span>
        ))}
      {summary && (long || open) && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="relative z-10 ml-6 self-start text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  )
}

/**
 * A report note (a child's, or a thread this one follows) as people read it: the threads it
 * tells about, and a line above them when it says more than the cards. null for any other text.
 */
export function reportNote(text: string) {
  const kind = childNote(text)
  if (kind !== 'report' && kind !== 'follow') return null
  const reported = noteThreads(text)
  if (!reported) return null
  // “… has finished:” only repeats the cards; a schedule's run or a late one says more.
  const head =
    kind === 'follow'
      ? 'From a thread this one follows'
      : reported.head && !/finished:$/.test(reported.head)
        ? reported.head
        : null
  return { head, threads: reported.threads }
}

/** A queued message that is a report: it waits in the conversation, not with people's messages. */
export const isQueuedReport = (m: QueuedMessage) => m.memberId === null && !!reportNote(m.text)

/**
 * Reports queued for the teammate, at the end of the conversation: the cards they become
 * once read, faded, with when the teammate reads them and Steer to give one now.
 */
export function QueuedReports({
  queued,
  teammateName,
  canSteer,
  onAction,
}: {
  queued: QueuedMessage[]
  teammateName: string
  /** A turn runs that a report could be steered into. */
  canSteer: boolean
  onAction: (messageId: string, action: QueuedMessageAction) => Promise<void>
}) {
  const [busy, setBusy] = useState<string>()
  const reports = queued.flatMap((m) => {
    const note = m.memberId === null ? reportNote(m.text) : null
    return note ? [{ m, note }] : []
  })
  if (!reports.length) return null
  return (
    <div className="mt-4 flex flex-col gap-4">
      {reports.map(({ m, note }) => (
        <div key={m.messageId} className="flex flex-col gap-2">
          <div className="flex min-h-6 items-center gap-1.5 text-xs text-muted-foreground">
            <Clock aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              {[
                note.head,
                m.waitingFor === 'person'
                  ? `${teammateName} reads it once the pending request is answered`
                  : `${teammateName} reads it after this turn`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {canSteer && m.waitingFor === 'turn' && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy === m.messageId}
                onClick={() => {
                  setBusy(m.messageId)
                  void onAction(m.messageId, { action: 'steer' }).finally(() => setBusy(undefined))
                }}
                tooltip={`Give it to ${teammateName} now, during this turn`}
              >
                <CornerDownRight aria-hidden />
                Steer
              </Button>
            )}
          </div>
          {m.note && <p className="text-xs text-warning">{m.note}</p>}
          <div className="flex flex-col gap-2 opacity-70">
            {note.threads.map((t) => (
              <ReportedThread key={t.id} thread={t} />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

/** Where a start_child call went: the child's line, live, or a plain one while it loads. */
export function StartedChild({
  threadId,
  title,
  children,
  state,
}: {
  state: string | null
  threadId: string
  title: string
  children: ThreadChild[]
}) {
  const child = children.find((c) => c.id === threadId)
  // At work or waiting on a person, its line is at the end of the conversation: only there.
  if (child && atEnd(child)) return null
  if (child) return <ChildLine child={child} className="-mx-2" />
  return (
    <Link
      href={`/app/threads/${threadId}`}
      className="-mx-2 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm hover:bg-accent"
    >
      <CornerDownRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
      {state && (
        <span
          className={cn(
            'shrink-0 text-xs',
            state === 'working'
              ? 'rounded-md bg-primary/15 px-1.5 py-0.5 leading-none font-medium text-primary'
              : state === 'needs you' || state === 'failed'
                ? 'text-warning'
                : 'text-muted-foreground',
          )}
        >
          {state}
        </span>
      )}
    </Link>
  )
}

const working = (c: ThreadChild) =>
  (c.status === 'starting' || c.status === 'running') && !c.tickets.length

/** At work, without a ticket: its line hangs under its parent's, at the end of the conversation. */
export const isChildWorking = working

/** Shown at the end of the conversation, by ChildrenWorking or ChildrenWaiting. */
export const atEnd = (c: ThreadChild) => working(c) || c.tickets.length > 0

/**
 * A child's branch: a line down from its parent's avatar, which the last one ends in a rounded
 * elbow at its own row, as the sidebar draws child threads.
 */
const BRANCH =
  'relative pl-3.5 before:pointer-events-none before:absolute before:top-0 before:bottom-0 before:left-0 before:border-l before:border-border last:before:bottom-auto last:before:h-4 last:before:w-2 last:before:rounded-bl-lg last:before:border-b'

/**
 * The children at work, each a branch under the line above it (its parent's): who, what, a dot
 * while it works. Each goes once it stops, and its report follows.
 */
export function SubThreadsWorking({ children }: { children: ThreadChild[] }) {
  const busy = children.filter(working)
  if (!busy.length) return null
  return (
    // The line starts under the centre of the parent's avatar (size-5).
    <div className="ml-2.5 flex flex-col">
      {busy.map((child) => (
        <div key={child.id} className={BRANCH}>
          <Link
            href={`/app/threads/${child.id}`}
            className="flex h-8 min-w-0 items-center gap-2 rounded-lg px-1.5 text-sm hover:bg-accent"
          >
            <TeammateAvatar teammate={child.teammate} className="size-5 flex-none" />
            <span className="shrink-0 text-foreground">{child.teammate.name}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{child.title}</span>
            <Hint label="Working">
              <span
                role="img"
                aria-label="working"
                className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
              />
            </Hint>
            <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </Link>
        </div>
      ))}
    </div>
  )
}

/**
 * The children at work while their parent's teammate is not: a line for the teammate, saying
 * whom it waits for, and theirs as branches under it. While its turn runs, its Working line
 * is their parent instead.
 */
export function ChildrenWorking({
  children,
  teammate,
  className,
}: {
  children: ThreadChild[]
  teammate: { id: string; name: string }
  className?: string
}) {
  const busy = children.filter(working)
  if (!busy.length) return null
  const awaited = busy.filter((c) => c.awaited)
  const status =
    awaited.length === 1
      ? `Waiting for ${awaited[0]!.teammate.name}`
      : awaited.length > 1
        ? `Waiting for ${awaited.length} sub-threads`
        : busy.length === 1
          ? '1 sub-thread working'
          : `${busy.length} sub-threads working`
  return (
    <div data-look="sub-threads" className={cn('flex min-w-0 flex-col text-sm', className)}>
      <div className="flex h-8 min-w-0 items-center gap-2">
        <TeammateAvatar teammate={teammate} className="size-5 flex-none" />
        <span className="shrink-0 text-foreground">{teammate.name}</span>
        <span className="min-w-0 truncate text-muted-foreground">{status}</span>
      </div>
      <SubThreadsWorking children={busy} />
    </div>
  )
}

/**
 * The children that wait on a person, at the end of the conversation: its ticket is
 * answered in the child, where the teammate asking it works.
 */
export function ChildrenWaiting({ children }: { children: ThreadChild[] }) {
  const waiting = children.filter((c) => c.tickets.length > 0)
  if (!waiting.length) return null
  return (
    <div className="mt-4 flex flex-col gap-2">
      {waiting.map((child) => (
        <Link
          key={child.id}
          href={`/app/threads/${child.id}`}
          className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2.5 text-sm hover:bg-warning/15"
        >
          <ThreadStatusIcon status="waiting" className="mt-0.5" />
          <span className="min-w-0 flex-1">
            <span className="font-medium">
              {child.teammate.name} needs you in “{child.title}”
            </span>
            <span className="block text-muted-foreground">{child.tickets[0]!.title}</span>
          </span>
          <span className="shrink-0 font-medium text-warning">Open</span>
        </Link>
      ))}
    </div>
  )
}

/**
 * Every child of the thread, for its panel: those a teammate started, then each
 * schedule's runs, those with nothing new folded into one line.
 */
export function ChildrenList({ children }: { children: ThreadChild[] }) {
  const started = children.filter((c) => !c.schedule)
  const bySchedule = new Map<string, ThreadChild[]>()
  for (const c of children)
    if (c.schedule) bySchedule.set(c.schedule.id, [...(bySchedule.get(c.schedule.id) ?? []), c])
  if (!children.length) return null
  return (
    <div className="flex flex-col gap-1">
      {started.map((child) => (
        <ChildLine key={child.id} child={child} />
      ))}
      {[...bySchedule.values()].map((runs) => (
        <ScheduleRuns key={runs[0]!.schedule!.id} runs={runs} />
      ))}
    </div>
  )
}

/** A schedule's runs: those that said something, and the quiet ones as one line that unfolds. */
function ScheduleRuns({ runs }: { runs: ThreadChild[] }) {
  const [open, setOpen] = useState(false)
  const quiet = runs.filter((r) => r.report?.status === 'nothing' && !r.tickets.length)
  const shown = runs.filter((r) => !quiet.includes(r))
  return (
    <div className="flex flex-col gap-1">
      <p className="px-2 pt-2 text-xs font-medium text-muted-foreground">
        Runs of “{runs[0]!.schedule!.title}”
      </p>
      {shown.map((child) => (
        <ChildLine key={child.id} child={child} />
      ))}
      {quiet.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-accent"
          >
            {quiet.length === 1
              ? `1 run with nothing new · ${when(quiet[0]!.createdAt)}`
              : `${quiet.length} runs with nothing new · last ${when(quiet[0]!.createdAt)}`}
          </button>
          {open && quiet.map((child) => <ChildLine key={child.id} child={child} />)}
        </>
      )}
    </div>
  )
}

/** In a child: the thread it was started from, which its report goes to, and the others it wakes. */
export function ParentLink({
  threadId,
  parent,
  followers = [],
  reportDueAt = null,
}: {
  threadId: string
  parent: { id: string; title: string }
  followers?: { id: string; title: string }[]
  /** A person talked with it here: its last message goes to the parent then, or now from here. */
  reportDueAt?: string | null
}) {
  return (
    <div className="mb-4 flex flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <Link
          href={`/app/threads/${parent.id}`}
          className="flex w-fit max-w-full min-w-0 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <CornerUpLeft aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">From “{parent.title}”</span>
        </Link>
        {reportDueAt && (
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            Its last message goes to the parent at {time(reportDueAt)}, unless someone writes here
            <SendToParent key={reportDueAt} threadId={threadId} />
          </span>
        )}
      </div>
      {followers.length > 0 && <FollowedBy followers={followers} />}
    </div>
  )
}

/** Threads of other runs that follow it (follow_thread): its report wakes them too. */
function FollowedBy({ followers }: { followers: { id: string; title: string }[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
      <Eye aria-hidden className="size-3.5 shrink-0" />
      <span>
        Followed by {followers.length} other {followers.length === 1 ? 'thread' : 'threads'}:
      </span>
      {followers.map((f, i) => (
        <span key={f.id} className="flex min-w-0 items-center gap-1.5">
          {i > 0 && <span aria-hidden>·</span>}
          <Link href={`/app/threads/${f.id}`} className="max-w-60 truncate hover:text-foreground">
            “{f.title}”
          </Link>
        </span>
      ))}
    </div>
  )
}
