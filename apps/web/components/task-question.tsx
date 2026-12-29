'use client'
// What a project's chat asks and offers its owner about its tasks (docs/project-chat.md): the
// question a paused task waits on, answered in a line, and the goals its lead suggests, started in
// one click. Either is a message of theirs in the chat, which its lead reads like any other.
import type { SuggestedGoal } from '@brigade/contracts'
import { ChevronDown, Lightbulb, X } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import type { Outgoing } from '@/components/queued-messages'
import { api } from '@/lib/api'
import { expireAttempt, newMessageId, updateOutgoing } from '@/lib/outgoing-messages'
import { cn } from '@/lib/utils'

/**
 * Write in the chat about one of its tasks; the same id when tried again, so it goes once. It shows
 * in the chat at once, as one from its box does: a sleeping computer takes a while to say it got it.
 */
function useTaskMessage(chatId: string) {
  const sending = useRef<{ key: string; id: string } | undefined>(undefined)
  return async (projectTask: { id: string; ticketId?: string }, text: string) => {
    const key = `${projectTask.id}:${projectTask.ticketId}:${text}`
    if (sending.current?.key !== key) sending.current = { key, id: newMessageId() }
    const messageId = sending.current.id
    const others = (list: Outgoing[]) => list.filter((o) => o.messageId !== messageId)
    updateOutgoing(chatId, (list) => [
      ...others(list),
      {
        messageId,
        text,
        files: 0,
        uploads: [],
        afterSeq: 0,
        state: 'sending',
        queues: false,
        at: Date.now(),
        with: { attachmentIds: [] },
      },
    ])
    try {
      const sent = await api<{ delivery?: string }>(`/threads/${chatId}/messages`, {
        body: { text, projectTask, messageId },
      })
      const starting = sent.delivery === 'starting'
      const sentAt = Date.now()
      updateOutgoing(chatId, (list) =>
        list.map((o) =>
          o.messageId === messageId ? { ...o, state: starting ? 'starting' : 'sent', sentAt } : o,
        ),
      )
      setTimeout(() => expireAttempt(chatId, messageId, sentAt), starting ? 10 * 60_000 : 20_000)
    } catch (e) {
      // Refused, the task is as it was: said where it was sent from, to try again there.
      updateOutgoing(chatId, others)
      throw e
    }
  }
}

/** The answer to what a task waits on, or its question set aside: the task is then on hold. */
export function TaskAnswer({
  chatId,
  ticketId,
  task,
  onSent,
  onSetAside,
}: {
  chatId: string
  ticketId: string
  task: { id: string; goal: string }
  onSent: () => unknown
  onSetAside: () => unknown
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const send = useTaskMessage(chatId)
  const run = async (action: () => Promise<unknown>, then?: () => unknown) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
      await then?.()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const answer = text.trim()
    // Which question it answers: read in the chat, a bare "yes" says nothing.
    if (answer)
      void run(() => send({ id: task.id, ticketId }, `About “${task.goal}”: ${answer}`), onSent)
  }
  return (
    <form onSubmit={submit} className="flex w-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={`Answer about ${task.goal}`}
          className="h-8 min-w-40 flex-1 rounded-lg bg-muted px-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
          placeholder="Your answer"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
        />
        <Button size="sm" disabled={busy || !text.trim()}>
          Send
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          tooltip="Put the task on hold until you ask for it"
          onClick={() => void run(async () => onSetAside())}
        >
          Not now
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive-text">
          {error}
        </p>
      )}
    </form>
  )
}

/**
 * The goals the chat's lead suggests, above its box: nothing is done on one before Start. Folded to
 * a line while something needs an answer, which comes first.
 */
export function SuggestedGoals({
  chatId,
  goals,
  held,
  asking,
  onChange,
}: {
  chatId: string
  goals: SuggestedGoal[]
  held?: boolean
  asking?: boolean
  onChange: () => unknown
}) {
  const [busy, setBusy] = useState<string>()
  const [chosen, setChosen] = useState<boolean>()
  const open = chosen ?? !asking
  const [error, setError] = useState('')
  const send = useTaskMessage(chatId)
  if (!goals.length) return null
  const run = async (id: string, action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(id)
    setError('')
    try {
      await action()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      await onChange()
      setBusy(undefined)
    }
  }
  return (
    <section aria-label="Suggested goals" className="mb-2 flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setChosen(!open)}
        className="flex items-center gap-2 rounded-lg px-2 py-0.5 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Lightbulb aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        Suggested next
        <span className="text-xs font-normal text-muted-foreground tabular-nums">
          {goals.length}
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            'ml-auto size-4 text-muted-foreground transition-transform',
            !open && 'rotate-180',
          )}
        />
      </button>
      {open && (
        <ul className="flex max-h-[30vh] flex-col gap-1 overflow-y-auto">
          {goals.map((g) => (
            <li
              key={g.id}
              className="flex items-center gap-2 rounded-xl bg-muted/60 py-2 pr-2 pl-3"
            >
              <span className="min-w-0 flex-1" title={`Expected: ${g.expected}`}>
                <span className="block text-sm font-medium wrap-anywhere">{g.goal}</span>
                <span className="line-clamp-2 text-xs text-muted-foreground">{g.why}</span>
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!!busy || held}
                aria-label={`Start ${g.goal}`}
                onClick={() =>
                  void run(g.id, () =>
                    send(
                      { id: g.id },
                      `Start the goal you suggested: “${g.goal}”. Expected: ${g.expected}`,
                    ),
                  )
                }
              >
                Start
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={!!busy || held}
                tooltip="Not interested"
                aria-label={`Decline ${g.goal}`}
                onClick={() =>
                  void run(g.id, () =>
                    api(`/threads/${chatId}/chat/tasks/${g.id}`, {
                      body: { version: g.version, action: 'decline' },
                    }),
                  )
                }
              >
                <X aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="px-2 text-sm text-destructive-text">
          {error}
        </p>
      )}
    </section>
  )
}
