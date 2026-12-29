'use client'
// A project's chat (docs/project-chat.md, the project_chat feature): its box at the top of the
// project's page, and, in the chat itself, what its threads ask the person (answered there, one at
// a time) and why its news is held. A thread's own parts are thread-view.tsx's.
import {
  mentionsToText,
  type Ask,
  type ChatAsk,
  type ChatPause,
  type ProjectChatSummary,
  type Question,
  type QuestionAnswer,
  type TicketAnswer,
} from '@brigade/contracts'
import {
  Plus,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CirclePause,
  Play,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState, type FormEvent, type ReactNode } from 'react'
import { Composer } from '@/components/composer'
import { TeammateAvatar, timeAgo, useDashboard } from '@/components/dashboard'
import { NewThread, useLastTeammate } from '@/components/new-thread'
import { ThreadStatusIcon } from '@/components/sidebar-threads'
import { QuestionCard, TicketCard } from '@/components/thread-view'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { ProjectWork, WorkspaceHold, useChatHold, useProjectWork } from '@/components/project-work'
import { SuggestedGoals, TaskAnswer } from '@/components/task-question'
import { TicketRow } from '@/components/ticket-row'
import { api, isList, useApi, type ProjectDetail, type Ticket, type Teammate } from '@/lib/api'
import { useReplyDraft } from '@/lib/reply-drafts'

import { cn } from '@/lib/utils'

/** The member's chat on its project's page: where it stands, what it last told them, and a box. */
function ChatCard({
  chat,
  project,
  hold,
}: {
  chat: ProjectChatSummary
  project: ProjectDetail
  hold: ReturnType<typeof useChatHold>
}) {
  const paused = hold.data?.paused
  const router = useRouter()
  const [text, setText] = useReplyDraft(chat.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const href = `/app/threads/${chat.id}`
  const work = useProjectWork(chat.id)
  const queued = work.data?.some((row) => row.lead && row.state === 'queued')
  const working = chat.status === 'running' || chat.status === 'starting'

  async function send(e?: FormEvent) {
    e?.preventDefault()
    if (!text.trim() || busy || paused) return
    setBusy(true)
    setError(undefined)
    try {
      await api(`/threads/${chat.id}/messages`, {
        body: { text, messageId: `page-${Date.now().toString(36)}` },
      })
      setText('')
      router.push(href)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Card className="gap-0 overflow-hidden rounded-3xl p-0 shadow-sm">
        <Link
          href={href}
          className="flex items-start gap-3 px-4 pt-4 pb-3 transition-colors hover:bg-accent/60"
        >
          <TeammateAvatar teammate={chat.teammate} className="size-8 flex-none" />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-baseline gap-2 text-sm">
              <span className="shrink-0 font-semibold">{chat.teammate.name}</span>
              <span
                className={cn(
                  'min-w-0 truncate text-xs',
                  chat.pause ? 'text-warning' : 'text-muted-foreground',
                )}
              >
                {chat.pause
                  ? 'Paused'
                  : queued
                    ? 'Queued'
                    : working
                      ? 'Working'
                      : timeAgo(chat.updatedAt)}
              </span>
            </span>
            {chat.said && (
              <span className="line-clamp-3 text-sm wrap-anywhere text-muted-foreground">
                {mentionsToText(chat.said).replace(/[*_`#>]+/g, '')}
              </span>
            )}
          </span>
          <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        </Link>
        <div className="px-2">
          <ProjectWork work={work} hold={hold}>
            <ChatAsks threadId={chat.id} />
          </ProjectWork>
        </div>
        {!paused && (
          <form
            onSubmit={(e) => void send(e)}
            data-composer-frame
            className="relative flex items-end gap-1 border-t p-2"
          >
            <div className="min-w-0 flex-1">
              <Composer
                bare
                rows={1}
                threadId={chat.id}
                value={text}
                onChange={setText}
                onSubmit={() => void send()}
                disabled={busy}
                typeToFocus
                placeholder={`Tell ${chat.teammate.name} what’s next for ${project.name}`}
              />
            </div>
            {text.trim() && (
              <Button
                size="icon-sm"
                className="mb-1 rounded-full [&_svg:not([class*='size-'])]:size-5"
                disabled={busy}
                aria-label={busy ? 'Sending…' : 'Send'}
                tooltip={busy ? 'Sending…' : 'Send (↵)'}
              >
                <ArrowUp aria-hidden />
              </Button>
            )}
          </form>
        )}
        {error && <p className="px-4 pb-3 text-sm text-destructive-text">{error}</p>}
      </Card>
      <ChatAsks threadId={chat.id} />
      <SuggestedGoals
        chatId={chat.id}
        goals={work.goals}
        asking={work.asking}
        held={!!paused}
        onChange={work.reload}
      />
    </div>
  )
}

/**
 * The top of a project's page: its chat, or a new thread of its own. Without the chat's feature,
 * the new-thread box alone, as before.
 */
export function ProjectBox({ project }: { project: ProjectDetail }) {
  const { teammates, me } = useDashboard()
  const on = !!me.features?.includes('project_chat')
  const [chosen, choose] = useLastTeammate()
  const teammate = teammates.find((t) => t.id === chosen) ?? teammates[0]
  const [independent, setIndependent] = useState<string>()
  const alone = independent === project.id
  const hold = useChatHold(on)
  const chat = useApi<ProjectChatSummary | null>(on ? `/projects/${project.id}/chat` : null, [
    'thread.updated',
    'tickets.updated',
  ])
  if (!teammate) return null
  const box = (chatOf: boolean) => (
    <NewThread
      key={chatOf ? 'chat' : 'thread'}
      teammate={teammate}
      rows={2}
      typeToFocus
      openAtOnce
      giveBackHere
      projectId={project.id}
      projectChat={chatOf}
      picker={teammates.length > 1 ? { teammates, onChange: choose } : undefined}
      placeholder={
        chatOf
          ? `Tell ${teammate.name} what you want done in ${project.name}`
          : `Ask ${teammate.name} something for ${project.name}…`
      }
    />
  )
  if (!on) return box(false)
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <h2 className="text-sm font-semibold">{alone ? 'New thread' : 'Project chat'}</h2>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          onClick={() => setIndependent(alone ? undefined : project.id)}
        >
          {alone ? (
            'Back to project chat'
          ) : (
            <>
              <Plus />
              New thread
            </>
          )}
        </Button>
      </div>
      {!alone && hold.error && <p role="alert">{hold.error.message}</p>}
      {!alone && hold.data?.paused && (
        <p className="px-1 text-sm text-muted-foreground">
          Project chats are paused across this workspace. Existing threads continue.
        </p>
      )}
      {alone ? (
        box(false)
      ) : chat.data ? (
        <ChatCard key={chat.data.id} chat={chat.data} project={project} hold={hold} />
      ) : chat.error ? (
        <p role="alert">{chat.error.message}</p>
      ) : hold.data?.paused ? null : chat.data === undefined ? (
        <Skeleton className="h-28 w-full rounded-3xl" />
      ) : (
        <>
          {box(true)}
          <p className="px-1 text-xs text-muted-foreground">
            One conversation for the whole project. {teammate.name} starts the threads, follows
            them, and writes to you when something matters.
          </p>
        </>
      )}
      {!alone && (!chat.data || hold.data?.paused) && <WorkspaceHold hold={hold} />}
    </div>
  )
}

const PAUSED: Record<ChatPause, (name: string) => string> = {
  stopped: (name) => `Paused: you stopped ${name}. News from its threads waits here.`,
  failed: () => 'The last turn failed. News from its threads waits until it is tried again.',
  limit: (name) =>
    `${name} has worked a long while without you. News from its threads waits until you write.`,
}

/** Above the chat's box: why its threads' news is held, and for a stop, a way to go on. */
export function ChatPaused({
  threadId,
  pause,
  teammateName,
  onChange,
}: {
  threadId: string
  pause: ChatPause
  teammateName: string
  onChange: () => unknown
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  return (
    <div className="mb-2 flex flex-col gap-1 px-2 text-sm text-muted-foreground">
      <div className="flex items-center gap-2">
        <CirclePause aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">{PAUSED[pause](teammateName)}</span>
        {pause === 'stopped' && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError(undefined)
              api(`/threads/${threadId}/chat/resume`, { method: 'POST' })
                .then(onChange)
                .catch((e: Error) => setError(e.message))
                .finally(() => setBusy(false))
            }}
          >
            <Play aria-hidden />
            Resume
          </Button>
        )}
      </div>
      {error && <p className="text-destructive-text">{error}</p>}
    </div>
  )
}

/** A question or a ticket of one of the chat's threads, as its own thread shows it. */
function AskCard({
  ask,
  teammates,
  onAnswered,
}: {
  ask: ChatAsk
  teammates: Teammate[]
  onAnswered: (aside?: boolean) => unknown
}) {
  const { me } = useDashboard()
  const tickets = useApi<Ticket[]>(
    ask.type === 'approval' || ask.type === 'cap' ? '/tickets' : null,
    ['tickets.updated'],
    isList,
  )
  const [error, setError] = useState('')
  const ticket = tickets.data?.find(
    (t) => t.id === ask.id && t.session?.id === ask.thread.id && t.status === 'open',
  )
  if (ticket && me.role !== 'viewer')
    return (
      <div className="rounded-2xl border text-sm">
        <ul>
          <TicketRow
            me={me}
            ticket={ticket}
            onResolve={async (id, approved, always, edited) => {
              setError('')
              try {
                await api('/tickets/' + id + '/resolve', {
                  body: { approved, ...(always ? { always } : {}), ...(edited ? { edited } : {}) },
                })
                void onAnswered()
              } catch (e) {
                setError((e as Error).message)
                throw e
              }
            }}
          />
        </ul>
        {error && (
          <p role="alert" className="px-4 pb-2 text-destructive-text">
            {error}
          </p>
        )}
      </div>
    )
  const answer = (path: string, body: object) =>
    api(`/threads/${ask.thread.id}/${path}`, { body }).then(() => void onAnswered())
  const payload = ask.payload as {
    questionId?: string
    questions?: Question[]
    requestId?: string
    asks?: Ask[]
    projectTask?: { id: string; goal: string }
  } | null
  const task = payload?.projectTask
  if (task)
    return (
      <Card data-look="chat-card" className="gap-3 px-4 py-3">
        <div className="flex flex-col gap-0.5">
          <p className="text-sm font-medium wrap-anywhere">
            {ask.title.replace(`${ask.thread.teammate.name} asks: `, '')}
          </p>
          <p className="text-xs text-muted-foreground wrap-anywhere">{task.goal}</p>
        </div>
        {ask.mayAnswer && (
          <TaskAnswer
            chatId={ask.thread.id}
            ticketId={ask.id}
            task={task}
            onSent={() => onAnswered()}
            onSetAside={async () => {
              await api(`/tickets/${ask.id}/resolve`, { body: { approved: false } })
              await onAnswered(true)
            }}
          />
        )}
      </Card>
    )
  if (ask.type === 'question' && payload?.questionId && payload.questions)
    return (
      <QuestionCard
        item={{
          kind: 'question',
          key: ask.id,
          questionId: payload.questionId,
          questions: payload.questions,
        }}
        canAnswer={ask.mayAnswer}
        onAnswer={(value: QuestionAnswer) =>
          answer('answers', { questionId: payload.questionId, answer: value })
        }
      />
    )
  if (ask.type === 'request' && payload?.requestId && payload.asks)
    return (
      <TicketCard
        item={{
          kind: 'ticket',
          key: ask.id,
          requestId: payload.requestId,
          // A ticket's title starts with who asks, said above it.
          title: ask.title.startsWith(`${ask.thread.teammate.name}: `)
            ? ask.title.slice(ask.thread.teammate.name.length + 2)
            : ask.title,
          asks: payload.asks,
        }}
        canAnswer={ask.mayAnswer}
        // Its computer is its own thread's to take over: its title above opens it.
        takeover={undefined}
        teammates={teammates}
        askerId={ask.thread.teammate.id}
        askerName={ask.thread.teammate.name}
        onAnswer={(value: TicketAnswer) =>
          answer('tickets', { requestId: payload.requestId, answer: value })
        }
      />
    )
  return (
    <Card data-look="chat-card" className="flex-row items-center gap-3 border-warning/40 px-4 py-3">
      <span className="min-w-0 flex-1 text-sm font-medium">{ask.title}</span>
      <Button asChild size="sm" variant="outline">
        <Link href={`/app/threads/${ask.thread.id}`}>Open</Link>
      </Button>
    </Card>
  )
}

/**
 * What the chat's threads ask the person, above its box: one at a time, the oldest first, each
 * answered there. It folds to its line, and nothing shows when they ask nothing.
 */
export function ChatAsks({ threadId }: { threadId: string }) {
  const { teammates } = useDashboard()
  const asks = useApi<ChatAsk[]>(
    `/threads/${threadId}/asks`,
    ['tickets.updated', 'thread.updated'],
    isList,
  )
  const [at, setAt] = useState<string>()
  const [folded, setFolded] = useState(false)
  const [resolved, setResolved] = useState<{ id: string; remaining: string[]; aside?: boolean }>()
  const list = asks.data ?? []
  if (asks.error)
    return (
      <p role="alert" className="text-xs text-destructive-text">
        {asks.error.message}
      </p>
    )
  if (!list.length) return null
  // The one shown was answered: the first of those left.
  const i = Math.max(
    0,
    list.findIndex((a) => a.id === at),
  )
  const ask = list[i]!
  if (
    resolved &&
    !list.some((t) => t.id === resolved.id) &&
    list.some((t) => resolved.remaining.includes(t.id))
  )
    return (
      <div role="status" className="mb-2 flex items-center justify-between gap-2 px-2 text-sm">
        <span>{resolved.aside ? 'Put on hold' : 'Answer sent'}</span>
        <Button variant="outline" size="xs" onClick={() => setResolved(undefined)}>
          Next request <ChevronRight />
        </Button>
      </div>
    )
  const step = (by: number, label: string, icon: ReactNode) => (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="rounded-full"
      aria-label={label}
      tooltip={label}
      onClick={() => setAt(list[(i + by + list.length) % list.length]!.id)}
    >
      {icon}
    </Button>
  )
  return (
    <section aria-label="Questions from the project’s threads" className="mb-2 flex flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2 px-2 text-sm">
        <ThreadStatusIcon status="waiting" />
        <span className="shrink-0 font-medium">{ask.thread.teammate.name} asks</span>
        {ask.thread.id === threadId ? (
          <span className="flex-1" />
        ) : (
          <Link
            href={`/app/threads/${ask.thread.id}`}
            className="min-w-0 flex-1 truncate text-muted-foreground hover:text-foreground hover:underline"
          >
            {ask.thread.title}
          </Link>
        )}
        {list.length > 1 && (
          <span className="flex shrink-0 items-center text-xs text-muted-foreground tabular-nums">
            {step(-1, 'Previous question', <ChevronLeft aria-hidden />)}
            {i + 1} of {list.length}
            {step(1, 'Next question', <ChevronRight aria-hidden />)}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 rounded-full"
          aria-expanded={!folded}
          aria-label={folded ? 'Show the question' : 'Fold the question'}
          tooltip={folded ? 'Show the question' : 'Fold the question'}
          onClick={() => setFolded(!folded)}
        >
          <ChevronDown aria-hidden className={cn('transition-transform', folded && 'rotate-180')} />
        </Button>
      </div>
      {!folded && (
        <div className="max-h-[45vh] overflow-y-auto">
          <AskCard
            key={ask.id}
            ask={ask}
            teammates={teammates}
            onAnswered={(aside) => {
              if (list.length > 1)
                setResolved({ id: ask.id, remaining: list.map((a) => a.id), aside })
              return asks.reload()
            }}
          />
        </div>
      )}
    </section>
  )
}
