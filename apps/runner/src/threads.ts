// Runs threads on this computer: one harness session per teammate in a thread,
// turns of a thread in order (several teammates answer one after another), and
// at most `concurrency` turns at once across threads; where the runner reads the
// computer's memory, that memory decides how many below it (waitForMemory,
// stoppedForMemory). A member's message that
// comes in while the thread is busy waits in its queue, shown as queued, until
// its turn starts; meanwhile it can be steered into the running turn, and cancelled or
// edited when a person wrote it.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  ANSWER_MESSAGE_TOOL,
  END_TURN_TOOL,
  modelEffort,
  parseEndpointModel,
  runModel,
  ASIDE_TOOLS,
  attachmentLines,
  bareToolName,
  commandPrompt,
  handbackMessage,
  mayChangeQueued,
  memoryFilePath,
  MEMORY_STOPPED,
  mentionedIds,
  MessageAttachment,
  parseSideReply,
  RATE_LIMITED,
  RATE_LIMITED_ERROR,
  RESTART_RETRY_NOTE,
  retriedOnItsOwn,
  retryWaits,
  USAGE_LIMIT_RESUMED,
  SIDE_REPLY_TIMEOUT_MS,
  sideNote,
  sidePrompt,
  STEER_DELAY_MS,
  withSideContext,
  type AccountRef,
  type RetryToResume,
  type SideExchange,
  type SideRoute,
  THREAD_NOTE_SOURCE,
  TURN_MEMORY_SOURCE,
  TURN_NEXT_SOURCE,
  TURN_PREPARING_SOURCE,
  TURN_WAITING_SOURCE,
  turnAnswer,
  visibleChars,
  type AgentEvent,
  type BackgroundWork,
  type ApiToRunner,
  type RunnerToApi,
  type ThreadAttachmentRef,
  type TurnWaitingMemory,
  type ReplyTo,
  type ThreadPrompt,
  type ThreadSpec,
  type TurnEntry,
  type TurnNext,
  type TurnPreparing,
  type TurnWaiting,
} from '@brigade/contracts'
import type { Attachments, Folder } from './attachments.js'
import type { Folders } from './folders.js'
import type { HandedOver } from './hand-over.js'
import type { MachineRuns } from './machine-runs.js'
import type { DeviceManager } from './devices/index.js'
import type { Previews } from './previews.js'
import { memoryRun } from './memory.js'
import { memoryNews, threadMemory } from './memory-layers.js'
import { tidyRun, type TidyFile } from './memory-tidy.js'
import { MARKS_RULE, missedLines, ownReports, type Indexed, type LogEntry } from './said.js'
import { parseTitle, titleModel, titlePrompt } from './title.js'
import { keepReplyImages, type StoreImage } from './reply-images.js'
import { backgroundTasks, backgroundWait } from './harness/background.js'
import { CLOUD, paths } from './config.js'
import { teammateHome, teammateUser } from './teammates.js'
import {
  HarnessThread,
  runOnce,
  type ConnectorCaller,
  type CredentialRequester,
  type ThreadContext,
  type ThreadInput,
} from './harness/index.js'
import { forgetHeldIn } from './harness/held.js'
import { outOfTurn, turnEnded } from './outbox.js'
import { NotTaken } from './connection.js'

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/

/** How long a message its side reply passes on waits for its sender to keep it (tests set less). */
const STEER_DELAY = process.env.BRIGADE_SIDE_STEER_MS
  ? Number(process.env.BRIGADE_SIDE_STEER_MS)
  : STEER_DELAY_MS

/** Resolves once the signal aborts. */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) =>
    signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true }),
  )
/**
 * A person's message to the teammate whose turn runs goes into that turn at its next step, as in
 * a chat, and as Claude Code does in a terminal: the turn's reply covers every message written
 * during it, rather than the turn answering only the first while the others wait for turns of
 * their own (Nov 4: the member compared it with a chat bot, which answers them together). Side
 * replies, which answered such a message on the side instead, only with BRIGADE_SIDE_REPLIES=1.
 */
const SIDE_REPLIES = process.env.BRIGADE_SIDE_REPLIES === '1'
/**
 * A message as its teammate's running turn reads it: a person's says it came during the work, and
 * that a question it can answer for sure now gets its answer at once, in a line, as in a chat,
 * rather than once the work is done (Nov 4: "what's my name?" waited 36 s for research to end).
 * That answer goes through answer_message, which says it answers this message: written as text
 * between steps, it folded away with them once the turn ended (Nov 4, a step between the message
 * and its answer), or could reach the person only as the server's summary of it (narration).
 */
export const steeredText = (text: string, fromPerson: boolean) =>
  fromPerson
    ? `${text}\n\n(Written while you work. If it asks what you can answer for sure now, answer it ` +
      `in a line at once with ${ANSWER_MESSAGE_TOOL}, then go on with the work; don't repeat that ` +
      'answer at the end.)'
    : text

/** How long a message waits for its teammate's turn to take it, the turn's session starting. */
const AUTO_STEER_WAIT_MS = Number(process.env.BRIGADE_AUTO_STEER_WAIT_MS) || 60_000
/** Park an idle harness session after this long; the next message resumes it. */
const PARK_AFTER_MS = 5 * 60_000
const GB = 1024 ** 3
/**
 * Idle harness sessions kept running at most, the latest to have answered: the others park now.
 * A kept Claude Code session holds its process (250 to 430 MB) besides its bridge, for its next
 * turn to start at once; scaled to the computer's total memory so 8 GB cloud computers do not hold
 * three idle harnesses (~1 GB) at once, and a computer short of memory parks them all (coolDown).
 */
export function warmSeats(memory = totalmem(), override = process.env.BRIGADE_WARM_SEATS): number {
  if (override !== undefined && override !== '') {
    const parsed = Number(override)
    if (Number.isFinite(parsed)) return Math.max(0, Math.floor(parsed))
  }
  if (memory <= 4.5 * GB) return 0
  if (memory <= 10 * GB) return 1
  if (memory <= 20 * GB) return 2
  return 3
}
/** A background thread's idle session parks this soon: nobody waits on its next turn. */
const BACKGROUND_PARK_MS = Number(process.env.BRIGADE_BACKGROUND_PARK_MS) || 10_000
/**
 * Work nobody is waiting on as it runs: a child thread's (sub-threads, reviews), a schedule's or
 * a trigger's run, a playbook's. Its turns wait while the computer is short of memory, and its
 * session is not kept warm; a person's turns go first.
 */
const inBackground = (spec: ThreadSpec) =>
  !!spec.parent || !!spec.playbook || spec.origin === 'schedule' || spec.origin === 'trigger'
/** How much of what others said a teammate is told at the start of its turn. */
const CATCH_UP_CHARS = 48_000
/**
 * The most text queued messages read together in one turn have (joinQueued): half of what a
 * turn is told, so what others said since its last turn still fits beside them.
 */
const JOIN_CHARS = CATCH_UP_CHARS / 2
/**
 * The most queued messages read together in one turn: well under LOG_ENTRIES, which the log
 * keeps, so showing them all never drops the first before its turn is told it.
 */
const JOIN_MESSAGES = 20
const LOG_ENTRIES = 200
/** Teammates handing the thread to one another stop after this many handoffs without a member. */
const MAX_HANDOFFS = 40
/** A thread this long without a turn has gone quiet: its memory is taken then. */
const QUIET_AFTER_MS = Number(process.env.BRIGADE_QUIET_MS) || PARK_AFTER_MS
/** Longest a memory run may take. */
const MEMORY_RUN_MS = 4 * 60_000
/** Longest a tidy run may take: it reads and lays out a whole memory file, beside the thread. */
const TIDY_RUN_MS = 15 * 60_000
/** A file whose tidy run failed is not tried again on this computer before this. */
const TIDY_RETRY_MS = 60 * 60_000
/** Nor one this computer just tidied, as memory-tidy.ts's own gap. */
const TIDY_RESEND_MS = 6 * 60 * 60_000
/** When the runner stops, how long it waits for the turns it froze to come back out. */
const STOP_GRACE_MS = 10_000
/** Longest a title run may take: past that, the thread keeps its first line. */
const TITLE_RUN_MS = 60_000
// Errors that pass (PASSING_ERROR, in @brigade/contracts with the waits between tries, which the
// API reads too): a turn that failed on one is tried again on its own, after RETRY_AFTER_MS.
// Out of usage is not one of them: that turn moves to another account, or pauses
// (HarnessThread.run). But a limit that says not when it ends (RATE_LIMITED) fails the turn, to
// be tried again further apart (RATE_LIMIT_RETRY_AFTER_MS) before it pauses.
/** A full disk: tried again only once this much is free on it. */
const DISK_ERROR = /ENOSPC|no space left/i
const FREE_BYTES = 1024 ** 3
/**
 * How long before each try of a turn that failed on this error (retryWaits: a rate limit's are
 * further apart); then a person tries again, or the rate-limited thread pauses.
 */
const retryAfter = (error: string) => {
  const waits = retryWaits(error)
  const every = Number(process.env.BRIGADE_RETRY_MS)
  return every ? Array<number>(waits.length).fill(every) : waits
}
/** What a turn's error says once the memory guard stopped it (stoppedForMemory): MEMORY_STOPPED. */
const memoryStopped = (why: string) => `Stopped to give the computer memory back: ${why}.`
/**
 * How long a turn waits for the computer to have memory for it (memoryRoom) before it starts
 * anyway, when fewer than TURNS_ALWAYS run: none of them may end soon to give memory back.
 */
const MEMORY_WAIT_MS = 5 * 60_000
/** How often background work waiting for memory checks it again (backgroundRoom). */
const BACKGROUND_ROOM_CHECK_MS = Number(process.env.BRIGADE_BACKGROUND_ROOM_MS) || 5_000
/**
 * A turn kept waiting for memory says so only past this: most waits end within a minute (a peak
 * of swapping passes), and a note for each would worry people for nothing.
 */
const MEMORY_NOTICE_MS = Number(process.env.BRIGADE_MEMORY_NOTICE_MS) || 60_000
/**
 * Turns that start without waiting on one another, and the fewest a computer runs at once
 * after the memory guard stopped one (stoppedForMemory).
 */
const TURNS_ALWAYS = 4
/**
 * Past TURNS_ALWAYS, turns start one at a time, this long apart: the memory a turn takes shows
 * only once it has started, and turns let in together would all see the same room.
 */
const SETTLE_MS = Number(process.env.BRIGADE_TURN_SETTLE_MS) || 3_000
/** After the memory guard stopped a turn, one more turn at once each time this goes by without another stop. */
const RAISE_MS = Number(process.env.BRIGADE_TURN_RAISE_MS) || 5 * 60_000
/** What a teammate is told when its turn is tried again after it failed or paused on a usage limit. */
const retried = (error: string, background: BackgroundWork[] = []) =>
  (error === USAGE_LIMIT_RESUMED
    ? 'Your last turn in this thread paused because all accounts had reached their usage limit. Usage is available again.\n\n'
    : `Your last turn in this thread stopped on an error: ${error.slice(0, 2_000)}\n\n`) +
  (MEMORY_STOPPED.test(error)
    ? 'Run heavy commands (tests, typechecks, builds) one at a time, and only those you need.\n\n'
    : '') +
  stoppedBackground(background) +
  'Before you redo anything, check what is already done (files, commands you ran, messages you sent), then carry on where you left off.'

/**
 * What the failed turn ran in the background, stopped with it. A sub-agent's transcript is kept:
 * Claude Code names each stopped one with its id, and SendMessage to that id has it go on from
 * where it was, rather than start over.
 */
function stoppedBackground(background: BackgroundWork[]) {
  if (background.length === 0) return ''
  const agents = background.some((work) => work.kind === 'agent')
  return (
    'This was running in the background, and stopped with it:\n' +
    background.map((work) => `- ${work.kind}: ${work.description}`).join('\n') +
    '\n\n' +
    (agents
      ? "Your sub-agents' work so far is kept: resume each one with SendMessage to its id (Claude Code names them), rather than starting it over. "
      : '') +
    'Start again the commands you still need.\n\n'
  )
}

/** A queued message's note while a person has control of its thread. */
const HELD_FOR_HANDBACK = 'A person has control of this thread. It runs once they hand it back.'

/**
 * A thread the API had in progress here when this runner connected. running:
 * the API had it running, else waiting on a person. ended: events on their way
 * to the API say its turn was over.
 */
type Lost = { kind: 'lost'; running: boolean; ended: boolean }

/** A failed turn tried again: the teammate is told the error, and what was said since. */
type Retry = { kind: 'retry'; error: string; background?: BackgroundWork[] }

/** An unstarted prompt retried after a restart: prefers unseen log entries, falls back to the stored text. */
type RecoverPrompt = { kind: 'recover-prompt'; text?: string; messageId?: string }

function recoverInput(input: RetryToResume['unstarted']) {
  return input?.kind === 'prompt' ? { ...input, kind: 'recover-prompt' as const } : input
}

type Command = Extract<
  ApiToRunner,
  {
    type:
      | 'thread.prompt'
      | 'thread.approval'
      | 'thread.answer'
      | 'thread.ticket'
      | 'thread.interrupt'
      | 'thread.queued'
      | 'thread.retry'
  }
>

type Seat = {
  harness: HarnessThread
  folder: Folder
  /**
   * The files given to its folder so far, by path: its turns' (the thread's) and those its calls
   * brought. Its commands on the thread's machine find them there too (machine-files.ts).
   */
  files?: Map<string, ThreadAttachmentRef>
  parkTimer: NodeJS.Timeout | undefined
  /** True while park() and backup() are in flight, so the thread is not evicted before they finish. */
  parking?: boolean
  /** When its last turn ended idle, while its session stays running for the next (coolDown). */
  idleSince?: number
  /** The running turn's messages and steps: its answer is what hands it on (handOn). */
  turn: (TurnEntry & { text?: string })[]
  /** The running turn's spec: the teammates its answer may hand on to. */
  spec?: ThreadSpec
  /** The running turn only waits on work started in the background: a new message goes straight in. */
  waiting: boolean
  /** Memory lines learned since the session started that it was told (memoryNews). */
  told: Set<string>
  /** What the running turn runs in the background now: shells, Monitors, agents. */
  background: BackgroundWork[]
  /**
   * In a turn of a project's chat no person's message started (docs/project-chat.md): whether its
   * lead told the person something (message_user) or that there is nothing to tell (end_turn).
   */
  news?: { said: boolean; ended: boolean } | undefined
}

/** Such a turn's events as they go by: its end is quiet when it had nothing to tell (turn.completed). */
export function quietTurn(news: NonNullable<Seat['news']>, event: AgentEvent): AgentEvent {
  if (event.type === 'message.done' && event.said) news.said = true
  if (event.type === 'tool.started' && bareToolName(event.toolName) === END_TURN_TOOL)
    news.ended = true
  return event.type === 'turn.completed' && news.ended && !news.said && !event.waiting
    ? { ...event, quiet: true }
    : event
}

export { backgroundTasks }

/** Files given to a seat's folder: the latest of each path is the one its machine gets. */
function given(seat: Seat, refs: ThreadAttachmentRef[] | undefined) {
  if (!refs?.length) return
  const files = (seat.files ??= new Map())
  for (const ref of refs) files.set(ref.path, ref)
}

/** A turn's answer as the thread shows it (turnAnswer), joined. */
const answerOf = (turn: Seat['turn']) =>
  turnAnswer(turn)
    .messages.map((at) => turn[at]!.text)
    .join('\n\n')

/**
 * A member's message, from when it comes in until a teammate reads it. queued:
 * waits for the turns before it. held: its teammate's call waits on a person's
 * decision (an approval); it runs once they decide. A ticket or question the
 * teammate asked holds nothing: it reads the message now (harness/aside.ts).
 * steering: being given to the running turn. Then it is shown (its turn started),
 * steered or cancelled; or answered, when its side reply settled it (sideReply). A person who
 * wants one settled run after all sends it again (ThreadPrompt's `settled`).
 */
type Message = {
  id: string
  decisionCount?: number
  /** The teammate that answers first, then the others, in order. */
  specs: ThreadSpec[]
  text: string
  memberId: string | null
  attachments: ThreadAttachmentRef[]
  /** The earlier message it replies to. */
  replyTo?: ReplyTo
  state: 'queued' | 'held' | 'steering' | 'shown' | 'steered' | 'cancelled' | 'answered'
  /** Settles when a steer in progress is done, either way. */
  steering?: Promise<void>
  /** Its side reply under way (sideReply): `stop` ends it, `done` settles once it ended. */
  side?: { stop: AbortController; done: Promise<void> }
  /** What its side reply said, and the route it took or a person gave it since. */
  reply?: { text: string; route: SideRoute }
  /** Its side reply passes it to the running turn when this fires, unless its sender keeps it. */
  steerTimer?: NodeJS.Timeout
  /** The log's end just after it, once shown. */
  upTo?: Promise<number>
  /** Held while a person had control: only the hand back releases it (releaseAllHeld). */
  takenOver?: boolean
  /** Read in the turn of a message queued before it (joinQueued): no turn of its own. */
  joined?: boolean
}

/** Who said what in a thread, so each teammate can be told what it missed. Never a credential. */
type Log = {
  /** Index of entries[0] since the thread began; older entries are dropped. */
  start: number
  entries: (LogEntry & { projectMessageId?: string })[]
  /** Per teammate: the index up to which it has been told. */
  seen: Record<string, number>
  /** The first thing a person said, kept once the entries are dropped past it. */
  ask?: Indexed
  /** The index up to which memory was taken, and the thread's summary then. */
  memorized?: number
  summary?: string
}

/** The first thing a person said in the thread, when the log still knows it. */
function firstAsk(log: Log): Indexed | undefined {
  if (log.ask || log.start > 0) return log.ask
  // A message Brigade wrote to a teammate can be it: a sub-thread's brief, a routine's run.
  const i = log.entries.findIndex((e) => e.by === null && (!e.note || !!e.to))
  return i < 0 ? undefined : { ...log.entries[i]!, at: i }
}

/** Add to the log, dropping its oldest entries past LOG_ENTRIES but keeping the first ask. */
function push(log: Log, entry: Log['entries'][number]) {
  log.entries.push(entry)
  const drop = log.entries.length - LOG_ENTRIES
  if (drop > 0) {
    log.ask = firstAsk(log)
    log.entries.splice(0, drop)
    log.start += drop
  }
}

type Thread = {
  /** One harness session per teammate, by teammate id, and where it works. */
  harnesses: Map<string, Seat>
  queue: Promise<void>
  controller: AbortController | undefined
  /**
   * The turn running now, and whose; `started` once it said so (turn.started), past getting
   * its folder and files ready.
   */
  running?: { teammateId: string; turnId: string; started?: true }
  /** Whose turn waits for a free slot on this computer, all its turns being taken. */
  slotWait?: TurnWaiting
  /** Messages not yet read: queued, held or being steered, by id. */
  messages: Map<string, Message>
  /** Side replies, one after another: each forks the conversation as the turn left it. */
  sides: Promise<void>
  /** Messages going into the running turn on their own (autoSteer), one after the other, in order. */
  steers: Promise<void>
  /**
   * Per teammate, what its side replies said during its running turn, which that turn has not
   * heard: the next side reply, and a message passed to the turn, are told it. Its next turn
   * starts with it as notes (sideNote), so it starts empty again.
   */
  sideLog: Map<string, (SideExchange & { messageId: string })[]>
  /** A person's message is among those the next turn starts with (Seat.news). */
  fromPerson?: boolean
  /** A memory run is queued or running: a new message waits for it. */
  memorizing: boolean
  /** Set while a person holds control: no teammate acts in the thread. */
  /**
   * A person has control. `paused` once its teammate stopped for them (control.changed), with
   * whether it waited on a person's answer then; handed back before, its turn went on.
   */
  takeover?: {
    memberId: string
    since: number
    teammateId: string
    /** The shared browser profile the thread uses, if any. */
    profileId?: string
    paused?: { waiting: boolean }
  }
  log: Promise<Log>
  /** Saves of the log, one after another: two at once rename onto the same file. */
  saving: Promise<void>
  /** Turns queued and not yet started, by teammate id. */
  waiting: Map<string, number>
  /**
   * Teammates whose turns wait to answer after another teammate's (a handoff, a message to
   * several), in the order they answer; with the list the thread was told last (TURN_NEXT_SOURCE).
   */
  next: string[]
  toldNext: string
  /** Answers a person gave to a teammate's ask (a ticket, a question, an approval), by teammate id. */
  answers: Map<string, number>
  /** Project decisions queued here or already taken by a harness, keyed by their original command. */
  projectInputs?: Set<string>
  /** Edits made on this runner before the held batch reached it. */
  projectEdits?: Map<string, string>
  /** Consecutive prompts can be joined only on the same side of a decision. */
  decisionCount?: number
  /** After an interrupted check, later answers must wait for this one to be retried. */
  blockedProjectInput?: string
  /** Handoffs since a member last wrote. */
  handoffs: number
  /** Fires when the thread goes quiet, to take its memory. */
  quietTimer?: NodeJS.Timeout
  /** The latest turn's spec: the account and teammates a memory run uses. */
  lastSpec?: ThreadSpec
  /**
   * The latest turn failed: whose, on what error, and how many times it was tried again on
   * its own since a person last asked; with the timer of the next try (failed).
   */
  failed?: {
    spec: ThreadSpec
    error: string
    tries: number
    /** What its turn ran in the background, stopped with it: the next try is told (retried). */
    background?: BackgroundWork[]
    timer?: NodeJS.Timeout
    /** Its next try waits for the computer to have memory, said in the thread (tryAgain). */
    shortOfMemory?: boolean
    /** The API counts this note against the restart budget. Emit only after account admission. */
    restartNote?: string
    /** The first model response lets the next automatic retry on this account proceed. */
    quotaProbe?: { start: () => void; release: () => void; limited: boolean }
    /**
     * The turn never started (its files could not be put back): its try is what it was to be
     * given, a person's answer or approval included, not a note that a turn stopped.
     */
    unstarted?: ThreadInput | 'prompt' | RecoverPrompt | Lost | Retry
  }
  /** The memory guard stopped its running turn, and why (stoppedForMemory). */
  memoryStop?: string
}

export class Threads {
  private threads = new Map<string, Thread>()
  /** One automatic quota retry per account until the provider responds. No runner slot while waiting. */
  private readonly quotaRetries = new Map<string, Promise<void>>()
  /** Each thread's held-call decisions being written (forgetHeld), one at a time. */
  private readonly forgetting = new Map<string, Promise<void>>()
  /** Threads whose memory run waits for the computer to have memory (memorize). */
  private readonly memoryRunWaits = new Set<string>()
  /** Slots taken, by turns (waiting for memory or running) and memory runs. */
  private running = 0
  /** Turns started, past waitForMemory; and turns in it. */
  private started = 0
  private entering = 0
  /** Fewer turns at once than `concurrency`, for a while after the memory guard stopped one. */
  private lowered: number | undefined
  private raiseTimer: NodeJS.Timeout | undefined
  /** Resolves when the turn let in last has settled (SETTLE_MS): the next may check memory. */
  private admission = Promise.resolve()
  /** Turns waiting for memory now, and how each behind them in admission says it waits too. */
  private memoryWaits = 0
  private behindAdmission = new Set<() => void>()
  /** Turns queued or running, across threads. */
  private pending = 0
  /** Memory files a tidy run is laying out now, by path; when one last failed, and when one was last sent. */
  private readonly tidying = new Set<string>()
  private readonly tidyFailed = new Map<string, number>()
  private readonly tidySent = new Map<string, number>()
  private waiters: Array<() => void> = []
  /** The runner is stopping (stop): nothing new starts. */
  private stopping = false
  /** Aborts the memory runs under way when the runner stops. */
  private readonly stopped = new AbortController()

  constructor(
    private readonly options: {
      concurrency: number
      emit: (sessionId: string, event: AgentEvent) => void
      /** A teammate's stream in a thread ended: what it spent is in its harness's log (usage-logs.ts). */
      streamEnded?: (teammateId: string, sessionId: string, workDir: string) => void
      /** A turn on this account is over: who it is signed in as is told now and then. */
      accountUsed?: (account: AccountRef) => void
      callConnector: (
        sessionId: string,
        teammateId: string,
        call: Parameters<ConnectorCaller>[0],
      ) => Promise<{ output: unknown; attachments: ThreadAttachmentRef[] }>
      /** The thread's files, put in each teammate's working folder. */
      attachments: Pick<Attachments, 'deliver'>
      requestCredential: (
        sessionId: string,
        teammateId: string,
        request: Parameters<CredentialRequester>[0],
      ) => Promise<unknown>
      /** A teammate's reply mentioned others in the thread: ask the API to have them answer next. */
      handoff: (sessionId: string, fromTeammateId: string, teammateIds: string[]) => void
      /** The library and memory threads reach. */
      context: Omit<
        ThreadContext,
        'callLibrary' | 'callSchedule' | 'preview' | 'devices' | 'machine'
      >
      /** Apps teammates run for people to try, one per thread. */
      previews: Previews
      /** Mobile device simulators on the member's computer (devices/index.ts). */
      devices?: DeviceManager
      /** Commands teammates run on their thread's machine (machine-runs.ts), on a cloud computer. */
      machineRuns?: MachineRuns
      /** Put an image a reply shows in its thread's bucket folder (reply-images.ts). */
      storeImage: StoreImage
      /**
       * Whether the computer has memory for a turn now (memory-guard.ts): a turn waits for it
       * before it starts, and a turn the guard stopped is tried again only once it does.
       */
      memoryRoom?: () => Promise<boolean>
      /** Thread folders archived to free disk, or moved here: put back before a turn. */
      folders: Pick<Folders, 'ready' | 'takeNote' | 'touch' | 'arrive' | 'release'>
      /**
       * On a computer that replaces another: resolves once what the old one had is put back
       * (computer-backups.ts), before any turn; and what a teammate is told of what did not come back.
       */
      restored?: {
        ready: () => Promise<void>
        takeNote: (teammateId: string) => Promise<string | undefined>
      }
      callLibrary: (
        sessionId: string,
        teammateId: string,
        call: Parameters<ThreadContext['callLibrary']>[0],
      ) => Promise<unknown>
      /** A teammate's schedule tools: create, list or change its schedules. */
      callSchedule: (
        sessionId: string,
        teammateId: string,
        call: Parameters<ThreadContext['callSchedule']>[0],
      ) => Promise<unknown>
      /** What a quiet thread leaves in memory. */
      memoryUpdate: (update: Extract<RunnerToApi, { type: 'memory.update' }>) => void
      /** A memory file laid out again by a tidy run. */
      memoryTidy: (tidy: Extract<RunnerToApi, { type: 'memory.tidy' }>) => void
      /** A title for a new thread. */
      title: (update: Extract<RunnerToApi, { type: 'thread.title' }>) => void
    },
  ) {}

  handle(command: Command, unacknowledged: (sessionId: string) => AgentEvent[] = () => []) {
    if (command.type === 'thread.interrupt') {
      const thread = this.threads.get(command.sessionId)
      // An interrupt meant for a turn that already ended does not stop the next one.
      if (thread && (!command.turnId || thread.running?.turnId === command.turnId))
        thread.controller?.abort()
      // Stopped, a failed turn is not tried again on its own either.
      if (thread) this.settleFailure(thread)
      return
    }
    if (command.type === 'thread.queued') return this.queued(command, unacknowledged)
    const spec = command.thread
    const specs = 'then' in command && command.then ? [spec, ...command.then] : [spec]
    if (!SAFE_ID.test(spec.sessionId) || specs.some((s) => !SAFE_ID.test(s.teammate.id)))
      throw new Error('Invalid thread id')
    const at = new Date().toISOString()
    if (this.threads.get(spec.sessionId)?.takeover) {
      const reason = 'A person has control of this thread. Hand it back first.'
      if (command.type === 'thread.prompt' && command.messageId && !command.handoff)
        this.options.emit(spec.sessionId, {
          at,
          type: 'message.cancelled',
          messageId: command.messageId,
          memberId: command.memberId,
          reason,
        })
      else this.options.emit(spec.sessionId, { at, type: 'raw', source: 'runner', value: reason })
      return
    }
    // Someone wrote, or a person asked: what goes on now is theirs, not a try planned before.
    if (command.type === 'thread.prompt') this.settleFailure(this.thread(spec.sessionId))
    if (command.type === 'thread.retry') {
      if (spec.chat && command.projectInputs?.length) {
        // Several answers can be waiting at once, independently of the
        // latest failure. Restore each one to the harness that asked.
        const responders = new Map(specs.map((s) => [s.teammate.id, s]))
        const original = (teammateId: string) => {
          const responder = responders.get(teammateId)
          if (!responder?.chat || responder.sessionId !== spec.sessionId)
            throw new Error('Invalid project input')
          return responder
        }
        for (const { id, teammateId, input } of command.projectInputs) {
          const responder = original(teammateId)
          if (input.kind === 'queued') {
            if (
              this.held(spec.sessionId, input.messageId, unacknowledged) ||
              this.threads.get(spec.sessionId)?.projectInputs?.has(id)
            )
              continue
            const edit = unacknowledged(spec.sessionId).findLast(
              (e) => e.type === 'message.queued' && e.messageId === input.messageId,
            )
            this.handle({
              type: 'thread.prompt',
              commandId: id,
              thread: responder,
              then: input.then.map(original),
              text:
                this.threads.get(spec.sessionId)?.projectEdits?.get(input.messageId) ??
                (edit?.type === 'message.queued' ? edit.text : input.text),
              memberId: input.memberId,
              messageId: input.messageId,
              replyTo: input.replyTo,
              settled: true,
              attachments: responder.attachments.filter((a) => input.attachmentIds.includes(a.id)),
            })
            continue
          }
          this.enqueue(responder, recoverInput(input)!, undefined, undefined, false, id)
        }
        return
      }
      return this.retry(spec, command.error, command.unstarted)
    }
    if (command.type === 'thread.prompt' && command.handoff) {
      // Nobody wrote anything: each is told what was said since its last turn.
      for (const next of specs) this.enqueue(next, 'prompt', undefined, undefined, true)
      // A turn answered already only waits on Claude Code's guess: the next ones need not.
      const thread = this.thread(spec.sessionId)
      if (thread.running) void thread.harnesses.get(thread.running.teammateId)?.harness.stopDrain()
      return
    }
    if (command.type === 'thread.prompt') {
      const thread = this.thread(spec.sessionId)
      // Sent twice (a person's second click to run a settled message): it waits here already.
      if (command.messageId && thread.messages.has(command.messageId)) return
      if (spec.chat && command.messageId) {
        const key = 'queued-' + command.messageId
        thread.projectInputs ??= new Set()
        thread.projectInputs.add(key)
        thread.projectEdits?.delete(command.messageId)
      }
      thread.handoffs = 0
      const message: Message = {
        id: command.messageId ?? randomUUID(),
        decisionCount: thread.decisionCount,
        specs,
        text: command.text,
        memberId: command.memberId,
        attachments: command.attachments,
        ...(command.replyTo ? { replyTo: command.replyTo } : {}),
        state: 'queued',
      }
      // Into a quiet thread it shows at once; into a busy one it shows as queued until its turn.
      if (this.quiet(thread)) this.show(thread, message)
      else {
        thread.messages.set(message.id, message)
        this.emitQueued(spec.sessionId, message)
      }
      // A turn answered already only waits on Claude Code's guess, which no longer matters.
      if (thread.running) void thread.harnesses.get(thread.running.teammateId)?.harness.stopDrain()
      this.enqueueMessage(thread, message)
      // A turn that only waits on its background work takes it at once, as if steered,
      // unless one is already in it: then it waits its turn (steerQueued).
      if (message.state === 'queued') {
        if (command.steer) void this.steer(thread, message)
        else if (this.waiting(thread, message)) this.steerQueued(thread, spec.teammate.id)
        // Its teammate is busy with its turn: the turn takes it at its next step (AUTO_STEER),
        // or with side replies on, a copy of its conversation answers now, unless one did
        // already and its sender wants it run after all.
        else if (!command.settled && SIDE_REPLIES && this.sides(thread, message))
          void this.sideReply(thread, message)
        else if (!command.settled && !SIDE_REPLIES && this.autoSteers(thread, message))
          thread.steers = thread.steers.then(() => this.autoSteer(thread, message))
      }
      if (command.nameThread !== undefined) void this.name(spec, command.text, command.nameThread)
      return
    }
    let input: ThreadInput
    const thread = this.thread(spec.sessionId)
    // An answer to an ask set aside while, nothing running, its teammate waits on a decision:
    // kept until that is made (keepsAnswer), the thread still waits on a person meanwhile.
    const kept = (answer: Extract<ThreadInput, { kind: 'answer' | 'ticket' }>) =>
      !thread.running &&
      ![...thread.waiting.values()].some((n) => n > 0) &&
      this.harness(thread, spec).harness.holdsAnswer(answer)
        ? { waiting: true }
        : {}
    const projectInputId = spec.chat ? command.commandId : undefined
    if (projectInputId && thread.projectInputs?.has(projectInputId)) return
    let answered: AgentEvent | undefined
    if (command.type === 'thread.answer') {
      input = { kind: 'answer', questionId: command.questionId, answer: command.answer }
      answered = {
        at,
        type: 'question.answered',
        ...(projectInputId ? { projectInputId } : {}),
        teammateId: spec.teammate.id,
        questionId: command.questionId,
        answer: command.answer,
        memberId: command.memberId,
        ...kept(input),
      }
    } else if (command.type === 'thread.ticket') {
      input = { kind: 'ticket', requestId: command.requestId, answer: command.answer }
      answered = {
        at,
        type: 'ticket.answered',
        ...(projectInputId ? { projectInputId } : {}),
        teammateId: spec.teammate.id,
        requestId: command.requestId,
        answer: command.answer,
        memberId: command.memberId,
        ...kept(input),
      }
    } else {
      // A decision on an approval no turn here waits on (one made twice) changes nothing: the
      // thread does not show it, nor go back to running for it.
      const seat = this.harness(thread, spec)
      if (seat.harness.decidesNothing(command.approvalId)) {
        console.warn(`thread ${spec.sessionId}: no turn waits on approval ${command.approvalId}`)
        return
      }
      this.options.emit(spec.sessionId, {
        at,
        type: 'approval.resolved',
        ...(projectInputId ? { projectInputId } : {}),
        teammateId: spec.teammate.id,
        approvalId: command.approvalId,
        approved: command.approved,
        memberId: command.memberId,
        ...(command.reason ? { reason: command.reason } : {}),
      })
      input = {
        kind: 'approval',
        approvalId: command.approvalId,
        approved: command.approved,
        ...(command.reason ? { reason: command.reason } : {}),
      }
    }
    const admit = () => {
      if (answered) this.options.emit(spec.sessionId, answered)
      thread.answers.set(spec.teammate.id, (thread.answers.get(spec.teammate.id) ?? 0) + 1)
      this.enqueue(spec, input, undefined, undefined, false, projectInputId)
    }
    if (input.kind === 'answer' || input.kind === 'ticket') {
      const fresh = this.harness(thread, spec).harness.reserveQueuedAnswer(
        projectInputId ? { ...input, projectInputId } : input,
      )
      if (typeof fresh !== 'boolean')
        return fresh.then((ready) => {
          if (ready) admit()
        })
      if (!fresh) return
    }
    admit()
  }

  /**
   * The API has these threads in progress here (running, or waiting on a
   * person), each with the teammate whose turn it is. One this runner holds no
   * turn of may have lost it when the computer stopped or the runner restarted:
   * whether it did, and what then, is worked out in its place in the queue (see
   * pickUp), before any message queued after it.
   */
  resumeLost(
    specs: ThreadSpec[],
    running: string[],
    lastUnacknowledged: (sessionId: string) => AgentEvent | undefined,
  ) {
    for (const spec of specs) {
      if (!SAFE_ID.test(spec.sessionId) || !SAFE_ID.test(spec.teammate.id)) continue
      if (this.inUse(spec.sessionId)) continue
      const last = lastUnacknowledged(spec.sessionId)
      this.enqueue(spec, {
        kind: 'lost',
        running: running.includes(spec.sessionId),
        ended: !!last && turnEnded(last),
      })
    }
  }

  /**
   * What becomes of a thread the API had in progress here. A turn cut off here
   * goes on, told what was said since. A message read but not yet answered is
   * answered. One waiting on a person stays so. A running one with nothing to
   * go on is closed as interrupted. Null: no turn now.
   */
  private async pickUp(spec: ThreadSpec, seat: Seat, lost: Lost): Promise<ThreadInput | null> {
    const turn = await this.lostTurn(spec, seat, lost)
    // Answers kept for a decision made before the runner stopped: given now, rather than once
    // someone writes. After a turn, they are given as after any.
    if (!turn) for (const answer of await seat.harness.answersToGive()) this.enqueue(spec, answer)
    return turn
  }

  private async lostTurn(spec: ThreadSpec, seat: Seat, lost: Lost): Promise<ThreadInput | null> {
    if (lost.ended) return null
    if (await seat.harness.cutOff())
      return { kind: 'resume', text: await this.catchUp(spec, undefined, true) }
    if (!lost.running) return null
    const unseen = await this.catchUp(spec, undefined, true)
    if (unseen) return { kind: 'prompt', text: unseen }
    this.closeInterrupted(spec.sessionId)
    return null
  }

  /**
   * The API has these messages as queued here. One this runner does not hold,
   * and that was neither read nor cancelled in events still on their way, was
   * lost when the computer stopped or the runner restarted: it is queued again.
   */
  requeueLost(prompts: ThreadPrompt[], unacknowledged: (sessionId: string) => AgentEvent[]) {
    for (const prompt of prompts) {
      const { sessionId } = prompt.thread
      if (!prompt.messageId || this.held(sessionId, prompt.messageId, unacknowledged)) continue
      try {
        this.handle(prompt)
      } catch (error) {
        console.warn(`thread ${sessionId}: could not queue a message again: ${String(error)}`)
      }
    }
  }

  /** The runner holds this message, or what became of it is still on its way to the API. */
  private held(
    sessionId: string,
    messageId: string,
    unacknowledged: (sessionId: string) => AgentEvent[],
  ) {
    if (!SAFE_ID.test(sessionId)) return true
    if (this.threads.get(sessionId)?.messages.has(messageId)) return true
    return unacknowledged(sessionId).some(
      (e) =>
        (e.type === 'message.user' || e.type === 'message.cancelled') && e.messageId === messageId,
    )
  }

  /**
   * The API has these failed threads still waiting on an automatic retry (`error.retrying: true`)
   * when this runner connected. One this runner neither runs nor already tracks in memory was cut
   * off by a restart during backoff, memory wait, or folder restore: resume it with its remaining
   * retry budget so a restart does not strand it in failed, while still stopping if restarts keep
   * interrupting the same retry.
   */
  resumeRetries(retries: RetryToResume[], unacknowledged: (sessionId: string) => AgentEvent[]) {
    if (this.stopping) return
    for (const item of retries) {
      const spec = item.thread
      const { sessionId } = spec
      if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(spec.teammate.id)) continue
      if (this.ownInUse(sessionId)) continue
      const existing = this.threads.get(sessionId)
      if (existing?.failed || existing?.takeover || (existing?.messages.size ?? 0) > 0) continue

      const pending = unacknowledged(sessionId)
      if (
        pending.some(
          (e) =>
            e.type === 'turn.started' ||
            e.type === 'turn.completed' ||
            (e.type === 'message.user' && e.side?.route !== 'answer') ||
            e.type === 'approval.resolved' ||
            e.type === 'question.answered' ||
            e.type === 'ticket.answered' ||
            e.type === 'account.switched' ||
            e.type === 'control.changed' ||
            (e.type === 'error' && e.retrying !== true),
        )
      )
        continue

      const waits = retryAfter(item.error)
      if (item.tries > waits.length) {
        this.say(
          sessionId,
          `${spec.teammate.name}'s retry was interrupted by restarts, so it was not tried again. Send a message to try again.`,
        )
        this.options.emit(sessionId, {
          at: new Date().toISOString(),
          type: 'error',
          teammateId: spec.teammate.id,
          message: `${item.error} Send a message to try again.`,
        })
        continue
      }

      const unstarted = recoverInput(item.unstarted)
      const thread = this.thread(sessionId)
      const failed: NonNullable<Thread['failed']> = {
        spec,
        error: item.error,
        tries: item.tries - 1,
        ...(unstarted ? { unstarted } : {}),
      }
      thread.failed = failed

      const wait = waits[item.tries - 1] ?? 0
      const elapsed = Date.now() - Date.parse(item.failedAt)
      const delay = Number.isFinite(elapsed) ? Math.max(0, Math.min(wait, wait - elapsed)) : 0
      const start = () => {
        if (thread.failed !== failed || this.stopping || thread.takeover) return
        failed.timer = undefined
        if (
          thread.controller ||
          thread.messages.size > 0 ||
          [...thread.waiting.values()].some((n) => n > 0)
        ) {
          this.settleFailure(thread)
          return
        }
        const note = `${RESTART_RETRY_NOTE} ${spec.teammate.name} tries again.`
        if (RATE_LIMITED.test(failed.error)) failed.restartNote = note
        else this.say(sessionId, note)
        void this.tryAgain(thread, item.tries)
      }
      if (delay === 0) start()
      else failed.timer = setTimeout(start, delay)
    }
  }

  /**
   * The API has these threads running here and could not say whose turn it
   * was. One with no turn here, and none ended in events still on their way,
   * was lost when this computer stopped or the runner restarted: close it as
   * interrupted, so it does not look busy forever.
   */
  closeLost(
    sessionIds: string[],
    lastUnacknowledged: (sessionId: string) => AgentEvent | undefined,
  ) {
    for (const sessionId of sessionIds) {
      if (!SAFE_ID.test(sessionId) || this.inUse(sessionId)) continue
      const last = lastUnacknowledged(sessionId)
      if (last && outOfTurn(last)) continue
      this.closeInterrupted(sessionId)
    }
  }

  private closeInterrupted(sessionId: string) {
    const at = new Date().toISOString()
    this.options.emit(sessionId, {
      at,
      type: 'raw',
      source: 'runner',
      value:
        'The computer stopped during this turn, so it was interrupted. Send a message to continue.',
    })
    this.options.emit(sessionId, { at, type: 'turn.completed', finishReason: 'interrupted' })
  }

  /** The browsers of the threads a person has control of now: their teammates' and shared profiles'. */
  controlledBrowsers() {
    return [...this.threads.values()].flatMap(({ takeover }) =>
      takeover
        ? [
            { id: takeover.teammateId, owner: 'teammate' as const },
            ...(takeover.profileId ? [{ id: takeover.profileId, owner: 'profile' as const }] : []),
          ]
        : [],
    )
  }

  /** Whether a person has control of the thread now (a takeover). */
  inControl(sessionId: string) {
    return Boolean(this.threads.get(sessionId)?.takeover)
  }

  /** A person takes control: the teammate stops now, or after its current turn. */
  takeover(spec: ThreadSpec, memberId: string, interrupt: boolean) {
    const thread = this.thread(spec.sessionId)
    if (thread.takeover) return
    const takeover: NonNullable<Thread['takeover']> = {
      memberId,
      since: Date.now(),
      teammateId: spec.teammate.id,
      ...(spec.browserProfile ? { profileId: spec.browserProfile.id } : {}),
    }
    thread.takeover = takeover
    this.settleFailure(thread)
    void this.options.previews.threadBusy(spec.sessionId)
    if (interrupt) thread.controller?.abort()
    // Queued messages wait while a person has control, as wake-ups do: they run once handed back.
    for (const message of thread.messages.values()) {
      if (message.state === 'queued') {
        message.state = 'held'
        this.emitQueued(spec.sessionId, message, HELD_FOR_HANDBACK)
      }
      if (message.state === 'held') message.takenOver = true
    }
    // Wait for the current turn to end, then record the change of control: unless it was
    // handed back meanwhile, which would leave the thread paused with nobody in control.
    thread.queue = thread.queue.then(async () => {
      if (thread.takeover !== takeover) return
      const waiting = await this.harness(thread, spec)
        .harness.awaitingPerson()
        .catch(() => false)
      if (thread.takeover !== takeover) return
      takeover.paused = { waiting }
      this.options.emit(spec.sessionId, {
        at: new Date().toISOString(),
        type: 'control.changed',
        controller: 'human',
        memberId,
      })
    })
  }

  /** Control returns to the teammate, told what the person did. */
  async handback(
    spec: ThreadSpec,
    memberId: string,
    note: string,
    changedFiles: (since: number) => Promise<string[]>,
  ) {
    const thread = this.thread(spec.sessionId)
    const takeover = thread.takeover
    if (!takeover) return
    // Control returns at once: a ticket answered with the handback comes right behind it.
    thread.takeover = undefined
    const answers = thread.answers.get(spec.teammate.id) ?? 0
    this.options.emit(spec.sessionId, {
      at: new Date().toISOString(),
      type: 'control.changed',
      controller: 'teammate',
      memberId,
      // Still waiting on what it asked: the thread waits on a person again, rather than idle.
      ...(takeover.paused?.waiting ? { waiting: true } : {}),
    })
    // In the queue at once, ahead of a ticket answered with the hand back: it runs first,
    // while its teammate still waits on that person, and then starts no turn, which would
    // only fail. The teammate reads the message with its next turn.
    this.enqueue(spec, 'prompt', async () => {
      const waiting = await this.harness(thread, spec).harness.awaitingPerson()
      // The messages held while the person had control queue behind this turn, each teammate's
      // once it waits on nobody (releaseHeld). Here, every turn queued before is over.
      await this.releaseAllHeld(thread)
      const files = await changedFiles(takeover.since).catch(() => [])
      if (!note.trim() && files.length === 0) return null
      const text = handbackMessage({ note, files })
      const at = new Date().toISOString()
      // Still waiting on that person, and not answered since the hand back (a ticket answered
      // with it, whose turn reads it): nothing runs until they answer. A message sent
      // meanwhile is no answer, and is held too.
      const held = waiting && (thread.answers.get(spec.teammate.id) ?? 0) === answers
      this.options.emit(spec.sessionId, {
        at,
        type: 'message.user',
        text,
        memberId,
        ...(held ? { waiting: true } : {}),
      })
      if (held)
        this.options.emit(spec.sessionId, {
          at,
          type: 'raw',
          source: 'runner',
          value: `${spec.teammate.name} reads this once the pending request is answered.`,
        })
      thread.handoffs = 0
      const upTo = await this.note(spec, null, 'A member', text)
      return waiting ? null : upTo
    })
  }

  /**
   * The API has these messages as queued here. One this runner does not hold
   * was lost when the computer stopped or the runner restarted: say so, so it
   * does not look queued forever.
   */
  dropLost(
    queued: { sessionId: string; messageId: string }[],
    unacknowledged: (sessionId: string) => AgentEvent[],
  ) {
    for (const { sessionId, messageId } of queued) {
      if (this.held(sessionId, messageId, unacknowledged)) continue
      this.options.emit(sessionId, {
        at: new Date().toISOString(),
        type: 'message.cancelled',
        messageId,
        memberId: null,
        reason: 'The computer restarted before it ran. Send it again.',
      })
    }
  }

  /**
   * Whether a thread is in use here: a turn queued or running, a person in
   * control, or a harness session not yet parked (one waiting for an approval,
   * say). Its checkouts stay.
   */
  /** What a teammate's turn in the thread runs in the background now. */
  background(sessionId: string, teammateId: string): BackgroundWork[] {
    return this.threads.get(sessionId)?.harnesses.get(teammateId)?.background ?? []
  }

  /**
   * The files given to a teammate's folder in the thread so far: its commands on the thread's
   * machine find them at the same place there (machine-files.ts).
   */
  attachmentsFor(sessionId: string, teammateId: string): ThreadAttachmentRef[] {
    return [...(this.threads.get(sessionId)?.harnesses.get(teammateId)?.files?.values() ?? [])]
  }

  /**
   * Whether the thread, or a side chat working in its folder (ThreadSpec.side), is at work: its
   * folder must stay where it is (Folders' tidying and archiving ask this by the folder's thread).
   */
  inUse(sessionId: string): boolean {
    if (this.ownInUse(sessionId)) return true
    for (const [chat, parent] of this.sideParents)
      if (parent === sessionId && this.ownInUse(chat)) return true
    return false
  }

  /** Side chats seen here, each with the thread whose folder it works in (sideFolder). */
  private sideParents = new Map<string, string>()

  private ownInUse(sessionId: string) {
    const thread = this.threads.get(sessionId)
    if (!thread) return false
    return (
      Boolean(thread.controller || thread.takeover) ||
      [...thread.waiting.values()].some((n) => n > 0) ||
      [...thread.harnesses.values()].some((seat) => seat.harness.active)
    )
  }

  /** Number of threads currently tracked in memory (for diagnostics and tests). */
  get trackedCount() {
    return this.threads.size
  }

  /**
   * Drop a thread's in-memory record once it is completely idle, all its seats are parked and its
   * quiet memory pass is done. Durable state (team log and harness resume state) lives on disk and
   * is reloaded on the next message.
   */
  private evictIfIdle(sessionId: string) {
    const thread = this.threads.get(sessionId)
    if (!thread) return
    if (
      thread.running ||
      thread.controller ||
      thread.slotWait ||
      thread.memorizing ||
      this.memoryRunWaits.has(sessionId) ||
      thread.quietTimer !== undefined ||
      thread.takeover ||
      thread.failed ||
      thread.messages.size > 0 ||
      thread.sideLog.size > 0 ||
      thread.next.length > 0 ||
      [...thread.waiting.values()].some((n) => n > 0) ||
      [...thread.harnesses.values()].some(
        (seat) => seat.parkTimer !== undefined || seat.parking || seat.harness.active,
      )
    )
      return
    for (const parent of this.sideParents.values()) if (parent === sessionId) return
    this.threads.delete(sessionId)
    const parent = this.sideParents.get(sessionId)
    this.sideParents.delete(sessionId)
    if (parent) this.evictIfIdle(parent)
  }

  /**
   * The thread came here from another computer (ThreadSpec.moved): what this
   * runner kept of it from before it left is out of date. Each teammate's
   * session and folder are taken in at its next turn (HarnessThread, Folders).
   */
  forget(sessionId: string) {
    const thread = this.threads.get(sessionId)
    if (thread && this.inUse(sessionId)) return
    if (thread) {
      clearTimeout(thread.quietTimer)
      this.settleFailure(thread)
      for (const seat of thread.harnesses.values()) clearTimeout(seat.parkTimer)
      this.threads.delete(sessionId)
    }
    void rm(this.logFile(sessionId), { force: true }).catch(() => undefined)
  }

  /**
   * The thread moves to another computer, once its turns here are over (the
   * API waits for them): its teammates' sessions stop, their folders go to the
   * bucket for the other computer, and this runner forgets it. Throws when a
   * folder could not be handed over; the others still are.
   */
  async handOver(sessionId: string, teammateIds: string[]) {
    if (!SAFE_ID.test(sessionId) || teammateIds.some((id) => !SAFE_ID.test(id)))
      throw new Error('Invalid thread id')
    const thread = this.threads.get(sessionId)
    if (thread) {
      if (thread.takeover) throw new Error('A person has control of this thread')
      await thread.queue.catch(() => undefined)
      clearTimeout(thread.quietTimer)
      this.settleFailure(thread)
      for (const seat of thread.harnesses.values()) {
        clearTimeout(seat.parkTimer)
        await seat.harness.park().catch(() => undefined)
      }
      this.threads.delete(sessionId)
    }
    // A side chat working in its folder (ThreadSpec.side), taken in before the move began (the
    // API sends it no new turn once the move is on): the folder goes once its turns end.
    await Promise.all(
      [...this.sideParents]
        .filter(([, parent]) => parent === sessionId)
        .map(([chat]) => this.threads.get(chat)?.queue.catch(() => undefined)),
    )
    await this.options.previews
      .stop(sessionId, 'The thread moved to another computer.')
      .catch(() => undefined)
    const failed: string[] = []
    for (const teammateId of teammateIds)
      await this.options.folders.release({ sessionId, teammateId }).catch((error: unknown) => {
        failed.push(String(error))
      })
    // Its saved sessions and log are the other computer's to make now.
    await Promise.all(
      [
        this.logFile(sessionId),
        join(paths.state, `${sessionId}.json`),
        ...teammateIds.map((id) => join(paths.state, `${sessionId}-${id}.json`)),
      ].map((file) => rm(file, { force: true }).catch(() => undefined)),
    )
    if (failed.length > 0) throw new Error(failed.join('; '))
  }

  /** A turn is running or queued somewhere. Threads waiting for a person do not count. */
  get busy() {
    return this.pending > 0
  }

  /**
   * The runner stops, to update or shut down: no turn or memory run starts any
   * more, and every harness session is parked with its state. A running turn is
   * frozen and goes on after the restart (pickUp): none is waited for, since one
   * may run for hours and every thread here would wait with it.
   */
  async stop() {
    this.pauseLimitRetries()
    this.clearRetryTimers()
    this.stopping = true
    this.stopped.abort()
    await this.parkAll()
    // Frozen, a running turn comes back out at once, and the turns queued behind it no longer
    // start; a session one of them started meanwhile is parked too. A turn still running past
    // this is cut off by the restart, and goes on from its conversation (recover).
    await Promise.race([this.settle(), sleep(STOP_GRACE_MS)])
    await this.parkAll()
  }

  /**
   * The runner restarts into an update: as stop(), but the turns running now go on in their
   * harnesses, which the next runner takes up where they are (HarnessThread.handOver).
   * Resolves to those harnesses' process groups, for the next runner to keep (hand-over.ts).
   */
  async handOverTurns(): Promise<HandedOver[]> {
    this.pauseLimitRetries()
    this.clearRetryTimers()
    this.stopping = true
    this.stopped.abort()
    const handed = await Promise.all(
      [...this.threads.values()].flatMap((thread) =>
        [...thread.harnesses].map(([teammateId, seat]) =>
          thread.running?.teammateId === teammateId
            ? seat.harness.handOver().catch(() => [])
            : seat.harness.park().then(
                () => [],
                () => [],
              ),
        ),
      ),
    )
    await Promise.race([this.settle(), sleep(STOP_GRACE_MS)])
    await this.parkAll()
    return handed.flat()
  }

  /**
   * The runner stops with tries of rate-limited turns to come (RATE_LIMITED): their timers, and
   * a try queued for a slot or still getting its folder ready, go with it (none starts once the
   * runner stops), and a failed thread is tried again by nobody. Each pauses instead, as its last
   * try would have, so its usage ticket and its Resume come up. A try started already is handed
   * over or frozen as any turn; a message waiting goes on instead.
   */
  private pauseLimitRetries() {
    for (const thread of this.threads.values()) {
      const failed = thread.failed
      if (
        !failed ||
        !RATE_LIMITED.test(failed.error) ||
        thread.running?.started ||
        thread.messages.size > 0
      )
        continue
      clearTimeout(failed.timer)
      failed.timer = undefined
      const said = failed.error.slice(RATE_LIMITED_ERROR.length).replace(/^[:.]\s*/, '')
      this.options.emit(failed.spec.sessionId, {
        at: new Date().toISOString(),
        type: 'account.switched',
        fromAccountId: failed.spec.account.id,
        toAccountId: null,
        reason: 'usage_limit',
        resetsAt: null,
        ...(said ? { message: said } : {}),
      })
    }
  }

  /** Clear pending retry timers on shutdown so they do not fire while stopping or hold the loop open. */
  private clearRetryTimers() {
    for (const thread of this.threads.values()) {
      if (!thread.failed?.timer) continue
      clearTimeout(thread.failed.timer)
      thread.failed.timer = undefined
    }
  }

  /** Wait until no turn is running or queued. */
  private async settle() {
    while (this.pending > 0)
      await Promise.all([...this.threads.values()].map((t) => t.queue.catch(() => undefined)))
  }

  /**
   * Stop the harness sessions running on an account that is being removed, keeping saved state:
   * none goes on with a login it no longer has (an Antigravity one keeps it in memory).
   */
  async parkAccount(accountId: string) {
    await Promise.all(
      [...this.threads.values()].flatMap((t) =>
        [...t.harnesses.values()]
          .filter((h) => h.harness.liveAccountId === accountId)
          .map((h) => h.harness.park().catch(() => undefined)),
      ),
    )
  }

  /** Stop every harness session, keeping saved state. */
  private async parkAll() {
    await Promise.all(
      [...this.threads.values()].flatMap((t) =>
        [...t.harnesses.values()].map((h) => h.harness.park().catch(() => undefined)),
      ),
    )
  }

  /**
   * Queue a turn. 'prompt': the teammate is told what it has not seen yet,
   * worked out when its turn comes, so it sees the replies of those before it.
   * Lost: a thread the API had in progress when this runner connected (see pickUp).
   * `prepare` runs when the turn is about to start: it gives the log's end to
   * tell up to, or null when the turn no longer happens; with the spec to run on
   * when messages queued after this one go into its turn (joinQueued). `moot`
   * says, before the turn waits for a slot or memory, that it no longer happens. `follows`:
   * it answers after another teammate's turn, and the thread says it is next until it starts.
   */
  private enqueue(
    spec: ThreadSpec,
    input: ThreadInput | 'prompt' | RecoverPrompt | Lost | Retry,
    prepare?: () => Promise<number | undefined | null | { upTo: number; spec: ThreadSpec }>,
    moot?: () => boolean,
    follows = false,
    projectInputId?: string,
    messageId?: string,
  ) {
    const thread = this.thread(spec.sessionId)
    // The harness persists a deferred answer and gives it back after approval.
    if (input !== 'prompt' && (input.kind === 'answer' || input.kind === 'ticket'))
      projectInputId ??= input.projectInputId
    if (projectInputId) {
      thread.projectInputs ??= new Set()
      if (thread.projectInputs.has(projectInputId)) return
      thread.projectInputs.add(projectInputId)
      thread.decisionCount = (thread.decisionCount ?? 0) + 1
    }
    // A side chat's folder is its parent's: while it works there, that folder is in use (inUse).
    if (spec.side) this.sideParents.set(spec.sessionId, spec.side.parentId)
    const seat = this.harness(thread, spec)
    clearTimeout(seat.parkTimer)
    seat.parkTimer = undefined
    seat.idleSince = undefined
    clearTimeout(thread.quietTimer)
    thread.quietTimer = undefined
    this.pending++
    const me = spec.teammate.id
    thread.waiting.set(me, (thread.waiting.get(me) ?? 0) + 1)
    if (follows) {
      thread.next.push(me)
      this.tellNext(thread, spec.sessionId)
    }
    thread.queue = thread.queue.then(async () => {
      let queued = true
      const started = () => {
        if (queued) thread.waiting.set(me, thread.waiting.get(me)! - 1)
        if (queued && follows) {
          const at = thread.next.indexOf(me)
          if (at >= 0) thread.next.splice(at, 1)
          this.tellNext(thread, spec.sessionId)
        }
        queued = false
      }
      let acquired = false
      let counted = false
      const turnId = randomUUID()
      // Told it gets its files ready (preparing, below), and whether a turn followed.
      let told = false
      let turnStarted = false
      let kept = false
      // A redundant approval is the only decision settled without a turn.
      const redundantApproval = () => {
        if (!projectInputId) return
        this.options.emit(spec.sessionId, {
          type: 'raw',
          at: new Date().toISOString(),
          source: 'project.approval.redundant',
          value: projectInputId,
        })
        kept = true
      }
      try {
        // Taken over while waiting in the queue: the turn does not happen.
        if (thread.takeover) return
        // Its message was read in an earlier turn: nothing to wait for.
        if (moot?.()) return
        // Every slot taken: the thread shows its teammate waiting, with how many turns run.
        await this.acquire((running) => {
          thread.slotWait = { teammateId: me, running }
          this.options.emit(spec.sessionId, {
            at: new Date().toISOString(),
            type: 'raw',
            source: TURN_WAITING_SOURCE,
            value: thread.slotWait,
          })
        })
        thread.slotWait = undefined
        acquired = true
        // Stopped, or taken over, while it waited for memory: the turn does not happen.
        counted = await this.waitForMemory(thread, spec)
        if (!counted || thread.takeover) return
        // The runner is stopping: the API still has the turn, and gives it to the next runner.
        if (this.stopping) return
        const prepared = prepare ? await prepare() : undefined
        started()
        if (prepared === null) return
        // Messages queued after its own go in too: it runs on the spec of the last of them,
        // which has the thread as it is now, every file sent with them included.
        const upTo = typeof prepared === 'object' ? prepared.upTo : prepared
        if (typeof prepared === 'object') spec = prepared.spec
        // Set when the turn before it ended, after this one was queued: it would park this one.
        clearTimeout(seat.parkTimer)
        seat.parkTimer = undefined
        seat.idleSince = undefined
        const controller = new AbortController()
        thread.controller = controller
        thread.running = { teammateId: me, turnId }
        // What was said on the side during its last turn, it is told now: the next starts afresh.
        thread.sideLog.delete(me)
        seat.waiting = false
        const name = { sessionId: spec.sessionId, teammateId: me }
        // Where it works: a side chat in its parent's folder (sideFolder), put back if put away.
        const folderName = { sessionId: sideFolder(spec), teammateId: me }
        // Files to fetch before it starts (a move, a folder put away): the thread says so, once.
        const preparing = () => {
          if (told) return
          told = true
          this.options.emit(spec.sessionId, {
            at: new Date().toISOString(),
            type: 'raw',
            source: TURN_PREPARING_SOURCE,
            value: { teammateId: me } satisfies TurnPreparing,
          })
        }
        try {
          await this.options.restored?.ready()
          if (spec.moved) await this.options.folders.arrive(name, spec.moved, preparing)
          await this.options.folders.ready(folderName, preparing)
          // A frozen preview, and the containers it paused: the turn may use them.
          await this.options.previews.threadBusy(spec.sessionId)
        } catch (error) {
          // Stopping for a restart or update: do not turn an interrupted prepare into a final
          // failure. The thread stays running (or failed with retrying: true) for the next runner
          // to pick up on welcome; a rate-limited retry already paused in pauseLimitRetries().
          if (this.stopping) return
          // The turn did not start: it fails, so the thread stops showing it running, and on a
          // passing error (the network) it is tried again on its own. Said only as a note, the
          // thread stayed running with nothing from its runner: on 2026-12-03 a scheduled run's
          // restore hit "fetch failed" at 05:01 UTC, and its thread showed running for 4 hours.
          // Keep this wording in sync with turn-retries.ts, obsoleteAlerts in apps/api/src/children.ts
          // and recoveredRuns in apps/web/lib/recovered-runs.ts. Older events keep their original text.
          const message = `Could not put ${spec.teammate.name}'s files for this thread back on this computer, so its turn did not start (${String(error)}).`
          const retrying = this.retriesOnItsOwn(thread, message)
          this.options.emit(spec.sessionId, {
            at: new Date().toISOString(),
            type: 'error',
            teammateId: me,
            message: retrying ? message : `${message} Send a message to try again.`,
            ...(retrying ? { retrying: true } : {}),
          })
          this.failed(thread, spec, message, false, undefined, input)
          return
        }
        await this.placeFiles(spec, seat, preparing)
        // Admit the lead before catchUp advances the cursor or a harness consumes
        // a decision. A denied turn keeps its exact input for Retry.
        let news = false
        if (spec.chat) {
          const recovering =
            input !== 'prompt' && ['retry', 'lost', 'recover-prompt'].includes(input.kind)
          const behind =
            (projectInputId || messageId) &&
            thread.blockedProjectInput &&
            thread.blockedProjectInput !== projectInputId
          let permission: { allowed?: boolean; news?: boolean; consumed?: boolean } | undefined
          // Stop must settle even if the permission RPC never returns. The
          // RPC only reads state, so a late reply cannot start this turn.
          const interrupted = aborted(controller.signal)
          for (const delay of [0, 250, 1000, 2500, 5000]) {
            if (behind) break
            if (delay) await sleep(delay, undefined, { signal: controller.signal }).catch(() => {})
            if (this.stopping || controller.signal.aborted) break
            try {
              permission = (await Promise.race([
                interrupted,
                this.options.callSchedule(spec.sessionId, me, {
                  operation: {
                    name: 'project_turn',
                    recovering,
                    ...(projectInputId ? { projectInputId } : {}),
                  },
                  toolCallId: turnId,
                  toolName: 'project_turn',
                  input: {},
                }),
              ])) as typeof permission
              break
            } catch {
              // The runner may be reconnecting while its turn comes off the queue.
            }
          }
          // Shutdown hands the unfinished turn to welcome recovery. A
          // personal or workspace interrupt leaves a retryable input.
          if (this.stopping) return
          if (permission?.consumed) {
            kept = true
            return
          }
          if (controller.signal.aborted || permission?.allowed !== true) {
            // Keep the first blocked input at the front even when it was
            // a message and the next input already has a decision ID.
            const blockedId = projectInputId ?? (messageId ? randomUUID() : undefined)
            if (blockedId) thread.blockedProjectInput ??= blockedId
            const message = behind
              ? 'An earlier message or decision is waiting. Retry to deliver them in order.'
              : controller.signal.aborted
                ? 'Stopped before the project turn started. Retry to deliver the waiting input.'
                : permission?.allowed === false
                  ? 'Project chats are paused. Retry after they resume.'
                  : 'Could not check whether project chats are paused. Retry when connected.'
            this.failed(thread, spec, message, false, undefined, input)
            this.options.emit(spec.sessionId, {
              beforeProjectTurn: true,
              ...(messageId && blockedId ? { projectMessage: { id: blockedId, messageId } } : {}),
              type: 'error',
              at: new Date().toISOString(),
              teammateId: me,
              message,
            })
            return
          }
          news =
            !thread.fromPerson && (input === 'prompt' || (recovering && permission.news === true))
        }
        const turn =
          input === 'prompt' || input.kind === 'recover-prompt'
            ? {
                kind: 'prompt' as const,
                text: await (async () => {
                  const note = await this.options.folders.takeNote(name, spec.git)
                  const lost = await this.options.restored?.takeNote(me)
                  const told =
                    input === 'prompt'
                      ? await this.catchUp(spec, upTo)
                      : (await this.catchUp(spec, undefined, true, input.messageId)) ||
                        input.text ||
                        (await this.catchUp(spec, undefined))
                  // A project chat's lead is told what its threads are at, each turn.
                  return [note, lost, this.memoryNews(spec, seat), spec.chat?.roster, told]
                    .filter(Boolean)
                    .join('\n\n')
                })(),
              }
            : input.kind === 'lost'
              ? await this.pickUp(spec, seat, input)
              : input.kind === 'retry'
                ? {
                    kind: 'prompt' as const,
                    retry: true,
                    text: [
                      spec.chat?.roster,
                      retried(input.error, input.background),
                      await this.catchUp(spec, undefined, true),
                    ]
                      .filter(Boolean)
                      .join('\n\n'),
                  }
                : input
        if (!turn || this.stopping) return
        // A decision on an approval its turn does not wait on (one made twice) starts nothing:
        // continued with it, the turn would sit on whatever it waits on as though it ran.
        if (turn.kind === 'approval' && !(await seat.harness.awaitsApproval(turn.approvalId))) {
          console.warn(`thread ${spec.sessionId}: no turn waits on approval ${turn.approvalId}`)
          return redundantApproval()
        }
        // An answer that comes as a message while messages wait on a decision: kept until it is
        // made, then given (answersToGive, below).
        if (
          (turn.kind === 'answer' || turn.kind === 'ticket') &&
          (await seat.harness.keepsAnswer(projectInputId ? { ...turn, projectInputId } : turn))
        ) {
          // Still pending until answersToGive returns it and its turn starts.
          // Let the approval run first, even if this answer failed earlier.
          if (projectInputId && thread.blockedProjectInput === projectInputId)
            thread.blockedProjectInput = undefined
          return
        }
        thread.failed?.quotaProbe?.start()
        turnStarted = true
        if (thread.running?.turnId === turnId) thread.running.started = true
        this.options.emit(spec.sessionId, {
          at: new Date().toISOString(),
          type: 'turn.started',
          ...(projectInputId ? { projectInputId } : {}),
          teammateId: spec.teammate.id,
          accountId: spec.account.id,
          turnId,
          // What the harness benchmark compares turns by (docs/harnesses.md).
          harness: spec.teammate.harness,
          model: runModel(spec.teammate.harness, spec.teammate.model),
          // An OpenAI-compatible endpoint's models take none (pi.ts, endpointProvider).
          effort: parseEndpointModel(spec.teammate.model)
            ? null
            : modelEffort(spec.teammate.harness, spec.teammate.model, spec.effort),
          // On the thread's pick: its first turn shows "Now on …" (thread-view.tsx).
          ...(spec.picked ? { picked: true as const } : {}),
        })
        seat.turn = []
        seat.spec = spec
        // A project chat's turn that no person's message started: whether it had news for them.
        seat.news = news ? { said: false, ended: false } : undefined
        thread.fromPerson = false
        thread.memoryStop = undefined
        const outcome = await seat.harness.run(turn, spec, controller.signal, {
          // Limited without a time it ends, the turn fails to be tried again (failed) while tries
          // are left; then it pauses.
          retryLimits: this.retriesOnItsOwn(thread, RATE_LIMITED_ERROR),
          news: !!seat.news,
        })
        // Who its account is signed in as, now and then, once the turn is over (account-identity.ts).
        this.options.accountUsed?.(spec.account)
        const memoryStop = thread.memoryStop
        thread.memoryStop = undefined
        // Its background work stopped with its process: the next try hears what it was.
        const stopped = seat.background
        seat.background = []
        if (outcome.status === 'failed' && !controller.signal.aborted)
          this.failed(
            thread,
            spec,
            memoryStop ? memoryStopped(memoryStop) : (outcome.error ?? ''),
            false,
            stopped.length ? stopped : undefined,
          )
        else this.settleFailure(thread)
        if (outcome.status === 'waiting' && outcome.error) {
          this.options.emit(spec.sessionId, {
            at: new Date().toISOString(),
            type: 'raw',
            source: 'runner',
            value: outcome.error,
          })
        }
        if (outcome.status === 'idle') {
          // Quiet: park the harness, then put what it has not pushed on GitHub.
          // Kept warm for a person's next message; work in the background gives its memory back.
          const background = inBackground(spec)
          seat.parkTimer = setTimeout(
            () => this.parkNow(spec.sessionId, seat),
            background ? BACKGROUND_PARK_MS : PARK_AFTER_MS,
          )
          if (!background) seat.idleSince = Date.now()
          thread.lastSpec = spec
          clearTimeout(thread.quietTimer)
          thread.quietTimer = setTimeout(() => {
            thread.quietTimer = undefined
            this.memorize(spec.sessionId)
          }, QUIET_AFTER_MS)
          if (!controller.signal.aborted && !thread.takeover)
            this.handOn(thread, spec, answerOf(seat.turn))
        }
        // A person answered: the messages that waited on them go now.
        if (turn.kind !== 'prompt' && turn.kind !== 'resume')
          await this.releaseHeld(thread, spec, seat)
        // Answers kept while it waited on a decision go now that it waits on none.
        for (const answer of await seat.harness.answersToGive()) this.enqueue(spec, answer)
      } catch (error) {
        console.error(`thread ${spec.sessionId}: turn failed`, error)
      } finally {
        if (projectInputId) {
          if (!turnStarted && !kept) thread.projectInputs?.delete(projectInputId)
          else if (thread.blockedProjectInput === projectInputId)
            thread.blockedProjectInput = undefined
        }
        started()
        // Its files are ready, and no turn follows (a thread taken back after a restart that
        // waits on a person, say): the thread stops showing them got ready.
        if (told && !turnStarted)
          this.options.emit(spec.sessionId, {
            at: new Date().toISOString(),
            type: 'raw',
            source: TURN_PREPARING_SOURCE,
            value: { teammateId: me, done: true } satisfies TurnPreparing,
          })
        this.options.folders.touch({ sessionId: sideFolder(spec), teammateId: me })
        if (thread.running?.turnId === turnId) {
          thread.running = undefined
          thread.controller = undefined
        }
        // Ended idle, its session stays for the next turn: past the latest few, the oldest park.
        if (seat.idleSince !== undefined) this.coolDown()
        this.pending--
        thread.slotWait = undefined
        if (counted) this.started--
        if (acquired) this.release()
      }
    })
  }

  /** Who answers next in the thread, once it changed: the dashboard says so under its last reply. */
  private tellNext(thread: Thread, sessionId: string) {
    const teammateIds = [...new Set(thread.next)]
    const told = teammateIds.join(',')
    if (told === thread.toldNext) return
    thread.toldNext = told
    this.options.emit(sessionId, {
      at: new Date().toISOString(),
      type: 'raw',
      source: TURN_NEXT_SOURCE,
      value: { teammateIds } satisfies TurnNext,
    })
  }

  /**
   * A turn failed (its error shows in the thread). On a passing error (PASSING_ERROR) it is
   * tried again on its own, after RETRY_AFTER_MS, a few times; a full disk is tried again
   * once there is room on it. Else, and after those tries, a person tries it again
   * (thread.retry) or writes.
   */
  private failed(
    thread: Thread,
    spec: ThreadSpec,
    error: string,
    diskFull = false,
    background = thread.failed?.background ?? [],
    unstarted?: NonNullable<Thread['failed']>['unstarted'],
  ) {
    const tries = thread.failed?.tries ?? 0
    clearTimeout(thread.failed?.timer)
    thread.failed = {
      spec,
      error,
      tries,
      ...(background.length ? { background } : {}),
      ...(unstarted ? { unstarted } : {}),
    }
    const memory = MEMORY_STOPPED.test(error)
    if (!retriedOnItsOwn(error) || this.stopping || thread.takeover) return
    const name = spec.teammate.name
    const wait = retryAfter(error)[tries]
    if (wait === undefined)
      return this.say(
        spec.sessionId,
        `${name} tried again ${tries} times and the error came back. Try again once it is fixed.`,
      )
    const why = diskFull ? "The computer's disk is still full. " : ''
    this.say(
      spec.sessionId,
      memory
        ? `${why}${name} goes on once the computer has memory again, in ${minutes(wait)} at the earliest.`
        : `${why}${name} tries again in ${minutes(wait)}.`,
    )
    thread.failed.timer = setTimeout(() => void this.tryAgain(thread, tries + 1), wait)
  }

  /**
   * A turn that fails on this error is tried again on its own (failed): stopped for memory or on a
   * passing error, with tries left, the runner going on and nobody having control of the thread.
   */
  private retriesOnItsOwn(thread: Thread, error: string) {
    return (
      retriedOnItsOwn(error) &&
      !this.stopping &&
      !thread.takeover &&
      retryAfter(error)[thread.failed?.tries ?? 0] !== undefined
    )
  }

  /** A harness's event as the thread gets it: an error says what the runner does about it. */
  private harnessEvent(thread: Thread, event: AgentEvent): AgentEvent {
    const probe = thread.failed?.quotaProbe
    if (probe) {
      if (event.type === 'tool.started' || (event.type === 'message.done' && event.text.trim()))
        probe.release()
      // The last try pauses instead of emitting another error.
      if (
        (event.type === 'account.switched' &&
          event.reason === 'usage_limit' &&
          !event.toAccountId) ||
        (event.type === 'error' && RATE_LIMITED.test(event.message))
      )
        probe.limited = true
    }
    if (event.type !== 'error') return event
    // Its harness's process gone when the memory guard stopped it: the error says so.
    const message = thread.memoryStop ? memoryStopped(thread.memoryStop) : event.message
    // Tried again on its own (failed): the turn is not over, and a child's report waits.
    return {
      ...event,
      message,
      ...(this.retriesOnItsOwn(thread, message) ? { retrying: true } : {}),
    }
  }

  /** A try of a failed turn, on its own (failed). */
  private async tryAgain(thread: Thread, tries: number) {
    const failed = thread.failed
    if (!failed || this.stopping || thread.takeover) return
    failed.timer = undefined
    // Stopped for memory, while the computer is still short of it: checked again later, without
    // counting as a try, since the turn did not run. Said once.
    if (
      MEMORY_STOPPED.test(failed.error) &&
      !(await (this.options.memoryRoom?.() ?? Promise.resolve(true)))
    ) {
      if (thread.failed !== failed || failed.timer || this.stopping || thread.takeover) return
      if (!failed.shortOfMemory)
        this.say(
          failed.spec.sessionId,
          `The computer is still short of memory. ${failed.spec.teammate.name} goes on once it has some again.`,
        )
      failed.shortOfMemory = true
      failed.timer = setTimeout(
        () => void this.tryAgain(thread, tries),
        retryAfter(failed.error)[0],
      )
      return
    }
    if (RATE_LIMITED.test(failed.error)) return this.retryQuota(thread, failed, tries)
    failed.tries = tries
    if (DISK_ERROR.test(failed.error) && !(await roomOnDisk()))
      return this.failed(
        thread,
        failed.spec,
        failed.error,
        true,
        failed.background,
        failed.unstarted,
      )
    this.retryTurn(thread, failed)
  }

  /** Only automatic retries for limits without a reset time wait here. Never wait inside the
   * thread's queue: a new message or manual retry must be able to supersede the failure. */
  private async retryQuota(thread: Thread, failed: NonNullable<Thread['failed']>, tries: number) {
    const account = failed.spec.account.id
    let told = false
    // Several timers or restart recoveries can be due together. Recheck after each wake.
    while (true) {
      const pending = this.quotaRetries.get(account)
      if (!pending) break
      if (!told) {
        this.say(
          failed.spec.sessionId,
          'Another thread is retrying on this AI account. This thread will retry automatically when ready.',
        )
        told = true
      }
      await pending
      if (thread.failed !== failed || this.stopping || thread.takeover) return
    }

    if (this.retryBusy(thread)) return
    const { promise, resolve } = Promise.withResolvers<void>()
    this.quotaRetries.set(account, promise)
    let timeout: NodeJS.Timeout | undefined
    const release = () => {
      if (this.quotaRetries.get(account) !== promise) return
      this.quotaRetries.delete(account)
      clearTimeout(timeout)
      resolve()
    }
    const probe = {
      // Start the bound once the turn actually runs, not while it waits for a slot.
      start: () => {
        timeout = setTimeout(release, 5 * 60_000).unref()
      },
      limited: false,
      release,
    }
    failed.quotaProbe = probe
    failed.tries = tries
    try {
      if (failed.restartNote) this.say(failed.spec.sessionId, failed.restartNote)
      this.retryTurn(thread, failed)
      await thread.queue
    } finally {
      // Another refusal before any progress: let the account cool down before the
      // next waiting thread tries. Each thread also keeps its own longer backoff.
      if (!this.stopping && probe.limited && this.quotaRetries.get(account) === promise) {
        clearTimeout(timeout)
        setTimeout(release, retryAfter(failed.error)[0]).unref()
      } else release()
    }
  }

  /** A person asks to try the failed turn again now: the tries on its own start over. */
  private retry(spec: ThreadSpec, error: string | undefined, pending?: RetryToResume['unstarted']) {
    const thread = this.thread(spec.sessionId)
    // A due automatic retry already queued for a slot covers this request. Replacing
    // its failure would cancel the queued turn while retryTurn refuses a second one.
    if (thread.failed?.quotaProbe && this.retryBusy(thread)) {
      thread.failed.tries = 0
      return
    }
    clearTimeout(thread.failed?.timer)
    const { background, unstarted = spec.chat ? recoverInput(pending) : undefined } =
      thread.failed ?? {}
    thread.failed = {
      spec,
      error: error ?? thread.failed?.error ?? 'unknown error',
      tries: 0,
      ...(background ? { background } : {}),
      ...(unstarted ? { unstarted } : {}),
    }
    this.retryTurn(thread, thread.failed)
  }

  private retryBusy(thread: Thread) {
    return Boolean(
      thread.controller ||
      thread.messages.size > 0 ||
      [...thread.waiting.values()].some((n) => n > 0),
    )
  }

  private retryTurn(thread: Thread, failed: NonNullable<Thread['failed']>) {
    // Busy again (a message came, another turn runs or waits): that goes on instead.
    if (this.retryBusy(thread)) return
    this.enqueue(
      failed.spec,
      failed.unstarted ?? {
        kind: 'retry',
        error: failed.error,
        ...(failed.background ? { background: failed.background } : {}),
      },
      failed.quotaProbe ? async () => (thread.failed === failed ? undefined : null) : undefined,
    )
  }

  /** No failed turn to try again any more: it went on, or someone wrote or stopped it. */
  private settleFailure(thread: Thread) {
    clearTimeout(thread.failed?.timer)
    thread.failed = undefined
  }

  private say(sessionId: string, value: string) {
    this.options.emit(sessionId, {
      at: new Date().toISOString(),
      type: 'raw',
      source: 'runner',
      value,
    })
  }

  /**
   * Nothing runs (but a turn answered already), waits or is queued in the thread: a message
   * can show at once.
   */
  private quiet(thread: Thread) {
    return (
      (!thread.controller || this.answered(thread)) &&
      !thread.memorizing &&
      thread.messages.size === 0 &&
      ![...thread.waiting.values()].some((n) => n > 0)
    )
  }

  /** The running turn is answered: only Claude Code's guess at the person's next message is left. */
  private answered(thread: Thread) {
    return !!thread.running && !!thread.harnesses.get(thread.running.teammateId)?.harness.answered
  }

  /** Queue the turns that answer a message: its first teammate's, then the others'. */
  private enqueueMessage(thread: Thread, message: Message) {
    const [first, ...then] = message.specs
    const sessionId = first!.sessionId
    this.enqueue(
      first!,
      'prompt',
      async () => {
        await message.steering
        // Its turn came: the teammate answers it itself, rather than a copy on the side.
        await this.endSide(thread, message)
        // Settled on the side: no turn of its own.
        if (message.state !== 'queued' && message.state !== 'shown') return null
        // Its teammate waits on a person's approval: the message runs once they decide
        // (releaseHeld). Waiting only on its own ticket or question, it reads the message now.
        if (await this.harness(thread, first!).harness.holdsMessages()) {
          const shown = message.state === 'shown'
          message.state = 'held'
          thread.messages.set(message.id, message)
          if (!shown) this.emitQueued(sessionId, message)
          else
            this.options.emit(sessionId, {
              at: new Date().toISOString(),
              type: 'raw',
              source: 'runner',
              value: `${first!.teammate.name} reads this message once the pending request is answered.`,
            })
          return null
        }
        if (!message.upTo) await this.show(thread, message)
        else {
          message.state = 'shown'
          thread.messages.delete(message.id)
        }
        const upTo = await message.upTo!
        // The messages queued right behind it for the same teammate are read with it.
        const joined = await this.joinQueued(thread, message)
        return joined ?? upTo
      },
      () =>
        // Read already: in an earlier turn, steered into one, answered on the side or cancelled.
        message.joined === true ||
        message.state === 'steered' ||
        message.state === 'answered' ||
        message.state === 'cancelled',
      false,
      undefined,
      first!.chat ? message.id : undefined,
    )
    // Each teammate after it is told what was said since its last turn, its predecessors' replies too.
    for (const next of then)
      this.enqueue(
        next,
        'prompt',
        async () => (message.state === 'held' || message.state === 'cancelled' ? null : undefined),
        undefined,
        true,
        undefined,
        next.chat ? message.id : undefined,
      )
  }

  /**
   * The messages queued right behind this one, for the same teammate, go into its turn: shown
   * now, in order, and read together, rather than each in a turn of its own after the other.
   * Stops at the first that cannot, so the thread keeps the order they were written in:
   * another teammate's, one held for a person, one being steered or already in the turn. Never
   * past a message to several teammates: the next ones answer it before this one reads more.
   * Never past JOIN_CHARS together, nor JOIN_MESSAGES: the turn is told the thread within
   * CATCH_UP_CHARS, from a log of LOG_ENTRIES, either of which would drop the earliest of them
   * (one too long goes in a turn of its own, as before).
   * Gives the log's end after the last, with its spec (the thread as it is now), or nothing.
   */
  private async joinQueued(thread: Thread, message: Message) {
    if (message.specs.length > 1) return undefined
    const spec = message.specs[0]!
    const teammateId = spec.teammate.id
    let chars = this.promptText(message, spec).length
    let count = 1
    let last: { upTo: number; spec: ThreadSpec } | undefined
    for (const next of [...thread.messages.values()]) {
      if (next === message || next.joined) continue
      if (next.decisionCount !== message.decisionCount) break
      if (next.state !== 'queued' || next.specs[0]!.teammate.id !== teammateId) break
      chars += this.promptText(next, next.specs[0]!).length
      if (chars > JOIN_CHARS || ++count > JOIN_MESSAGES) break
      // A side reply under way, or about to pass it to the turn, ends: the turn reads it.
      await this.endSide(thread, next)
      // Cancelled, or settled on the side, meanwhile.
      if (next.state !== 'queued') continue
      next.joined = true
      last = { upTo: await this.show(thread, next, false, message.id), spec: next.specs[0]! }
      if (next.specs.length > 1) break
    }
    return last
  }

  /**
   * The message goes into the thread where its teammate reads it, and into the
   * log the teammates are told from. Resolves to the log's end just after it.
   */
  private show(thread: Thread, message: Message, steered = false, joinedTo?: string) {
    const spec = message.specs[0]!
    const projectMessageId = spec.chat ? (joinedTo ?? message.id) : undefined
    message.state = steered ? 'steered' : 'shown'
    // Theirs once a person writes in it (Seat.news).
    if (message.memberId !== null) {
      if (steered) for (const seat of thread.harnesses.values()) seat.news = undefined
      else thread.fromPerson = true
    }
    thread.messages.delete(message.id)
    this.options.emit(spec.sessionId, {
      at: new Date().toISOString(),
      type: 'message.user',
      text: message.text,
      memberId: message.memberId,
      messageId: message.id,
      ...(spec.chat && joinedTo ? { projectJoinedTo: joinedTo } : {}),
      ...(steered ? { steered: true } : {}),
      // Given to the turn from its side reply: a page of the thread starting here still shows it.
      ...(steered && message.reply
        ? { side: { text: message.reply.text, route: 'steer' as const } }
        : {}),
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      ...(message.attachments.length
        ? { attachments: message.attachments.map((a) => MessageAttachment.parse(a)) }
        : {}),
    })
    // Nobody typed it: Brigade wrote it to this teammate (a report, a wake-up, a routine's run).
    message.upTo =
      message.memberId === null
        ? this.note(
            spec,
            null,
            `Brigade, to ${spec.teammate.name}`,
            this.promptText(message, spec),
            spec.teammate.id,
            projectMessageId,
          )
        : this.note(
            spec,
            null,
            'A member',
            this.promptText(message, spec),
            undefined,
            projectMessageId,
          )
    return message.upTo
  }

  /**
   * What the teammate reads: the message it replies to, quoted; the text (a command
   * it starts with, in words: a harness takes a leading `/` for its own); and where
   * the files that came with it are.
   */
  private promptText(message: Message, spec: ThreadSpec) {
    const skills = (spec.skills ?? []).map((s) => s.name)
    return [
      replyLines(message.specs[0]!, message.replyTo),
      commandPrompt(message.text, skills),
      attachmentLines(message.attachments),
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  private emitQueued(sessionId: string, message: Message, note?: string) {
    this.options.emit(sessionId, {
      at: new Date().toISOString(),
      type: 'message.queued',
      messageId: message.id,
      text: message.text,
      memberId: message.memberId,
      waitingFor: message.state === 'held' ? 'person' : 'turn',
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      ...(note ? { note } : {}),
      ...(message.attachments.length
        ? { attachments: message.attachments.map((a) => MessageAttachment.parse(a)) }
        : {}),
    })
  }

  private cancel(
    sessionId: string,
    thread: Thread,
    message: Message,
    memberId: string | null,
    reason?: string,
  ) {
    message.state = 'cancelled'
    thread.messages.delete(message.id)
    void this.endSide(thread, message)
    this.options.emit(sessionId, {
      at: new Date().toISOString(),
      type: 'message.cancelled',
      messageId: message.id,
      memberId,
      ...(reason ? { reason } : {}),
    })
  }

  /**
   * A person acts on a queued message: cancel it, change its text, or steer it. On one its
   * side reply passes to the running turn, keep leaves it for after the turn. (One its side
   * reply settled is no longer queued: the API sends it again to have it run.)
   */
  private queued(
    command: Extract<Command, { type: 'thread.queued' }>,
    unacknowledged: (sessionId: string) => AgentEvent[],
  ) {
    const thread = this.threads.get(command.sessionId)
    const message = thread?.messages.get(command.messageId)
    if (!message && command.projectQueued) {
      // The API holds this message during a pause. Record the change
      // without starting a turn or resurrecting a read still in flight.
      const { sessionId, messageId, memberId } = command
      if (
        thread?.projectInputs?.has('queued-' + messageId) ||
        this.held(sessionId, messageId, unacknowledged)
      )
        return
      const at = new Date().toISOString()
      // A retry can already be in flight, arriving even after the API
      // acknowledged this event and the outbox dropped it.
      const current = this.thread(sessionId)
      if (command.action === 'cancel') {
        current.projectInputs ??= new Set()
        current.projectInputs.add('queued-' + messageId)
        current.projectEdits?.delete(messageId)
        this.options.emit(sessionId, { type: 'message.cancelled', at, messageId, memberId })
      } else if (command.action === 'edit' && command.text?.trim()) {
        current.projectEdits ??= new Map()
        current.projectEdits.set(messageId, command.text)
        this.options.emit(sessionId, {
          type: 'message.queued',
          at,
          messageId,
          memberId,
          text: command.text,
          ...command.projectQueued,
        })
      }
      return
    }
    // Already read, or never here (a restart): the thread shows what became of it.
    if (!thread || !message || message.state === 'steering') return
    // Brigade's own (a child's report, a wake-up) goes to the teammate as it was.
    if (!mayChangeQueued(message.memberId, command.action)) return
    if (command.action === 'queue') return
    if (command.action === 'keep') {
      if (!message.steerTimer || !message.reply) return
      clearTimeout(message.steerTimer)
      message.steerTimer = undefined
      message.reply.route = 'queue'
      return this.emitSide(message, { status: 'answered', ...message.reply })
    }
    if (command.action === 'cancel')
      return this.cancel(command.sessionId, thread, message, command.memberId)
    if (command.action === 'edit') {
      if (!command.text?.trim()) return
      message.text = command.text
      // A side reply to what it said before no longer fits.
      void this.endSide(thread, message)
      return this.emitQueued(command.sessionId, message)
    }
    void this.steer(thread, message)
  }

  /**
   * Whether a message gets a side reply: a person's, to one teammate, written while that
   * teammate's turn runs (one that only waits on its background work takes it at once), in a
   * session a copy can be made of, on a computer with memory to spare.
   */
  private sides(thread: Thread, message: Message) {
    const spec = message.specs[0]!
    return (
      message.memberId !== null &&
      message.specs.length === 1 &&
      !thread.takeover &&
      thread.running?.teammateId === spec.teammate.id &&
      thread.slotWait?.teammateId !== spec.teammate.id &&
      this.harness(thread, spec).harness.forkable
    )
  }

  /**
   * A copy of the teammate's conversation answers a person's message during its turn, which
   * goes on untouched, and says what becomes of the message (side-replies.ts). Short of memory,
   * or if it fails, the message just waits its turn, as before.
   */
  private async sideReply(thread: Thread, message: Message) {
    const spec = message.specs[0]!
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(), SIDE_REPLY_TIMEOUT_MS)
    timer.unref?.()
    let settle!: () => void
    const done = new Promise<void>((resolve) => (settle = resolve))
    message.side = { stop, done }
    // One at a time: each answers from the conversation as the turn has it by then. The next
    // waits for this one and every one before it, even when this one stops before its turn.
    const before = thread.sides
    thread.sides = Promise.all([before, done]).then(() => undefined)
    let reply: { text: string; route: SideRoute } | null = null
    let started = false
    try {
      // Stopped while it waits (its turn came, it was cancelled): it does not keep its turn waiting.
      await Promise.race([before, aborted(stop.signal)])
      if (stop.signal.aborted) return
      if (!(await (this.options.memoryRoom?.() ?? Promise.resolve(true)))) return
      if (
        stop.signal.aborted ||
        message.state !== 'queued' ||
        thread.running?.teammateId !== spec.teammate.id
      )
        return
      // Its teammate's seat: the turn running in it is the one a copy is made of.
      const seat = this.harness(thread, spec)
      if (!seat.harness.forkable) return
      this.emitSide(message, { status: 'answering' })
      started = true
      // The files that came with it are in the teammate's folder before the copy reads where they are.
      await this.placeFiles(spec, seat)
      const text = await seat.harness.sideReply(
        sidePrompt({
          name: 'A member',
          text: this.promptText(message, spec),
          earlier: thread.sideLog.get(spec.teammate.id) ?? [],
        }),
        stop.signal,
      )
      const parsed = parseSideReply(text)
      if (parsed.text && !stop.signal.aborted) reply = parsed
    } catch (error) {
      if (!stop.signal.aborted)
        console.warn(`thread ${spec.sessionId}: no side reply: ${String(error)}`)
    } finally {
      clearTimeout(timer)
      message.side = undefined
      if (started) this.sideAnswered(thread, message, reply)
      settle()
    }
  }

  /** What a side reply said becomes of its message, or nothing when none came. */
  private sideAnswered(
    thread: Thread,
    message: Message,
    reply: { text: string; route: SideRoute } | null,
  ) {
    const spec = message.specs[0]!
    // Cancelled, edited, or its turn came meanwhile: it is read as any message would be.
    if (!reply || message.state !== 'queued') return this.emitSide(message, { status: 'failed' })
    message.reply = reply
    // What a later message may build on, until the turn hears it.
    const teammateId = spec.teammate.id
    thread.sideLog.set(teammateId, [
      ...(thread.sideLog.get(teammateId) ?? []),
      { messageId: message.id, text: message.text, reply: reply.text },
    ])
    if (reply.route === 'answer') {
      message.state = 'answered'
      thread.messages.delete(message.id)
      this.emitSide(message, { status: 'answered', ...reply })
      // Read: no turn of its own. The thread already shows it, with its side reply.
      this.options.emit(spec.sessionId, {
        at: new Date().toISOString(),
        type: 'message.user',
        text: message.text,
        memberId: message.memberId,
        messageId: message.id,
        side: { text: reply.text, route: 'answer' },
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        ...(message.attachments.length
          ? { attachments: message.attachments.map((a) => MessageAttachment.parse(a)) }
          : {}),
      })
      // The teammate hears of it when its next turn starts: what it was asked, and said.
      const note = sideNote({ name: 'A member', text: message.text, reply: reply.text })
      thread.log = thread.log.then((log) => {
        push(log, { by: null, name: 'Brigade', text: note, note: true })
        return log
      })
      void this.saveLog(spec.sessionId)
      return
    }
    if (reply.route === 'steer') {
      const at = Date.now() + STEER_DELAY
      message.steerTimer = setTimeout(() => {
        message.steerTimer = undefined
        if (message.state === 'queued') void this.steer(thread, message)
      }, STEER_DELAY)
      return this.emitSide(message, {
        status: 'answered',
        ...reply,
        steerAt: new Date(at).toISOString(),
      })
    }
    this.emitSide(message, { status: 'answered', ...reply })
  }

  /** Its side reply, if one is under way or waits to pass it on, ends here: the message is read as is. */
  private async endSide(thread: Thread, message: Message) {
    if (message.steerTimer) {
      clearTimeout(message.steerTimer)
      message.steerTimer = undefined
      // Its turn came, or a person steered it now: it is no longer to be passed on later.
      if (message.reply?.route === 'steer' && message.state === 'queued') {
        message.reply.route = 'queue'
        this.emitSide(message, { status: 'answered', ...message.reply })
      }
    }
    const side = message.side
    if (!side) return
    side.stop.abort()
    await side.done
  }

  private emitSide(
    message: Message,
    side: {
      status: 'answering' | 'answered' | 'failed'
      text?: string
      route?: SideRoute
      steerAt?: string
    },
  ) {
    const spec = message.specs[0]!
    this.options.emit(spec.sessionId, {
      at: new Date().toISOString(),
      type: 'message.side',
      teammateId: spec.teammate.id,
      messageId: message.id,
      status: side.status,
      ...(side.text !== undefined ? { text: side.text } : {}),
      ...(side.route ? { route: side.route } : {}),
      ...(side.steerAt ? { steerAt: side.steerAt } : {}),
    })
  }

  /**
   * Whether a message goes into its teammate's running turn on its own (SIDE_REPLIES off): a
   * person's, to one teammate, whose turn runs on this computer now (not waiting for a slot),
   * nobody else having control of the thread.
   */
  private autoSteers(thread: Thread, message: Message) {
    const spec = message.specs[0]!
    return (
      message.memberId !== null &&
      message.specs.length === 1 &&
      !thread.takeover &&
      thread.running?.teammateId === spec.teammate.id &&
      thread.slotWait?.teammateId !== spec.teammate.id
    )
  }

  /**
   * A person's message goes into the running turn as soon as it can take one: its session may
   * still be starting, or its prompt on its way. Until AUTO_STEER_WAIT_MS has gone by, the turn
   * ended, or the message was read, cancelled or steered meanwhile; then it simply waits for the
   * next turn, which reads it with the others queued (joinQueued). Nothing is said of it. Never
   * ahead of a message the thread got before it and has not read (aheadOf): a correction does
   * not reach the turn before what it corrects.
   */
  private async autoSteer(thread: Thread, message: Message) {
    const spec = message.specs[0]!
    const turnId = thread.running?.turnId
    const seat = this.harness(thread, spec)
    const until = Date.now() + AUTO_STEER_WAIT_MS
    // A session that can take messages but refuses this one a few times won't take it.
    let refused = 0
    for (;;) {
      if (message.state !== 'queued' || thread.running?.turnId !== turnId || Date.now() >= until)
        return
      const ahead = this.aheadOf(thread, message)
      // One before it waits for a turn: this one waits with it, and is read after it.
      if (ahead === 'waiting') return
      if (ahead === 'clear' && seat.harness.forkable) {
        if (await this.steer(thread, message, true)) return
        if (++refused >= 5) return
      }
      await sleep(refused ? 1_000 : 250)
    }
  }

  /**
   * What the messages the thread got before this one and has not read yet do: none (`clear`),
   * one going into the turn now (`steering`), or one waiting for a turn, queued or held
   * (`waiting`). A thread's unread messages are kept in the order they came (Thread.messages).
   */
  private aheadOf(thread: Thread, message: Message): 'clear' | 'steering' | 'waiting' {
    let steering = false
    for (const m of thread.messages.values()) {
      if (m === message) break
      if (m.state === 'steering') steering = true
      else return 'waiting'
    }
    return steering ? 'steering' : 'clear'
  }

  /**
   * Give a queued message to its teammate's running turn, which reads it at its
   * next step. When that cannot be done it stays queued, with why; `quietly`
   * (autoSteer), without a word, to be tried again. Resolves to whether it went in.
   */
  private async steer(thread: Thread, message: Message, quietly = false): Promise<boolean> {
    const spec = message.specs[0]!
    const name = spec.teammate.name
    // Given to the turn now: a side reply still under way has nothing left to answer.
    if (message.side || message.steerTimer) await this.endSide(thread, message)
    if (message.state !== 'queued') {
      if (quietly) return false
      if (message.state === 'held' && !message.upTo)
        this.emitQueued(
          spec.sessionId,
          message,
          thread.takeover
            ? HELD_FOR_HANDBACK
            : `${name} is waiting for an answer. It runs once someone answers.`,
        )
      return false
    }
    if (thread.slotWait?.teammateId === spec.teammate.id) {
      if (!quietly)
        this.emitQueued(
          spec.sessionId,
          message,
          `${name} is waiting for ${turnsRunning(thread.slotWait.running)} to end, so it runs when its turn comes.`,
        )
      return false
    }
    if (thread.running?.teammateId !== spec.teammate.id) {
      if (!quietly)
        this.emitQueued(
          spec.sessionId,
          message,
          `${name} is not working on a turn right now, so it runs when its turn comes.`,
        )
      return false
    }
    const seat = this.harness(thread, spec)
    message.state = 'steering'
    let done!: () => void
    message.steering = new Promise<void>((resolve) => (done = resolve))
    try {
      // The files that came with it are in the teammate's folder before it reads where they are.
      await this.placeFiles(spec, seat)
      // What was said on the side before it, which the turn never heard: it may build on it.
      const earlier = (thread.sideLog.get(spec.teammate.id) ?? []).filter(
        (e) => e.messageId !== message.id,
      )
      // With side replies on, its aside answered it already.
      const answer = message.memberId !== null && !SIDE_REPLIES
      await seat.harness.steer(
        steeredText(withSideContext('A member', earlier, this.promptText(message, spec)), answer),
        answer ? message.id : undefined,
      )
      const end = await this.show(thread, message, true)
      // It read the message in this turn: its next turn does not tell it again.
      const log = await thread.log
      log.seen[spec.teammate.id] = Math.max(log.seen[spec.teammate.id] ?? 0, end)
      void this.saveLog(spec.sessionId)
      return true
    } catch (error) {
      message.state = 'queued'
      if (quietly) return false
      console.warn(`thread ${spec.sessionId}: could not steer: ${String(error)}`)
      this.emitQueued(
        spec.sessionId,
        message,
        `${name} could not take it during this turn, so it runs after it.`,
      )
      return false
    } finally {
      message.steering = undefined
      done()
    }
  }

  /** The message's teammate runs a turn that only waits on its background work. */
  private waiting(thread: Thread, message: Message) {
    const teammateId = message.specs[0]!.teammate.id
    return thread.running?.teammateId === teammateId && !!thread.harnesses.get(teammateId)?.waiting
  }

  /**
   * The teammate's turn only waits on its background work: the oldest message
   * queued for it goes in now. The next one waits until the teammate answered it
   * and only waits again, so each message gets a reply of its own, as in a turn
   * of its own, rather than all of them read at once.
   */
  private steerQueued(thread: Thread, teammateId: string) {
    const seat = thread.harnesses.get(teammateId)
    if (!seat?.waiting) return
    const next = [...thread.messages.values()].find(
      (m) => m.state === 'queued' && m.specs[0]!.teammate.id === teammateId,
    )
    if (!next) return
    // Busy with it until the bridge says the turn only waits again.
    seat.waiting = false
    void this.steer(thread, next)
  }

  /** The teammate no longer waits on a person: the messages held for that are queued again. */
  private async releaseHeld(thread: Thread, spec: ThreadSpec, seat: Seat) {
    const held = [...thread.messages.values()].filter(
      (m) => m.state === 'held' && !m.takenOver && m.specs[0]!.teammate.id === spec.teammate.id,
    )
    if (held.length === 0 || thread.takeover || (await seat.harness.holdsMessages())) return
    for (const message of held) {
      // Released meanwhile, or cancelled.
      if (message.state !== 'held') continue
      message.state = 'queued'
      // One already in the thread runs without showing as queued again.
      if (message.upTo) message.state = 'shown'
      else this.emitQueued(spec.sessionId, message)
      this.enqueueMessage(thread, message)
    }
  }

  /**
   * The hand back's turn comes: releaseHeld, for each teammate with messages held. Turns that
   * ended before it (a ticket's answered as the person handed back, say) left those held while
   * a person had control, so they run after the hand back's note, and once.
   */
  private async releaseAllHeld(thread: Thread) {
    const held = new Map<string, ThreadSpec>()
    for (const message of thread.messages.values())
      if (message.state === 'held') {
        message.takenOver = false
        held.set(message.specs[0]!.teammate.id, message.specs[0]!)
      }
    for (const spec of held.values())
      await this.releaseHeld(thread, spec, this.harness(thread, spec))
  }

  /** Put the thread's files in the teammate's folder; say in the thread which could not be. */
  private async placeFiles(spec: ThreadSpec, seat: Seat, fetching?: () => void) {
    given(seat, spec.attachments)
    const failed = await this.options.attachments
      .deliver(spec.attachments, seat.folder, fetching)
      .catch((error: unknown) => [String(error)])
    if (failed.length === 0) return
    this.options.emit(spec.sessionId, {
      at: new Date().toISOString(),
      type: 'raw',
      source: 'runner',
      value: `Could not put some attached files in ${spec.teammate.name}'s folder:\n${failed.map((f) => `- ${f}`).join('\n')}`,
    })
  }

  /**
   * A reply that mentions other teammates of the thread hands it to them, unless
   * they already answer after it. Stops after MAX_HANDOFFS without a member.
   */
  private handOn(thread: Thread, spec: ThreadSpec, reply: string | undefined) {
    if (!reply) return
    const me = spec.teammate.id
    const next = mentionedTeammates(reply, spec).filter(
      (id) => id !== me && !thread.waiting.get(id),
    )
    if (next.length === 0) return
    if (thread.handoffs >= MAX_HANDOFFS) {
      this.options.emit(spec.sessionId, {
        at: new Date().toISOString(),
        type: 'raw',
        source: 'runner',
        value: `Teammates answered one another ${MAX_HANDOFFS} times in a row. Send a message to let them go on.`,
      })
      return
    }
    thread.handoffs++
    this.options.handoff(spec.sessionId, me, next.slice(0, 5))
  }

  /**
   * The thread went quiet: a short harness run takes its summary and what it
   * taught, for the memory files. Only what was said since the last time.
   */
  private memorize(sessionId: string) {
    // Its run waits for memory first, outside the thread's queue: a person's next message there
    // must not wait behind it (backgroundRoom). One wait per thread at a time.
    if (this.memoryRunWaits.has(sessionId)) return
    this.memoryRunWaits.add(sessionId)
    void this.backgroundRoom()
      .then((room) => (room ? this.memorizeNow(sessionId) : undefined))
      .finally(() => {
        this.memoryRunWaits.delete(sessionId)
        this.evictIfIdle(sessionId)
      })
  }

  private memorizeNow(sessionId: string) {
    const thread = this.threads.get(sessionId)
    const spec = thread?.lastSpec
    if (!thread || !spec || thread.takeover || [...thread.waiting.values()].some((n) => n > 0))
      return
    // Chief's daily pass for a person (docs/chief-answers.md) teaches nothing of its own: Brigade
    // keeps what it did, and what the person made of it, itself.
    if (spec.pass) return
    this.pending++
    thread.memorizing = true
    thread.queue = thread.queue.then(async () => {
      try {
        const log = await thread.log
        const end = log.start + log.entries.length
        const from = Math.max(log.memorized ?? 0, log.start)
        const fresh = log.entries.slice(from - log.start)
        // Nothing a teammate said since last time: nothing to remember.
        if (!fresh.some((e) => e.by)) return
        await this.acquire()
        try {
          // Taken from the same log by the next runner, when the thread goes quiet there.
          if (this.stopping) return
          const speakers = spec.teammates.filter((t) => fresh.some((e) => e.by === t.id))
          const run = memoryRun({
            workspaceManaged: !CLOUD && process.platform === 'win32',
            spec,
            entries: fresh,
            summary: log.summary,
            memory: this.options.context.memoryFor,
            speakers,
          })
          const text = await runOnce({
            spec,
            ...this.memoryWorkDir(spec),
            prompt: run.prompt,
            usage: { kind: 'memory', sessionId, teammateId: spec.teammate.id },
            signal: AbortSignal.any([AbortSignal.timeout(MEMORY_RUN_MS), this.stopped.signal]),
          })
          const update = run.parse(text)
          if (!update) return console.warn(`thread ${sessionId}: memory run gave no usable answer`)
          this.options.memoryUpdate({ type: 'memory.update', sessionId, ...update })
          log.memorized = end
          log.summary = update.summary
          await this.saveLog(sessionId)
          for (const file of run.tidyAfter(update)) this.tidy(spec, file)
        } finally {
          this.release()
        }
      } catch (error) {
        console.warn(`thread ${sessionId}: memory run failed: ${String(error)}`)
      } finally {
        thread.memorizing = false
        this.pending--
        this.evictIfIdle(sessionId)
      }
    })
  }

  /**
   * Lay a memory file out again (memory-tidy.ts), on the account of the thread
   * that went quiet, beside it rather than in its queue: a tidy may take a few
   * minutes and the thread's next message should not wait for it. One at a time
   * per file on this computer; after a failure, not again for a while.
   */
  private tidy(spec: ThreadSpec, file: TidyFile) {
    const path = memoryFilePath(file.ref)
    const failed = this.tidyFailed.get(path)
    // The manifest may not say yet that this computer just tidied it.
    const sent = this.tidySent.get(path)
    // One at a time on this computer, and outside the turns' slots: a tidy waits, a turn does not.
    if (
      this.stopping ||
      this.tidying.size > 0 ||
      (failed && Date.now() - failed < TIDY_RETRY_MS) ||
      (sent && Date.now() - sent < TIDY_RESEND_MS)
    )
      return
    this.tidying.add(path)
    void (async () => {
      try {
        if (!(await this.backgroundRoom())) return
        const run = tidyRun(file)
        const text = await runOnce({
          spec,
          ...this.memoryWorkDir(spec, 'tidy-runs'),
          prompt: run.prompt,
          usage: { kind: 'tidy', sessionId: spec.sessionId, teammateId: spec.teammate.id },
          signal: AbortSignal.any([AbortSignal.timeout(TIDY_RUN_MS), this.stopped.signal]),
        })
        const layout = run.parse(text)
        if (!layout) {
          this.tidyFailed.set(path, Date.now())
          return console.warn(`memory ${path}: tidy run gave no usable layout`)
        }
        this.tidyFailed.delete(path)
        this.tidySent.set(path, Date.now())
        this.options.memoryTidy({
          type: 'memory.tidy',
          sessionId: spec.sessionId,
          file: file.ref,
          lastTidied: file.lastTidied,
          layout,
        })
      } catch (error) {
        this.tidyFailed.set(path, Date.now())
        console.warn(`memory ${path}: tidy run failed: ${String(error)}`)
      } finally {
        this.tidying.delete(path)
      }
    })()
  }

  /**
   * A new thread: a short run on its first message, beside its first turn,
   * names it with the harness's small model. On failure it keeps its first line.
   */
  private async name(spec: ThreadSpec, text: string, from: string) {
    try {
      if (!(await this.backgroundRoom())) return
      const model = titleModel(spec.teammate.harness, spec.teammate.model)
      const answer = await runOnce({
        spec,
        ...this.memoryWorkDir(spec, 'title-runs'),
        prompt: titlePrompt(text),
        ...(model ? { model } : {}),
        purpose: 'title',
        usage: { kind: 'title', sessionId: spec.sessionId, teammateId: spec.teammate.id },
        signal: AbortSignal.timeout(TITLE_RUN_MS),
      })
      const title = parseTitle(answer)
      if (title && title !== from)
        this.options.title({ type: 'thread.title', sessionId: spec.sessionId, from, title })
    } catch (error) {
      console.warn(`thread ${spec.sessionId}: title run failed: ${String(error)}`)
    }
  }

  /** Where a memory or title run works: an empty directory of the teammate's, never the thread's. */
  private memoryWorkDir(spec: ThreadSpec, folder = 'memory-runs') {
    const user = CLOUD ? teammateUser(spec.teammate.id) : undefined
    return user
      ? { workDir: `${teammateHome(user)}/.${folder}/${spec.sessionId}`, runAs: user }
      : { workDir: join(paths.state, folder, spec.sessionId) }
  }

  /**
   * The prompt for a teammate's turn: what was said since its last one, up to
   * `upTo` when given. A lone member message to a teammate that already knows
   * the thread goes as is, so a thread with one teammate reads as before.
   * `onlyNew`: nothing at all when it has seen everything.
   */
  private async catchUp(spec: ThreadSpec, upTo?: number, onlyNew = false, messageId?: string) {
    const thread = this.thread(spec.sessionId)
    const log = await thread.log
    const me = spec.teammate.id
    const known = me in log.seen
    const told = log.seen[me] ?? 0
    if (messageId) {
      // A retry reads only through its own group of messages. If the
      // log didn't move with the runner, use the group's saved text.
      const last = log.entries.findLastIndex((e) => e.projectMessageId === messageId)
      if (last < 0) return ''
      upTo = log.start + last + 1
    }
    const end = Math.min(upTo ?? Infinity, log.start + log.entries.length)
    const from = Math.max(log.seen[me] ?? 0, log.start)
    const unseen = log.entries
      .map((e, i) => ({ ...e, at: log.start + i }))
      .slice(Math.max(0, from - log.start), Math.max(0, end - log.start))
      .filter((e) => e.by !== me)
    log.seen[me] = Math.max(log.seen[me] ?? 0, end)
    void this.saveLog(spec.sessionId)
    if (onlyNew && unseen.length === 0) return ''
    const others = spec.teammates.filter((t) => t.id !== me).map((t) => t.name)
    const last = unseen.at(-1)
    // A person's message alone, to a teammate that knows the thread: as they wrote it. So is
    // one Brigade wrote to this teammate.
    if (
      (known || others.length === 0) &&
      unseen.length === 1 &&
      last?.by === null &&
      (!last.note || last.to === me)
    )
      return last.text

    const ask = firstAsk(log)
    const lines = missedLines(
      unseen,
      CATCH_UP_CHARS,
      ask && ask.at >= told && ask.at < end ? ask : undefined,
    )
    return [
      others.length > 0 &&
        `You are ${spec.teammate.name}, one of the AI teammates in this thread, with ${others.join(', ')}. Each of you works in your own session and directory; here is what was said since your last turn. ` +
          `To have a teammate answer after you, mention them as @Name in your reply; mention one only when you need them to act now.`,
      lines.length > 0 && MARKS_RULE,
      lines.length > 0 && lines.join('\n\n'),
      ownReports(unseen, spec.teammate),
      `Reply to the latest message as ${spec.teammate.name}.`,
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  /**
   * Remember what was said in the thread, for the teammates that did not see
   * it. Resolves to the log's end just after it. `to`: Brigade wrote it, to that teammate.
   */
  private note(
    spec: ThreadSpec,
    by: string | null,
    name: string,
    text: string,
    to?: string,
    projectMessageId?: string,
  ) {
    const thread = this.thread(spec.sessionId)
    const log = thread.log.then((log) => {
      push(log, {
        by,
        name,
        text,
        ...(to ? { note: true as const, to } : {}),
        ...(projectMessageId ? { projectMessageId } : {}),
      })
      // What the speaker has seen moves only when it is told (catchUp): a message
      // that came in while it was replying is still unseen. Its own lines are skipped there.
      if (by && !(by in log.seen)) log.seen[by] = log.start + log.entries.length
      return log
    })
    thread.log = log
    void this.saveLog(spec.sessionId)
    return log.then((l) => l.start + l.entries.length)
  }

  /**
   * What memory learned since the teammate's session started, told once at the
   * start of a turn. A parked session loads all of it when it resumes: nothing to tell.
   */
  private memoryNews(spec: ThreadSpec, seat: Seat) {
    const loaded = seat.harness.memoryLoaded
    if (!loaded) return ''
    const memory = threadMemory(spec, this.options.context.memoryFor(spec.teammate.id), '')
    return memoryNews(memory, loaded, seat.told)
  }

  /**
   * Something that happened outside a turn (thread.note): a line in the thread,
   * and what each teammate is told at the start of its next turn.
   */
  /**
   * A held call decided once no tool here waited on it: its approval shows decided. No turn
   * starts for it; the thread hears the result as a message of its own.
   */
  async settleApproval(command: Extract<ApiToRunner, { type: 'thread.settle' }>) {
    if (!SAFE_ID.test(command.sessionId)) throw new Error('Invalid thread id')
    // Its note gone for good before the command is acknowledged: a stop or a failed write
    // leaves the command to be sent again (NotTaken), and the approval shows decided then.
    await this.forgetHeld(command.sessionId, command.teammateId, command.approvalId).catch(
      (error: unknown) => {
        throw new NotTaken(
          `could not forget the held call on ${command.approvalId}: ${String(error)}`,
        )
      },
    )
    this.options.emit(command.sessionId, {
      at: new Date().toISOString(),
      type: 'approval.resolved',
      teammateId: command.teammateId,
      approvalId: command.approvalId,
      approved: command.approved,
      memberId: command.memberId,
    })
  }

  /**
   * A held call's ticket decided: a new session is no longer told it waits (held.ts). Through the
   * teammate's session when it is loaded here, else in its saved state on disk, named as
   * HarnessThread names it (the starter's by the thread alone). One thread's at a time, so two
   * decisions do not write the same state over each other; and through a session loaded while
   * the file was written too, which may have read the note before it went.
   */
  private forgetHeld(sessionId: string, teammateId: string, ticketId: string) {
    if (!SAFE_ID.test(teammateId)) return Promise.resolve()
    const run = async () => {
      const seat = () => this.threads.get(sessionId)?.harnesses.get(teammateId)
      const before = seat()
      if (before) return before.harness.settleHeld(ticketId)
      for (const key of [sessionId, `${sessionId}-${teammateId}`])
        await forgetHeldIn(join(paths.state, `${key}.json`), ticketId)
      await seat()?.harness.settleHeld(ticketId)
    }
    const previous = this.forgetting.get(sessionId) ?? Promise.resolve()
    const next = previous.then(run, run)
    const tail = next.catch(() => undefined)
    this.forgetting.set(sessionId, tail)
    void tail.then(() => {
      if (this.forgetting.get(sessionId) === tail) this.forgetting.delete(sessionId)
    })
    return next
  }

  async noteFromOutside(sessionId: string, text: string) {
    this.options.emit(sessionId, {
      at: new Date().toISOString(),
      type: 'raw',
      source: THREAD_NOTE_SOURCE,
      value: text,
    })
    const thread = this.thread(sessionId)
    thread.log = thread.log.then((log) => {
      push(log, { by: null, name: 'Brigade', text, note: true })
      return log
    })
    await this.saveLog(sessionId)
  }

  private logFile = (sessionId: string) => join(paths.state, `${sessionId}.team.json`)

  /**
   * Writes the log, one save at a time: a thread.note arriving while another save is in flight
   * would otherwise rename onto the same file, which Windows refuses (EPERM).
   */
  private saveLog(sessionId: string) {
    const thread = this.thread(sessionId)
    thread.saving = thread.saving
      .then(async () => {
        const log = await thread.log
        await mkdir(paths.state, { recursive: true, mode: 0o700 })
        // Whole or not at all: a stop without warning keeps the previous log.
        const temp = `${this.logFile(sessionId)}.${randomUUID()}.tmp`
        await writeFile(temp, JSON.stringify(log), { mode: 0o600 })
        await rename(temp, this.logFile(sessionId))
      })
      .catch((error) => console.warn(`could not save thread log: ${String(error)}`))
    return thread.saving
  }

  private thread(sessionId: string): Thread {
    let thread = this.threads.get(sessionId)
    if (!thread) {
      const empty: Log = { start: 0, entries: [], seen: {} }
      thread = {
        harnesses: new Map(),
        queue: Promise.resolve(),
        controller: undefined,
        messages: new Map(),
        sides: Promise.resolve(),
        steers: Promise.resolve(),
        sideLog: new Map(),
        memorizing: false,
        waiting: new Map(),
        next: [],
        toldNext: '',
        answers: new Map(),
        handoffs: 0,
        log: readFile(this.logFile(sessionId), 'utf8').then(
          (text) => JSON.parse(text) as Log,
          () => empty,
        ),
        saving: Promise.resolve(),
      }
      this.threads.set(sessionId, thread)
    }
    return thread
  }

  private harness(thread: Thread, spec: ThreadSpec): Seat {
    const teammateId = spec.teammate.id
    let seat = thread.harnesses.get(teammateId)
    if (!seat) {
      // A side chat works in its parent's folder, with the parent's conversation (docs/side-panel.md).
      const where = threadFolder(teammateId, sideFolder(spec))
      const user = where.runAs
      const folder: Folder = { key: `${spec.sessionId}-${teammateId}`, ...where }
      const harness = new HarnessThread(
        spec,
        folder.workDir,
        paths.state,
        (event) => {
          event = this.harnessEvent(thread, event)
          if (seat!.news) event = quietTurn(seat!.news, event)
          // In a thread with several teammates, each event says whose it is.
          this.options.emit(spec.sessionId, { ...event, teammateId })
          // A stream that ended, or a turn cut short: its log has what it spent.
          if (
            (event.type === 'usage.updated' && event.inputTokens !== undefined) ||
            event.type === 'turn.completed' ||
            event.type === 'error'
          )
            // Its folder's logs are the parent's for a side chat: they count there.
            this.options.streamEnded?.(teammateId, sideFolder(spec), folder.workDir)
          if (event.type === 'message.done' && event.text.trim()) {
            this.note(spec, teammateId, spec.teammate.name, event.text)
            seat!.turn.push({ kind: 'message', chars: visibleChars(event.text), text: event.text })
            // The images it shows, kept with the thread: a file in /tmp is gone by tomorrow.
            void keepReplyImages(event.text, folder, spec.sessionId, this.options.storeImage).then(
              (images) =>
                Object.keys(images).length > 0 &&
                this.options.emit(spec.sessionId, {
                  at: new Date().toISOString(),
                  type: 'message.images',
                  id: event.id,
                  images,
                  teammateId,
                }),
              (error: unknown) =>
                console.warn(`could not read the images of a reply: ${String(error)}`),
            )
          }
          const background = backgroundTasks(event)
          if (background) seat!.background = background
          const waiting = backgroundWait(event)
          if (waiting !== undefined) {
            seat!.waiting = waiting
            if (waiting) this.steerQueued(thread, teammateId)
          }
          if (event.type === 'turn.completed') {
            seat!.waiting = false
            seat!.background = []
          }
          // Answered, and others answer next: they start now (guessMoot).
          if (
            event.type === 'turn.completed' &&
            seat!.harness.answered &&
            guessMoot(thread.waiting, answerOf(seat!.turn), seat!.spec ?? spec, teammateId)
          )
            void seat!.harness.stopDrain()
          if (event.type === 'tool.started')
            seat!.turn.push({
              kind: ASIDE_TOOLS.has(bareToolName(event.toolName)) ? 'other' : 'step',
            })
          // What the turn checked out, for the dashboard's Preview.
          if (event.type === 'turn.completed')
            void this.options.previews
              .reportCheckouts({
                sessionId: spec.sessionId,
                teammateId,
                workDir: folder.workDir,
                ...(user ? { runAs: user } : {}),
              })
              .catch(() => undefined)
        },
        // Files a call brings (an email's attachment) are in the folder before the teammate reads the result.
        async (call) => {
          const { output, attachments } = await this.options.callConnector(
            spec.sessionId,
            teammateId,
            call,
          )
          given(seat!, attachments)
          const failed = await this.options.attachments.deliver(attachments, folder)
          if (failed.length > 0)
            throw new Error(`Could not put the file here: ${failed.join('; ')}`)
          return output
        },
        (request) => this.options.requestCredential(spec.sessionId, teammateId, request),
        {
          ...this.options.context,
          callLibrary: (call) => this.options.callLibrary(spec.sessionId, teammateId, call),
          callSchedule: (call) => this.options.callSchedule(spec.sessionId, teammateId, call),
          preview: this.options.previews.forSeat(
            {
              sessionId: spec.sessionId,
              teammateId,
              workDir: folder.workDir,
              ...(user ? { runAs: user } : {}),
            },
            // A mobile app's preview opens on a simulator where its starter has them.
            { devices: spec.devices },
          ),
          ...(this.options.devices
            ? {
                devices: this.options.devices.forSeat({
                  sessionId: spec.sessionId,
                  teammateId,
                  workDir: folder.workDir,
                }),
              }
            : {}),
          ...(this.options.machineRuns
            ? {
                machine: this.options.machineRuns.forSeat({
                  sessionId: spec.sessionId,
                  teammateId,
                  workDir: folder.workDir,
                  ...(user ? { runAs: user } : {}),
                }),
              }
            : {}),
        },
        user,
      )
      seat = {
        harness,
        folder,
        parkTimer: undefined,
        turn: [],
        waiting: false,
        told: new Set(),
        background: [],
      }
      thread.harnesses.set(teammateId, seat)
    }
    return seat
  }

  /**
   * The memory guard is about to stop the turn running in this thread: it fails, and is
   * tried again on its own once the computer has memory again (failed).
   */
  stoppedForMemory(sessionId: string, why: string) {
    const thread = this.threads.get(sessionId)
    if (thread?.running) thread.memoryStop = why
    // So many turns were too many for this computer: one fewer for a while (raiseLater).
    const floor = Math.min(TURNS_ALWAYS, this.options.concurrency)
    this.lowered = Math.max(floor, Math.min(this.limit, this.started - 1))
    this.raiseLater()
  }

  /** Turns this computer may run at once now. */
  private get limit() {
    return this.lowered ?? this.options.concurrency
  }

  /** One more turn at once each RAISE_MS without another stop, back up to `concurrency`. */
  private raiseLater() {
    clearTimeout(this.raiseTimer)
    this.raiseTimer = setTimeout(() => {
      if (this.lowered === undefined) return
      this.lowered = this.lowered + 1 < this.options.concurrency ? this.lowered + 1 : undefined
      while (this.waiters.length && this.running < this.limit) {
        this.running++
        this.waiters.shift()!()
      }
      if (this.lowered !== undefined) this.raiseLater()
    }, RAISE_MS)
    this.raiseTimer.unref()
  }

  /**
   * Work in the background that starts a harness of its own (a title, a memory or tidy run) waits
   * while the computer is short of memory, checked every 5 s, up to MEMORY_WAIT_MS. False when
   * the runner stops meanwhile.
   */
  private async backgroundRoom() {
    const room = this.options.memoryRoom
    if (!room) return !this.stopping
    const until = Date.now() + MEMORY_WAIT_MS
    while (!this.stopping) {
      if (await room().catch(() => true)) return true
      if (Date.now() >= until) return true
      await sleep(BACKGROUND_ROOM_CHECK_MS, undefined, { ref: false })
    }
    return false
  }

  /** Park an idle seat's session now, then put what it has not pushed on GitHub. */
  private parkNow(sessionId: string, seat: Seat) {
    clearTimeout(seat.parkTimer)
    seat.parkTimer = undefined
    seat.idleSince = undefined
    seat.turn = []
    seat.parking = true
    void seat.harness
      .park()
      .then(() => seat.harness.backup())
      .catch(console.error)
      .finally(() => {
        seat.parking = false
        this.evictIfIdle(sessionId)
      })
  }

  /**
   * Idle sessions past warmSeats() latest park now; all of them when the computer is short
   * of memory (`short`), but those of the thread about to run (`keep`).
   */
  private coolDown(short = false, keep?: string) {
    const idle = [...this.threads.entries()]
      .filter(([sessionId, t]) => !t.running && sessionId !== keep)
      .flatMap(([sessionId, t]) => [...t.harnesses.values()].map((seat) => ({ sessionId, seat })))
      .filter(({ seat }) => seat.parkTimer !== undefined && seat.idleSince !== undefined)
      .sort((a, b) => b.seat.idleSince! - a.seat.idleSince!)
    const keepSeats = short ? 0 : Math.max(0, warmSeats())
    for (const { sessionId, seat } of idle.slice(keepSeats)) this.parkNow(sessionId, seat)
  }

  /**
   * Before a turn starts, the computer has memory for it: else it would only push the memory
   * guard to stop another turn. Fewer than TURNS_ALWAYS turns start at once, unless the guard
   * stopped one lately or the turn is work in the background (inBackground), which a person's
   * turns go before. Past that, they check one at a time, SETTLE_MS apart. It waits, said once
   * in its thread, until there is room, or MEMORY_WAIT_MS when fewer than TURNS_ALWAYS run.
   */
  private async waitForMemory(thread: Thread, spec: ThreadSpec) {
    const room = this.options.memoryRoom
    // Short of memory, the sessions only kept for their next turn give theirs back first.
    if (room)
      void room().then(
        (enough) => !enough && this.coolDown(true, spec.sessionId),
        () => undefined,
      )
    // Counted as started at once, before any await: turns that come together see one another.
    if (!room) {
      this.started++
      return true
    }
    const queue = this.started + this.entering >= TURNS_ALWAYS
    // Fewer than TURNS_ALWAYS run, and the guard has stopped none lately (lowered): the turn starts
    // now. A computer whose own services hold most of its memory reads short of it at most times,
    // and holding the few turns it runs only kept people waiting (a try after a stop for memory
    // still waits for it, in tryAgain).
    if (!queue && this.lowered === undefined && !inBackground(spec)) {
      this.started++
      // It holds the next back until it has settled, as one let in after reading memory.
      const settled = new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS).unref())
      this.admission = Promise.all([this.admission, settled]).then(() => undefined)
      return true
    }
    this.entering++
    // Stop, or a person taking control, ends the wait, as they would end the turn.
    const controller = new AbortController()
    thread.controller = controller
    const aborted = new Promise<void>((resolve) =>
      controller.signal.addEventListener('abort', () => resolve(), { once: true }),
    )
    // Each turn let in holds the next back until it has settled; past the first few, they wait.
    const before = this.admission
    let pass!: () => void
    this.admission = new Promise<void>((resolve) => (pass = resolve))
    let admitted = false
    // The thread shows it waits for memory at once, where it would show it reads the message:
    // a wait of 24 s read as a slow teammate (Nov 4). Its note comes later (MEMORY_NOTICE_MS).
    let shown = false
    const showWait = () => {
      if (shown) return
      shown = true
      this.options.emit(spec.sessionId, {
        at: new Date().toISOString(),
        type: 'raw',
        source: TURN_MEMORY_SOURCE,
        value: { teammateId: spec.teammate.id } satisfies TurnWaitingMemory,
      })
    }
    let short = false
    try {
      if (queue) {
        // Behind a turn that waits for memory, it waits for that memory too: said now, or as
        // soon as the one ahead finds there is none.
        if (this.memoryWaits > 0) showWait()
        this.behindAdmission.add(showWait)
        try {
          await Promise.race([before, aborted])
        } finally {
          this.behindAdmission.delete(showWait)
        }
      }
      if (controller.signal.aborted) return false
      // Slots are taken before this wait: a cap lowered meanwhile (stoppedForMemory) is checked here.
      const fits = () => this.started < this.limit
      const waiting = Date.now()
      const until = waiting + MEMORY_WAIT_MS
      let told = false
      while (!this.stopping && !controller.signal.aborted) {
        // Fits again after reading memory: the guard may lower the cap meanwhile.
        if (fits() && (await room()) && fits()) break
        // Long enough, with few turns running: none may end soon to give memory back.
        if (fits() && Date.now() >= until && this.started < TURNS_ALWAYS) break
        if (fits() && !short) {
          short = true
          this.memoryWaits++
          showWait()
          for (const behind of this.behindAdmission) behind()
        }
        if (fits() && !told && Date.now() - waiting >= MEMORY_NOTICE_MS) {
          told = true
          this.options.emit(spec.sessionId, {
            at: new Date().toISOString(),
            type: 'raw',
            source: 'runner',
            value: `The computer is short of memory: ${spec.teammate.name} starts once it has some again.`,
          })
        }
        // Held by the cap, a turn ending frees a place soon: checked more often.
        await sleep(fits() ? 5_000 : 1_000, undefined, { signal: controller.signal }).catch(
          () => undefined,
        )
      }
      admitted = !this.stopping && !controller.signal.aborted
      if (admitted) this.started++
      return admitted
    } finally {
      if (short) this.memoryWaits--
      this.entering--
      if (thread.controller === controller) thread.controller = undefined
      // Not let in: the next waits for those before this one still.
      if (admitted) setTimeout(pass, SETTLE_MS).unref()
      else void before.then(pass)
    }
  }

  /** A slot for a turn or a memory run; `waits` is told when there is none free now. */
  private async acquire(waits?: (running: number) => void) {
    if (this.running < this.limit) {
      this.running++
      return
    }
    waits?.(this.running)
    await new Promise<void>((resolve) => this.waiters.push(resolve))
  }

  /** A slot given back: to the next waiting for one, unless the computer now runs fewer at once. */
  private release() {
    const next = this.running <= this.limit ? this.waiters.shift() : undefined
    if (next) next()
    else this.running--
  }
}

/**
 * The thread whose folder a thread works in: its own, but a side chat's is its parent's
 * (ThreadSpec.side), whose conversation it starts from and whose files it sees.
 */
export const sideFolder = (spec: Pick<ThreadSpec, 'sessionId' | 'side'>) =>
  spec.side?.parentId ?? spec.sessionId

/** Where a teammate works in a thread: on a cloud computer as its own Linux user, in its own home. */
export function threadFolder(teammateId: string, sessionId: string) {
  const user = CLOUD ? teammateUser(teammateId) : undefined
  return user
    ? { workDir: `${teammateHome(user)}/threads/${sessionId}`, runAs: user }
    : { workDir: paths.threadDir(teammateId, sessionId) }
}

/** "the turn running on this computer", "one of the 4 turns running on this computer". */
export const turnsRunning = (n: number) =>
  n === 1 ? 'the turn running on this computer' : `one of the ${n} turns running on this computer`

const minutes = (ms: number) =>
  ms < 60_000
    ? `${Math.round(ms / 1000)} seconds`
    : ms < 120_000
      ? '1 minute'
      : `${Math.round(ms / 60_000)} minutes`

/** Room on this computer's disk for a turn that failed on a full one. */
const roomOnDisk = () =>
  statfs(paths.state).then(
    (s) => s.bavail * s.bsize >= FREE_BYTES,
    () => true,
  )

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The teammates of the thread a reply mentions, in order: as a mention chip,
 * or as plain @Name (teammates write that). Longer names first, so "@Cody 2"
 * is not read as "@Cody".
 */
/**
 * A turn is answered, and only Claude Code's guess at the member's next message is left: it is
 * moot when the thread goes on without the member, with turns queued behind it (another teammate
 * the same message or handoff asked, a message sent meanwhile) or with the teammates its reply
 * hands on to (handOn). They start now, rather than wait on a guess their answers replace.
 */
export function guessMoot(
  waiting: ReadonlyMap<string, number>,
  reply: string | undefined,
  spec: ThreadSpec,
  me: string,
) {
  if ([...waiting.values()].some((n) => n > 0)) return true
  return !!reply && mentionedTeammates(reply, spec).some((id) => id !== me)
}

export function mentionedTeammates(text: string, spec: ThreadSpec) {
  // The chief may also bring in any teammate of the workspace.
  const reachable =
    spec.teammate.kind === 'chief'
      ? [
          ...spec.teammates,
          ...(spec.roster ?? []).filter((r) => !spec.teammates.some((t) => t.id === r.id)),
        ]
      : spec.teammates
  const found: { id: string; at: number }[] = []
  for (const id of mentionedIds(text, 'teammate'))
    if (reachable.some((t) => t.id === id)) found.push({ id, at: text.indexOf(id) })
  const names = [...reachable].sort((a, b) => b.name.length - a.name.length)
  let rest = text
  for (const t of names) {
    const pattern = new RegExp(`(^|[^\\w@])@${escape(t.name)}(?![\\w])`, 'gi')
    for (const m of rest.matchAll(pattern)) found.push({ id: t.id, at: m.index })
    rest = rest.replace(pattern, (whole) => ' '.repeat(whole.length))
  }
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.id))]
}

/**
 * The earlier message a member replies to, quoted above their text. Named by
 * its author, not "your": every teammate in the thread reads the same line.
 */
export function replyLines(spec: ThreadSpec, reply?: ReplyTo) {
  if (!reply) return ''
  const author = reply.teammateId
    ? ([spec.teammate, ...spec.teammates].find((t) => t.id === reply.teammateId)?.name ??
      'a teammate')
    : 'a member'
  const quote = reply.text
    .trim()
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n')
  return `Replying to this earlier message from ${author}:\n${quote}`
}
