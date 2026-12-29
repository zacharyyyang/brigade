'use client'
import {
  ArrowUp,
  Check,
  ChevronDown,
  CircleUser,
  FolderKanban,
  Globe,
  List,
  Plus,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type MutableRefObject,
} from 'react'
import {
  defaultEffort,
  effortLevels,
  harnessName,
  loginName,
  accountRuns,
  loginOf,
  runningAccounts,
  PRIVATE_BROWSER_PROFILE,
  type BrowserProfileSummary,
  type Effort,
  type HarnessRun,
} from '@brigade/contracts'
import {
  ComposerMenu,
  ComputerIcon,
  UploadList,
  useFileDrop,
  useUploads,
  type ComposerSetting,
  type Upload,
} from '@/components/attachments'
import { Composer } from '@/components/composer'
import { createMessageDraft } from '@/lib/reply-drafts'
import {
  DictationBar,
  DictationButton,
  useDictation,
  useDictationStatus,
  withDictated,
} from '@/components/dictation'
import { EffortButton, type EffortPick } from '@/components/effort'
import { useStackedRow } from '@/hooks/use-stacked-row'
import {
  ModelButton,
  modelChanged,
  type ModelPick,
  noAccountLine,
  pickedRun,
  threadHarnesses,
} from '@/components/thread-model'
import { TeammateAvatar, timeAgo, useDashboard } from '@/components/dashboard'
import { AskedDocument } from '@/components/document-panel'
import { StatusDot } from '@/components/status-badge'
import { ProjectIcon } from '@/components/projects'
import { TeachTask } from '@/components/teach-task'
import { TeammateTitle } from '@/components/teammate-title'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Hint } from '@/components/ui/tooltip'
import {
  api,
  computerName,
  isAdmin,
  isList,
  preload,
  preloadSettled,
  teammateModelLabel,
  usableComputers,
  useApi,
  type Account,
  type ComputersResponse,
  type Teammate,
  type ThreadSummary,
} from '@/lib/api'
import { defaultAccount, pickAccount, pickComputer } from '@/lib/account-pick'
import { useIsMobile } from '@/hooks/use-mobile'
import { newThreadId, pendingRow, pendingThreads } from '@/lib/pending-threads'
import { preloadThreadEvents } from '@/lib/use-thread-events'
import { cn } from '@/lib/utils'
import { captures, desktopPlatform } from '@/lib/brigade-app'
import { clickSettings } from '@/lib/settings-dialog'
import { lastTeammate, rememberTeammate } from '@/lib/last-teammate'

const quietSelect =
  'h-8 border-transparent bg-transparent shadow-none hover:bg-accent dark:bg-transparent dark:hover:bg-accent/50'

/** Where a new thread runs, when it is not the default: shown in the row, one click from the default. */
function NotDefault({
  icon,
  label,
  title,
  onReset,
}: {
  icon: React.ReactNode
  label: string
  title: string
  onReset: () => void
}) {
  return (
    <span className="flex h-8 max-w-44 min-w-0 items-center gap-1.5 rounded-md pr-0.5 pl-2 text-sm text-muted-foreground [&_svg:not([class*='size-'])]:size-4">
      {/* The tooltip is on the name alone: the reset button has its own. */}
      <Hint label={title}>
        <span className="flex min-w-0 items-center gap-1.5">
          {icon}
          <span className="truncate text-foreground">{label}</span>
        </span>
      </Hint>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-6 shrink-0"
        aria-label={`Back to the default instead of ${label}`}
        tooltip="Back to the default"
        onClick={onReset}
      >
        <X aria-hidden />
      </Button>
    </span>
  )
}

/** What a teammate is doing: working, or waiting on a person. */
export type TeammateActivity = 'busy' | 'waiting'

type RecentThreadActions = {
  onOpen: (teammateId: string, threadId: string) => void
  onAll: (teammateId: string) => void
  onNew: (teammateId: string) => void
}

/** A teammate's five latest active threads, loaded as its submenu opens; then all, or a new one. */
function RecentThreads({
  teammate,
  actions,
}: {
  teammate: Teammate
  actions: RecentThreadActions
}) {
  const threads = useApi<ThreadSummary[]>(
    `/threads?teammateId=${teammate.id}&limit=5&sort=activity`,
    undefined,
    isList,
  )
  return (
    <>
      <DropdownMenuLabel className="text-xs text-muted-foreground">
        {teammate.name}&apos;s latest threads
      </DropdownMenuLabel>
      {!threads.data ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">
          {threads.error?.message ?? 'Loading…'}
        </p>
      ) : threads.data.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">No threads yet.</p>
      ) : (
        threads.data.map((t) => (
          <DropdownMenuItem key={t.id} onSelect={() => actions.onOpen(teammate.id, t.id)}>
            {/* What runs or waits shows its dot; the rest none. */}
            {t.status === 'idle' ? (
              <span className="size-2 shrink-0" />
            ) : (
              <StatusDot status={t.status} />
            )}
            <span className="min-w-0 flex-1 truncate">{t.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(t.updatedAt)}</span>
          </DropdownMenuItem>
        ))
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => actions.onAll(teammate.id)}>
        <List aria-hidden /> All threads
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => actions.onNew(teammate.id)}>
        <Plus aria-hidden /> New thread
      </DropdownMenuItem>
    </>
  )
}

/**
 * Pick a teammate: who a new thread goes to (the lead; others join when the message
 * @mentions them), or whose threads the threads panel lists.
 */
export function TeammatePicker({
  teammates,
  value,
  onChange,
  heading = 'Send to',
  recent,
  compact = false,
  withTitle = false,
  numbered = false,
  onPicked,
}: {
  teammates: Teammate[]
  value: Teammate
  onChange: (id: string) => void
  /** Above the list, and what the button says it changes. */
  heading?: string
  /**
   * Each teammate opens its latest threads beside it, to go straight to one (or all of
   * them, or a new one) instead of only picking the teammate.
   */
  recent?: RecentThreadActions
  /** The avatar alone on the button, where there is no room for the name. */
  compact?: boolean
  /** The teammate's title as a badge beside its name. */
  withTitle?: boolean
  /** 1–9 pick the first nine while the menu is open, shown beside each. */
  numbered?: boolean
  /** Where focus goes once the menu closes, instead of back to its button. */
  onPicked?: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-w-0 gap-2 pl-1.5 font-semibold"
          aria-label={`${heading} ${value.name}. Change teammate`}
        >
          <TeammateAvatar teammate={value} className="size-5" />
          {!compact && <span className="max-w-40 truncate">{value.name}</span>}
          {!compact && withTitle && <TeammateTitle title={value.title} />}
          <ChevronDown className="opacity-60" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-64"
        onCloseAutoFocus={(e) => {
          if (!onPicked) return
          e.preventDefault()
          onPicked()
        }}
        onKeyDown={(e) => {
          if (!numbered || recent || e.metaKey || e.ctrlKey || e.altKey) return
          const picked = /^[1-9]$/.test(e.key) ? teammates[Number(e.key) - 1] : undefined
          if (!picked) return
          e.preventDefault()
          onChange(picked.id)
          setOpen(false)
        }}
      >
        <DropdownMenuLabel className="text-xs text-muted-foreground">{heading}</DropdownMenuLabel>
        {teammates.map((t, i) => {
          const row = (
            <>
              <TeammateAvatar teammate={t} className="size-7" />
              <span className="grid min-w-0 flex-1 leading-tight">
                <span className="truncate font-semibold">{t.name}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {teammateModelLabel(t)}
                </span>
              </span>
              {t.id === value.id && <Check className="text-primary" aria-hidden />}
              {numbered && !recent && i < 9 && (
                <DropdownMenuShortcut className="ml-0 w-3 text-center">
                  {i + 1}
                </DropdownMenuShortcut>
              )}
            </>
          )
          return recent ? (
            <DropdownMenuSub key={t.id}>
              <DropdownMenuSubTrigger className="gap-2.5">{row}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-72">
                <RecentThreads teammate={t} actions={recent} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : (
            <DropdownMenuItem key={t.id} onSelect={() => onChange(t.id)} className="gap-2.5">
              {row}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export { lastTeammate }

/**
 * The teammate new messages go to, remembered per browser. Read as it mounts: what asks is in
 * the dashboard, which shows only in the browser, once the member is in. A first render on
 * another teammate would load its threads for nothing.
 */
export function useLastTeammate() {
  const [id, setId] = useState(lastTeammate)
  const choose = useCallback((next: string) => {
    setId(next)
    rememberTeammate(next)
  }, [])
  return [id, choose] as const
}

const LAST_PROJECT = 'brigade.home.project'

/** The project new threads went in last ("none" for none), remembered per browser. */
function useLastProject() {
  const [id, setId] = useState<string>()
  useEffect(() => {
    try {
      setId(localStorage.getItem(LAST_PROJECT) ?? undefined)
    } catch {}
  }, [])
  return [
    id,
    (next: string) => {
      setId(next)
      try {
        localStorage.setItem(LAST_PROJECT, next)
      } catch {}
    },
  ] as const
}

/**
 * What a new thread is being written with: its message, files, computer and account.
 * Held by whoever owns it, so it outlives the box (the threads panel closing).
 */
export function useThreadDraft() {
  const [message] = useState(createMessageDraft)
  const [computerId, setComputerId] = useState<string>()
  const [accountId, setAccountId] = useState<string>()
  // The project picked in the box; unset: the page's, else the one picked last.
  const [projectId, setProjectId] = useState<string>()
  // How hard its teammates think, from the + menu: Max unless picked otherwise.
  const [effort, setEffort] = useState<Effort | null>('max')
  // The harness and model its teammate runs on in it, from the + menu; null: the teammate's own.
  const [run, setRun] = useState<HarnessRun | null>(null)
  const files = useUploads()
  return {
    message,
    setText: message.set,
    computerId,
    setComputerId,
    accountId,
    setAccountId,
    projectId,
    setProjectId,
    effort,
    setEffort,
    run,
    setRun,
    files,
  }
}

export type ThreadDraft = ReturnType<typeof useThreadDraft>

/**
 * A message out of a box while its thread starts (NewThread's), or one set aside, with where and how it runs,
 * as the box's draft holds them: unset, the box's default.
 */
export type SentMessage = {
  teammateId: string
  text: string
  uploads: Upload[]
  effort: Effort | null
  /** Unset in a message kept before there was a model to pick. */
  run?: HarnessRun | null
  projectId?: string
  computerId?: string
  accountId?: string
}

/**
 * The box a new thread starts from: a message, files, where it runs and on which account.
 * With `picker`, the member also chooses the teammate it goes to. With `draft`, what is
 * written is kept outside; with `onStarted`, the box stays put instead of opening the thread.
 * With `onSending` or `openAtOnce`, it does not wait for the thread either: the box empties at
 * once, and the sidebar lists the thread before it exists (lib/pending-threads.ts). With
 * `onSending`, the caller hears how it went; with `openAtOnce`, the thread opens at once, through
 * `onStarted` if given. Should it not start, it leaves the sidebar and the message comes back here
 * with `giveBackHere` (a page's own box, there again when its page is), else it is kept aside for
 * the new-thread dialog to take up.
 */
export function NewThread({
  teammate,
  picker,
  placeholder,
  rows = 3,
  draft,
  onStarted,
  onSending,
  openAtOnce,
  giveBackHere,
  autoFocus,
  typeToFocus,
  projectId: initialProject,
  layout = 'card',
  fill,
  sendRef,
  compose,
  projectChat = false,
}: {
  /** The thread it starts is the member's chat of `projectId` (docs/project-chat.md). */
  projectChat?: boolean
  /** The project the thread starts in unless changed, e.g. on a project page. */
  projectId?: string
  teammate: Teammate
  picker?: {
    teammates: Teammate[]
    onChange: (id: string) => void
    /** 1–9 pick a teammate while its menu is open. */
    numbered?: boolean
  }
  placeholder?: string
  rows?: number
  draft?: ThreadDraft
  onStarted?: (thread: { id: string }) => void
  /**
   * Sent, the thread still starting: it settles with the thread, or the reason it did not. What
   * was sent is not put back in the box (another message may be written there meanwhile): it is
   * kept aside for the new-thread dialog.
   */
  onSending?: (thread: Promise<{ id: string }>) => void
  /** Opens the thread at once, before it exists. */
  openAtOnce?: boolean
  /**
   * With `openAtOnce`, a message whose thread did not start comes back to this box, rather than
   * aside for the new-thread dialog: for a page's own box (Home, a project's).
   */
  giveBackHere?: boolean
  /** Puts the cursor in the message as soon as the box appears. */
  autoFocus?: boolean
  /** The page's main message box: typing with nothing focused lands in it (Composer). */
  typeToFocus?: boolean
  /**
   * In a card (a page, the threads panel), the whole of a dialog, or one line as a thread's own
   * box is (a teammate's first meeting, where the conversation is already on screen).
   */
  layout?: 'card' | 'dialog' | 'thread'
  /**
   * The dialog is a whole window with no title bar (Brigade.app's capture): the message grows
   * to fill it, and its first row makes room for the window buttons and drags the window.
   */
  fill?: boolean
  /**
   * Set here to start the thread with a message from outside the box (a job picked), what is in
   * the box left as it is. It says why when the thread cannot start (no computer online…).
   */
  sendRef?: MutableRefObject<((text: string) => string | undefined) | undefined>
  /** What a message becomes as it is sent, from the box or `sendRef` (Chief's first meeting). */
  compose?: (text: string) => string
}) {
  const router = useRouter()
  const pathname = usePathname()
  const { me, projects, reloadTeammates } = useDashboard()
  const pickable = projects.filter((p) => !p.archivedAt)
  // A project page's own project first; else the one picked last, while it is still pickable.
  const [last, remember] = useLastProject()
  const own = useThreadDraft()
  const {
    message: draftMessage,
    setText,
    computerId,
    setComputerId,
    accountId,
    setAccountId,
    projectId: picked,
    setProjectId: setPicked,
    effort: effortValue,
    setEffort: setEffortValue,
    run: runValue,
    setRun: setRunValue,
    files,
  } = draft ?? own
  const text = useSyncExternalStore(draftMessage.subscribe, draftMessage.get, draftMessage.get)
  // In the one-line box, once the message wraps, it takes the whole width, its controls below.
  const row = useStackedRow(!!text.trim())
  // Another page's project: what was picked for the last one no longer holds. Not as the box
  // mounts: a draft that outlives it (the threads panel's) keeps its pick.
  const pageProject = useRef(initialProject)
  useEffect(() => {
    if (pageProject.current === initialProject) return
    pageProject.current = initialProject
    setPicked(undefined)
  }, [initialProject, setPicked])
  const projectId =
    (projectChat ? initialProject : undefined) ??
    picked ??
    initialProject ??
    (last && pickable.some((p) => p.id === last) ? last : 'none')
  const chosenProject = pickable.find((p) => p.id === projectId)
  const setProjectId = (next: string) => {
    // Radix Select sometimes reports "" on its own; that is no choice.
    if (!next) return
    setPicked(next)
    remember(next)
  }
  const computers = useApi<ComputersResponse>('/computers')
  const accounts = useApi<Account[]>('/accounts')
  const sharedBrowsersOn = Boolean(me.features?.includes('shared_browsers'))
  const browserProfiles = useApi<BrowserProfileSummary[]>(
    sharedBrowsersOn ? '/browser-profiles' : null,
  )
  const [browserProfileId, setBrowserProfileId] = useState<string | null | undefined>()
  const grantedProfiles = (browserProfiles.data ?? []).filter(
    (p) => p.access === 'all' || p.teammateIds.includes(teammate.id),
  )
  const effectiveBrowserProfileId =
    browserProfileId !== undefined ? browserProfileId : (teammate.defaultBrowserProfileId ?? null)
  const activeBrowserProfile = grantedProfiles.find((p) => p.id === effectiveBrowserProfileId)
  // The harness and model it runs its teammate on, picked in the + menu: its own by default.
  const teammateRun: HarnessRun = { harness: teammate.harness, model: teammate.model }
  const modelBase = {
    value: runValue,
    name: teammate.name,
    own: teammateRun,
    harnesses: threadHarnesses(me.features, teammateRun.harness, runValue?.harness),
    onPick: setRunValue,
    // Owners and admins change a teammate: its model everywhere, and this box back to Default.
    ...(isAdmin(me)
      ? {
          onSave: (run: HarnessRun) => {
            setError(undefined)
            api(`/teammates/${teammate.id}`, { method: 'PATCH', body: run })
              .then(() => {
                setRunValue(null)
                return reloadTeammates()
              })
              .catch((e: Error) => setError(e.message))
          },
        }
      : {}),
  }
  const running = pickedRun(modelBase)
  const runToSend = modelChanged(modelBase) ? running : null
  const effort: EffortPick = {
    value: effortValue,
    fallback: defaultEffort(running.harness, running.model),
    onPick: setEffortValue,
    levels: effortLevels(running.harness, running.model),
  }
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  // A message whose thread did not start, back from it (lib/pending-threads.ts).
  useEffect(() => {
    if (!openAtOnce || !giveBackHere) return
    const back = pendingThreads.takeReturned(pathname)?.message
    if (!back) return
    // To whom and where it was to run as well: sent again, it goes there.
    if (back.teammateId !== teammate.id && picker?.teammates.some((t) => t.id === back.teammateId))
      picker.onChange(back.teammateId)
    setText(back.text)
    files.put(back.uploads)
    setEffortValue(back.effort)
    setRunValue(back.run ?? null)
    setPicked(back.projectId)
    setComputerId(back.computerId)
    setAccountId(back.accountId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const drop = useFileDrop(files.add)
  // Teach a task: recorded on the cloud computer, and the thread starts once it is sent.
  const [teaching, setTeaching] = useState(false)
  const phone = useIsMobile()

  // The login the teammate runs on: its harness's own, or for Pi its model's vendor's (loginOf).
  // On the harness picked for this thread, if any.
  const login = loginOf(running.harness, running.model)
  const online = usableComputers(computers.data)
  const runs = (a: Account) =>
    accountRuns(a, running.harness, running.model) &&
    (a.status === 'ready' || a.status === 'unverified') &&
    !(a.exhaustedUntil && new Date(a.exhaustedUntil) > new Date())
  const computer = pickComputer(online, accounts.data ?? [], runs, computerId)
  // As the API keeps them (runningAccounts): AI included's only where no account of the login is.
  const usable = runningAccounts(
    (accounts.data ?? []).filter(
      (a) => a.computer.id === computer?.id && (a.status === 'ready' || a.status === 'unverified'),
    ),
    running.harness,
    running.model,
  ).filter(runs)
  // A model of another provider only with one of its accounts ready on that computer.
  const account = pickAccount(usable, accountId)
  const model: ModelPick = {
    ...modelBase,
    computerId: computer?.id,
    accountModel: account?.defaultModel ?? null,
    ...(accounts.data && computer
      ? {
          unusable: (run: HarnessRun) =>
            accounts.data!.some(
              (a) =>
                a.computer.id === computer.id &&
                accountRuns(a, run.harness, run.model) &&
                (a.status === 'ready' || a.status === 'unverified'),
            )
              ? undefined
              : noAccountLine(loginOf(run.harness, run.model)),
        }
      : {}),
  }
  // No account for its login, and one of the other's ready there: an admin is shown where to run
  // it on that one, its profile, which changes it for the whole workspace (a Chief that was never
  // in a thread moves by itself: src/chief-harness.ts in the API).
  const other =
    running.harness === 'claude_code' || running.harness === 'codex'
      ? (accounts.data ?? []).find(
          (a) =>
            a.computer.id === computer?.id &&
            a.provider === (running.harness === 'codex' ? 'claude_code' : 'codex') &&
            (a.status === 'ready' || a.status === 'unverified') &&
            !(a.exhaustedUntil && new Date(a.exhaustedUntil) > new Date()),
        )?.provider
      : undefined

  const loaded = computers.data && accounts.data
  const ready =
    (text.trim() || files.ids.length > 0) && !files.busy && !files.failed && computer && account

  // Dictation: its words go in the box; with send pressed while recording, they go at once.
  const dictationStatus = useDictationStatus()
  const sendDictated = useRef(false)
  const dictation = useDictation((words, sendNow) => {
    sendDictated.current = sendNow
    setText((current) => withDictated(current, words))
    if (!sendNow) focusMessage()
  })
  useEffect(() => {
    dictation.clearError()
    if (!sendDictated.current || !text.trim()) return
    sendDictated.current = false
    void start()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- starts once, as the words land
  }, [text])
  // From outside: started at once with that message, or why it cannot be.
  useEffect(() => {
    if (!sendRef) return
    sendRef.current = (message: string) => {
      if (!loaded) return 'Still loading your computers, try again in a moment.'
      if (!computer) return 'No computer is online: link your machine to start.'
      if (!account) return `No ${loginName(login)} account on ${computerName(computer)} yet.`
      void start(undefined, message)
      return undefined
    }
  })

  const create = (message: string, attachmentIds: string[], id?: string) =>
    api<{ id: string }>('/threads', {
      body: {
        ...(id && { id }),
        teammateId: teammate.id,
        computerId: computer!.id,
        accountId: account!.id,
        text: message,
        attachmentIds,
        ...(projectId !== 'none' && { projectId }),
        ...(projectChat && { projectChat: true }),
        // Always sent: null is Default, which a new thread takes only when picked.
        effort: effortValue,
        ...(runToSend && { run: runToSend }),
        ...(computer?.kind === 'cloud' && browserProfileId !== undefined
          ? { browserProfileId: browserProfileId ?? PRIVATE_BROWSER_PROFILE }
          : {}),
      },
    })

  // What is in the box, for start, where `text` is what goes.
  const box = text
  /** `only`: this message alone, from outside the box (sendRef), the box left as it is. */
  async function start(e?: FormEvent, only?: string) {
    e?.preventDefault()
    if (busy || !(only === undefined ? ready : computer && account)) return
    const text = compose ? compose(only ?? box) : (only ?? box)
    if (onSending || openAtOnce) {
      // In the sidebar at once, under an id chosen here; opened at once too with `openAtOnce`,
      // showing this message until it has started, then its conversation (lib/pending-threads.ts).
      const id = newThreadId()
      const sending = create(text, only === undefined ? files.ids : [], id)
      const taken = only === undefined ? files.take() : { uploads: [] }
      pendingThreads.add(
        id,
        {
          teammate,
          text,
          files: taken.uploads,
          from: pathname,
          giveBack: openAtOnce && giveBackHere ? 'box' : 'dialog',
        },
        // Where it was to run, as sent: given back, it runs there again.
        {
          teammateId: teammate.id,
          text,
          uploads: taken.uploads,
          effort: effortValue,
          run: runToSend,
          projectId,
          computerId: computer!.id,
          accountId: account!.id,
        },
        pendingRow(id, {
          teammate,
          startedBy: { id: me.memberId ?? '', name: me.user.name },
          computer: computer!,
          projectId: projectId === 'none' ? null : projectId,
          text,
          files: taken.uploads,
        }),
      )
      if (only === undefined) setText('')
      setEffortValue(null)
      setRunValue(null)
      setBrowserProfileId(undefined)
      const started = sending.then(
        async () => {
          // Its conversation takes over once what it opens on is in: no blank in between.
          preload(`/threads/${id}`)
          preloadThreadEvents(id)
          await Promise.all([
            preloadSettled(`/threads/${id}`),
            preloadSettled(`/threads/${id}/events`),
          ])
          // Its files' previews go once its conversation has the message (pendingThreads.delivered).
          pendingThreads.started(id)
          return { id }
        },
        (error: unknown) => {
          // Out of the sidebar; its message back to its box, or aside for the dialog.
          pendingThreads.failed(id, (error as Error).message)
          throw error
        },
      )
      if (onSending) return onSending(started)
      // Its page says why, should it not start.
      started.catch(() => {})
      if (onStarted) onStarted({ id })
      else router.push(`/app/threads/${id}`)
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const thread = await create(text, only === undefined ? files.ids : [])
      if (only === undefined) files.clear()
      // The effort went with that thread; the next one starts on Max again, even from a
      // draft that outlives the box (the threads panel). The model too.
      setEffortValue('max')
      setRunValue(null)
      setBrowserProfileId(undefined)
      if (onStarted) {
        if (only === undefined) setText('')
        setBusy(false)
        onStarted(thread)
      } else router.push(`/app/threads/${thread.id}`)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  // The recording is the new thread's first message; what is written here stays for later.
  async function sendRecording(message: string, attachmentIds: string[]) {
    const thread = await create(message, attachmentIds)
    if (onStarted) onStarted(thread)
    else router.push(`/app/threads/${thread.id}`)
  }
  const teach = !computer
    ? 'No computer is online'
    : computer.kind !== 'cloud'
      ? 'Not yet on threads that run on a member’s machine'
      : !account
        ? `No ${loginName(login)} account on the cloud computer`
        : () => setTeaching(true)

  const link = 'font-medium text-primary hover:underline'
  let notice: React.ReactNode = null
  const hoursUsedUp = computers.data?.cloudHoursUsedUp
  if (loaded && !computer && hoursUsedUp)
    notice = (
      <>
        This month’s cloud hours are used up: the cloud computer sleeps until{' '}
        {new Date(hoursUsedUp).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}.{' '}
        <Link
          href="/app/billing"
          onClick={(e) => clickSettings(e, '/app/billing')}
          className={link}
        >
          See your plan
        </Link>{' '}
        to keep going.
      </>
    )
  else if (loaded && !computer)
    notice = (
      <>
        No computer is online.{' '}
        <Link
          href="/app/computers"
          onClick={(e) => clickSettings(e, '/app/computers')}
          className={link}
        >
          Link your machine
        </Link>{' '}
        to run threads on it.
      </>
    )
  else if (loaded && !account && other && isAdmin(me))
    notice = (
      <>
        No {loginName(login)} account on {computerName(computer!)}.{' '}
        <Link
          href="/app/accounts"
          onClick={(e) => clickSettings(e, '/app/accounts')}
          className={link}
        >
          Add one
        </Link>
        , or{' '}
        <Link href={`/app/teammates/${teammate.id}`} className={link}>
          run {teammate.name} on {harnessName(other as 'claude_code' | 'codex')}
        </Link>{' '}
        from its profile.
      </>
    )
  else if (loaded && !account)
    notice = (
      <>
        No {loginName(login)} account on {computerName(computer!)}.{' '}
        <Link
          href="/app/accounts"
          onClick={(e) => clickSettings(e, '/app/accounts')}
          className={link}
        >
          Add one
        </Link>
      </>
    )

  // In a dialog, picking who or where puts the cursor back in the message.
  const form = useRef<HTMLFormElement>(null)
  const focusMessage = () =>
    form.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus()
  const uploads = (
    <>
      <AskedDocument text={text} />
      <UploadList uploads={files.uploads} onRemove={files.remove} />
    </>
  )
  const composer = (
    <>
      {dictation.active && <DictationBar dictation={dictation} />}
      <div className={dictation.active ? 'hidden' : 'contents'}>
        <Composer
          bare
          fill={fill}
          rows={rows}
          value={text}
          onChange={setText}
          onSubmit={() => void start()}
          disabled={busy}
          autoFocus={autoFocus}
          typeToFocus={typeToFocus}
          placeholder={placeholder ?? `Chat with ${teammate.name}`}
        />
      </div>
    </>
  )
  const mic = <DictationButton status={dictationStatus} dictation={dictation} />
  const teammatePicker = picker && (
    <TeammatePicker
      teammates={picker.teammates}
      value={teammate}
      onChange={picker.onChange}
      numbered={picker.numbered}
      onPicked={layout === 'dialog' ? focusMessage : undefined}
    />
  )
  const chosenLabel = (
    <span className="flex min-w-0 items-center gap-2">
      {chosenProject ? (
        <ProjectIcon project={chosenProject} className="size-4 text-[0.625rem]" />
      ) : (
        <FolderKanban aria-hidden />
      )}
      <span className="truncate">{chosenProject?.name ?? 'No project'}</span>
    </span>
  )
  const projectPicker = pickable.length > 0 && !projectChat && (
    <Select value={projectId} onValueChange={setProjectId}>
      <SelectTrigger size="sm" aria-label="Project" className={cn(quietSelect, 'max-w-48')}>
        {/* Written out: SelectValue misses a value set once the projects have loaded. The same as
            its placeholder, which Radix shows while it takes the value for empty (not asChild:
            it would hand its props to the placeholder's Fragment). */}
        <SelectValue placeholder={chosenLabel}>{chosenLabel}</SelectValue>
      </SelectTrigger>
      <SelectContent
        onCloseAutoFocus={(e) => {
          if (layout !== 'dialog') return
          e.preventDefault()
          focusMessage()
        }}
      >
        <SelectItem value="none">No project</SelectItem>
        <SelectSeparator />
        {pickable.map((p) => (
          <SelectItem key={p.id} value={p.id}>
            <ProjectIcon project={p} className="size-4 text-[0.625rem]" />
            {p.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
  // Where it runs is rarely changed: picked in the + menu, and shown in the row only when it
  // is not the default, so a thread does not go to another computer or account unnoticed.
  const settings: ComposerSetting[] = [
    ...(online.length > 1
      ? [
          {
            id: 'computer',
            label: 'Run on',
            icon: <ComputerIcon cloud={computer?.kind === 'cloud'} />,
            value: computer?.id,
            options: online.map((c) => ({
              id: c.id,
              label: computerName(c),
              icon: <ComputerIcon cloud={c.kind === 'cloud'} />,
            })),
            onPick: setComputerId,
          },
        ]
      : []),
    ...(usable.length > 1
      ? [
          {
            id: 'account',
            label: 'Account',
            icon: <CircleUser aria-hidden />,
            value: account?.id,
            options: usable.map((a) => ({
              id: a.id,
              label: a.label,
              ...(a.email && { detail: a.email }),
            })),
            onPick: setAccountId,
          },
        ]
      : []),
    ...(sharedBrowsersOn && computer?.kind === 'cloud' && grantedProfiles.length > 0
      ? [
          {
            id: 'browser',
            label: 'Browser',
            icon: <Globe aria-hidden />,
            value: activeBrowserProfile?.id ?? 'private',
            options: [
              { id: 'private', label: 'Private browser' },
              ...grantedProfiles.map((p) => ({
                id: p.id,
                label: p.name,
                ...(p.oneThreadAtATime ? { detail: 'One thread at a time' } : {}),
              })),
            ],
            onPick: (id: string) => setBrowserProfileId(id === 'private' ? null : id),
          },
        ]
      : []),
  ]
  const byDefault = defaultAccount(usable)
  const where = (
    <>
      {computer && computer !== online[0] && (
        <NotDefault
          icon={<ComputerIcon cloud={computer.kind === 'cloud'} />}
          label={computerName(computer)}
          title={`Runs on ${computerName(computer)}`}
          onReset={() => setComputerId(undefined)}
        />
      )}
      {account && byDefault && account !== byDefault && (
        <NotDefault
          icon={<CircleUser aria-hidden />}
          label={account.label}
          title={account.email ? `${account.label} (${account.email})` : account.label}
          onReset={() => setAccountId(undefined)}
        />
      )}
      {computer?.kind === 'cloud' && activeBrowserProfile && (
        <NotDefault
          icon={<Globe aria-hidden />}
          label={activeBrowserProfile.name}
          title={`Shared browser: ${activeBrowserProfile.name}`}
          onReset={() => setBrowserProfileId(null)}
        />
      )}
    </>
  )
  // The +, as in a thread, phones included, where there is no teaching. The quick dialog
  // has no teaching either: its modal would keep the recording's computer from use.
  const add = (
    <ComposerMenu
      onFiles={files.add}
      settings={settings}
      model={model}
      effort={effort}
      {...(phone || layout === 'dialog' ? {} : { teach })}
    />
  )
  const recorder = teaching && (
    <TeachTask
      teammate={teammate}
      memberId={me.memberId ?? ''}
      onSend={sendRecording}
      onClose={() => setTeaching(false)}
    />
  )
  // As in a thread, the send button shows once there is something to send.
  const send = (text.trim() || files.uploads.length > 0) && (
    <Button
      size="icon-sm"
      className="ml-auto rounded-full [&_svg:not([class*='size-'])]:size-5"
      disabled={busy || !ready}
      aria-label={busy ? 'Starting…' : 'Send'}
      tooltip={busy ? 'Starting…' : 'Send (↵)'}
    >
      <ArrowUp aria-hidden />
    </Button>
  )
  const problem = error ?? (dictation.active ? undefined : dictation.error)
  const message = (problem || notice) && (
    <p className={cn('px-1 text-sm', problem ? 'text-destructive-text' : 'text-muted-foreground')}>
      {problem ?? notice}
    </p>
  )

  // The dialog is the box: who and where read as a sentence above the message, the
  // rest below it, with no card of its own inside the dialog's.
  if (layout === 'dialog')
    return (
      <form
        ref={form}
        onSubmit={(e) => void start(e)}
        // The mention menu docks to the whole box, above or below it.
        data-composer-frame
        className={cn(
          'relative flex flex-col rounded-[inherit]',
          fill && 'min-h-0 flex-1',
          drop.dragging && 'ring-[3px] ring-primary/30 ring-inset',
        )}
        {...drop.props}
      >
        <div
          // A whole window has no title bar on macOS: its buttons sit at the start of this row
          // (apps/desktop/src/capture.ts), and the row moves the window, its pickers aside.
          onMouseDown={fill ? captures.drag : undefined}
          data-window-drag={fill || undefined}
          className={cn(
            'flex min-w-0 flex-wrap items-center gap-1 px-3 py-2 text-sm text-muted-foreground',
            fill && 'min-h-[52px] select-none',
            fill && (desktopPlatform() ?? 'darwin') === 'darwin' && 'pl-[78px]',
          )}
        >
          <span className="pl-1">New thread for</span>
          {teammatePicker ?? <span className="font-semibold text-foreground">{teammate.name}</span>}
          {projectPicker && (
            <>
              <span>in</span>
              {projectPicker}
            </>
          )}
        </div>
        <div className={cn('flex flex-col gap-2 border-t px-4 py-3', fill && 'min-h-0 flex-1')}>
          {uploads}
          {composer}
        </div>
        {message && <div className="px-3 pb-2">{message}</div>}
        <div
          className={cn(
            'flex flex-wrap items-center gap-1 border-t px-3 py-2',
            dictation.active && 'hidden',
          )}
        >
          {add}
          {where}
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden text-xs text-muted-foreground sm:inline">
              esc to close · ↵ to send
            </span>
            <div className="flex items-center gap-1">
              <ModelButton model={model} />
              <EffortButton effort={effort} />
              {mic}
              {send}
            </div>
          </div>
        </div>
      </form>
    )

  // One line, as a thread's box: attach, the message, then effort, the mic and send. Where it
  // runs and its project are their defaults; the message and what is wrong say it below.
  if (layout === 'thread')
    return (
      <>
        <form ref={form} onSubmit={(e) => void start(e)} className="flex flex-col gap-2">
          <Card
            data-composer-frame
            data-look="composer"
            className={cn(
              'relative gap-2 rounded-xl p-2 shadow-md',
              drop.dragging && 'border-primary ring-[3px] ring-primary/30',
            )}
            {...drop.props}
          >
            {uploads}
            {/* Dictating, its bar takes the line (it is in `composer`), its own controls in it. */}
            <div className={cn('flex items-end gap-1', row.stacked && 'flex-wrap')}>
              <div className={cn('mb-1', row.stacked && 'mr-auto', dictation.active && 'hidden')}>
                {add}
              </div>
              <div
                ref={row.ref}
                className={cn('min-w-0 flex-1', row.stacked && 'order-first basis-full')}
              >
                {composer}
              </div>
              <div className={cn('mb-1 flex items-center gap-1', dictation.active && 'hidden')}>
                <ModelButton model={model} />
                <EffortButton effort={effort} />
                {mic}
                {send}
              </div>
            </div>
          </Card>
          {message}
        </form>
        {recorder}
      </>
    )

  // The recording outside the form: its events would reach the form through the portal.
  return (
    <>
      <form ref={form} onSubmit={(e) => void start(e)} className="flex flex-col gap-2">
        <Card
          data-composer-frame
          data-look="composer"
          className={cn(
            'relative gap-2 rounded-xl p-3 shadow-md',
            drop.dragging && 'border-primary ring-[3px] ring-primary/30',
          )}
          {...drop.props}
        >
          {uploads}
          {composer}
          <div className={cn('flex flex-wrap items-center gap-1', dictation.active && 'hidden')}>
            {add}
            {teammatePicker}
            {projectPicker}
            {where}
            <div className="ml-auto flex items-center gap-1">
              <ModelButton model={model} />
              <EffortButton effort={effort} />
              {mic}
              {send}
            </div>
          </div>
        </Card>
        {message}
      </form>
      {recorder}
    </>
  )
}
