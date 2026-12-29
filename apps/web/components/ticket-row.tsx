'use client'
import { ChevronRight } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { isAdmin, timeAgo } from '@/components/dashboard'
import {
  EditableEmailPreview,
  isEmailSend,
  ToolInputPreview,
  type EditedEmail,
} from '@/components/email-cards'
import { TaskAnswer } from '@/components/task-question'
import { StatusBadge, type StatusTone } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  api,
  credentialManagersOnly,
  mayPromptTicketSession,
  pullHref,
  type Me,
  type OfflineRunsPayload,
  type Ticket,
} from '@/lib/api'
import { clickSettings } from '@/lib/settings-dialog'

const typeLabel: Record<Ticket['type'], string> = {
  approval: 'approval',
  cap: 'reached cap',
  sign_in: 'expired login',
  usage_limit: 'out of usage',
  disk_full: 'disk full',
  question: 'question',
  request: 'ticket',
}

const statusTone = (status: string): StatusTone =>
  status === 'approved'
    ? 'success'
    : status === 'denied'
      ? 'destructive'
      : status === 'open'
        ? 'warning'
        : 'neutral'

/** A ticket decided, in the words of the button that was clicked. */
export function resolvedLabel(t: Ticket, approved: boolean) {
  if (t.payload.skillAction) return approved ? 'Skill added' : 'Declined'
  if (t.payload.triggerAction) return approved ? 'Trigger added' : 'Declined'
  if (t.payload.playbookActivation) return approved ? 'Activated' : 'Declined'
  if (t.payload.missionAction) return approved ? 'Approved' : 'Declined'
  if (t.payload.projectTask) return 'On hold'
  if (t.payload.source === 'harness') return 'Declined'
  if (
    t.type === 'sign_in' ||
    t.type === 'usage_limit' ||
    t.type === 'disk_full' ||
    t.payload.pullRequest
  )
    return 'Dismissed'
  return approved ? 'Allowed' : 'Denied'
}

/** Its badge's tone once decided here: what was allowed, denied, or set aside. */
function decidedTone(t: Ticket, approved: boolean): StatusTone {
  const label = resolvedLabel(t, approved)
  return label === 'Dismissed' || label === 'Declined' || label === 'On hold'
    ? 'neutral'
    : approved
      ? 'success'
      : 'destructive'
}

/** A collapsed block of raw detail (the pending message or a tool call's input). */
function Detail({ summary, children }: { summary: React.ReactNode; children: React.ReactNode }) {
  return (
    <Collapsible className="mt-2">
      <CollapsibleTrigger className="group flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronRight
          className="size-4 transition-transform group-data-[state=open]:rotate-90"
          aria-hidden
        />
        {summary}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="mt-2 max-h-80 overflow-auto rounded-md border bg-secondary p-3 font-mono text-xs whitespace-pre-wrap">
          {children}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** One ticket, with the actions its kind allows this member. */
export function TicketRow({
  ticket: t,
  me,
  onResolve,
}: {
  ticket: Ticket
  me: Me
  /** edited: an email's draft as the person changed it before approving it. */
  onResolve: (
    id: string,
    approved: boolean,
    always?: boolean,
    edited?: EditedEmail,
  ) => Promise<void>
}) {
  const admin = isAdmin(me)
  const starter = t.session?.startedByMemberId === me.memberId
  // Decided here: shown at once, as the list will have it once reloaded; one that did not go
  // gives the buttons back (its caller says why).
  const [decided, setDecided] = useState<{ approved: boolean; label?: string }>()
  const decide = (approved: boolean, always?: boolean, edited?: EditedEmail) => {
    if (decided) return
    setDecided({ approved })
    onResolve(t.id, approved, always, edited).catch(() => setDecided(undefined))
  }
  const resumeThread = () => {
    if (decided || !t.session) return
    setDecided({ approved: true, label: 'Resumed' })
    api(`/threads/${t.session.id}/retry`, { body: {} }).catch(() => setDecided(undefined))
  }
  const open = t.status === 'open' && !decided
  const concerns = t.payload.memberId ? t.payload.memberId === me.memberId : starter

  const owner = t.payload.credentialOwnerId === me.memberId
  let actions: React.ReactNode = null
  if (open && t.type === 'approval' && t.payload.playbookActivation) {
    // A playbook a member installed: once active it runs on its own, so an owner or admin decides.
    actions = admin ? (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          Activate
        </Button>
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Decline
        </Button>
      </>
    ) : (
      <span className="text-sm text-muted-foreground">Waiting for an owner or admin</span>
    )
  } else if (open && t.type === 'approval' && t.payload.playbookPromotion) {
    // Brigade proposes a playbook's action act on its own: it runs on its owner's accounts, so
    // they decide, or an owner or admin.
    const promotion = t.payload.playbookPromotion
    actions =
      admin || promotion.ownerMemberId === me.memberId ? (
        <>
          <Button size="sm" onClick={() => decide(true)}>
            Let it act on its own
          </Button>
          <Button size="sm" variant="ghost" onClick={() => decide(false)}>
            Keep asking first
          </Button>
          <Link
            href={`/app/playbooks/${promotion.installationId}`}
            className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Open the playbook
          </Link>
        </>
      ) : (
        <span className="text-sm text-muted-foreground">
          Waiting for the playbook&apos;s owner or an admin
        </span>
      )
  } else if (open && t.type === 'approval' && t.payload.skillAction) {
    // A teammate's skill: it shapes what every teammate does, so an admin decides.
    actions = admin ? (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          {t.payload.skillAction === 'update' ? 'Apply the change' : 'Add the skill'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Decline
        </Button>
      </>
    ) : (
      <span className="text-sm text-muted-foreground">Waiting for an admin</span>
    )
  } else if (open && t.type === 'approval' && t.payload.triggerAction) {
    // A teammate's trigger: outside events start work on someone's accounts, an admin's call.
    actions = admin ? (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          Add the trigger
        </Button>
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Decline
        </Button>
      </>
    ) : (
      <span className="text-sm text-muted-foreground">Waiting for an owner or admin</span>
    )
  } else if (open && t.type === 'approval' && t.payload.credentialAction) {
    // A credential's ticket: sharing or changing it is for its creator or an admin.
    const managersOnly = credentialManagersOnly(t)
    const mayDecide = managersOnly ? admin || owner : admin || starter
    // Allowing it for good changes who may use it: the creator's or an admin's call.
    const mayAlways =
      t.payload.always && (t.payload.credentialAction === 'create' ? mayDecide : admin || owner)
    actions = mayDecide ? (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          {t.payload.credentialAction === 'create'
            ? 'Save'
            : t.payload.credentialAction === 'update'
              ? 'Allow the change'
              : 'Allow in this thread'}
        </Button>
        {mayAlways && (
          <Button
            size="sm"
            variant="outline"
            tooltip="Let this teammate use it from now on, in any thread, without asking"
            onClick={() => decide(true, true)}
          >
            {t.payload.credentialAction === 'create' ? 'Save, use without asking' : 'Always allow'}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Deny
        </Button>
      </>
    ) : (
      <span className="text-sm text-muted-foreground">
        {managersOnly
          ? 'Waiting for the secret’s creator or an admin'
          : 'For the member who started the thread'}
      </span>
    )
  } else if (open && t.type === 'approval' && t.payload.missionAction && (admin || starter)) {
    // A mission's draft (docs/missions.md): approved, it goes at its time; past its deadline, never.
    actions = (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          Approve
        </Button>
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Decline
        </Button>
      </>
    )
  } else if (open && t.type === 'approval' && (admin || starter)) {
    actions = (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          Allow
        </Button>
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Deny
        </Button>
      </>
    )
  } else if (open && t.type === 'cap') {
    actions = admin ? (
      <>
        <Button size="sm" onClick={() => decide(true)}>
          Allow once
        </Button>
        <Button size="sm" variant="ghost" onClick={() => decide(false)}>
          Deny
        </Button>
      </>
    ) : (
      <span className="text-sm text-muted-foreground">Waiting for an admin</span>
    )
  } else if (
    open &&
    (t.type === 'question' || t.type === 'request') &&
    t.payload.source === 'harness'
  ) {
    actions =
      admin || starter ? (
        <>
          {t.session && (
            <Button asChild size="sm">
              <Link href={`/app/threads/${t.session.id}`}>Answer in the thread</Link>
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => decide(false)}>
            Decline
          </Button>
        </>
      ) : (
        <span className="text-sm text-muted-foreground">For the member who started the thread</span>
      )
  } else if (open && t.payload.projectTask && t.session) {
    // A project chat's paused task: answered in a line, as a message in the chat.
    actions = starter ? (
      <TaskAnswer
        chatId={t.session.id}
        ticketId={t.id}
        task={t.payload.projectTask}
        onSent={() => setDecided({ approved: true, label: 'Sent' })}
        onSetAside={() => decide(false)}
      />
    ) : (
      <span className="text-sm text-muted-foreground">For the owner of this project chat</span>
    )
  } else if (open && t.payload.offlineRuns && (admin || concerns)) {
    // Routines its computer missed (apps/api/src/offline-runs.ts): they run once it is back.
    actions = (
      <>
        {t.payload.offlineRuns.cloudOffer && (
          <Button asChild size="sm">
            <Link href="/app/billing" onClick={(e) => clickSettings(e, '/app/billing')}>
              Get Brigade Cloud
            </Link>
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => decide(true)}>
          Dismiss
        </Button>
      </>
    )
  } else if (open && (admin || concerns)) {
    actions = (
      <>
        {t.type === 'usage_limit' &&
          t.session &&
          !t.session.controlledByMemberId &&
          mayPromptTicketSession(t.session, me) && (
            <Button size="sm" onClick={resumeThread}>
              Resume
            </Button>
          )}
        {t.type === 'sign_in' && (
          <Button asChild size="sm">
            <Link href="/app/accounts" onClick={(e) => clickSettings(e, '/app/accounts')}>
              Sign in
            </Link>
          </Button>
        )}
        {t.payload.pullRequest && (
          <Button asChild size="sm">
            <Link href={pullHref(t.payload.pullRequest.repository, t.payload.pullRequest.number)}>
              Open the pull request
            </Link>
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => decide(true)}>
          Dismiss
        </Button>
      </>
    )
  }

  return (
    <li className="px-5 py-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-semibold">{t.title}</div>
          <div className="text-sm text-muted-foreground">
            {t.payload.offlineRuns ? 'Routines' : typeLabel[t.type]} · {timeAgo(t.createdAt)}
            {t.session && (
              <>
                {' · '}
                <Link
                  href={`/app/threads/${t.session.id}`}
                  className="underline-offset-4 hover:text-foreground hover:underline"
                >
                  {t.session.title}
                </Link>
                {t.session.origin === 'trigger' && ' (trigger)'}
                {t.session.origin === 'schedule' && ' (schedule)'}
              </>
            )}
            {t.type === 'usage_limit' && t.payload.resetsAt && (
              <> · resets {new Date(t.payload.resetsAt).toLocaleString()}</>
            )}
          </div>
          {t.type === 'usage_limit' && t.payload.message && (
            <div className="mt-1 line-clamp-3 text-xs break-words text-muted-foreground">
              The provider said: “{t.payload.message}”
            </div>
          )}
        </div>
        {/* Answered: its status at the top, as on the cards in a thread. */}
        {decided ? (
          <StatusBadge
            status={decided.approved ? 'approved' : 'denied'}
            tone={decided.label ? 'success' : decidedTone(t, decided.approved)}
            label={decided.label ?? resolvedLabel(t, decided.approved)}
          />
        ) : (
          !actions && <StatusBadge status={t.status} tone={statusTone(t.status)} />
        )}
      </div>
      {t.payload.reason && (
        <p className="mt-1.5 text-sm text-muted-foreground">{t.payload.reason}</p>
      )}
      {t.payload.offlineRuns && <OfflineRuns runs={t.payload.offlineRuns} open={open} />}
      {t.payload.credentialAction === 'create' && t.payload.details && (
        <Detail summary={`What ${t.payload.credential} would hold (never its value)`}>
          {JSON.stringify({ kind: t.payload.kind, ...t.payload.details }, null, 2)}
        </Detail>
      )}
      {t.payload.credentialAction === 'update' && t.payload.changes && (
        <Detail summary="The change (never the value)">
          {JSON.stringify(
            {
              ...t.payload.changes,
              ...(t.payload.secretReplaced ? { secret: 'replaced; the old value is kept' } : {}),
            },
            null,
            2,
          )}
        </Detail>
      )}
      {t.payload.missionAction && (
        <div className="mt-1.5 flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground">
            For the mission {t.payload.missionAction.mission}: goes out{' '}
            {new Date(t.payload.missionAction.dueAt).toLocaleString(undefined, {
              weekday: 'short',
              day: 'numeric',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            })}{' '}
            if approved before{' '}
            {new Date(t.payload.missionAction.approveBy).toLocaleString(undefined, {
              weekday: 'short',
              hour: '2-digit',
              minute: '2-digit',
            })}
            .
          </p>
          {t.payload.draft && (
            <p className="rounded-lg bg-secondary px-3 py-2 text-sm whitespace-pre-wrap">
              {t.payload.draft}
            </p>
          )}
        </div>
      )}
      {t.payload.skillAction && t.payload.skill && <SkillProposalDetail ticket={t} />}
      {t.payload.triggerAction && t.payload.instructions !== undefined && (
        <TriggerProposalDetail ticket={t} />
      )}
      {t.type === 'cap' && t.payload.pending && (
        <Detail summary="The message waiting to run">{t.payload.pending.text}</Detail>
      )}
      {t.type === 'cap' && admin && t.session && (
        <p className="mt-1.5 text-sm text-muted-foreground">
          Used {t.payload.used} of {t.payload.limit}.{' '}
          <Link
            href={`/app/teammates/${t.session.teammate.id}`}
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Change the caps
          </Link>
        </p>
      )}
      {t.payload.input !== undefined && (
        <div className="mt-2 flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground wrap-anywhere">
            {t.payload.source === 'harness'
              ? `${t.payload.toolName} (built-in tool)`
              : `${t.payload.operation} on ${t.payload.connection}: ${t.payload.target}`}
          </p>
          {/* An email as it would go, which its approver may change; any other call's arguments one per line. */}
          {open &&
          t.type === 'approval' &&
          isEmailSend(t.payload.operation ?? '') &&
          (admin || starter) ? (
            <EditableEmailPreview
              input={t.payload.input}
              onAllow={(edited) => decide(true, false, edited)}
            />
          ) : (
            <ToolInputPreview input={t.payload.input} />
          )}
        </div>
      )}
      {/* Last, once all there is to read before deciding has been shown. */}
      {actions && <div className="mt-3 flex flex-wrap items-center gap-2">{actions}</div>}
    </li>
  )
}

/** What a teammate proposes a skill should say, and what it said before. */
function SkillProposalDetail({ ticket: t }: { ticket: Ticket }) {
  const skill = t.payload.skill!
  const previous = t.payload.previous
  // Its files: inline from older runners, by reference (`refs`) since direct uploads.
  const files = [...skill.files, ...(t.payload.refs ?? [])].map((f) => f.path)
  return (
    <>
      <p className="mt-1.5 text-sm">
        <span className="font-mono font-semibold">/{skill.name}</span>: {skill.description}
      </p>
      {t.payload.teammateOnly && (
        <p className="mt-1 text-sm text-muted-foreground">
          For {t.session?.teammate.name ?? 'this teammate'}&apos;s threads only. Change where it
          applies in Skills.
        </p>
      )}
      <Detail summary={previous ? 'The skill as proposed' : 'The skill'}>
        {skill.instructions}
        {files.length > 0 && `\n\nWith ${files.join(', ')}`}
      </Detail>
      {previous && (
        <Detail summary="The skill as it is now">
          {previous.instructions}
          {previous.files.length > 0 && `\n\nWith ${previous.files.join(', ')}`}
        </Detail>
      )}
    </>
  )
}

/** What a teammate's trigger listens to, and what it would do with each event. */
function TriggerProposalDetail({ ticket: t }: { ticket: Ticket }) {
  const p = t.payload
  const options = Object.entries(p.options ?? {})
  return (
    <div className="mt-2 flex flex-col gap-1.5 text-sm">
      <p className="text-muted-foreground wrap-anywhere">
        {p.eventLabel} on {p.app}
        {options.map(([name, value]) => ` · ${name} ${value}`).join('')}
        {p.verification === 'none' && ' · unsigned: anyone with its URL can start a thread'}
      </p>
      <Detail summary="Its instructions for each event">{p.instructions}</Detail>
    </div>
  )
}

/** What a computer that was off missed, and what happens now (apps/api/src/offline-runs.ts). */
function OfflineRuns({ runs, open }: { runs: OfflineRunsPayload; open: boolean }) {
  return (
    <div className="mt-1.5 flex flex-col gap-1 text-sm text-muted-foreground">
      {runs.missed.length > 1 && (
        <ul className="flex flex-col gap-0.5">
          {runs.missed.map((m) => (
            <li key={m.scheduleId} className="truncate">
              {m.title} · {m.due}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <p>
          {runs.missed.length > 1 ? 'Each runs once' : 'It runs'} as soon as the computer is back
          on.
          {runs.cloudOffer && ' Brigade Cloud keeps routines running while it’s off.'}
        </p>
      )}
    </div>
  )
}
