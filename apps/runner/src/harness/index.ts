// The harness layer. This directory is the only place in Brigade that imports
// the experimental AI SDK harness packages (spec: "keep every import inside
// one module of the runner package").
import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { HarnessAgent, type HarnessAgentSession } from '@ai-sdk/harness/agent'
import { createClaudeCode } from '@ai-sdk/harness-claude-code'
import { createCodex } from '@ai-sdk/harness-codex'
import {
  ATTACHMENT_MAX,
  CODEX_DEFAULT_MODEL,
  LIBRARY_FILE_MAX,
  RATE_LIMITED_ERROR,
  THEME_LIMITS,
  type AccountRef,
  type AgentEvent,
  type BackgroundWork,
  PROPOSE_TEAM_TOOL,
  type QuestionAnswer,
  ANSWER_MESSAGE_TOOL,
  hasVisibleText,
  SHOW_WIDGET_TOOL,
  type UsualEffort,
  type ThreadSpec,
  type TicketAnswer,
  type UsageRunKind,
  antigravityModelId,
  bareToolName,
  harnessName,
  loginOf,
  PI_KEYS_ONLY,
  piAccountRuns,
  modelEffort,
  parseEndpointModel,
  runModel,
  WIDGET_GUIDE_TOOL,
  sideChatNote,
} from '@brigade/contracts'
import { execFile, spawn } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { ShotResult } from '../design-shot.js'
import type { WidgetCheckInput, WidgetCheckResult } from '../widget-check.js'
import { accountDir, accountEnv, accountToken } from '../accounts.js'
import { codexHomeEnv, machineCodexEnv } from '../codex-home.js'
import { readAntigravityLimits } from '../antigravity-usage.js'
import { readCodexLimits } from '../codex-usage.js'
import { codexDefaultFor, modelRefused, onSmallPlanModel, refusedDefault } from '../codex-plan.js'
import {
  browserMcpServer,
  browserPort,
  ensureBrowser,
  exclusiveBrowsers,
  isBrowserTool,
  prepareProfileRelay,
  startProfileRelay,
  stopProfileRelay,
  threadTabsFile,
  touchBrowser,
} from '../browsers.js'
import { browserMcpHub, type BrowserMcpRegistration } from '../browser-mcp-hub.js'
import { ensureAgentDesktop } from '../agent-desktop.js'
import { ComputerUseError, computerUseApp, computerUseClient } from '../computer-use.js'
import { CLOUD, HOME } from '../config.js'
import { enterLocalWritingTurn, localEngineeringTools } from './local-engineering.js'
import { beginLocalGovernance } from './local-governance.js'
import { draftDispatch, draftNote, draftTurnKey, receiveDraft } from './draft-batch.js'
import { isolatedReviewer, reviewTurnNote } from './local-review.js'
import { teammateDesktopExec, teammateKeyboard } from '../desktop.js'
import { ThreadCredentials, type CredentialRequester } from '../credentials.js'
import {
  builtinSkills,
  canSaveToLibrary,
  instructions,
  startedByPerson,
  wakesInChild,
  writeInstructions,
  writeMemoryFiles,
} from '../instructions.js'
import {
  memoryKeys,
  threadMemory,
  threadTopicFiles,
  type MemorySnapshot,
} from '../memory-layers.js'
import {
  backup,
  checkout,
  gitEnv,
  pushForSubthread,
  type BundleStore,
  type CheckoutInput,
} from '../repos.js'
import { writeSkills } from '../skills.js'
import { copyIncluded } from '../repo-settings.js'
import {
  composeProject,
  containerEnv,
  ensureUser,
  linkAccount,
  teammateHome,
} from '../teammates.js'
import { answerLater, asideAfterRestart, asideResult } from './aside.js'
import { heldSection, keepHeld, stillWaiting, type HeldNote } from './held.js'
import {
  answerAfterRestart,
  answerInNewSession,
  approvalAfterRestart,
  approvalInNewSession,
  attachablePort,
  closeTurn,
  readableByOlderRunners,
  sameCall,
  waitingOn,
  withoutBridge,
  withTools,
  type WaitingApproval,
  type WaitingCall,
} from './closed-turn.js'
import { asksAtOnce, asksOpenAtOnce } from './codex-asks.js'
import { lostWhy } from './codex-restart.js'
import {
  changedTools,
  toolChangesNote,
  toolDigests,
  toolSpecs,
  toolsOfUnknownAge,
  type ToolSpec,
} from './tool-changes.js'
import { claudeSettingsEnv, isReadOnlyRole } from './claude-settings.js'
import { autoCompactWindow, claudeProjectDir, TRANSCRIPT_ROTATE_BYTES } from './context-window.js'
import { CODEX_SETTINGS } from './codex-settings.js'
import { backgroundTools, localMcp } from './local-mcp.js'
import { harnessEnv } from './env.js'
import { useSharedBridge } from '../shared-bridges.js'
import { includedNativeModel, isIncluded, relayedHarness } from '../included-ai.js'
import { includedSetup } from './included.js'
import { reportRunUsage } from '../usage.js'
import {
  answered,
  askUserQuestions,
  askUserResult,
  declaredDone,
  errorMessage,
  EventMapper,
  generatedImage,
  QUESTION_TOOL,
  ticketAsks,
  ticketResult,
} from './events.js'
import { createLocalSandboxSession, freePort, stopGroup } from './local-sandbox.js'
import { toNative, WINDOWS } from '../windows.js'
import { SIDE_CHAT_ENV, SIDE_REPLY_ENV } from './side-reply-env.js'
import { claimHandOver, type HandedOver } from '../hand-over.js'
import { asTeammate, bridgeBrowser, bridgeBrowserMcp, threadNet } from '../thread-net.js'
import { type PiPackage, loadPi } from '../pi-package.js'
import {
  createPiHarness,
  DEFAULT_ENDPOINT_CONTEXT_WINDOW,
  endpointOf,
  piModel,
  piSkills,
} from './pi.js'
import {
  capToolOutput,
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  SMALL_CONTEXT_TOOL_OUTPUT_MAX_CHARS,
} from './output-cap.js'
import { readEndpoint } from '../endpoint.js'
import { keyLimits } from '../openrouter.js'
import {
  antigravityToolProxy,
  antigravityToolsNote,
  piAppToolsNote,
  piToolProxy,
} from './antigravity-tools.js'
import {
  antigravityEnv,
  antigravityResume,
  createAntigravityHarness,
  holdAccount,
  isRemoved,
  refuseRemoved,
} from './antigravity.js'
import { NO_ANSWER, ReplyWatch, terminalTools } from './replies.js'
import { declareDone, Outbox } from './outbox.js'
import { Arrivals } from './arrivals.js'
import { filesFieldsOf, withUploads } from './call-files.js'
import { stageStream, type StagedFile } from '../uploads.js'
import { readCommand, reportWithFiles } from './report-files.js'
import { backgroundTasks, backgroundWait, reportWaitsFor } from './background.js'
import { StallWatch, WORK_STALL_MS } from './stall.js'
import {
  answerMessageTool,
  chatTools,
  ASK_USER_TOOL,
  appTools,
  boardTools,
  askUserTool,
  computerUseTools,
  CATALOG_TOOL,
  connectorTools,
  credentialTools,
  deviceTools,
  doneTools,
  goalTools,
  themeTools,
  missionTools,
  createMissionTools,
  imageTools,
  libraryTools,
  machineTools,
  OPEN_TICKET_TOOL,
  openTicketTool,
  previewTools,
  proposeTeamTool,
  repoTools,
  reviewTools,
  listTools,
  scheduleTools,
  wakeupTools,
  childTools,
  chiefTools,
  playbookTools,
  playbookInstallTools,
  startedThreadTools,
  withCodexNamespace,
  type ComputerUse,
  type ConnectorCaller,
  type DeviceTools,
  type ImageMaker,
  type LibraryCaller,
  type MachineRunTools,
  type PreviewTools,
  type ScheduleCaller,
} from './tools.js'
import { widgetTools, type WidgetToolOptions } from './widget-tools.js'
import { desktopTools, macAppInput, macDesktopExec, type Desktop } from './desktop-tools.js'
import { localDesktopExec, windowsComputer } from './windows-computer.js'

export type {
  ConnectorCaller,
  DeviceTools,
  LibraryCaller,
  MachineRunTools,
  PreviewTools,
  ScheduleCaller,
} from './tools.js'

/** What a thread reaches beyond its own directory: the library, memory, git backups and file uploads. */
export type ThreadContext = {
  /** A teammate's own mirror of the library, filled before its first thread here. */
  libraryDir: (teammateId: string) => Promise<string>
  /** Downloads a library file kept off this computer into the teammate's mirror (library.ts fetch). */
  fetchLibrary?: (teammateId: string, path: string) => Promise<string>
  memoryFor: (teammateId: string) => MemorySnapshot
  callLibrary: LibraryCaller
  /** Create, list or change the teammate's schedules. */
  callSchedule: ScheduleCaller
  /** The thread's live preview: an app the teammate runs for people to try. */
  preview: PreviewTools
  /** Mobile device simulators on the member's computer (devices feature, docs/devices.md). */
  devices?: DeviceTools
  /**
   * Commands the teammate runs on the thread's machine of its own (machine-runs.ts): on a cloud
   * computer; offered only in a thread that has one (spec.machine).
   */
  machine?: MachineRunTools
  bundles: BundleStore
  /** A skill's file, by its SHA-256, cached on this computer. */
  skillFile: (sha256: string) => Promise<Buffer>
  /** Send a file of the teammate's to the API, to go with a connector call. Returns its id. */
  uploadFile: (input: {
    sessionId: string
    teammateId: string
    name: string
    bytes: Buffer
  }) => Promise<string>
  /** What was said in a thread before it moved to this computer, as the teammate's conversation. */
  conversation: (sessionId: string, teammateId: string) => Promise<Transcript>
  /** A theme's file, staged on this computer, to the bucket (docs/themes.md). Returns the upload's id. */
  uploadThemeFile?: (input: {
    sessionId: string
    teammateId: string
    name: string
    file: StagedFile
  }) => Promise<string>
}
export type { CredentialRequester } from '../credentials.js'

export { stripApiKeys, stripRunnerMemoryEnv, usePersonPath } from './env.js'

const execFileAsync = promisify(execFile)

export type ThreadInput =
  /** `retry`: a turn that failed, tried again (threads.ts): told again the message it answered. */
  | { kind: 'prompt'; text: string; retry?: boolean }
  /** The computer stopped during a turn: continue it. `text`: what was said since, if anything. */
  | { kind: 'resume'; text: string }
  | { kind: 'approval'; approvalId: string; approved: boolean; reason?: string }
  | { kind: 'answer'; questionId: string; answer: QuestionAnswer; projectInputId?: string }
  | { kind: 'ticket'; requestId: string; answer: TicketAnswer; projectInputId?: string }

/** A person's answer to a question or a ticket. */
type AnswerInput = Extract<ThreadInput, { kind: 'answer' | 'ticket' }>
const answerId = (input: AnswerInput) =>
  input.kind === 'answer' ? input.questionId : input.requestId

/** A tool call as the thread keeps it: what was called, with what. */
type Call = { toolName: string; input: unknown }

/** How a turn ended: idle (done), waiting (for an approval), paused (no account has usage left), or failed. */
export type TurnOutcome = { status: 'idle' | 'waiting' | 'paused' | 'failed'; error?: string }

export type Transcript = { role: 'user' | 'assistant'; text: string }[]

/** What the runner keeps per thread between processes. Never a credential. */
type SavedState = {
  accountId: string
  resume?: unknown
  /** Recent conversation, for the handoff when the thread moves to another account. */
  transcript: Transcript
  /**
   * The definitions of Brigade's tools the conversation was given, by name (toolDigests): it
   * keeps them when it resumes, so a definition changed since is told in the next message.
   */
  tools?: Record<string, string>
  /** The thread's latest arrival on this computer (ThreadSpec.moved) taken in. */
  movedAt?: string
  /** It arrived from this computer, and no turn has run here since: the next starts from the transcript. */
  arrivedFrom?: string
  /**
   * Why a new session (switchTo, newHarness) is still to be told the conversation so far: set until
   * a prompt reached it (turn), so a session that never got one (its start failed, or a stop came
   * first) does not leave the next one to start from the person's message alone.
   */
  untold?: string
  /** A turn was running when this was written: found on start, the process stopped without parking. */
  inTurn?: boolean
  /**
   * The latest message a turn started from, but for a failed turn's retries: told again when
   * the turn that answered it comes back in a conversation that may not have it (a retry after
   * its process died, a restart).
   */
  asked?: string
  /** Turns continued after a restart since one last finished, to stop when restarts keep cutting it off. */
  recoveries?: number
  /**
   * The person's message given to the running turn last (steer), by its messageId: what an
   * answer_message call answers, after a restart or a hand-over too. Cleared when a turn starts.
   */
  steered?: string
  /**
   * The calls the last turn stopped on, waiting for a person (a ticket, a question): their
   * answer still reads right if the process stops without parking, which keeps no turn.
   */
  waiting?: WaitingCall[]
  /** The built-in tool calls the last turn stopped on, waiting to be approved, for the same reason. */
  approvals?: WaitingApproval[]
  /**
   * Calls Brigade keeps waiting for a person's approval whose tool returned without their result
   * (held.ts): a new session is told them (handoff), so it does not make them again.
   */
  held?: HeldNote[]
  /**
   * Tickets and questions set aside for a message the person wrote instead of answering them
   * (aside.ts): still open, their answer comes as a message of its own (laterAnswer). With
   * `answer`: answered while messages waited on a decision, it goes in once made (keepsAnswer).
   */
  later?: (WaitingCall & { answer?: AnswerInput })[]
  /**
   * An update handed the running turn over (handOver): it goes on in the harness it ran in,
   * these process groups, which the next session attaches to. With the calls it had under way.
   */
  handedOver?: {
    groups: number[]
    calls: WaitingCall[]
    /** The text and thinking blocks it was writing, so far, by id. */
    texts?: [string, string][]
    /** The emitted message id of each text block in `texts` (EventMapper). */
    textIds?: [string, string][]
    reasoning?: [string, string][]
    /**
     * Since when the turn only waited on work in the background, what ran there, since when none
     * did, and whether a message steered into it was still unanswered (staleWait).
     */
    waitingSince?: number
    background?: BackgroundWork[]
    quietSince?: number
    steered?: boolean
    /**
     * The harness's own tool calls still open (openCalls, handedOpenCalls): quiet is expected while
     * one runs, in the next runner too (StallWatch). Absent from an older runner's hand-over.
     */
    open?: string[]
    /** The shared browser MCP hub URL given to this handed-over bridge (Codex), if any. */
    browserMcpUrl?: string
  }
}

const TRANSCRIPT_CHARS = 28_000
/**
 * A turn's parts the agent gives whether or not its prompt reached the model (a stream stopped
 * before Codex's bridge sent it gives these alone): a pending handoff (untold) is not told by them.
 * An error is one too: a usage limit says nothing of whether the prompt was kept.
 */
const UNHEARD = new Set(['start', 'finish', 'error', 'abort'])
const SWITCHED =
  'This conversation continues in a new session because the previous one could not go on (its account ran out of usage).'
/** A turn cut off by this many restarts in a row is not continued again: it may be what stops the computer. */
const MAX_RECOVERIES = 3
/** What a turn's limit error keeps of the provider's words, in the thread and on its pause. */
const LIMIT_CHARS = 2_000
/** The tools whose turn waits on a person's answer. */
const PERSON_TOOLS = new Set([OPEN_TICKET_TOOL, QUESTION_TOOL, ASK_USER_TOOL])
/** What a teammate is told when the computer stopped without warning during its turn. */
const RESTARTED =
  "Brigade's computer restarted while you were working on this thread, so your last turn stopped partway. " +
  'Before you redo anything, check what is already done (files, commands you ran, messages you sent), then carry on where you left off.'

/** Before the message a cut-off turn answered, told again after a restart. */
const ASKED =
  'In case your conversation came back without it, this is the latest message you were answering:'
/** Before the latest request in a handoff whose conversation so far no longer holds it (handoff). */
const LATEST_REQUEST = 'The latest request, too long to stay in the conversation above:'

/** What Codex may read of a thread's AGENTS.md (its own default is 32 KiB). */
const INSTRUCTIONS_MAX_BYTES = 256 * 1024

/**
 * Brigade's own tools Claude Code always has loaded (the rest it finds through tool search): small,
 * and used in most turns. A name the thread has no tool of is ignored.
 */
const ALWAYS_LOADED = [
  ANSWER_MESSAGE_TOOL,
  OPEN_TICKET_TOOL,
  SHOW_WIDGET_TOOL,
  WIDGET_GUIDE_TOOL,
  'report',
  'search_workspace',
]

/**
 * In a thread with a machine of its own, run_on_machine is always in view, its description with
 * it: found only through tool search, a skill's steps run on the shared computer won (a video
 * render, Nov 6, the tool never searched for).
 */
export const machineToolsInView = (spec: Pick<ThreadSpec, 'machine'>, machine: unknown) =>
  spec.machine && machine ? ['run_on_machine'] : []

/**
 * The teammate's model for the harness; none leaves Claude Code on the account's own. Antigravity
 * takes the thread's effort on the model's id (antigravityModelId).
 */
function withModel(
  teammate: Pick<ThreadSpec['teammate'], 'harness' | 'model'>,
  account?: AccountRef,
  effort: ThreadSpec['effort'] = null,
) {
  if (teammate.harness === 'antigravity')
    return { model: antigravityModelId(teammate.model, effort ?? null) }
  // AI included under Claude Code or Codex: its native model, never the vendor account's default.
  const relayed = account && relayedHarness(account, teammate.harness)
  if (relayed) return { model: includedNativeModel(relayed, teammate.model) }
  // Codex on Default: the model the account's ChatGPT plan has (codex-plan.ts).
  const model =
    teammate.harness === 'codex' && teammate.model === null
      ? codexDefaultFor(account?.id)
      : runModel(teammate.harness, teammate.model)
  if (!model) return {}
  // Pi resolves it under the login's own provider (pi.ts), never another one with that model.
  return { model: teammate.harness === 'pi' && account ? piModel(account, model) : model }
}

// Reject old queued specs before preparing any login, including for titles and memory.
export function requirePiAccount(
  teammate: Pick<ThreadSpec['teammate'], 'harness' | 'model'>,
  account: AccountRef,
) {
  if (teammate.harness === 'pi' && !piAccountRuns(account, teammate.model))
    throw new Error(PI_KEYS_ONLY)
}

/**
 * An MCP server on stdio for Pi, whose client starts it from the runner's own process: on a cloud
 * computer, as the teammate's user in the thread's network, where Claude Code and Codex start it
 * themselves (the browser relay reaches only its teammate's browser).
 */
/**
 * Schedules, triggers and wake-ups: only in a thread a person started (the API refuses them
 * elsewhere), never in a playbook's run, whose schedules' runs would be threads outside it. A child
 * thread a teammate started has wake-ups alone; a schedule's run has none (antigravityToolsNote).
 */
export function laterTools(spec: ThreadSpec, callSchedule: ScheduleCaller) {
  return startedByPerson(spec)
    ? scheduleTools(callSchedule)
    : wakesInChild(spec)
      ? wakeupTools(callSchedule)
      : {}
}

export async function piMcpServer(
  server: { command: string; args: string[] },
  runAs: string | undefined,
  sessionId: string,
) {
  // Defer Playwright's ~25 browser tool schemas behind Pi's native tool_search so turns that never
  // browse do not pay ~4.4k tokens per request.
  const common = {
    type: 'stdio' as const,
    exposure: 'deferred' as const,
    description: 'Browser automation (navigate, click, type, snapshot, screenshot)',
  }
  if (!runAs) return { ...common, command: server.command, args: server.args }
  const { file, args } = asTeammate(runAs, await threadNet(sessionId))
  // Pi runs inside the runner process (not as `runAs`): set `cwd: '/'` so spawning `env`/`sudo`
  // never fails with EACCES on the teammate's mode-0700 thread directory, and strip the runner's
  // environment via `env -i` while preserving `PATH` and the teammate's `HOME`.
  return {
    ...common,
    cwd: '/',
    command: 'env',
    args: [
      '-i',
      `PATH=${process.env.PATH ?? ''}`,
      `HOME=${teammateHome(runAs)}`,
      file,
      ...args,
      server.command,
      ...server.args,
    ],
  }
}

/** What a Pi turn is given beside the spec: its instructions and skills (attach). */
type PiSetup = {
  /** Brigade's instructions, which Pi reads from no file (AGENTS.md, CLAUDE.md). */
  instructions: string
  skills: ReturnType<typeof piSkills>
  /** Pi's package, installed by the runner on first use (pi-package.ts). */
  pi: PiPackage
  endpoint?: Awaited<ReturnType<typeof endpointOf>>
  /** Caps oversized tool results (e.g. browser_snapshot) to protect smaller context windows. */
  outputGuard?: { workDir: string; runAs?: string; maxChars?: number }
}

function createAgent(
  spec: ThreadSpec,
  callConnector: ConnectorCaller,
  credentials: ThreadCredentials,
  mcpServers: Record<string, unknown>,
  library: Parameters<typeof libraryTools>[0] & { widgets: WidgetToolOptions },
  checkoutRepo: (input: CheckoutInput) => Promise<unknown>,
  callSchedule: ScheduleCaller,
  preview: PreviewTools,
  devices: DeviceTools | undefined,
  makeImage: ImageMaker | undefined,
  computer: ComputerUse | undefined,
  desktop: Desktop | undefined,
  machine: MachineRunTools | undefined,
  arrivals: Arrivals,
  /** Keeps a ticket or question Codex opened without waiting (codex-asks.ts). */
  openAsk: (call: WaitingCall) => Promise<void>,
  pi?: PiSetup,
  /** The App kinds closed to the starter, from the thread's latest spec (spec.closedApps). */
  closedApps: () => readonly string[] = () => spec.closedApps,
  localCwd?: string,
) {
  // auth {}: the adapter adds no credential of its own. The vendor CLI uses the
  // account's token from the environment if it has one, else the login in its
  // config directory.
  const settings = { auth: {}, mcpServers }
  // Connector tools grow with each account connected; Codex loads them on demand.
  const apps = connectorTools(spec.connectors, callConnector, {
    defer: spec.teammate.harness === 'codex',
  })
  const codex = spec.teammate.harness === 'codex'
  const onPi = spec.teammate.harness === 'pi'
  const onAntigravity = spec.teammate.harness === 'antigravity'
  const chief = spec.teammate.kind === 'chief'
  // The thread's effort, as near as this teammate's model takes it (Ultra and Persistent only on
  // the models that take them, Max on the others); none leaves each CLI on its own default.
  const effort = spec.effort
    ? (modelEffort(spec.teammate.harness, spec.teammate.model, spec.effort) ?? undefined)
    : undefined
  if (onPi && !pi) throw new Error('A turn on Pi needs its setup (instructions, skills, package)')
  const localTools = localCwd ? localEngineeringTools(spec, HOME, localCwd) : {}
  const harness =
    onPi && pi
      ? createPiHarness({
          pi: pi.pi,
          account: spec.account,
          // Never Ultra nor Persistent: no Pi model takes them (modelEffort).
          effort: effort as UsualEffort | undefined,
          mcpServers,
          skills: pi.skills,
          ...(pi.endpoint ? { endpoint: pi.endpoint } : {}),
          ...(pi.outputGuard ? { outputGuard: pi.outputGuard } : {}),
        })
      : onAntigravity
        ? createAntigravityHarness({ mcpServers })
        : codex
          ? createCodex({
              ...settings,
              // Codex reads 32 KiB of AGENTS.md by default; Brigade's, with memory last, is longer.
              codexConfig: { ...CODEX_SETTINGS, project_doc_max_bytes: INSTRUCTIONS_MAX_BYTES },
              ...(effort ? { reasoningEffort: effort } : {}),
            })
          : createClaudeCode({
              ...settings,
              // Never Ultra nor Persistent: no Claude model takes them (modelEffort).
              ...(effort ? { effort: effort as UsualEffort } : {}),
              // Never deferred behind tool search: the tools that end most turns (a ticket, a card, the
              // thread done, a child's report) come right before the answer, with no tool load between.
              // Each load is a model round trip of its own (about 2 s; 538 in 928 turns before these).
              toolHints: Object.fromEntries(
                [
                  ...ALWAYS_LOADED,
                  ...(localCwd && !spec.pass && !spec.playbook && !spec.side &&
                  !isReadOnlyRole(spec.teammate.instructions)
                    ? ['local_write_baseline', 'local_git_workspace']
                    : []),
                  ...(localTools.local_create_approved_file ? ['local_create_approved_file'] : []),
                  ...(localTools.local_revise_approved_file ? ['local_revise_approved_file'] : []),
                  // A project chat's lead uses these in nearly every turn.
                  ...(spec.chat
                    ? [
                        ...Object.keys(chatTools),
                        'create_project_task',
                        'project_tasks',
                        'update_project_task',
                        'suggest_project_goal',
                        'project_requests',
                        'update_project_work',
                        'start_child',
                        'read_child',
                        'message_thread',
                      ]
                    : []),
                  ...machineToolsInView(spec, machine),
                  ...(chief ? [PROPOSE_TEAM_TOOL] : []),
                  // A pass's ways out, loaded with no tool search before them.
                  ...(spec.pass && chief
                    ? spec.pass.acts === true
                      ? ['chief_answer', 'chief_retry', 'chief_report']
                      : ['chief_report']
                    : []),
                  // A big App's catalog (catalogTools): a few small tools, found then called, without a
                  // tool search before them.
                  ...Object.entries(apps)
                    .filter(([, t]) => (t as unknown as Record<symbol, unknown>)[CATALOG_TOOL])
                    .map(([name]) => name),
                ].map((name) => [name, { alwaysLoad: true }]),
              ),
            })
  // Chief's daily pass for a person (docs/chief-answers.md): it reads its brief's items and reports
  // on them (or, with chief_acts, acts on them), and nothing else; the API gives it no App.
  const passing = !!spec.pass && chief
  // Non-core Brigade tool groups are deferred into Codex namespaces (`x-codex-namespace`) so Codex
  // discovers them via tool search instead of paying ~14–16k tokens of schemas on every turn.
  const defer = <T extends Record<string, import('ai').Tool>>(
    group: T,
    name: string,
    description: string,
    keep?: ReadonlySet<string>,
  ) => withCodexNamespace(group, { name, description }, codex, keep)
  const SEARCH_ONLY = new Set(['search_workspace'])
  const REPORT_ONLY = new Set(spec.parent ? ['report'] : [])
  const tools = passing
    ? {
        search_workspace: libraryTools({
          ...library,
          access: 'read',
          folders: [],
          fetchFile: undefined,
        }).search_workspace!,
        list_items: listTools(callSchedule).list_items!,
        ...chiefTools(callSchedule, { pass: true, acts: spec.pass?.acts === true }),
      }
    : {
        ...apps,
        ...defer(
          credentialTools(credentials),
          'brigade_credentials',
          'Workspace vault credentials: list, use, save and fill website sign-ins.',
        ),
        ...defer(
          libraryTools(library),
          'brigade_library',
          'Workspace library: fetch files, save/move/delete documents, designs, apps and design systems.',
          SEARCH_ONLY,
        ),
        ...(spec.git ? repoTools(checkoutRepo) : {}),
        ...localTools,
        // Threads it starts at the top, and writes in later; a playbook's run starts none outside it
        // and writes only in its children (the API refuses them too). The chief starts none at the
        // top either: what it hands over goes in a child thread, which reports back when done.
        ...defer(
          startedThreadTools(callSchedule, {
            playbook: !!spec.playbook,
            top: !chief,
            chat: !!spec.chat,
            draft: localCwd && !spec.chat ? draftDispatch(HOME, spec) : undefined,
          }),
          'brigade_threads',
          'Start standalone threads and send messages to other threads.',
        ),
        // Schedules, triggers and wake-ups, where a thread may set them (laterTools).
        ...defer(
          laterTools(spec, callSchedule),
          'brigade_schedules',
          'Schedules, event triggers and thread wake-ups.',
        ),
        // Nor the workspace's other Apps: it has only those the playbook declares.
        ...defer(
          appTools(callSchedule, { playbook: !!spec.playbook }),
          'brigade_apps',
          'List workspace and connected App accounts.',
        ),
        // The Board, read only: what moves across the workspace's threads and routines; a
        // playbook's run reads its own threads alone.
        ...defer(
          boardTools(callSchedule, { playbook: !!spec.playbook }),
          'brigade_board',
          'Read the workspace Board: active threads, waiting items and routine runs.',
        ),
        // Lists' items (docs/lists.md): read, attach to this thread, tick, add. Eager when this
        // thread already works on list items.
        ...((spec.items ?? []).length > 0
          ? listTools(callSchedule)
          : defer(
              listTools(callSchedule),
              'brigade_lists',
              'Checklist items in library Markdown lists.',
            )),
        // Sub-threads (docs/sub-threads.md): started from a thread above the last level, where its
        // API says the tree (spec.tree); followed from any thread it may write in, a playbook's
        // run another run's child too. A dry run waits for nothing.
        ...defer(
          childTools(callSchedule, {
            child: !!spec.parent,
            follow: spec.playbook ? !spec.playbook.dryRun : !!spec.tree,
            ...(spec.tree && !spec.playbook?.dryRun ? { tree: spec.tree } : {}),
            ...(spec.chat ? { chat: true } : {}),
          }),
          'brigade_children',
          'Sub-threads: start, list, read, cancel and follow child threads.',
          // A lead starts and answers threads in nearly every turn.
          spec.chat
            ? new Set([
                'start_child',
                'read_child',
                'project_requests',
                'update_project_work',
                'create_project_task',
                'project_tasks',
                'update_project_task',
                'suggest_project_goal',
              ])
            : REPORT_ONLY,
        ),
        // Reviews of its pull requests, a child thread's too, which reports once its review is done; a
        // playbook decides.
        ...(spec.git && !spec.playbook
          ? defer(
              reviewTools(callSchedule),
              'brigade_reviews',
              'Request a teammate code review on a pull request.',
            )
          : {}),
        // A playbook run's root thread ends the run; its children report to it instead.
        ...(spec.playbook && !spec.parent ? playbookTools(callSchedule) : {}),
        // Elsewhere, a teammate may install one from the chat.
        ...(!spec.playbook && !spec.parent
          ? defer(
              playbookInstallTools(callSchedule),
              'brigade_playbooks',
              'Install, configure, dry-run, activate and update Brigade playbooks.',
            )
          : {}),
        // Goals (docs/goals.md): proposed in a thread a person started, at the top; a sub-thread reads
        // where its parent's stands.
        ...(startedByPerson(spec)
          ? defer(
              goalTools(callSchedule, { top: true }),
              'brigade_goals',
              'Propose, check and report on thread goals.',
            )
          : spec.parent && !spec.playbook
            ? defer(
                goalTools(callSchedule, { top: false }),
                'brigade_goals',
                'Check parent thread goal status.',
              )
            : {}),
        // Themes (docs/themes.md): the starter's own look, in a thread they started.
        ...(spec.themes && startedByPerson(spec)
          ? defer(
              themeTools(callSchedule),
              'brigade_themes',
              'Read and customize the Brigade dashboard theme.',
            )
          : {}),
        // Missions (docs/missions.md): in a thread of one, its plan and what went out.
        ...(spec.mission
          ? missionTools(callSchedule, spec.mission)
          : spec.missions && startedByPerson(spec)
            ? defer(
                createMissionTools(callSchedule),
                'brigade_missions',
                'Create an ongoing Brigade mission.',
              )
            : {}),
        // Declaring the thread done, in a thread a person talks to: a child reports, a playbook decides.
        // A schedule's run ends with its turn.
        ...doneTools(callSchedule, {
          child: !!spec.parent,
          playbook: !!spec.playbook,
          // Nor a project's chat, which goes on for as long as the project does.
          scheduled: spec.origin === 'schedule' || !!spec.chat,
        }),
        // Previews run a checked-out repo or an app built in the thread folder.
        ...defer(
          previewTools(preview, credentials),
          'brigade_previews',
          'Start, check, save, stop and read logs of app previews.',
        ),
        // Local mobile simulators run only on a member's own computer, never on a cloud computer.
        ...(spec.devices && !CLOUD && devices ? deviceTools(devices, { defer: codex }) : {}),
        // Heavy commands on the thread's machine of its own, where its starter chose one.
        // A message or an update ends their waits; the command goes on there (arrivals.ts).
        ...(spec.machine && machine
          ? machineTools(machine, credentials, arrivals, {
              // As save_to_library: a teammate that may save somewhere in the library.
              library:
                library.access === 'read_write' ||
                !!library.folders?.some((folder) => folder.access === 'read_write'),
            })
          : {}),
        ...(makeImage
          ? defer(imageTools(makeImage), 'brigade_images', 'Generate an image from a text prompt.')
          : {}),
        ...(computer
          ? defer(
              computerUseTools(
                computer,
                desktop && desktop.where !== 'cloud' ? macAppInput(desktop) : undefined,
                desktop?.where === 'windows'
                  ? 'windows'
                  : process.platform === 'linux'
                    ? 'linux'
                    : 'mac',
              ),
              'brigade_computer',
              'Control the desktop screen, mouse, keyboard and applications.',
            )
          : {}),
        // Apps read and used by accessibility refs: on a Mac beside the tools above, on a cloud
        // computer in the teammate's own browser window.
        ...(desktop
          ? defer(
              desktopTools(desktop),
              'brigade_desktop',
              'Read and act on desktop/browser windows by accessibility refs.',
            )
          : {}),
        // Brigade's question tool: no harness's own is used (Claude Code's is turned off,
        // claude-settings.ts).
        [ASK_USER_TOOL]: askUserTool,
        [OPEN_TICKET_TOOL]: openTicketTool,
        // Codex ends its turn whatever a call waits on: its asks open, return at once and are
        // answered by a message (codex-asks.ts). So do Antigravity's: a turn of its frozen on a
        // person cannot go on under a new bridge (the ACP adapter replays it only through the
        // bridge it ran under), so it never waits on one. On Claude Code, questions do too
        // (asksOpenAtOnce); its tickets wait.
        ...asksAtOnce(spec.teammate.harness, openAsk, closedApps, !!spec.chat),
        // show_widget, preview_widget and widget_guide (widget-tools.ts).
        ...defer(
          widgetTools(library.widgets),
          'brigade_widgets',
          'Draw interactive HTML widgets and diagrams inside a reply.',
        ),
        // A person's message given to the running turn, answered at once (steeredText in threads.ts).
        [ANSWER_MESSAGE_TOOL]: answerMessageTool,
        // A project chat's lead (docs/project-chat.md): what it says in a turn no person started.
        ...(spec.chat ? chatTools : {}),
        // Replies and choices are blocks in the reply (replyCard); the team, with its long instructions, a tool.
        ...(chief ? { [PROPOSE_TEAM_TOOL]: proposeTeamTool } : {}),
        // Chief writes people's rules with them.
        ...(chief ? chiefTools(callSchedule, { pass: false }) : {}),
      }
  // Antigravity forces all session MCP tools eager under a shared 20k-token budget and silently
  // drops the largest ones (antigravity-tools.ts): proxy all Brigade & App tools behind two tiny
  // tools (brigade_tools + brigade_call) and list their names in the appended system prompt.
  // Pi sends every active tool's schema with each request (piAppToolsNote): non-core Brigade tools
  // and connected App tools (catalogs & waiting tools aside) go behind the same proxy.
  const pied = onPi ? piToolProxy(tools) : undefined
  const proxiedApps = pied?.proxied ?? []
  const harnessTools = onAntigravity ? antigravityToolProxy(tools) : (pied?.tools ?? tools)
  const instructions = onPi
    ? [pi?.instructions, spec.teammate.instructions, piAppToolsNote(proxiedApps)]
        .filter(Boolean)
        .join('\n\n')
    : onAntigravity
      ? [spec.teammate.instructions, antigravityToolsNote(Object.keys(tools))]
          .filter(Boolean)
          .join('\n\n')
      : spec.teammate.instructions
  // Read together, at once: the account's Codex model (codex-plan.ts) can change while a thread
  // attaches, and the agent, its key and the model it is known to run must agree.
  const run = withModel(spec.teammate, spec.account, spec.effort)
  const made = agentKey(spec)
  return {
    /** The key and model the agent was made with (Live.made, Live.model). */
    made,
    model: run.model,
    agent: new HarnessAgent({
      harness,
      tools: harnessTools,
      // The API is the enforcement point for connector calls and credentials; the harness does not ask again.
      toolApproval: Object.fromEntries(
        Object.keys(harnessTools).map((name) => [name, 'not-applicable' as const]),
      ),
      ...run,
      ...(instructions ? { instructions } : {}),
      // Codex cannot ask before built-in tool calls (spec, known limits). Antigravity can, but a
      // turn waiting on an approval cannot be continued once parked (asksAtOnce above).
      permissionMode: codex || onAntigravity ? 'allow-all' : spec.permissionMode,
      sandboxConfig: { workDir: '.' },
    }),
    /** Brigade's tools, by name. */
    tools: Object.keys(tools),
    /** Their definitions, as the harness gives them (tool-changes.ts). */
    specs: toolSpecs(tools),
    /** The Apps' among them: the API's, not the runner's. */
    apps: new Set(Object.keys(apps).filter((name) => name in tools)),
  }
}

type Live = {
  agent: ReturnType<typeof createAgent>['agent']
  session: HarnessAgentSession
  sandbox: ReturnType<typeof createLocalSandboxSession>
  account: AccountRef
  credentials: ThreadCredentials
  /** The CODEX_HOME it runs with, when not the machine's (codex-home.ts): its side replies' too. */
  codexHome?: string
  /** The harness it runs on (TeammateHarness): a teammate moved to another starts anew. */
  harness?: string
  /** The connector tools, effort and suggestions the agent was made with (agentKey). */
  made: string
  /** The model it was made to run (withModel), when Brigade set one. */
  model?: string
  /** The shared browser MCP hub URL given to this session's bridge (Codex), if any. */
  browserMcpUrl?: string
  /**
   * Its tools' definitions (toolDigests), and those changed since the conversation was given
   * them, which the next message tells it (withToolChanges): emptied once told.
   */
  tools: {
    digests: Record<string, string>
    changed: ToolSpec[]
    /** Which changed is not known: the conversation was saved before its tools were kept. */
    unsure?: boolean
  }
}

/** A saved harness state's harness, as TeammateHarness names it; undefined when it says none. */
export function resumeHarness(resume: unknown): string | undefined {
  const state = resume as
    { harnessId?: unknown; continueFrom?: { harnessId?: unknown } } | undefined
  const id = state?.continueFrom?.harnessId ?? state?.harnessId
  return id === 'claude-code' ? 'claude_code' : typeof id === 'string' ? id : undefined
}

/**
 * The teammate was moved to another harness (Pi to Claude Code, say) since its conversation was
 * saved: that conversation is the other harness's, which this one cannot resume.
 */
export const harnessChanged = (saved: SavedState | undefined, spec: ThreadSpec) => {
  // Read from the saved conversation itself: none, nothing to resume.
  const was = resumeHarness(saved?.resume)
  return was !== undefined && was !== spec.teammate.harness.replace('-', '_')
}

/**
 * The saved conversation a new session resumes: the one kept on its account, and of its own
 * harness only, since another's it cannot resume (newHarness).
 */
export const savedResume = (
  saved: SavedState | undefined,
  spec: ThreadSpec,
  account: Pick<AccountRef, 'id'>,
) => (saved?.accountId === account.id && !harnessChanged(saved, spec) ? saved.resume : undefined)

/** Codex's, Pi's and Antigravity's harness in an agent's key; Claude Code's left out, as before Pi. */
const harnessKey = (spec: ThreadSpec): string[] => {
  const harness: string | undefined = spec.teammate?.harness
  return harness === 'codex' || harness === 'pi' || harness === 'antigravity' ? [harness] : []
}

/**
 * Which connector tools, effort, model and suggestions a spec gives: an agent made with others is out
 * of date (suggestions are its harness's environment, BRIGADE_PROMPT_SUGGESTIONS). An account
 * the teammate cannot use (ConnectorGrant.unavailable) too, and why: its instructions say so, and
 * are written only as a session starts. Left out of a usable account's key, as before it.
 */
export const agentKey = (spec: ThreadSpec) =>
  JSON.stringify([
    spec.effort ?? null,
    spec.connectors.map((c) => [
      c.connectionId,
      c.scope,
      c.operations.map((o) => o.name),
      ...(c.unavailable ? [c.unavailable] : []),
    ]),
    spec.suggestions,
    // The machine's tools come and go with the starter's choice; left out when off, as before it.
    ...(spec.machine ? ['machine'] : []),
    // Auto-merge is told in the instructions, written only as a session starts; left out when off.
    ...(spec.autoMerge ? ['auto-merge'] : []),
    // Device simulator tools come and go with the devices feature flag; left out when off.
    ...(spec.devices ? ['devices'] : []),
    // A project's chat, whose lead has tools and instructions of its own; its roster changes each
    // turn and comes with it. Left out elsewhere, as before it.
    ...(spec.chat ? ['chat'] : []),
    // Its harness: a teammate moved to another one gets a new agent. Left out for Claude Code.
    ...harnessKey(spec),
    // These bindings are captured by localEngineeringTools. Rebuild on a move or a role change.
    ...(WINDOWS && !CLOUD && (spec.tree || spec.project || spec.private ||
      spec.side || spec.pass || spec.playbook || isReadOnlyRole(spec.teammate?.instructions))
      ? [{ localBinding: [spec.project?.id, spec.tree?.rootId, !!spec.private,
          !!spec.side, !!spec.pass, !!spec.playbook, isReadOnlyRole(spec.teammate?.instructions),
          isolatedReviewer(spec),
          spec.sessionId, spec.teammate?.id, spec.parent?.id, !!spec.git,
          spec.project?.repositories, spec.project?.reviewPolicy] }]
      : []),
    // A newly delivered or exhausted local grant changes the tools of a parked writer.
    ...(WINDOWS && !CLOUD && spec.project && spec.tree && spec.teammate?.id
      ? [draftTurnKey(HOME, spec)].filter(Boolean)
      : []),
    // The thread's own model (picked in its composer), from the next turn on. Left out when none.
    ...(spec.model ? [{ model: spec.model }] : []),
    // Shared browser profile (BROWSER_PROFILE_PROTOCOL): switching profiles recreates the browser relay.
    ...(spec.browserProfile ? [{ browserProfile: spec.browserProfile.id }] : []),
    // Document library access: granting write or folder access mid-thread adds save_to_library and
    // updates instructions. Left out when read-only with no folder exceptions, as before it.
    ...(spec.library === 'read_write' || (spec.libraryFolders?.length ?? 0) > 0
      ? [
          {
            library: spec.library,
            folders: [...(spec.libraryFolders ?? [])]
              .sort((a, b) => a.path.localeCompare(b.path))
              .map((f) => [f.path, f.access]),
          },
        ]
      : []),
    // Codex on Default, once the account is known to run the small plans' model (codex-plan.ts):
    // an agent made on the default before is made anew. Left out otherwise, as before it.
    ...(spec.teammate?.harness === 'codex' &&
    spec.teammate.model === null &&
    onSmallPlanModel(spec.account?.id ?? '')
      ? [{ codexModel: codexDefaultFor(spec.account?.id) }]
      : []),
  ])

type TurnStream = Awaited<ReturnType<Live['agent']['stream']>>['fullStream']

/**
 * A message to the session, after what changed in its tools since its conversation was given
 * them (tool-changes.ts), told once: the turn that ran with it keeps them as given (run).
 */
function withToolChanges(live: Live, prompt: string) {
  const note = toolChangesNote(live.tools.changed, { unsure: !!live.tools.unsure })
  if (!note) return prompt
  live.tools.changed = []
  return `${note}\n\n${prompt}`
}

/**
 * A session stopped mid-turn saves that turn as `continueFrom`, with what it
 * waits on. Waiting on nothing: it was running when the computer stopped.
 */
function frozenMidRun(resume: unknown) {
  const from = (resume as { continueFrom?: Record<string, unknown> } | undefined)?.continueFrom
  if (!from) return false
  // A result its host gave while the turn froze (a Brigade tool's) goes to the harness on continue.
  const waits = (key: string) =>
    Array.isArray(from[key]) &&
    from[key].some((p) => !(p as { completedResult?: unknown }).completedResult)
  return !waits('pendingToolApprovals') && !waits('pendingToolResults')
}

/**
 * How long the thread's events wait behind Codex's ask being kept (codex-asks.ts): past that,
 * they go on, and the ask shows once it is kept.
 */
const askKeptMs = () => Number(process.env.BRIGADE_ASK_KEPT_MS) || 10_000

/**
 * The open calls a hand-over carries to the next runner (handedOver.open): only those the harness
 * runs and ends itself (a command, Antigravity's own timer), whose end the adopted bridge reports
 * there. Not one Brigade ends through this runner's outbox (a done block's complete_thread: not a
 * call of the harness's), nor one of this runner's tools the bridge waits on (its result pending in
 * the frozen turn): their ends would never reach the next runner, and the turn would never stall.
 */
export function handedOpenCalls(
  open: ReadonlySet<string>,
  calls: ReadonlyMap<string, unknown>,
  resume: unknown,
): string[] {
  const from = (resume as { continueFrom?: { pendingToolResults?: unknown } } | undefined)
    ?.continueFrom
  const pending = new Set(
    (Array.isArray(from?.pendingToolResults) ? from.pendingToolResults : [])
      .filter((p) => !(p as { completedResult?: unknown }).completedResult)
      .map((p) => (p as { toolCallId?: unknown }).toolCallId),
  )
  return [...open].filter((id) => calls.has(id) && !pending.has(id))
}

/** How long a harness may take to let go of its turn when the runner hands it over. */
const HAND_OVER_MS = 20_000

/**
 * How long an answered turn may wait on work in the background, by the bridge's word, with none
 * running as the runner sees it, before the runner ends it (staleWait): counted from the later
 * of the bridge's word and the end of the last work. The bridge waits 60 s at most for a report
 * of work that ended; past this, nothing is coming.
 */
const STALE_WAIT_MS = Number(process.env.BRIGADE_STALE_WAIT_MS) || 5 * 60_000
/** How soon a turn past that wait that could not end then is looked at again. */
const STALE_RETRY_MS = Math.min(STALE_WAIT_MS, 10_000)

/** Whether something answers on the port a handed-over bridge listened on. */
function answers(host: string, port: number) {
  return new Promise<boolean>((done) => {
    const socket = connect({ host, port, timeout: 1000 })
    const end = (ok: boolean) => {
      socket.destroy()
      done(ok)
    }
    socket.once('connect', () => end(true))
    socket.once('error', () => end(false))
    socket.once('timeout', () => end(false))
  })
}

/**
 * After a stop without warning: the harness state that resumes the thread's
 * conversation, without any turn it was in. Claude Code continues the newest
 * conversation in the working directory (the thread's own, the turn that was
 * cut off included; a new one when there is none). Codex needs its thread id.
 */
function resumable(harness: ThreadSpec['teammate']['harness'], resume: unknown): unknown {
  const base = { type: 'resume-session', specificationVersion: 'harness-v1' }
  // Pi keeps its conversation in the state itself (no file of its own): the last one saved, without
  // the tool calls a cut-off turn waited on.
  if (harness === 'pi') {
    const state = resume as
      | { data?: Record<string, unknown>; continueFrom?: { data?: Record<string, unknown> } }
      | undefined
    const data = state?.continueFrom?.data ?? state?.data
    if (!data || !(data.entries || data.leafId)) return undefined
    const { pendingToolBatch: _pending, ...rest } = data
    return { ...base, harnessId: 'pi', data: rest }
  }
  // Antigravity reloads its conversation by the ACP session's id (session/load), without the bridge
  // that ran it.
  if (harness === 'antigravity') {
    const state = resume as
      | { data?: Record<string, unknown>; continueFrom?: { data?: Record<string, unknown> } }
      | undefined
    const data = state?.continueFrom?.data ?? state?.data
    if (typeof data?.acpSessionId !== 'string' || !data.acpSessionId) return undefined
    const { bridge: _bridge, ...rest } = data
    return { ...base, harnessId: 'antigravity', data: rest }
  }
  // By its session's id when known: a side chat works in the same folder (ThreadSpec.side), whose
  // newest conversation may be the other's.
  if (harness !== 'codex') {
    const state = resume as
      | {
          data?: { claudeSessionId?: unknown }
          continueFrom?: { data?: { claudeSessionId?: unknown } }
        }
      | undefined
    const id = state?.continueFrom?.data?.claudeSessionId ?? state?.data?.claudeSessionId
    return {
      ...base,
      harnessId: 'claude-code',
      data: typeof id === 'string' && id ? { claudeSessionId: id } : {},
    }
  }
  const state = resume as
    { data?: { threadId?: unknown }; continueFrom?: { data?: { threadId?: unknown } } } | undefined
  const threadId = state?.continueFrom?.data?.threadId ?? state?.data?.threadId
  return typeof threadId === 'string' && threadId
    ? { ...base, harnessId: 'codex', data: { threadId } }
    : undefined
}

/** The Codex thread a saved conversation resumes, if it is one. */
export function codexThreadId(resume: unknown): string | undefined {
  const state = resumable('codex', resume) as { data: { threadId: string } } | undefined
  return state?.data.threadId
}

/**
 * How a side chat's first turn starts (ThreadSpec.side), from its parent's saved state: Claude
 * Code and Codex fork the parent's conversation (`fork`, the state their session resumes, through
 * the bridges' patches: SIDE_CHAT_ENV) when it is on the same account and harness and names its
 * conversation; otherwise, and on Pi and Antigravity, the new session is told the parent's
 * conversation as written (its transcript). Either way it is told where it is first (sideChatNote).
 */
export function sideStart(
  parent: Pick<SavedState, 'accountId' | 'resume' | 'transcript'> | undefined,
  spec: Pick<ThreadSpec, 'side' | 'teammate' | 'account'>,
): { fork?: unknown; text: string } {
  const side = spec.side!
  const harness = spec.teammate.harness
  const same =
    !!parent?.resume &&
    parent.accountId === spec.account.id &&
    resumeHarness(parent.resume) === harness.replace('-', '_')
  const resume =
    same && (harness === 'claude_code' || harness === 'codex')
      ? (resumable(harness, parent.resume) as { data?: Record<string, unknown> } | undefined)
      : undefined
  const fork =
    resume && (resume.data?.claudeSessionId || resume.data?.threadId) ? resume : undefined
  const note = sideChatNote({ parentTitle: side.parentTitle, digest: side.digest, forked: !!fork })
  if (fork) return { fork, text: note }
  const lines = (parent?.transcript ?? [])
    .map((t) => `${t.role === 'user' ? 'User' : 'You'}: ${t.text}`)
    .join('\n\n')
  return {
    text: [note, lines && `The main thread's conversation so far:\n\n${lines}`]
      .filter(Boolean)
      .join('\n\n'),
  }
}

/** One thread: one harness session in its own working directory. */
export class HarnessThread {
  private live: Live | undefined
  /** The memory lines the session loaded when it started (memoryKeys). */
  private loaded: Set<string> = new Set()
  /** Tool calls not yet finished, kept across turns (see EventMapper). */
  private readonly toolCalls = new Map<string, { toolName: string; input: unknown }>()
  /** Text and thinking blocks under way, by id (see EventMapper), handed over with the turn. */
  private readonly texts = new Map<string, string>()
  private readonly textIds = new Map<string, string>()
  private readonly reasoning = new Map<string, string>()
  /** Built-in tool calls waiting for a person's approval, by approval id. */
  private readonly approvals = new Map<string, { toolName: string; input: unknown }>()
  /** Each call's tool and input as it started, until it finishes: what a held call was (held.ts). */
  private readonly started = new Map<string, { toolName: string; input: unknown }>()
  /**
   * The turn's tool calls still open, by id, as their events went out: quiet is expected while
   * one runs (a command, a sub-agent, a ticket waiting on a person), StallWatch in turn().
   */
  private readonly openCalls = new Set<string>()
  /**
   * The calls a turn an update handed over still had open (handedOver.open): open in the turn that
   * goes on with it here. On 2026-12-15 an Antigravity turn waiting on its own 43-minute timer was
   * handed over, forgot that call, and was stopped 20 minutes later as a model gone quiet.
   */
  private handedOpen: string[] = []
  /** Kept answers handed out to go in (answersToGive), by call id, until their turn takes them. */
  private readonly given = new Set<string>()
  /** The teammate's browser is being started for this thread (browserUsed). */
  private browserStarting = false
  /** Lazily starts the host-side filtered CDP relay for a shared browser profile on first use. */
  private ensureProfileRelay: (() => Promise<void>) | undefined
  private saved: SavedState | undefined
  /**
   * A side chat's first session: the parent's conversation it forks (sideStart), until it has
   * one of its own. Its session runs with SIDE_CHAT_ENV, which the bridges read.
   */
  private forkFrom: unknown
  /** The live session resumed a turn frozen mid-run (see frozenMidRun). */
  private frozen = false
  /** An update stopped the running turn's harness, which could not hand it over (handOver). */
  private handOverFailed = false
  /** The running turn is being handed over: what its harness still sends goes out (handOver). */
  private handingOver = false
  /** What the person has read of the turn: a turn without a reply is asked for one. */
  private readonly replies = new ReplyWatch()
  /** What the running turn runs in the background now (background.ts): a report waits on its agents. */
  private background: BackgroundWork[] = []
  /** Since when the running turn only waits on work in the background, by the bridge's word. */
  private waitingSince: number | undefined
  /** Since when nothing has run in the background, once something did in the running turn. */
  private quietSince: number | undefined
  /** A person's message steered into the running turn has no reply yet: its answer is coming. */
  private steeredPending = false
  /** What ends its tools' waits: a message given to the turn, a hand-over (arrivals.ts). */
  readonly arrivals = new Arrivals()
  /**
   * The running turn is answered, and completed for everyone: Claude Code only writes its guess
   * at the person's next message before its process ends (the bridge's drain). `done` settles
   * once the turn's stream has ended; aborting `stop` ends it now.
   */
  private drain: { stop: AbortController; done: Promise<void> } | undefined
  private readonly stateFile: string
  /**
   * Names this harness session and its saved state. The thread's id for its
   * starting teammate (as before threads had several); thread and teammate for the others.
   */
  private readonly key: string
  /** Prompts so far: each is its own computer-use session, which the person can stop. */
  private prompts = 0
  /** The tool calls of the run under way, and those that failed (turn.completed). */
  private toolStats = { calls: 0, errors: 0 }
  /** Writes of the state file, in order. */
  private saving: Promise<void> = Promise.resolve()
  /**
   * The turn's events on their way out: after a done block's call, what follows waits for
   * Brigade's answer (outbox.ts).
   */
  private readonly outbox: Outbox

  constructor(
    private spec: ThreadSpec,
    private readonly workDir: string,
    stateDir: string,
    private readonly emitEvent: (event: AgentEvent) => void,
    /** Forwards connector tool calls to the API. */
    private readonly callConnector: ConnectorCaller,
    /** Asks the API for the vault's credentials. */
    private readonly requestCredential: CredentialRequester,
    private readonly context: ThreadContext,
    /** On a cloud computer: the teammate's Linux user, which runs the harness. */
    private readonly runAs?: string,
  ) {
    this.key = spec.starter ? spec.sessionId : `${spec.sessionId}-${spec.teammate.id}`
    this.stateFile = join(stateDir, `${this.key}.json`)
    this.outbox = new Outbox((event) => this.out(event))
  }

  async run(
    input: ThreadInput,
    spec: ThreadSpec,
    signal: AbortSignal,
    /**
     * A limit that says not when it ends fails the turn (RATE_LIMITED), for Threads to try it
     * again later, rather than pause it: Threads has tries left for it.
     */
    options: {
      retryLimits?: boolean
      /** A project chat's turn no person's message started (Seat.news): it may end with no reply. */
      news?: boolean
    } = {},
  ): Promise<TurnOutcome> {
    this.spec = spec
    this.toolStats = { calls: 0, errors: 0 }
    await this.load()
    // An answer that comes as a message while messages wait on a decision: kept until it is
    // made (Threads asks first, before the turn starts).
    if (await this.keepsAnswer(input)) return { status: 'waiting' }
    // An answer to an ask set aside for a message: no turn waits on it, so it comes as a message.
    const later = this.laterAnswer(input)
    if (later !== undefined) input = { kind: 'prompt', text: later }
    // A failed turn tried again: its process died with it, maybe before the harness kept the
    // conversation (the first turn of a thread, killed by the memory guard), so the next session
    // may start without the message it answered. It is told it again.
    const retry = input.kind === 'prompt' && !!input.retry
    if (retry && input.kind === 'prompt' && this.saved?.asked)
      input = { kind: 'prompt', text: `${ASKED}\n\n${this.saved.asked}\n\n${input.text}` }
    // An approval, an answer or a ticket goes on with the turn it paused.
    if (input.kind === 'prompt')
      this.replies.start(
        startedByPerson(spec) && !spec.private && canSaveToLibrary(spec),
        options.news,
      )
    else if (input.kind === 'resume') this.replies.resume()
    if (spec.moved && this.saved?.movedAt !== spec.moved.at) await this.arrive(spec.moved)
    let handoff: string | undefined
    // The first turn here since the thread moved: a new session, told the thread so far.
    const from = this.saved?.arrivedFrom
    // A side chat with no conversation of its own yet: from a copy of its parent's (sideStart).
    const side =
      input.kind === 'prompt' &&
      spec.side &&
      !this.live &&
      !savedResume(this.saved, spec, spec.account)
        ? sideStart(await this.parentState(spec), spec)
        : undefined
    this.forkFrom = side?.fork
    if (side && input.kind === 'prompt') {
      handoff = [side.text, input.text].filter(Boolean).join('\n\n')
    } else if (from !== undefined && (input.kind === 'prompt' || input.kind === 'resume')) {
      handoff = [
        await this.handoff(
          `This conversation continues in a new session because the thread moved to this computer from ${from}; the previous session stayed there.`,
          null,
          spec,
        ),
        input.text,
      ]
        .filter(Boolean)
        .join('\n\n')
      input = { kind: 'prompt', text: input.text }
    } else if (input.kind === 'resume') {
      const resumed = await this.recover(input.text, spec)
      if (!resumed) return { status: 'idle' }
      ;({ input, handoff } = resumed)
    }
    // Moved to another harness: a new session there, told the conversation so far.
    else if (
      input.kind === 'prompt' &&
      (this.live?.harness !== undefined
        ? this.live.harness !== spec.teammate.harness
        : harnessChanged(this.saved, spec))
    ) {
      // The new session is told the message too: its conversation so far has it not yet.
      handoff = [await this.newHarness(spec), input.text].filter(Boolean).join('\n\n')
    }
    // A new prompt runs on the account the API chose; an approval stays on the live session.
    // The new session is told the message too, as after a move to another harness.
    else if (input.kind === 'prompt' && this.saved && this.saved.accountId !== spec.account.id) {
      handoff = [await this.switchTo(spec.account, 'unavailable', null), input.text]
        .filter(Boolean)
        .join('\n\n')
    }
    // A new session that was to be told the conversation so far was never given a prompt (its
    // start failed, or a stop came first): told it now, whether that session is still live or not.
    else if (input.kind === 'prompt' && this.saved?.untold) {
      handoff = [await this.handoff(this.saved.untold, undefined, spec), input.text]
        .filter(Boolean)
        .join('\n\n')
    }
    if (input.kind === 'prompt') {
      this.remember('user', input.text)
      this.prompts++
      // Blocks a turn cut off left unfinished end with it.
      this.texts.clear()
      this.textIds.clear()
      this.reasoning.clear()
      // A new turn reads what it is given now.
      this.arrivals.started()
    }
    this.saved ??= { accountId: spec.account.id, transcript: [] }
    // Kept whole, as the transcript keeps its latest message: a request often comes after its context.
    if (input.kind === 'prompt' && !retry) this.saved.asked = input.text
    // A new turn answers no message given to the one before.
    if (input.kind === 'prompt') this.saved.steered = undefined
    // Someone asked for this turn: restarts that cut off earlier ones no longer count.
    if (input.kind !== 'resume') this.saved.recoveries = 0
    // Found on disk after a stop without warning, this says the turn did not finish.
    this.saved.inTurn = true
    await this.persist()

    const fallbacks = [...spec.fallbacks]
    let result: TurnOutcome | undefined
    // The harness no longer had the conversation it was to resume: the turn went on in a new one.
    let anew = false
    // What the person approved in the lost conversation, for the new session's turn.
    let approved: Call | undefined
    // Run again on the small plans' model once already (refused).
    let retriedOnSmallPlan = false
    try {
      for (;;) {
        const outcome = await this.turn(
          handoff ? { kind: 'prompt', text: handoff } : input,
          signal,
          approved,
        )
        approved = undefined
        if (outcome.kind === 'refused') {
          // Codex refused the default model on this account's plan (ChatGPT Free and Go): the
          // turn runs again on the one those plans have, once. Decided by the model this turn's
          // session ran, not the account's mark, which another thread may have set meanwhile. A
          // model the person picked, or a refusal of the small plans' one, fails the turn as it said.
          if (
            !retriedOnSmallPlan &&
            spec.teammate.harness === 'codex' &&
            spec.teammate.model === null &&
            outcome.model === CODEX_DEFAULT_MODEL
          ) {
            retriedOnSmallPlan = true
            refusedDefault(this.current.id)
            continue
          }
          this.emit({ type: 'error', message: outcome.error })
          return (result = { status: 'failed', error: outcome.error })
        }
        if (outcome.kind === 'lost') {
          // A new session resumes nothing: lost again, it is something else, and the turn fails.
          if (anew) {
            this.emit({ type: 'error', message: outcome.error })
            return (result = { status: 'failed', error: outcome.error })
          }
          anew = true
          // A side chat's fork that found no conversation: told the parent's as written instead.
          if (this.forkFrom !== undefined && spec.side && input.kind === 'prompt') {
            this.forkFrom = undefined
            if (this.saved) {
              delete this.saved.resume
              delete this.saved.handedOver
              await this.persist()
            }
            const written = sideStart(
              {
                ...((await this.parentState(spec)) ?? { accountId: '', transcript: [] }),
                resume: undefined,
              },
              spec,
            )
            handoff = [written.text, input.text].filter(Boolean).join('\n\n')
            input = { kind: 'prompt', text: handoff }
            approved = outcome.approved
            continue
          }
          // The person's message is in the conversation the new session is told; anything else
          // the turn said (a restart, an answer and the call it is for) comes after it.
          const said = outcome.said ?? (input.kind === 'resume' ? input.text : undefined)
          handoff = await this.startAnew(
            input.kind === 'prompt' && said === input.text ? undefined : said,
            outcome.why,
          )
          input = { kind: 'prompt', text: handoff }
          approved = outcome.approved
          continue
        }
        if (outcome.kind !== 'exhausted') return (result = outcome.result)
        // Out of usage: continue on the member's next account, or pause.
        const next = fallbacks.shift()
        const from = this.current.id
        const said = outcome.message?.trim().slice(0, LIMIT_CHARS)
        // A limit that says not when it ends may pass within minutes (a third-party endpoint's
        // rate limit): the turn fails, and Threads tries it again later, on the same account.
        // Not on a fallback the turn moved to (the try would start on the spec's spent account
        // again), nor when the provider refuses for want of credits, which no wait brings back.
        if (
          !next &&
          outcome.resetsAt === null &&
          options.retryLimits &&
          from === spec.account.id &&
          !EventMapper.outOfCredits(said ?? '')
        ) {
          const error = `${RATE_LIMITED_ERROR}${said ? `: ${said}` : '.'}`
          // Said first: a session that cannot be kept (a full disk) leaves no thread running.
          this.emit({ type: 'error', message: error })
          await this.drop().catch(() => undefined)
          return (result = { status: 'failed', error })
        }
        if (!next) {
          this.emit({
            type: 'account.switched',
            fromAccountId: from,
            toAccountId: null,
            reason: 'usage_limit',
            resetsAt: outcome.resetsAt,
            ...(said ? { message: said } : {}),
          })
          await this.park()
          return (result = { status: 'paused' })
        }
        handoff = await this.switchTo(next, 'usage_limit', outcome.resetsAt)
        input = { kind: 'prompt', text: handoff }
      }
    } finally {
      // Its events out first, its end with them (a done block's answer holds it): the thread
      // hears the turn ended before its next turn can start.
      await this.outbox.flushed()
      if (this.saved) {
        // The new session has the transcript now: later turns resume it. One that failed or
        // never started (no usage) may have kept nothing: the next starts from it again.
        if (result?.status === 'idle' || result?.status === 'waiting') delete this.saved.arrivedFrom
        // Stopped by an update that could not hand it over: found so, it is continued (recover).
        this.saved.inTurn = this.handOverFailed
        if (result?.status === 'waiting') {
          this.saved.waiting = waitingOn(this.toolCalls, PERSON_TOOLS)
          this.saved.approvals = [...this.approvals].map(([approvalId, call]) => ({
            approvalId,
            ...call,
          }))
        } else if (result?.status === 'idle') {
          delete this.saved.waiting
          delete this.saved.approvals
          this.approvals.clear()
        }
        if (result?.status === 'idle') this.saved.recoveries = 0
        // The turn ran: its conversation has its tools as they are now, any change told
        // (withToolChanges). One that failed tells them again in the next session.
        if (
          (result?.status === 'idle' || result?.status === 'waiting') &&
          this.live &&
          this.live.tools.changed.length === 0
        )
          this.saved.tools = this.live.tools.digests
        await this.persist().catch((error) =>
          console.warn(`could not save thread state: ${errorMessage(error)}`),
        )
      }
      // Codex's harness reports no limits (nor Pi's on a Codex login): read once the turn is over,
      // without holding it up.
      if (
        result &&
        loginOf(spec.teammate.harness, spec.teammate.model) === 'codex' &&
        !isIncluded(this.current)
      ) {
        const account = this.current
        void readCodexLimits(account).then((limits) => {
          if (limits?.length) this.emit({ type: 'usage.updated', accountId: account.id, limits })
        })
      }
      // Nor OpenRouter's: its key's spending limit, if it has one, read from OpenRouter. AI
      // included's has no key: the API writes its credits' usage itself as calls settle.
      if (result && this.current.provider === 'openrouter' && !this.current.included) {
        const account = this.current
        void keyLimits(account, accountDir(account)).then((limits) => {
          if (limits.length) this.emit({ type: 'usage.updated', accountId: account.id, limits })
        })
      }
      // Nor Antigravity's: `agy usage --json`, read once the turn is over without holding it up.
      if (result && this.current.provider === 'antigravity') {
        const account = this.current
        void readAntigravityLimits(account).then((limits) => {
          if (limits?.length) this.emit({ type: 'usage.updated', accountId: account.id, limits })
        })
      }
    }
  }

  /**
   * The computer stopped during this teammate's turn. One frozen on the way
   * down (a stop or update) goes on where it stopped. After a stop without
   * warning, the conversation resumes from what the harness kept, told what
   * happened; with nothing to resume, a new session is told the thread so far.
   * Null when restarts kept cutting the turn off: it is closed instead.
   */
  private async recover(
    unseen: string,
    spec: ThreadSpec,
  ): Promise<{ input: ThreadInput; handoff?: string } | null> {
    this.saved ??= { accountId: spec.account.id, transcript: [] }
    const saved = this.saved
    // Handed over by an update: the turn went on in its harness, which this session attaches
    // to (attach) and takes up where it is, with what it did meanwhile. Nothing to tell anyone.
    if (
      saved.handedOver &&
      !saved.inTurn &&
      frozenMidRun(saved.resume) &&
      saved.accountId === spec.account.id &&
      (await this.bridgeAnswers(saved.resume))
    )
      return { input: { kind: 'resume', text: unseen } }
    // Done again from its last step, the turn writes its blocks anew.
    this.texts.clear()
    this.textIds.clear()
    this.reasoning.clear()
    const recoveries = (saved.recoveries ?? 0) + 1
    if (recoveries > MAX_RECOVERIES) {
      saved.recoveries = 0
      saved.inTurn = false
      await this.persist()
      this.emit({
        type: 'raw',
        source: 'runner',
        value: `${spec.teammate.name}'s turn was cut off by ${MAX_RECOVERIES} restarts in a row, so it was not continued again. Send a message to continue.`,
      })
      this.completed('interrupted')
      return null
    }
    saved.recoveries = recoveries
    this.emit({
      type: 'raw',
      source: 'runner',
      value: `The computer restarted during this turn. ${spec.teammate.name} carries on.`,
    })
    const told = [RESTARTED, unseen].filter(Boolean).join('\n\n')
    if (harnessChanged(saved, spec)) {
      const handoff = await this.newHarness(spec)
      return { input: { kind: 'resume', text: '' }, handoff: `${handoff}\n\n${told}` }
    }
    if (saved.accountId !== spec.account.id) {
      const handoff = await this.switchTo(spec.account, 'unavailable', null)
      return { input: { kind: 'resume', text: '' }, handoff: `${handoff}\n\n${told}` }
    }
    // Frozen on the way down, the turn goes on in its conversation. A Codex turn frozen before
    // its conversation started (thread/start still under way) has none: continued without its
    // bridge, Codex would start a new one told only "Continue.", so it is told the thread instead.
    // Antigravity's frozen turn goes on only under the bridge it ran under (gone now): it is
    // continued from its conversation instead, below.
    if (
      !saved.inTurn &&
      frozenMidRun(saved.resume) &&
      spec.teammate.harness !== 'antigravity' &&
      (spec.teammate.harness !== 'codex' || resumable('codex', saved.resume))
    )
      return { input: { kind: 'resume', text: unseen } }
    const resume = resumable(spec.teammate.harness, saved.resume)
    if (resume) {
      saved.resume = resume
      // A turn cut off before the harness wrote its conversation comes back without the
      // message it answered (Claude Code then starts a new one): it is told it again.
      const asked = saved.asked ?? saved.transcript.findLast((t) => t.role === 'user')?.text
      const again = asked && `${ASKED}\n\n${asked}`
      return {
        input: { kind: 'resume', text: [RESTARTED, again, unseen].filter(Boolean).join('\n\n') },
      }
    }
    const handoff = await this.handoff(
      'This conversation continues in a new session because the computer it ran on restarted and the previous session could not be resumed.',
      undefined,
      spec,
    )
    saved.resume = undefined
    return { input: { kind: 'resume', text: '' }, handoff: `${handoff}\n\n${told}` }
  }

  /**
   * Back up what the teammate has not pushed in its checkouts, to GitHub. Called
   * when the thread goes quiet: the computer's disk is a cache, GitHub the source.
   */
  async backup() {
    await backup({
      spec: this.spec,
      workDir: this.workDir,
      bundles: this.context.bundles,
      ...(this.runAs ? { runAs: this.runAs } : {}),
    })
  }

  /** A harness session is running, not parked. */
  get active() {
    return this.live !== undefined
  }

  /** The memory lines the running session loaded when it started; none while parked. */
  get memoryLoaded(): ReadonlySet<string> | undefined {
    return this.live ? this.loaded : undefined
  }

  /** The running turn is answered: only Claude Code's guess at the person's next message is left. */
  get answered() {
    return this.drain !== undefined
  }

  /**
   * A turn runs in a live session, whose conversation a side reply can fork (sideReply). Not Pi's:
   * its conversation lives in the runner, where no CLI can fork it.
   */
  get forkable() {
    return (
      this.live !== undefined &&
      this.spec.teammate.harness !== 'pi' &&
      // Antigravity forks no conversation over ACP: a message steers its turn instead.
      this.spec.teammate.harness !== 'antigravity'
    )
  }

  /** The guess no longer matters (a new message, a stop): the answered turn's stream ends now. */
  async stopDrain() {
    const drain = this.drain
    if (!drain) return
    drain.stop.abort()
    await drain.done
  }

  /**
   * The last turn stopped on an approval, a question or a ticket: a new prompt
   * waits until a person answers it. A turn frozen mid-run waits on nobody.
   */
  async awaitingPerson() {
    if (!this.live) await this.load()
    return this.waitsOnPerson()
  }

  /**
   * A ticket or question Codex opened without waiting (codex-asks.ts): open for the person, its
   * answer comes as a message (laterAnswer). Its call returns only once it is kept, so Codex
   * hears it opened only then; one that could not be kept fails, and Codex hears that instead.
   */
  private openAsk(call: WaitingCall) {
    return this.keepAsk(call)
  }

  /**
   * Keep Codex's ask in the thread's state, once per call: its call (openAsk) and the event that
   * shows it (codexAsk) wait on the same write, whichever starts it. Rejects when it could not be
   * written, the ask dropped again: nothing may answer an ask a runner that stops would forget.
   * One at a time, a failed one written out again first: Codex may open two at once, and a
   * write that went through must not keep, on disk, another whose own write failed (persist
   * takes the state as it is when called).
   */
  private keepAsk(call: WaitingCall) {
    let kept = this.asksKept.get(call.toolCallId)
    if (kept) return kept
    kept = this.askWrites.then(async () => {
      this.saved ??= { accountId: this.current.id, transcript: [] }
      this.saved.later = [
        ...(this.saved.later ?? []).filter((c) => c.toolCallId !== call.toolCallId),
        call,
      ]
      try {
        await this.persist()
      } catch (error) {
        if (this.saved?.later)
          this.saved.later = this.saved.later.filter((c) => c.toolCallId !== call.toolCallId)
        // Another write taken while this one was under way may hold it: the state on disk
        // goes back to what is kept, as best it can.
        await this.persist().catch(() => undefined)
        throw error
      }
    })
    this.askWrites = kept.catch(() => undefined)
    this.asksKept.set(call.toolCallId, kept)
    return kept
  }

  /** The last of Codex's asks being kept: the next waits for it (keepAsk). */
  private askWrites: Promise<unknown> = Promise.resolve()

  /** Codex's asks being kept, by call (keepAsk). */
  private asksKept = new Map<string, Promise<void>>()

  /**
   * What goes out for an event that shows Codex's ask (ticket.opened, question.asked): the
   * event once the ask is kept (keepAsk), never before, so that its answer always finds it. A
   * write slower than askKeptMs() holds the thread's other events no longer: the ask shows once
   * kept, after them. One that could not be kept never shows. Undefined for any other event.
   */
  private codexAsk(event: AgentEvent): Promise<AgentEvent[]> | undefined {
    const id =
      event.type === 'ticket.opened'
        ? event.requestId
        : event.type === 'question.asked'
          ? event.questionId
          : undefined
    // Seen by the mapper just before it made this event: its call, with its input.
    const call = id === undefined ? undefined : this.toolCalls.get(id)
    if (id === undefined || !call) return undefined
    // Only an ask that returned at once (createAgent): Antigravity's and Codex's, Claude Code's
    // questions. One its turn waits on is answered as the call's result.
    if (
      !asksOpenAtOnce(this.spec.teammate.harness, !!this.spec.chat).has(bareToolName(call.toolName))
    )
      return undefined
    const shown = this.keepAsk({ toolCallId: id, toolName: call.toolName, input: call.input }).then(
      () => true,
      (error: unknown) => {
        console.warn(
          `thread ${this.spec.sessionId}: could not keep ask ${id}: ${errorMessage(error)}`,
        )
        return false
      },
    )
    let timer: NodeJS.Timeout | undefined
    let late = false
    void shown.then((ok) => {
      clearTimeout(timer)
      if (ok && late) this.outbox.send(event)
    })
    const slow = new Promise<AgentEvent[]>(
      (resolve) =>
        (timer = setTimeout(() => {
          late = true
          resolve([])
        }, askKeptMs())),
    )
    return Promise.race([shown.then((ok) => (ok ? [event] : [])), slow])
  }

  private waitsOnPerson() {
    if (this.live) return this.live.session.hasUnfinishedTurn() && !this.frozen && !this.drain
    const resume = this.saved?.resume as { continueFrom?: unknown } | undefined
    return !!resume?.continueFrom && !frozenMidRun(resume)
  }

  /**
   * A new message waits until a person answers: the last turn waits on an approval, which only
   * a decision goes on from. One waiting only on tickets and questions takes it now (aside.ts).
   */
  async holdsMessages() {
    if (!this.live) await this.load()
    return this.holds()
  }

  private holds() {
    return this.waitsOnPerson() && !this.asksOnly()
  }

  /**
   * Known already, without reading the saved state: this answer comes as a message (laterAnswer)
   * while messages wait on a decision, so it is kept until that is made (keepsAnswer).
   */
  holdsAnswer(input: AnswerInput) {
    return (
      (this.live !== undefined || this.saved !== undefined) &&
      !!this.messageCall(input) &&
      this.holds()
    )
  }

  /**
   * An answer to an open, asynchronous ask may wait behind a running turn. Save it
   * with that ask before reporting it taken. In this process the normal queue owns
   * it. After handover answersToGive owns it until laterAnswer consumes it.
   */
  reserveQueuedAnswer(input: AnswerInput): boolean | Promise<boolean> {
    if (!this.live && !this.saved)
      return this.load(true).then(() => this.reserveLoadedAnswer(input))
    return this.reserveLoadedAnswer(input)
  }

  private reserveLoadedAnswer(input: AnswerInput): boolean | Promise<boolean> {
    const id = answerId(input)
    const call = this.saved?.later?.find((c) => c.toolCallId === id)
    // A blocking call resumes its original turn through the normal queue.
    if (!call) return true
    const name = bareToolName(call.toolName)
    const matches =
      input.kind === 'ticket'
        ? name === OPEN_TICKET_TOOL
        : name === QUESTION_TOOL || name === ASK_USER_TOOL
    if (!matches) throw new Error('Reply kind does not match the pending ask')
    if (call.answer) {
      if (!isDeepStrictEqual(call.answer, input)) throw new Error('Conflicting queued reply')
      return this.saving.then(() => {
        if (!call.answer) throw new Error('The queued reply was not saved')
        return false
      })
    }
    call.answer = input
    this.given.add(id)
    return this.persist().then(
      () => true,
      (error: unknown) => {
        delete call.answer
        this.given.delete(id)
        throw error
      },
    )
  }

  /**
   * Keep an answer that comes as a message (laterAnswer) while messages wait on a decision: its
   * ask saved with it, it goes in once that is made (answersToGive). True when kept.
   */
  async keepsAnswer(input: ThreadInput) {
    if (input.kind !== 'answer' && input.kind !== 'ticket') return false
    await this.load()
    const call = this.messageCall(input)
    if (!call || !this.holds() || !this.saved) return false
    this.toolCalls.delete(call.toolCallId)
    // Given already, and held again (a turn before it waits on another decision): given anew.
    this.given.delete(call.toolCallId)
    this.saved.later = [
      ...(this.saved.later ?? []).filter((c) => c.toolCallId !== call.toolCallId),
      { ...call, answer: input },
    ]
    await this.persist()
    return true
  }

  /**
   * The answers kept while messages waited on a decision (keepsAnswer), once it is made: each
   * given once in this process, until its turn takes it (laterAnswer).
   */
  async answersToGive(): Promise<ThreadInput[]> {
    if (!this.live) await this.load()
    if (this.holds()) return []
    const kept = (this.saved?.later ?? []).filter((c) => c.answer && !this.given.has(c.toolCallId))
    for (const c of kept) this.given.add(c.toolCallId)
    return kept.map((c) => c.answer!)
  }

  /** The last turn waits on this approval. A decision on any other (made twice) goes nowhere. */
  async awaitsApproval(approvalId: string) {
    await this.load()
    return this.waitsOnApproval(approvalId)
  }

  /**
   * Known already, without reading the saved state: no turn of this teammate waits on this
   * approval. False when it can't tell yet (awaitsApproval tells, once its turn comes).
   */
  decidesNothing(approvalId: string) {
    return (
      (this.live !== undefined || this.saved !== undefined) && !this.waitsOnApproval(approvalId)
    )
  }

  private waitsOnApproval(approvalId: string) {
    if (this.approvals.has(approvalId)) return true
    if (this.live) return false
    return !!closeTurn(this.saved?.resume)?.approvals.some((a) => a.approvalId === approvalId)
  }

  /** The last turn waits on a person only for tickets and questions, which a message sets aside. */
  private asksOnly() {
    if (this.live)
      return (
        this.live.session.hasUnfinishedTurn() &&
        !this.frozen &&
        !this.drain &&
        this.approvals.size === 0 &&
        this.waitingAsks().length > 0
      )
    const closed = closeTurn(this.saved?.resume)
    return (
      !!closed &&
      closed.approvals.length === 0 &&
      closed.waiting.length > 0 &&
      closed.waiting.every((call) => PERSON_TOOLS.has(call.toolName))
    )
  }

  /**
   * The person's tickets and questions the last turn waits on. Live, those its session still
   * waits on (a list the SDK keeps private: without it, the calls seen and not answered);
   * stopped, those its saved turn does.
   */
  private waitingAsks(): WaitingCall[] {
    if (!this.live)
      return (closeTurn(this.saved?.resume)?.waiting ?? []).filter((c) =>
        PERSON_TOOLS.has(c.toolName),
      )
    const calls = waitingOn(this.toolCalls, PERSON_TOOLS)
    const pending = (
      this.live.session as unknown as {
        getPendingToolResults?: () => { toolCallId: string; completedResult?: unknown }[]
      }
    ).getPendingToolResults?.()
    if (!pending) return calls
    const ids = new Set(pending.filter((p) => !p.completedResult).map((p) => p.toolCallId))
    return calls.filter((c) => ids.has(c.toolCallId))
  }

  /**
   * These tickets and questions, set aside: still open, answered later (laterAnswer). Saved
   * before the turn goes on: a process that stops while it answers the message must still
   * find their answer a message, not a result for a turn that waits on them no more.
   */
  private async setAside(calls: WaitingCall[]) {
    for (const call of calls) this.toolCalls.delete(call.toolCallId)
    const ids = new Set(calls.map((c) => c.toolCallId))
    this.saved!.later = [
      ...(this.saved!.later ?? []).filter((c) => !ids.has(c.toolCallId)),
      ...calls,
    ]
    if (this.saved!.waiting)
      this.saved!.waiting = this.saved!.waiting.filter((c) => !ids.has(c.toolCallId))
    await this.persist()
  }

  /**
   * A person's answer as the message it becomes when no turn waits on its call: one set aside
   * earlier, or any the last turn does not wait on while it waits on others (continued with
   * it, the turn would sit on those). Undefined: it goes on with the turn that waits on it.
   */
  private laterAnswer(input: ThreadInput) {
    if (input.kind !== 'answer' && input.kind !== 'ticket') return undefined
    const id = answerId(input)
    const call = this.messageCall(input)
    if (!call) return undefined
    if (this.saved?.later) this.saved.later = this.saved.later.filter((c) => c.toolCallId !== id)
    this.toolCalls.delete(id)
    this.given.delete(id)
    const result =
      input.kind === 'answer'
        ? this.answerResult(input.questionId, input.answer, call)
        : this.ticketResult(input.requestId, input.answer, call)
    return answerLater(
      { toolName: result.toolName, input: call.input },
      // Without its call's input, the answer as given: its asks, by id, are not known here.
      call.input !== undefined ? result.output.value : input.answer,
    )
  }

  /**
   * The call an answer is to, when the answer comes as a message (laterAnswer): set aside, or
   * one the last turn does not wait on while it waits on others. Undefined: it goes on with the
   * turn that waits on it, or with none (closed-turn.ts).
   */
  private messageCall(input: AnswerInput): WaitingCall | undefined {
    const id = answerId(input)
    const later = this.saved?.later?.find((c) => c.toolCallId === id)
    if (later) return { toolCallId: later.toolCallId, toolName: later.toolName, input: later.input }
    if (this.waitsOnCall(id) !== false) return undefined
    const seen = this.toolCalls.get(id)
    return {
      toolCallId: id,
      toolName: seen?.toolName ?? (input.kind === 'answer' ? QUESTION_TOOL : OPEN_TICKET_TOOL),
      input: seen?.input,
    }
  }

  /**
   * Whether the last turn waits on this call, when it waits on something: live, as its
   * session says (a list the SDK keeps private: without it, the calls seen and not answered);
   * stopped, as its saved turn does. Undefined when it waits on nothing.
   */
  private waitsOnCall(toolCallId: string) {
    if (!this.live) {
      const closed = closeTurn(this.saved?.resume)
      return closed && closed.waiting.some((c) => c.toolCallId === toolCallId)
    }
    if (!this.live.session.hasUnfinishedTurn()) return undefined
    const pending = (
      this.live.session as unknown as {
        getPendingToolResults?: () => { toolCallId: string; completedResult?: unknown }[]
      }
    ).getPendingToolResults?.()
    return pending
      ? pending.some((p) => !p.completedResult && p.toolCallId === toolCallId)
      : this.toolCalls.has(toolCallId)
  }

  /**
   * A turn of this teammate's was running here when the runner last stopped:
   * frozen on the way down, or cut off without warning (it never finished).
   */
  async cutOff() {
    if (this.live) return false
    await this.load()
    return !!this.saved && (!!this.saved.inTurn || frozenMidRun(this.saved.resume))
  }

  /**
   * Give a message to the running turn, which reads it at its next step; what
   * it does about it stays in this turn. Throws when no turn runs, or the
   * harness cannot take one mid-turn. `messageId`: a person's message, which an
   * answer_message call answers from now on.
   */
  async steer(text: string, messageId?: string) {
    const live = this.live
    if (!live) throw new Error('No turn is running')
    await live.agent.experimental_steer({ session: live.session, text })
    this.remember('user', text)
    this.replies.steered()
    // Read by Claude Code, which answers it: the turn is not over until it has (staleWait).
    this.steeredPending = true
    // Saved now: the turn may answer it after a restart, or in the runner it is handed over to.
    this.saved!.steered = messageId
    // Taken by Claude Code (queued, as the bridge answers once it is): a wait under way ends, and
    // the message goes in with its result.
    this.arrivals.arrived()
    await this.persist().catch((error) =>
      console.warn(`could not save thread state: ${errorMessage(error)}`),
    )
  }

  /** The person's message an answer_message call answers now, if any (steer). */
  answering() {
    return this.saved?.steered
  }

  /**
   * A side reply (side-replies.ts): a copy of this teammate's conversation, forked while its
   * turn runs, answers `prompt` and may only read. It runs in a process of its own, on the
   * running turn's account and in the thread's folder, and nothing of it reaches the turn:
   * Claude Code forks the newest conversation in the folder (the turn's) and writes none;
   * Codex forks the thread its folder's turn runs in without saving it, and only reads.
   * Resolves to the copy's last message.
   */
  async sideReply(prompt: string, signal: AbortSignal): Promise<string> {
    const live = this.live
    if (!live) throw new Error('No turn is running')
    const spec = this.spec
    const codex = spec.teammate.harness === 'codex'
    const env = {
      // In the home of the turn's Codex thread, which it forks.
      ...(await prepare(this.workDir, live.account, spec.sessionId, this.runAs, {
        home: live.codexHome,
      })),
      // Its prompt is read once, and its tools differ from the turn's: no cache to share.
      CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
      // The bridges' patches: fork, write nothing, only read, wherever the turn can.
      ...SIDE_REPLY_ENV,
      ...(codex ? {} : claudeSettingsEnv()),
    }
    const sideMcp = localMcp({
      harness: spec.teammate.harness,
      source: live.account.source,
      env,
      runAs: this.runAs,
      noTools: true,
    })
    const agent = new HarnessAgent({
      harness: codex
        ? createCodex({
            auth: {},
            ...sideMcp,
            codexConfig: { ...CODEX_SETTINGS, project_doc_max_bytes: INSTRUCTIONS_MAX_BYTES },
            reasoningEffort: 'low',
          })
        : createClaudeCode({ auth: {}, effort: 'low', ...sideMcp }),
      tools: {},
      // Codex reads through its shell, which the bridge keeps read-only.
      ...(codex ? {} : { activeTools: ['read', 'glob', 'grep'] as never }),
      ...withModel(spec.teammate, live.account),
      ...(spec.teammate.instructions ? { instructions: spec.teammate.instructions } : {}),
      permissionMode: codex ? 'allow-all' : 'allow-reads',
      sandboxConfig: { workDir: '.' },
    })
    const id = `${this.key}-side-${randomUUID().slice(0, 8)}`
    const sandbox = createLocalSandboxSession({
      id,
      workingDirectory: this.workDir,
      port: await freePort(),
      env,
      ...(this.runAs ? { runAs: this.runAs, thread: spec.sessionId } : {}),
      ...(await relayedSandbox(live.account, spec.teammate.harness, this.runAs)),
    })
    try {
      const session = await agent.createSession({
        sessionId: id,
        sandboxSession: sandbox,
        // Claude Code continues the newest conversation in the folder; Codex finds its thread.
        ...(codex
          ? {}
          : {
              resumeFrom: {
                type: 'resume-session',
                specificationVersion: 'harness-v1',
                harnessId: 'claude-code',
                data: {},
              } as never,
            }),
      })
      try {
        let text = ''
        const mapper = new EventMapper(
          (event) => {
            if (event.type === 'message.done') text = event.text
            reportRunUsage(event, {
              kind: 'side',
              accountId: live.account.id,
              sessionId: spec.sessionId,
              teammateId: spec.teammate.id,
            })
          },
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          undefined,
          undefined,
          spec.teammate.harness === 'antigravity',
        )
        const result = await agent.stream({ session, prompt, abortSignal: signal })
        for await (const part of result.fullStream) mapper.map(part)
        if (signal.aborted) throw new Error('The side reply was stopped')
        if (mapper.exhausted) throw new Error('The account is out of usage')
        if (mapper.error) throw new Error(mapper.error)
        return text
      } finally {
        await session.destroy().catch(() => undefined)
      }
    } finally {
      await sandbox.destroy()
    }
  }

  /** Stop the harness and keep its saved state, so the next message resumes it. */
  async park() {
    // An answered turn ends first, rather than freeze where nothing is left to go on with.
    await this.stopDrain()
    const live = this.live
    if (!live) return
    this.live = undefined
    try {
      // Parked, a turn that was running is frozen in `resume`: it goes on from there, under a
      // new bridge (this one stops with the sandbox below).
      const resume = withoutBridge(await live.session.stop())
      this.saved = { ...this.saved!, accountId: live.account.id, resume, inTurn: false }
      await this.persist()
    } finally {
      await live.sandbox.destroy()
      await live.credentials.cleanup()
    }
  }

  /**
   * The runner restarts into an update: the running turn stays in its harness, left running
   * (detach), for the next runner to attach to and take up where it is (recover). Resolves to
   * the harness's process groups, which the next runner keeps (hand-over.ts). A harness that
   * does not let go in time (a call of its host's that goes on) is stopped instead, and its
   * turn continued from its conversation after the restart, as after a stop without warning.
   */
  async handOver(): Promise<HandedOver[]> {
    // Answered, the turn has nothing to hand over: its guess is dropped, and it parks.
    if (this.drain) {
      await this.park()
      return []
    }
    const live = this.live
    if (!live) return []
    this.live = undefined
    const groups = live.sandbox.groups()
    this.handingOver = true
    const detached = live.session.detach().then(
      (resume) => resume,
      () => undefined,
    )
    // A wait of its tools on the thread's machine would hold the turn until its command ends,
    // past HAND_OVER_MS: it ends now, the command going on there (arrivals.ts). Asked once the
    // turn is suspending, its result is kept for the next runner to give the turn.
    this.arrivals.handOver()
    const resume = await Promise.race([detached, sleep(HAND_OVER_MS, undefined, { ref: false })])
    this.handingOver = false
    // Pi runs in this runner, and stops with it: nothing goes on for the next runner to attach
    // to. Its conversation so far is kept, and the next runner continues the turn (recover).
    // So on Windows, where a harness's processes cannot be followed across a restart (no
    // process groups, and the shell that leads them ends with the runner: windows.ts).
    const inRunner = this.spec.teammate.harness === 'pi' || WINDOWS
    if (!resume || groups.length === 0 || inRunner) {
      this.handOverFailed = true
      this.saved = { ...this.saved!, ...(inRunner && resume ? { resume } : {}), inTurn: true }
      await this.persist()
      await live.sandbox.destroy()
      return []
    }
    this.saved = {
      ...this.saved!,
      accountId: live.account.id,
      resume,
      inTurn: false,
      handedOver: {
        groups,
        calls: [...this.toolCalls].map(([toolCallId, call]) => ({ toolCallId, ...call })),
        texts: [...this.texts],
        textIds: [...this.textIds],
        reasoning: [...this.reasoning],
        ...(() => {
          const open = handedOpenCalls(this.openCalls, this.toolCalls, resume)
          return open.length > 0 ? { open } : {}
        })(),
        ...(live.browserMcpUrl ? { browserMcpUrl: live.browserMcpUrl } : {}),
        // The bridge said so before the update, and says it only once: the next runner keeps it.
        ...(this.waitingSince !== undefined
          ? {
              waitingSince: this.waitingSince,
              background: this.background,
              ...(this.quietSince !== undefined ? { quietSince: this.quietSince } : {}),
              ...(this.steeredPending ? { steered: true } : {}),
            }
          : {}),
      },
    }
    await this.persist()
    // Its credential files stay for the turn: the next session's are the same (ThreadCredentials).
    return groups.map((pgid) => ({ pgid, ...(this.runAs ? { runAs: this.runAs } : {}) }))
  }

  /**
   * The harness the runner before handed over, for the session about to start: still there,
   * the session attaches to it and stops it with its sandbox; gone, or left on another account,
   * the session starts a new one, rather than wait on its port (withoutBridge).
   */
  private async takeHandedOver(account: AccountRef, browserMcpUrl?: string): Promise<number[]> {
    const saved = this.saved
    const handed = saved?.handedOver
    if (!saved || !handed) return []
    delete saved.handedOver
    for (const pgid of handed.groups) claimHandOver(pgid)
    // If the live bridge was given a shared browser MCP hub URL whose port/token changed across
    // restart (e.g. its port was stolen before the new runner bound), start a fresh bridge instead
    // of adopting one that would fail browser calls with ECONNREFUSED/404.
    const mcpOk = !handed.browserMcpUrl || handed.browserMcpUrl === browserMcpUrl
    // AI included's harness reached its relay through the runner before (harness/included.ts),
    // gone with it: a new bridge starts, with a relay of this runner's.
    if (
      saved.accountId === account.id &&
      mcpOk &&
      !relayedHarness(account, this.spec.teammate.harness) &&
      (await this.bridgeAnswers(saved.resume))
    ) {
      // The turn goes on where it was: waiting on work in the background, if it was.
      this.waitingSince = handed.waitingSince
      this.background = handed.background ?? []
      this.quietSince = handed.quietSince
      this.steeredPending = !!handed.steered
      this.handedOpen = handed.open ?? []
      return handed.groups
    }
    for (const pgid of handed.groups) void stopGroup(pgid, this.runAs)
    saved.resume = withoutBridge(saved.resume)
    this.texts.clear()
    this.textIds.clear()
    this.reasoning.clear()
    return []
  }

  /** The bridge a handed-over session ran under still answers (on the thread's own network, there). */
  private async bridgeAnswers(resume: unknown) {
    const port = attachablePort(resume)
    if (port === undefined) return false
    const host = this.runAs
      ? ((await threadNet(this.spec.sessionId))?.address ?? '127.0.0.1')
      : '127.0.0.1'
    return answers(host, port)
  }

  private get current(): AccountRef {
    return this.live?.account ?? this.spec.account
  }

  /** The account its live session runs on, if one runs. */
  get liveAccountId(): string | undefined {
    return this.live?.account.id
  }

  private async turn(
    input: ThreadInput,
    signal: AbortSignal,
    /** A call the person approved in a conversation the harness lost: made again, it runs. */
    approved?: Call,
  ): Promise<
    | { kind: 'done'; result: TurnOutcome }
    | { kind: 'exhausted'; resetsAt: string | null; message?: string }
    /**
     * The harness no longer has the conversation it resumed (EventMapper.sessionLost). `said`:
     * what to tell a new session of this turn's input; `approved`: the call it approved.
     */
    | {
        kind: 'lost'
        error: string
        said: string | undefined
        approved: Call | undefined
        /** Why the new session starts, when not that the harness lost the conversation. */
        why?: string
      }
    /**
     * Codex refused the model on the account's ChatGPT plan (codex-plan.ts); not shown yet.
     * `model`: the one the refused session ran.
     */
    | { kind: 'refused'; error: string; model: string | undefined }
  > {
    let governance: ReturnType<typeof beginLocalGovernance>
    let leaveLocalWriter: (() => void) | undefined
    let governanceError: Error | undefined
    // Restored conversations may still contain the previous blanket ban on test artifacts.
    const governedPrompt = (live: Live, text: string) => {
      const review = !this.runAs && reviewTurnNote(this.spec)
      const writing = WINDOWS && !CLOUD && !this.runAs && draftNote(HOME, this.spec)
      const note = [governance?.note, review, writing].filter(Boolean).join('\n\n')
      return withToolChanges(live, note ? note + '\n\n' + text : text)
    }
    let attached: Live | undefined
    // A turn before this one waits on nothing now; a turn handed over goes on waiting (attach).
    this.waitingSince = undefined
    this.quietSince = undefined
    this.steeredPending = false
    // What the turn told the harness as a message (a restart, an aside), for a new session.
    let said: string | undefined
    const say = (prompt: string) => (said = prompt)
    // The call an answer or an approval is for: the transcript has only what was written.
    let asked: Call | undefined
    // Lost, its conversation: what a new session is told of this turn's input.
    const lost = (error: string, why?: string) => ({
      kind: 'lost' as const,
      error,
      ...(why ? { why } : {}),
      said:
        input.kind === 'answer'
          ? answerInNewSession(asked, this.answerResult(input.questionId, input.answer, asked))
          : input.kind === 'ticket'
            ? answerInNewSession(asked, this.ticketResult(input.requestId, input.answer, asked))
            : input.kind === 'approval'
              ? approvalInNewSession(asked, input.approved, input.reason)
              : said,
      approved: input.kind === 'approval' && input.approved ? asked : undefined,
    })
    // Parked during the turn: the runner is stopping, and the turn, frozen, goes on after the restart.
    // How its stream ends then is no failure of the teammate's.
    const frozenUnder = () => attached !== undefined && this.live !== attached
    // A call approved while its turn was lost, made again: approved without asking twice.
    let approvedAgain: Call | undefined = approved
    const autoApproved: string[] = []
    // Ends the stream being read once the turn is answered and only Claude Code's guess is
    // left (drain): each stream gets a signal of its own, with the turn's.
    let tail = new AbortController()
    // Stops a stream that went quiet with nothing running (stall.ts): the turn fails, shown.
    const stall = new AbortController()
    const streamSignal = () => {
      tail = new AbortController()
      return AbortSignal.any([signal, tail.signal, stall.signal])
    }
    // A stream the turn may end in (consumeLast); the bridge says when it is answered.
    let mayAnswer = false
    let early = false
    let drained: () => void = () => {}
    // A call of a turn before this one waits on nothing now (an answer is this turn's input).
    this.openCalls.clear()
    const open = this.openCalls
    const watch = new StallWatch({
      // Answered, parked, or waiting on a person's approval: no bound. A tool call or background
      // work open: bounded in a scheduled run nobody watches (stall.ts, WORK_STALL_MS).
      busy: () =>
        early || frozenUnder() || this.approvals.size > 0
          ? true
          : open.size > 0 || this.background.length > 0 || this.waitingSince !== undefined
            ? 'work'
            : false,
      ...(this.spec.origin === 'schedule' ? { workQuietMs: WORK_STALL_MS } : {}),
      onStall: (message) => {
        console.warn(`thread ${this.spec.sessionId}: ${message}`)
        stall.abort()
      },
    })
    // Answered, with a reply the person can read: done for everyone now, while Claude Code
    // guesses what they may write next (drain). A turn that owes a reply is asked for it in a
    // stream of its own, which ends the turn instead. False when it cannot end so now.
    const answerNow = (owing = this.replies.owes()) => {
      if (early || !mayAnswer || signal.aborted || owing || mapper.error || mapper.exhausted)
        return false
      // This path can also run from a background timer. Fail inside the turn,
      // never leak an exception out of the timer or emit a success event.
      if (governanceError) return false
      try {
        governance?.verify()
      } catch (error) {
        governanceError = new Error(errorMessage(error))
        stall.abort()
        return false
      }
      early = true
      this.drain = { stop: tail, done: new Promise<void>((resolve) => (drained = resolve)) }
      this.completed('stop')
      return true
    }
    // The bridge says the turn only waits on work in the background. With none running as this
    // runner sees it for STALE_WAIT_MS, nothing is coming (a bridge that took a command run in
    // the foreground for background work kept a turn open for 7 hours, and through each update
    // of the runner): the turn ends, answered, as at a guess no longer wanted (stopDrain). One
    // that owes the person a reply after its last step ends too, rather than never; never one
    // whose steered message is still to be answered: its answer is on its way.
    let staleTimer: NodeJS.Timeout | undefined
    const staleAt = () => Math.max(this.waitingSince ?? 0, this.quietSince ?? 0) + STALE_WAIT_MS
    const again = (ms: number) => {
      clearTimeout(staleTimer)
      staleTimer = setTimeout(staleWait, Math.max(0, ms))
      staleTimer.unref?.()
    }
    // Armed while the turn waits with nothing running; work that runs is watched again once it ends.
    const watchWait = () => {
      clearTimeout(staleTimer)
      staleTimer = undefined
      if (this.waitingSince === undefined || this.background.length > 0) return
      again(staleAt() - Date.now())
    }
    // Told once that the turn cannot end yet (its last stream not started, a stop under way).
    let staleTold = false
    const staleWait = () => {
      staleTimer = undefined
      // Parked or handed over: the turn is the next session's to end, or to go on with.
      if (this.waitingSince === undefined || frozenUnder() || this.background.length > 0) return
      const left = staleAt() - Date.now()
      if (left > 0) return again(left)
      const since = Math.round((Date.now() - this.waitingSince) / 1000)
      if (this.steeredPending || !answerNow(false)) {
        if (governanceError) return
        if (!staleTold)
          console.warn(
            `thread ${this.spec.sessionId}: its turn waits on background work that is not running (${since} s), and cannot end yet`,
          )
        staleTold = true
        return again(STALE_RETRY_MS)
      }
      console.warn(
        `thread ${this.spec.sessionId}: its turn waited ${since} s on background work that was not running, so it ended`,
      )
      void this.stopDrain()
    }
    const mapper = new EventMapper(
      (event) => {
        // Stopped for its quiet, the stream's own error on the way out is not the turn's.
        if (watch.stalled && event.type === 'error') return
        // Parked, what is left is done again; handed over, it is up to where the next runner goes on.
        if (frozenUnder() && !this.handingOver) return
        if (answered(event)) {
          answerNow()
          return
        }
        // A guess counts once the turn is answered: before that, more of the turn comes after it
        // (the reply it is asked for, what it waits on in the background).
        if (event.type === 'message.suggested' && !early) return
        // After that, only the guess and the turn's usage still go out: the rest is a closing process.
        if (early && event.type !== 'message.suggested' && event.type !== 'usage.updated') return
        if (event.type === 'approval.requested') {
          if (approvedAgain && sameCall(approvedAgain, event)) {
            approvedAgain = undefined
            autoApproved.push(event.approvalId)
            return
          }
          this.approvals.set(event.approvalId, { toolName: event.toolName, input: event.input })
        }
        if (event.type === 'tool.started' || event.type === 'tool.finished')
          this.browserUsed(event.toolName)
        this.noteHeld(event)
        if (event.type === 'message.done') this.remember('assistant', event.text)
        this.replies.see(event)
        if (event.type === 'message.done' && hasVisibleText(event.text)) this.steeredPending = false
        this.noteBackground(event)
        if (backgroundWait(event) !== undefined || backgroundTasks(event)) watchWait()
        // A ticket or question Codex opened without waiting (codex-asks.ts) shows once it is kept:
        // answered at once, or after the runner stopped, the answer finds the ask it is to.
        const ask = this.codexAsk(event)
        if (ask) {
          this.outbox.hold(ask)
          return
        }
        // A turn's usage says whose account spent it: the stream's own, which after running out
        // of usage (switchTo) is the next account's, not the one the turn started on.
        this.outbox.send(
          event.type === 'usage.updated' && !event.accountId
            ? { ...event, accountId: (attached ?? this.live)?.account.id ?? this.spec.account.id }
            : event,
        )
        // Declared done at the end of the reply: Brigade is asked now, and the turn's end waits
        // for its answer, as it waited for complete_thread's.
        if (declaredDone(event))
          this.outbox.hold(
            declareDone(this.context.callSchedule, event).then((finished) => [finished]),
          )
      },
      this.toolCalls,
      this.texts,
      this.reasoning,
      () => this.answering(),
      // A child reports, a playbook's run ends with its report, a schedule's run with its turn.
      !this.spec.parent &&
        !this.spec.playbook &&
        this.spec.origin !== 'schedule' &&
        !this.spec.chat,
      () => this.spec.closedApps,
      this.textIds,
      (id) => `${randomUUID()}:${id}`,
      this.spec.teammate.harness === 'antigravity',
    )
    try {
      if (WINDOWS && !CLOUD && !this.runAs) {
        governance = beginLocalGovernance(HOME, this.spec)
        if (input.kind === 'prompt') receiveDraft(HOME, this.spec, input.text)
        leaveLocalWriter = enterLocalWritingTurn(this.spec)
      }
      // Its connector tools changed (an App granted from a ticket the turn waits on, or on the
      // teammate's page between turns), or the thread's effort or model did: the harness stops and
      // resumes with an agent made anew. A new message while a turn is still unfinished
      // leaves that turn as it is.
      if (
        this.live &&
        this.live.made !== agentKey(this.spec) &&
        ((input.kind !== 'prompt' && input.kind !== 'resume') ||
          !this.live.session.hasUnfinishedTurn())
      )
        await this.park()
      // An answer for a turn whose session stopped since (just above, or with the runner):
      // that turn is closed, and the answer comes as a new message (closed-turn.ts).
      // An approval too: continued, the call it approved comes back interrupted, never run.
      const answer = input.kind === 'answer' || input.kind === 'ticket' || input.kind === 'approval'
      // A message while the turn waits only on the person's tickets and questions: they stay
      // open, and the message goes in now (aside.ts). Closed so too when its session stopped.
      const aside = input.kind === 'prompt' && input.text !== '' && this.asksOnly()
      // Which, read before closing the turn they wait in.
      const calls = aside ? this.waitingAsks() : []
      // An answer to a call of the harness the teammate ran on before (Pi, say): the new one
      // cannot continue that turn. A new session is told the thread so far, then the call and
      // its answer (answerInNewSession), as when a harness lost its conversation.
      if (
        answer &&
        (this.live?.harness !== undefined
          ? this.live.harness !== this.spec.teammate.harness
          : harnessChanged(this.saved, this.spec))
      ) {
        await this.park().catch(() => undefined)
        asked =
          input.kind === 'answer' || input.kind === 'ticket'
            ? this.toolCalls.get(answerId(input))
            : this.approvals.get(input.approvalId)
        return lost(
          'The teammate moved to another harness',
          `This conversation continues in a new session because you now run on ${harnessName(this.spec.teammate.harness)}.`,
        )
      }
      let closed = !this.live && (answer || aside) && this.closeTurn()
      const live = (attached = await this.attach())
      // Handed over while it waited on work in the background, it is watched on from where it was.
      watchWait()
      // Handed over with tool calls under way, they are still open in the turn that goes on: quiet
      // while they run is expected (StallWatch). Not in a new turn: they ended with the old one.
      const handedOpen = this.handedOpen
      this.handedOpen = []
      if (live.session.hasUnfinishedTurn()) for (const id of handedOpen) open.add(id)
      // Or nothing kept the turn at all (the process stopped without parking): the session has
      // no turn to continue, and the answer comes as a new message just the same.
      if (answer && !live.session.hasUnfinishedTurn()) closed = true
      // Read now: answered, the call is forgotten below.
      asked =
        input.kind === 'answer' || input.kind === 'ticket'
          ? this.toolCalls.get(answerId(input))
          : input.kind === 'approval'
            ? this.approvals.get(input.approvalId)
            : undefined
      /** This turn's prompt carries a pending handoff (untold) the session has not answered yet. */
      let telling = false
      const consume = async (stream: TurnStream) => {
        const read = watch.streaming()
        try {
          for await (const part of stream) {
            watch.heard()
            if (telling && !UNHEARD.has((part as { type?: string }).type ?? '')) {
              telling = false
              if (this.saved) delete this.saved.untold
            }
            mapper.map(part)
            // A message given to the turn is read once the step's results went back and the
            // model writes again (arrivals.ts).
            this.arrivals.saw(part)
            const image = generatedImage(part)
            if (image) await this.keepImage(image)
          }
        } catch (error) {
          if (governanceError) throw governanceError
          if (!watch.stalled) throw error
        } finally {
          read()
          // A reply's last streamed text, before what ends the turn: a stream may end mid-reply.
          mapper.flush()
        }
        // Stopped for its quiet: the turn fails with why (the catch below shows it).
        if (governanceError) throw governanceError
        if (watch.stalled) throw new Error(watch.stalled)
      }
      // A stream that may be the turn's last: answered there, the turn completes for everyone
      // while Claude Code guesses the person's next message (drain).
      const consumeLast = async (stream: TurnStream) => {
        mayAnswer = true
        try {
          await consume(stream)
        } finally {
          mayAnswer = false
          this.drain = undefined
          drained()
        }
      }
      // Completed for everyone once answered: Claude Code's guess came, or no longer mattered.
      const answeredEarly = async () => {
        if (this.runAs) await linkAccount(this.runAs, live.account).catch(() => undefined)
        await this.persist()
        return { kind: 'done' as const, result: { status: 'idle' as const } }
      }
      let text = input.kind === 'prompt' || input.kind === 'resume' ? input.text : undefined
      // Nothing frozen came back after all: the teammate is told what happened instead.
      if (input.kind === 'resume' && !text && !live.session.hasUnfinishedTurn()) text = RESTARTED
      // Set aside, the calls the turn waits on take the message as their result; with that
      // turn closed, the message says what became of them.
      let asides: ReturnType<typeof asideResult>[] | undefined
      if (calls.length > 0 && text !== undefined) {
        await this.setAside(calls)
        if (live.session.hasUnfinishedTurn()) {
          asides = calls.map((call) => asideResult(call, text!))
          text = undefined
        } else text = asideAfterRestart(calls, text)
      }
      if (text !== undefined && live.session.hasUnfinishedTurn()) {
        if (!this.frozen) {
          return {
            kind: 'done',
            result: {
              status: 'waiting',
              error: 'Answer the pending approval or question first.',
            },
          }
        }
        // The computer stopped during the last turn, which froze it with nothing
        // waiting on a person: finish that turn, then the new message. With no new message,
        // that turn is this one, and may end early like any.
        this.frozen = false
        const alone = text === ''
        const frozen = await live.agent.continueStream({
          session: live.session,
          abortSignal: alone ? streamSignal() : AbortSignal.any([signal, stall.signal]),
        })
        if (alone) {
          await consumeLast(frozen.fullStream)
          if (early) return await answeredEarly()
        } else await consume(frozen.fullStream)
      }
      // The frozen turn stopped again (an approval, a question, no usage left): the message waits.
      const held =
        text !== undefined &&
        (live.session.hasUnfinishedTurn() || signal.aborted || !!mapper.exhausted || !!mapper.error)
      let result = asides
        ? await live.agent.continueStream({
            session: live.session,
            abortSignal: streamSignal(),
            toolResultContinuations: asides,
          })
        : held || text === ''
          ? undefined
          : closed && input.kind === 'approval'
            ? await live.agent.stream({
                session: live.session,
                prompt: (() => {
                  const call = this.approvals.get(input.approvalId)
                  this.approvals.delete(input.approvalId)
                  if (input.approved) approvedAgain = call
                  return governedPrompt(
                    live,
                    approvalAfterRestart(call, input.approved, input.reason),
                  )
                })(),
                abortSignal: streamSignal(),
              })
            : closed && (input.kind === 'answer' || input.kind === 'ticket')
              ? await live.agent.stream({
                  session: live.session,
                  prompt: governedPrompt(
                    live,
                    answerAfterRestart(
                      input.kind === 'answer'
                        ? this.answerResult(input.questionId, input.answer)
                        : this.ticketResult(input.requestId, input.answer),
                    ),
                  ),
                  abortSignal: streamSignal(),
                })
              : input.kind === 'prompt' || input.kind === 'resume'
                ? await live.agent
                    .stream({
                      session: live.session,
                      prompt: governedPrompt(live, say(text!)),
                      abortSignal: streamSignal(),
                    })
                    .then((stream) => {
                      // The conversation so far reaches the new session with this prompt (run),
                      // once the model answers anything (consume, UNHEARD): a stream given back
                      // before the prompt went out (Codex's bridge sends it on a timer) and
                      // stopped then never told it.
                      telling = true
                      return stream
                    })
                : input.kind === 'answer' || input.kind === 'ticket'
                  ? await live.agent.continueStream({
                      session: live.session,
                      abortSignal: streamSignal(),
                      toolResultContinuations: [
                        input.kind === 'answer'
                          ? this.answerResult(input.questionId, input.answer)
                          : this.ticketResult(input.requestId, input.answer),
                      ],
                    })
                  : await live.agent.continueStream({
                      session: live.session,
                      abortSignal: streamSignal(),
                      toolApprovalContinuations: [
                        {
                          type: 'tool-approval-response',
                          approvalId: input.approvalId,
                          approved: input.approved,
                          ...(input.reason ? { reason: input.reason } : {}),
                        },
                      ],
                    })
      if (input.kind === 'approval' && !closed) this.approvals.delete(input.approvalId)
      // Answered, a call waits no more: kept, it would look asked still (waitingAsks).
      if (input.kind === 'answer') this.toolCalls.delete(input.questionId)
      if (input.kind === 'ticket') this.toolCalls.delete(input.requestId)
      if (result) await consumeLast(result.fullStream)
      if (early) return await answeredEarly()
      // The call approved while its turn was lost, made again: approved as the person did.
      while (autoApproved.length && live.session.hasUnfinishedTurn() && !signal.aborted) {
        const approved = autoApproved.splice(0)
        result = await live.agent.continueStream({
          session: live.session,
          abortSignal: streamSignal(),
          toolApprovalContinuations: approved.map((approvalId) => ({
            type: 'tool-approval-response' as const,
            approvalId,
            approved: true,
          })),
        })
        await consumeLast(result.fullStream)
        if (early) return await answeredEarly()
      }
      // A ticket nobody could answer: the error goes back and the turn carries on.
      while (mapper.rejected.length && live.session.hasUnfinishedTurn() && !signal.aborted) {
        const rejected = mapper.rejected.splice(0)
        for (const r of rejected) this.toolCalls.delete(r.toolCallId)
        result = await live.agent.continueStream({
          session: live.session,
          abortSignal: streamSignal(),
          toolResultContinuations: rejected.map((r) => ({
            type: 'tool-result' as const,
            toolCallId: r.toolCallId,
            toolName: r.toolName,
            output: { type: 'error-text' as const, value: r.error },
          })),
        })
        await consumeLast(result.fullStream)
        if (early) return await answeredEarly()
      }
      // Over with no reply after its work (only in its thinking, or before its last step): asked for once.
      const over =
        !frozenUnder() &&
        !signal.aborted &&
        !mapper.exhausted &&
        !mapper.error &&
        !live.session.hasUnfinishedTurn()
      const ask = over ? this.replies.ask() : undefined
      if (ask) {
        await consumeLast(
          (
            await live.agent.stream({
              session: live.session,
              prompt: governedPrompt(live, ask),
              abortSignal: streamSignal(),
            })
          ).fullStream,
        )
        if (early) return await answeredEarly()
      }
      if (frozenUnder()) return { kind: 'done', result: { status: 'waiting' } }
      // A login from before tokens, refreshed during the turn, goes back to the shared account directory.
      if (this.runAs) await linkAccount(this.runAs, live.account).catch(() => undefined)
      // Asked for its reply, it wrote nothing again: the person reads why instead of nothing.
      if (
        ask &&
        this.replies.silent() &&
        !signal.aborted &&
        !mapper.exhausted &&
        !mapper.error &&
        !live.session.hasUnfinishedTurn()
      ) {
        this.emit({ type: 'error', message: NO_ANSWER })
        await this.persist()
        return { kind: 'done', result: { status: 'failed', error: NO_ANSWER } }
      }
      if (mapper.exhausted) return { kind: 'exhausted', ...mapper.exhausted }
      if (live.session.hasUnfinishedTurn()) return { kind: 'done', result: { status: 'waiting' } }
      // An error reported inside the stream fails the turn (it was already emitted). The harness
      // reports a fatal one there too, not by throwing (its bridge killed: its channel stays
      // closed), so the session goes as after a throw, and the next message starts clean.
      if (mapper.error && !signal.aborted) {
        await this.drop()
        // Its conversation gone from this computer: the thread goes on in a new session (run).
        if (mapper.lost) return lost(mapper.error, lostWhy(mapper.error))
        if (mapper.refusedModel) return { kind: 'refused', error: mapper.error, model: live.model }
        return { kind: 'done', result: { status: 'failed', error: mapper.error } }
      }
      if (signal.aborted) await this.endCommands(live)
      if (!signal.aborted) governance?.verify()
      this.completed(signal.aborted ? 'interrupted' : mapper.finishReason)
      await this.persist()
      return { kind: 'done', result: { status: 'idle' } }
    } catch (error) {
      // Its stream broke while Claude Code guessed: the turn was completed already, the next starts clean.
      if (early) {
        await this.drop()
        return { kind: 'done', result: { status: 'idle' } }
      }
      if (frozenUnder()) return { kind: 'done', result: { status: 'waiting' } }
      if (signal.aborted) {
        await this.endCommands(attached)
        this.completed('interrupted')
        return { kind: 'done', result: { status: 'idle' } }
      }
      const message = errorMessage(error)
      const exhausted = EventMapper.exhaustedBy(message)
      if (exhausted) return { kind: 'exhausted', resetsAt: exhausted.resetsAt, message }
      if (EventMapper.sessionLost(message)) {
        await this.drop()
        return lost(message, lostWhy(message))
      }
      if (modelRefused(message)) {
        await this.drop()
        return { kind: 'refused', error: message, model: attached?.model }
      }
      this.emit({ type: 'error', message })
      await this.drop()
      return { kind: 'done', result: { status: 'failed', error: message } }
    } finally {
      leaveLocalWriter?.()
      clearTimeout(staleTimer)
      watch.stop()
      if (this.spec.browserProfile?.oneThreadAtATime)
        exclusiveBrowsers.release(this.spec.browserProfile.id, this.spec.sessionId)
    }
  }

  /**
   * A picture the harness saved in its own folder, copied into the thread's
   * working folder: people see it in the thread, and it stays with the work.
   */
  private async keepImage(image: {
    toolCallId: string
    savedPath: string
    prompt?: string
  }): Promise<string | undefined> {
    const path = `images/${basename(image.savedPath)}`
    const target = join(this.workDir, path)
    try {
      if (this.runAs) {
        const sudo = ['-n', '-u', this.runAs]
        await execFileAsync('sudo', [...sudo, 'mkdir', '-p', dirname(target)], { cwd: '/' })
        await execFileAsync('sudo', [...sudo, 'cp', '--', image.savedPath, target], { cwd: '/' })
      } else {
        await mkdir(dirname(target), { recursive: true })
        await copyFile(image.savedPath, target)
      }
    } catch (error) {
      console.warn(`could not keep image ${image.savedPath}: ${errorMessage(error)}`)
      return
    }
    this.emit({
      type: 'image.generated',
      path,
      toolCallId: image.toolCallId,
      ...(image.prompt ? { prompt: image.prompt } : {}),
    })
    return path
  }

  /**
   * On a member's Mac: the teammate sees and uses its apps through Brigade Computer Use. On a
   * member's Linux computer, through Brigade.app, which serves the same requests: offered once
   * Brigade.app is installed there or the runner runs in a desktop session, so that a server linked
   * with the terminal command gets none. Not on the workspace computer (teammates there have a
   * browser). The tools stay without the helper, answering that it's missing: a thread that used
   * them can't resume without them.
   */
  private computerUse(): ComputerUse | undefined {
    if (this.runAs || CLOUD) return
    if (WINDOWS) return windowsComputer(this.windowsDesktop().exec, this.computerBase())
    const linux = process.platform === 'linux'
    if (!linux && process.platform !== 'darwin') return
    if (linux && !computerUseApp() && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return
    const client = computerUseClient()
    /** On Linux, the helper reads apps through the runner's agent-desktop: its path goes along. */
    const withAgentDesktop = async (method: string, signal?: AbortSignal) => {
      if (!linux || ['status', 'cancel', 'run', 'capture'].includes(method)) return {}
      const binary = await ensureAgentDesktop(signal ? { signal } : {}).catch(() => undefined)
      return binary ? { agentDesktop: binary.path } : {}
    }
    return {
      request: async (method, params, signal, options) =>
        client
          ? client.request(
              method,
              {
                ...params,
                ...(await withAgentDesktop(method, signal)),
                session: { id: `${this.key}:${this.prompts}`, label: this.spec.teammate.name },
              },
              signal,
              options,
            )
          : Promise.reject(
              new ComputerUseError(
                'not_installed',
                linux
                  ? 'Brigade.app is not installed on this computer, or has never been opened. Ask the ' +
                      'person to install Brigade.app for Linux and open it, then try again.'
                  : 'Brigade Computer Use is not installed on this Mac. Ask the person to install Brigade.app ' +
                      '(it includes it), then try again.',
              ),
            ),
      ...this.computerBase(),
    }
  }

  /** What computer use on a member's computer needs beside its requests. */
  private computerBase(): Omit<ComputerUse, 'request'> {
    return {
      workDir: this.workDir,
      env: () => harnessEnv(),
      screenshotPath: () => {
        const path = `images/screen-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
        return { path, absolute: join(this.workDir, path) }
      },
      share: (path, toolCallId) =>
        this.emit({
          type: 'image.generated',
          path,
          toolCallId,
          prompt: 'Screenshot of the screen',
        }),
    }
  }

  /**
   * On a member's Windows PC: agent-desktop run by the runner, which runs in the person's session
   * (windows-computer.ts), beside the screen tools.
   */
  private windowsDesktop(): Desktop {
    return {
      exec: localDesktopExec(
        async (signal) => (await ensureAgentDesktop(signal ? { signal } : {})).path,
      ),
      where: 'windows',
    }
  }

  /**
   * An interrupted turn's commands end with it. Codex on Windows ends the turn but not the
   * command it runs (a write it was about to make would land after Stop, or in the next turn).
   */
  private async endCommands(live: Live | undefined) {
    if (!WINDOWS || !live) return
    await live.sandbox
      .stopCommands()
      .catch((error: unknown) =>
        console.warn(
          `${this.key}: could not end the interrupted turn's commands: ${errorMessage(error)}`,
        ),
      )
  }

  /** On a member's Mac: agent-desktop through Brigade Computer Use, beside the other computer tools. */
  private macDesktop(computer: ComputerUse): Desktop {
    return {
      exec: macDesktopExec(computer, (signal) => ensureAgentDesktop(signal ? { signal } : {})),
      where: 'mac',
    }
  }

  /**
   * On a cloud computer: agent-desktop as the teammate's own user on the desktop, where its
   * browser's windows are, and the desktop's keyboard into them. Its browser is started first, as
   * a browser tool call starts it: the helper starts the teammate's own accessibility bus with it.
   */
  private cloudDesktop(): Desktop | undefined {
    const user = this.runAs
    // Shared browser profiles use CDP (`browser_*`) only in v1 to avoid cross-teammate X11/a11y collisions.
    if (!user || process.platform !== 'linux' || this.spec.browserProfile) return
    return {
      exec: teammateDesktopExec(
        user,
        async (signal) => (await ensureAgentDesktop(signal ? { signal } : {})).path,
      ),
      where: 'cloud',
      ready: async () => {
        touchBrowser(this.spec.teammate.id)
        await ensureBrowser(this.spec.teammate)
      },
      keyboard: teammateKeyboard(user),
    }
  }

  /** generate_image: an image by Codex, on the starter's Codex account, kept like Codex's own. */
  private async makeImage(input: Parameters<ImageMaker>[0], signal?: AbortSignal) {
    const account = this.spec.imageAccount
    if (!account)
      throw new Error('The person who started this thread has no Codex account with usage left')
    const image = await generateImage({
      account,
      sessionId: this.spec.sessionId,
      teammateId: this.spec.teammate.id,
      workDir: this.workDir,
      ...(this.runAs ? { runAs: this.runAs } : {}),
      prompt: input.prompt,
      references: input.references.map((file) => resolvePath(this.workDir, file)),
      ...(signal ? { signal } : {}),
    })
    const path = await this.keepImage({ toolCallId: input.toolCallId, ...image })
    if (!path)
      throw new Error('Codex made the image, but it could not be copied into the working directory')
    return { path, ...(image.prompt ? { prompt: image.prompt } : {}) }
  }

  /** A person's answer as the result of the question tool that asked it. */
  private answerResult(
    questionId: string,
    answer: QuestionAnswer,
    call = this.toolCalls.get(questionId),
  ) {
    const questions = call?.toolName === ASK_USER_TOOL ? askUserQuestions(call.input) : undefined
    return {
      type: 'tool-result' as const,
      toolCallId: questionId,
      toolName: call?.toolName ?? QUESTION_TOOL,
      output: {
        type: 'json' as const,
        value: (questions ? askUserResult(questions, answer) : answer) as never,
      },
    }
  }

  /**
   * Close the saved turn that waits on a person (closed-turn.ts), keeping the calls it
   * waited on: after a restart, this process has not seen them. False when it can't be
   * closed so, or on Codex, which keeps continuing it.
   */
  private closeTurn() {
    if (
      this.spec.teammate.harness === 'codex' ||
      this.spec.teammate.harness === 'pi' ||
      this.spec.teammate.harness === 'antigravity' ||
      !this.saved
    )
      return false
    const closed = closeTurn(this.saved.resume)
    if (!closed) return false
    for (const { toolCallId, ...call } of closed.waiting)
      if (!this.toolCalls.has(toolCallId)) this.toolCalls.set(toolCallId, call)
    for (const { approvalId, ...call } of closed.approvals)
      if (!this.approvals.has(approvalId)) this.approvals.set(approvalId, call)
    this.saved = { ...this.saved, resume: closed.resume }
    return true
  }

  /** A person's answer as the result of the open_ticket call that opened the ticket. */
  private ticketResult(
    requestId: string,
    answer: TicketAnswer,
    call = this.toolCalls.get(requestId),
  ) {
    const asks = ticketAsks(call?.input)?.asks ?? []
    return {
      type: 'tool-result' as const,
      toolCallId: requestId,
      toolName: OPEN_TICKET_TOOL,
      output: { type: 'json' as const, value: ticketResult(asks, answer) as never },
    }
  }

  /**
   * The harness no longer has the conversation it was to resume (EventMapper.sessionLost):
   * the thread goes on in a new session on this computer, whose first message is what was said
   * so far, then `said`, what the turn had to tell the lost one besides.
   */
  private async startAnew(said: string | undefined, why?: string) {
    const saved = (this.saved ??= { accountId: this.current.id, transcript: [] })
    // Gone with that conversation: the turn it was in, and any harness it was handed over in.
    delete saved.resume
    delete saved.handedOver
    // Still in this turn (parking said otherwise): a stop without warning continues it.
    saved.inTurn = true
    await this.persist()
    const name = this.spec.teammate.name
    if (!why)
      this.emit({
        type: 'raw',
        source: 'runner',
        value: `${name}'s previous session was no longer on this computer, so ${name} carries on in a new one, from the thread's conversation.`,
      })
    const handoff = await this.handoff(
      why ??
        'This conversation continues in a new session because the previous one was no longer on this computer (Claude Code deletes old conversations).',
    )
    return said ? `${handoff}\n\n${said}` : handoff
  }

  /**
   * Move the thread to another account: a new harness session in the same
   * working directory, whose first message is a handoff summary.
   */
  private async switchTo(
    account: AccountRef,
    reason: 'usage_limit' | 'unavailable',
    resetsAt: string | null,
  ) {
    const from = this.saved?.accountId ?? this.current.id
    await this.drop()
    // The new session signs in with the spec's account (attach): without this, a switch
    // mid-turn started it on the account that had just run out.
    this.spec = { ...this.spec, account }
    this.emit({
      type: 'account.switched',
      fromAccountId: from,
      toAccountId: account.id,
      reason,
      resetsAt,
    })
    this.saved = {
      ...(this.saved?.recoveries ? { recoveries: this.saved.recoveries } : {}),
      // Still open for the person: their answer comes to the new session as a message.
      ...(this.saved?.later?.length ? { later: this.saved.later } : {}),
      // Still waiting for a person too: the new session is told them, not to make them again.
      ...(this.saved?.held?.length ? { held: this.saved.held } : {}),
      // The turn goes on there: its answer to the message steered in last still answers it.
      ...(this.saved?.steered ? { steered: this.saved.steered } : {}),
      // The thread's arrival here, taken in already: without it, the next turn would take it in
      // again (arrive), and start over from what was said before it, all since forgotten.
      ...(this.saved?.movedAt ? { movedAt: this.saved.movedAt } : {}),
      accountId: account.id,
      transcript: this.saved?.transcript ?? [],
      untold: SWITCHED,
    }
    await this.persist()
    return await this.handoff(SWITCHED)
  }

  /**
   * The teammate moved to another harness: its conversation is the old one's, which this one
   * cannot resume. A new session, on the spec's account, is told the conversation so far.
   */
  private async newHarness(spec: ThreadSpec) {
    await this.drop()
    this.saved = {
      ...(this.saved?.recoveries ? { recoveries: this.saved.recoveries } : {}),
      ...(this.saved?.later?.length ? { later: this.saved.later } : {}),
      ...(this.saved?.held?.length ? { held: this.saved.held } : {}),
      ...(this.saved?.steered ? { steered: this.saved.steered } : {}),
      // Taken in already, as in switchTo.
      ...(this.saved?.movedAt ? { movedAt: this.saved.movedAt } : {}),
      accountId: spec.account.id,
      transcript: this.saved?.transcript ?? [],
      untold: `This conversation continues in a new session because you now run on ${harnessName(spec.teammate.harness)}.`,
    }
    await this.persist()
    return await this.handoff(this.saved.untold!, undefined, spec)
  }

  /**
   * The thread moved to this computer: what this computer kept of it from
   * before is out of date. Its session starts again from the thread's
   * conversation so far, on the account chosen here.
   */
  private async arrive(moved: NonNullable<ThreadSpec['moved']>) {
    await this.drop()
    const transcript = await this.context
      .conversation(this.spec.sessionId, this.spec.teammate.id)
      .catch((error: unknown) => {
        console.warn(`could not fetch the conversation of ${this.key}: ${errorMessage(error)}`)
        return [] as Transcript
      })
    this.saved = {
      accountId: this.spec.account.id,
      transcript,
      movedAt: moved.at,
      arrivedFrom: moved.from,
    }
    await this.persist()
  }

  /**
   * The first message of a new session that carries on the conversation: what
   * was said so far. `where`: what to say of the working directory, if anything.
   * Reads the target spec/account's endpoint limits directly so switching onto or off a
   * small-context endpoint picks the right transcript budget before attachHolding runs.
   */
  private async handoff(
    why: string,
    where: string | null = 'The working directory is exactly as the previous session left it.',
    target: Pick<ThreadSpec, 'teammate' | 'account'> = this.spec,
  ) {
    const transcript = [...(this.saved?.transcript ?? [])]
    let maxTranscript = TRANSCRIPT_CHARS
    if (target.teammate.harness === 'pi' && target.account.provider === 'endpoint') {
      const dir = accountDir(target.account)
      const endpoint = dir ? await readEndpoint(dir) : undefined
      const modelId = parseEndpointModel(target.teammate.model)?.model
      const ctx =
        endpoint && modelId
          ? (endpoint.limits?.[modelId]?.contextWindow ?? DEFAULT_ENDPOINT_CONTEXT_WINDOW)
          : DEFAULT_ENDPOINT_CONTEXT_WINDOW
      if (ctx <= 65_536) maxTranscript = 14_000
    }
    while (
      transcript.length > 1 &&
      transcript.reduce((n, t) => n + t.text.length + 10, 0) > maxTranscript
    )
      transcript.shift()
    const lines = transcript
      .map((t) => `${t.role === 'user' ? 'User' : 'You'}: ${t.text}`)
      .join('\n\n')
    const last = transcript.findLast((t) => t.role === 'user')
    // The latest request, kept whole (asked), may have left a transcript cut to its last
    // TRANSCRIPT_CHARS: a long message (pasted logs, say) followed by a few replies.
    const asked = this.saved?.asked
    const lost = asked && !transcript.some((t) => t.role === 'user' && t.text === asked)
    return [
      why,
      where,
      lines && `Conversation so far:\n\n${lines}`,
      heldSection(this.saved?.held),
      lost && `${LATEST_REQUEST}\n\n${asked}`,
      (last || lost) && `Continue with the latest request if it is not finished yet.`,
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  /**
   * A browser tool call starts the teammate's browser when it is not running: the browser relay
   * waits for it. Each call keeps it from being stopped as unused.
   */
  private browserUsed(toolName: string) {
    if (!this.runAs || !isBrowserTool(toolName)) return
    const profile = this.spec.browserProfile
    const target = profile
      ? { id: profile.id, name: profile.name, owner: 'profile' as const }
      : { id: this.spec.teammate.id, name: this.spec.teammate.name, owner: 'teammate' as const }
    if (this.browserStarting) return touchBrowser(target.id, Date.now(), target.owner)
    this.browserStarting = true
    const start = async () => {
      if (profile?.oneThreadAtATime)
        await exclusiveBrowsers.acquire(profile.id, this.spec.sessionId)
      await this.ensureProfileRelay?.()
      await ensureBrowser(target)
    }
    void start()
      .catch((error) => console.warn(`no browser for ${this.runAs}: ${errorMessage(error)}`))
      .finally(() => (this.browserStarting = false))
  }

  /**
   * A Claude Code thread whose transcript grew past TRANSCRIPT_ROTATE_BYTES starts on a new
   * session instead of resuming it: near a provider's hard context limit the whole turn would be
   * refused (a Gemini shell past 1M, say), where a fresh session carries Brigade's own history
   * and answers normally. The old transcript is kept aside, never deleted.
   */
  private async rotateOversizedTranscript() {
    if (this.spec.teammate.harness !== 'claude_code') return
    const resume = this.saved?.resume as { data?: { claudeSessionId?: unknown } } | undefined
    const sessionId = resume?.data?.claudeSessionId
    if (typeof sessionId !== 'string' || !sessionId) return
    const dir = claudeProjectDir(this.workDir)
    const file = join(dir, `${sessionId}.jsonl`)
    let size: number
    try {
      size = (await stat(file)).size
    } catch {
      return
    }
    if (size < TRANSCRIPT_ROTATE_BYTES) return
    const aside = `${file}.bak-${Date.now()}`
    await rename(file, aside).catch((error: unknown) =>
      console.warn(`thread ${this.spec.sessionId}: transcript not rotated: ${errorMessage(error)}`),
    )
    // Its subagents' files go with it, when Claude Code kept any.
    await rename(join(dir, sessionId), `${aside}-dir`).catch(() => undefined)
    if (this.saved) {
      const { resume: _dropped, ...rest } = this.saved
      this.saved = rest
      await this.persist()
    }
    console.warn(
      `thread ${this.spec.sessionId}: transcript ${Math.round(size / 1_048_576)} MB, rotated to ${aside}`,
    )
  }

  private async attach(): Promise<Live> {
    if (this.live) return this.live
    const account = this.spec.account
    if (account.provider !== 'antigravity') return this.attachHolding(account)
    // A Google account's session holds it from its preparation to its sandbox's end: a removal
    // waits for it, and refuses one that starts after it (holdAccount, cleanRemoved).
    const hold = holdAccount(account.id)
    try {
      refuseRemoved(account)
      return await this.attachHolding(account, hold.release)
    } catch (error) {
      hold.release()
      throw error
    }
  }

  private async attachHolding(account: AccountRef, release?: () => void): Promise<Live> {
    requirePiAccount(this.spec.teammate, account)
    const prepared = await prepare(this.workDir, account, this.spec.sessionId, this.runAs, {
      // A side chat's fork: in the home of the parent's Codex thread, which it forks.
      thread: codexThreadId(this.forkFrom ?? savedResume(this.saved, this.spec, account)),
    })
    const env: typeof prepared = {
      ...prepared,
      // The bridges' patches fork the parent's conversation into one of its own (sideStart).
      ...(this.forkFrom !== undefined ? SIDE_CHAT_ENV : {}),
      ...gitEnv(this.spec.git),
    }
    // On a cloud computer the teammate uses either its private browser or the thread's shared
    // browser profile. It starts at the first browser tool call (browserUsed), not with every turn.
    let browserError: string | undefined
    const sharedProfile = this.spec.browserProfile ?? null
    let browserTarget: number | { socket: string } | null = null
    let credentialBrowser: { port: number; tabsFile: string; runAs?: string } | undefined
    let mcpCacheTabsFile: string | undefined
    let hasProfileRelay = false
    let ensureProfileRelay: (() => Promise<void>) | undefined
    if (this.runAs) {
      if (sharedProfile) {
        try {
          const port = await browserPort(sharedProfile.id, 'profile')
          const preparedRelay = await prepareProfileRelay({
            profileId: sharedProfile.id,
            sessionId: this.spec.sessionId,
            teammateUser: this.runAs,
          })
          const relayUser = this.runAs
          const relaySession = this.spec.sessionId
          let relayStart: Promise<void> | undefined
          ensureProfileRelay = () => {
            if (!relayStart) {
              relayStart = startProfileRelay({
                profileId: sharedProfile.id,
                sessionId: relaySession,
                teammateUser: relayUser,
                chromePort: port,
                oneThreadAtATime: sharedProfile.oneThreadAtATime,
              }).then(
                () => undefined,
                (error) => {
                  relayStart = undefined
                  throw error
                },
              )
            }
            return relayStart
          }
          this.ensureProfileRelay = ensureProfileRelay
          hasProfileRelay = true
          browserTarget = { socket: preparedRelay.socketPath }
          mcpCacheTabsFile = threadTabsFile(this.runAs, this.spec.sessionId)
          credentialBrowser = {
            port,
            tabsFile: preparedRelay.tabsFile,
            runAs: preparedRelay.profileUser,
          }
        } catch (error) {
          browserError = errorMessage(error)
          console.warn(`no shared browser ${sharedProfile.id} for ${this.runAs}: ${browserError}`)
        }
      } else {
        const port = await browserPort(this.spec.teammate.id)
          .then(async (p) => {
            // In the thread's own network, its loopback is its own: the browser's port is bridged in.
            const net = await threadNet(this.spec.sessionId)
            if (net) await bridgeBrowser(net, this.runAs!)
            return p
          })
          .catch((error) => {
            browserError = errorMessage(error)
            console.warn(`no browser for ${this.runAs}: ${browserError}`)
            return null
          })
        if (port !== null) {
          browserTarget = port
          mcpCacheTabsFile = threadTabsFile(this.runAs, this.spec.sessionId)
          credentialBrowser = { port, tabsFile: mcpCacheTabsFile }
        }
      }
    }
    const tabsFile = mcpCacheTabsFile
    const libraryDir = await this.context.libraryDir(this.spec.teammate.id)
    // Memory loads through the harness's own instruction file: each memory's core, and its
    // topics as files beside it, read when the work touches them.
    const memory = threadMemory(
      this.spec,
      this.context.memoryFor(this.spec.teammate.id),
      this.workDir,
    )
    this.loaded = memoryKeys(memory)
    // A side chat works in its parent's folder: the instructions, memory and skills there are its
    // parent's, which it keeps, and writes only where they are missing (writeInstructions' keep).
    const side = !!this.spec.side
    const computer = this.computerUse()
    const text = instructions(
      this.spec,
      memory,
      libraryDir,
      browserTarget
        ? { ready: true }
        : { ready: false, ...(browserError ? { error: browserError } : {}) },
      Boolean(computer),
    )
    const wrote = await writeInstructions(this.workDir, this.spec, text, this.runAs, side).catch(
      (error) => {
        console.warn(`could not write instructions: ${errorMessage(error)}`)
        return true
      },
    )
    // Skills through the harness's own skills folder: Brigade's, then the workspace's.
    const skills = [...builtinSkills(this.spec, libraryDir), ...(this.spec.skills ?? [])]
    if (!side || wrote) {
      await writeMemoryFiles(this.workDir, threadTopicFiles(memory, this.spec), this.runAs).catch(
        (error) => console.warn(`could not write memory topics: ${errorMessage(error)}`),
      )
      await writeSkills(this.workDir, this.spec, skills, this.context.skillFile, this.runAs).catch(
        (error) => console.warn(`could not write skills: ${errorMessage(error)}`),
      )
    }
    const onPi = this.spec.teammate.harness === 'pi'
    const credentials = new ThreadCredentials({
      sessionId: this.spec.sessionId,
      request: this.requestCredential,
      ...(this.runAs ? { runAs: this.runAs } : {}),
      ...(credentialBrowser ? { browser: credentialBrowser } : {}),
      readFile: (file) => this.readFile(file, 1024 * 1024, 'A secret file'),
    })
    // For Codex (which has no bridge-level `lazy` flag for stdio MCP), route browser MCP through
    // the runner's single shared HTTP hub so turns that never browse spawn zero browser-relay
    // processes. Falls back transparently to stdio when an older thread helper lacks `browser-mcp`.
    let browserMcpReg: BrowserMcpRegistration | undefined
    let browserMcpConfig: Record<string, unknown> | undefined
    if (browserTarget && tabsFile) {
      if (onPi) {
        browserMcpConfig = await piMcpServer(
          browserMcpServer(browserTarget, tabsFile),
          this.runAs,
          this.spec.sessionId,
        )
      } else if (this.runAs && this.spec.teammate.harness === 'codex') {
        const stdioServer = browserMcpServer(browserTarget, tabsFile)
        const browserMcpCacheDir = join(dirname(this.stateFile), 'browser-mcp')
        try {
          const net = await threadNet(this.spec.sessionId)
          const hubPort = await browserMcpHub.port(browserMcpCacheDir)
          const bridged = net ? await bridgeBrowserMcp(net, this.runAs, hubPort) : true
          if (bridged) {
            const runAs = this.runAs
            const relayEnv = { ...env, HOME: teammateHome(runAs) }
            const relayEnsure = ensureProfileRelay
            browserMcpReg = await browserMcpHub.register({
              cacheDir: browserMcpCacheDir,
              tokenKey: this.key,
              identity: [
                stdioServer.command,
                stdioServer.args[0],
                stdioServer.args[stdioServer.args.length - 1],
                typeof browserTarget === 'number' ? 'direct' : 'socket',
              ],
              ...(relayEnsure ? { beforeStart: relayEnsure } : {}),
              spawn: async () => {
                const { file, args } = asTeammate(runAs, net)
                return spawn(file, [...args, stdioServer.command, ...stdioServer.args], {
                  cwd: '/',
                  env: relayEnv,
                  stdio: ['pipe', 'pipe', 'pipe'],
                  detached: true,
                })
              },
              stop: (child) => {
                try {
                  child.stdin?.end()
                } catch {}
                const timer = setTimeout(() => {
                  if (child.exitCode === null && child.pid) void stopGroup(child.pid, runAs)
                }, 2_000)
                timer.unref?.()
              },
            })
            browserMcpConfig = { url: browserMcpReg.url }
          } else {
            browserMcpConfig = stdioServer
          }
        } catch (error) {
          console.warn(
            `browser MCP hub unavailable for ${this.runAs}, falling back to stdio: ${errorMessage(error)}`,
          )
          browserMcpConfig = stdioServer
        }
      } else {
        browserMcpConfig = browserMcpServer(browserTarget, tabsFile, {
          lazy:
            this.spec.teammate.harness !== 'codex' && this.spec.teammate.harness !== 'antigravity',
        })
      }
    }
    const piEndpoint = onPi ? await endpointOf(account) : undefined
    const endpointModelId = parseEndpointModel(this.spec.teammate.model)?.model
    const endpointContextWindow =
      piEndpoint && endpointModelId
        ? (piEndpoint.limits?.[endpointModelId]?.contextWindow ?? DEFAULT_ENDPOINT_CONTEXT_WINDOW)
        : undefined
    this.outputCapChars =
      endpointContextWindow !== undefined && endpointContextWindow <= 65_536
        ? SMALL_CONTEXT_TOOL_OUTPUT_MAX_CHARS
        : DEFAULT_TOOL_OUTPUT_MAX_CHARS
    const { agent, tools, specs, apps, made, model } = createAgent(
      this.spec,
      (call) => this.callWithFiles(call),
      credentials,
      {
        ...localMcp({
          harness: this.spec.teammate.harness,
          source: account.source,
          env,
          runAs: this.runAs,
        }).mcpServers,
        ...(browserMcpConfig ? { browser: browserMcpConfig } : {}),
      },
      {
        access: this.spec.library,
        folders: this.spec.libraryFolders,
        libraryDir,
        call: this.context.callLibrary,
        readFile: (file) => this.readFile(file),
        stageFile: (file) => this.stageFile(file, LIBRARY_FILE_MAX, 'Files saved to the library'),
        listFiles: (folder) => listAs(resolvePath(this.workDir, folder), this.runAs),
        renderDesign: (folder, options) =>
          renderDesign(resolvePath(this.workDir, folder), this.runAs, options),
        tools: this.spec.tools,
        ...(this.context.fetchLibrary
          ? {
              fetchFile: (path: string) => this.context.fetchLibrary!(this.spec.teammate.id, path),
            }
          : {}),
        widgets: {
          check: (input) =>
            checkWidget(
              {
                ...input,
                ...(input.file ? { file: resolvePath(this.workDir, input.file) } : {}),
                out: join(this.workDir, '.widget-shots'),
                name: `widget-${randomBytes(4).toString('hex')}`,
              },
              this.runAs,
            ),
          readFile: (file, max, what) => this.readFile(file, max, what),
          upload: (name, bytes) =>
            this.context.uploadFile({
              sessionId: this.spec.sessionId,
              teammateId: this.spec.teammate.id,
              name,
              bytes,
            }),
        },
      },
      async (request) => {
        const result = await checkout({
          // The latest spec: its git token is the freshest.
          spec: this.spec,
          workDir: this.workDir,
          request,
          bundles: this.context.bundles,
          ...(this.runAs ? { runAs: this.runAs } : {}),
        })
        // On a member's machine, the member's .env and the like, from their own clone.
        const copied = this.runAs
          ? []
          : await copyIncluded(result.directory, request.repository).catch(() => [])
        return copied.length
          ? {
              ...result,
              copied,
              copiedNote: `From the member's own clone, as the repository's .worktreeinclude says: ${copied.join(', ')}. They are theirs: keep them out of commits.`,
            }
          : result
      },
      async (call) =>
        reportWithFiles(
          await this.subthreadBranches(this.reportsWhenDone(await this.themeFileCall(call))),
          {
            read: (file, max) =>
              this.readFile(
                file,
                max,
                call.operation.name === 'start_child'
                  ? 'Files for a sub-thread'
                  : 'Files sent with a report',
              ),
            upload: (name, bytes) =>
              this.context.uploadFile({
                sessionId: this.spec.sessionId,
                teammateId: this.spec.teammate.id,
                name,
                bytes,
              }),
            send: this.context.callSchedule,
          },
        ),
      this.context.preview,
      this.context.devices,
      this.spec.imageAccount ? (input, signal) => this.makeImage(input, signal) : undefined,
      computer,
      computer
        ? WINDOWS
          ? this.windowsDesktop()
          : this.macDesktop(computer)
        : this.cloudDesktop(),
      this.context.machine,
      this.arrivals,
      (call) => this.openAsk(call),
      onPi
        ? {
            instructions: text,
            skills: piSkills(this.workDir, skills),
            pi: await loadPi(),
            endpoint: piEndpoint,
            outputGuard: {
              workDir: this.workDir,
              ...(this.runAs ? { runAs: this.runAs } : {}),
              maxChars: this.outputCapChars,
            },
          }
        : undefined,
      // Its latest spec's: an agent kept across turns sees a flag changed since it was made.
      () => this.spec.closedApps,
      WINDOWS && !CLOUD && !this.runAs ? this.workDir : undefined,
    )
    const adopt = await this.takeHandedOver(account, browserMcpReg?.url)
    const sandbox = createLocalSandboxSession({
      id: this.key,
      workingDirectory: this.workDir,
      port: await freePort(),
      // The runner, not Claude Code, asks for a reply the turn did not give (ReplyWatch). After
      // each turn, Claude Code guesses the person's next message where the thread wants it.
      env:
        this.spec.teammate.harness === 'codex' ||
        this.spec.teammate.harness === 'pi' ||
        this.spec.teammate.harness === 'antigravity'
          ? env
          : {
              ...env,
              ...terminalTools(tools),
              // Claude Code's own schedules, memory and the like are off (claude-settings.ts).
              // Also protect global CLI config dirs on member machines and enforce no-authoring
              // guardrails for [role:read-only] governance roles (supervisor / reviewer).
              ...claudeSettingsEnv({
                protectConfig: !CLOUD,
                protectWrites: !CLOUD,
                protectWorktrees: WINDOWS && !CLOUD && !this.runAs,
                readOnly: isReadOnlyRole(this.spec.teammate.instructions),
              }),
              // A shell model's window is Claude Code's to learn here (context-window.ts): without
              // it, a Gemini shell never compacted and went past its 1M limit.
              ...(autoCompactWindow(this.spec.teammate.model)
                ? {
                    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(
                      autoCompactWindow(this.spec.teammate.model),
                    ),
                  }
                : {}),
              ...(this.spec.suggestions ? { BRIGADE_PROMPT_SUGGESTIONS: '1' } : {}),
            },
      ...(this.runAs ? { runAs: this.runAs, thread: this.spec.sessionId } : {}),
      // Pi's adapter runs bash in it (its file tools): dash, Ubuntu's sh, refuses that.
      ...(this.spec.teammate.harness === 'pi' ? { shell: 'bash' as const } : {}),
      ...(await relayedSandbox(account, this.spec.teammate.harness, this.runAs)),
      // The harness the runner before handed over, which this session attaches to: stopped with it.
      ...(adopt.length ? { adopt } : {}),
    })
    if (release || hasProfileRelay || browserMcpReg) {
      const destroy = sandbox.destroy.bind(sandbox)
      const relayUser = hasProfileRelay ? this.runAs : undefined
      const relaySession = this.spec.sessionId
      const mcpReg = browserMcpReg
      const clearEnsure = ensureProfileRelay
      // Its own object (createLocalSandboxSession), whose type says its methods are read-only.
      ;(sandbox as unknown as { destroy: () => Promise<void> }).destroy = async () => {
        try {
          return await destroy()
        } finally {
          release?.()
          mcpReg?.dispose()
          if (clearEnsure && this.ensureProfileRelay === clearEnsure)
            this.ensureProfileRelay = undefined
          if (relayUser) await stopProfileRelay(relaySession, relayUser).catch(() => undefined)
        }
      }
    }
    await this.rotateOversizedTranscript()
    const saved = this.forkFrom ?? savedResume(this.saved, this.spec, account)
    const resume = saved
      ? withTools(
          this.spec.teammate.harness === 'antigravity' ? antigravityResume(saved) : saved,
          tools,
        )
      : undefined
    let session: HarnessAgentSession
    try {
      session = await agent.createSession({
        sessionId: this.key,
        sandboxSession: sandbox,
        ...(resume ? { resumeFrom: resume as never } : {}),
      })
    } catch (error) {
      browserMcpReg?.dispose()
      throw error
    }
    // A Google account removed while the session started (account.remove): it does not go on.
    if (account.provider === 'antigravity' && isRemoved(account.id)) {
      await session.destroy().catch(() => undefined)
      await sandbox.destroy()
      refuseRemoved(account)
    }
    sandbox.dropAdopted()
    return this.begin(
      {
        agent,
        session,
        sandbox,
        account,
        credentials,
        ...(!this.runAs && env.CODEX_HOME && account.source === 'machine'
          ? { codexHome: env.CODEX_HOME }
          : {}),
        harness: this.spec.teammate.harness,
        made,
        ...(model ? { model } : {}),
        ...(browserMcpReg ? { browserMcpUrl: browserMcpReg.url } : {}),
      },
      specs,
      resume,
      apps,
    )
  }

  /** The session started, resuming `resume` if any, with tools as `specs` defines them. */
  private begin(
    live: Omit<Live, 'tools'>,
    specs: ToolSpec[],
    resume: unknown,
    apps: ReadonlySet<string> = new Set(),
  ): Live {
    this.frozen = frozenMidRun(resume)
    // Claude Code and Codex keep stale tool definitions in a resumed conversation (tool-changes.ts):
    // those changed since go in the next message. Pi sends fresh active tool definitions on every
    // request, and Antigravity serves fresh definitions via brigade_tools, so neither needs it.
    const cachesTools = live.harness !== 'pi' && live.harness !== 'antigravity'
    const known = cachesTools && resume ? this.saved?.tools : undefined
    const unsure = cachesTools && !!resume && !known
    const digests = toolDigests(specs)
    this.live = {
      ...live,
      tools: {
        digests,
        changed: !cachesTools
          ? []
          : unsure
            ? toolsOfUnknownAge(specs, apps)
            : changedTools(known, specs),
        ...(unsure ? { unsure } : {}),
      },
    }
    this.saved = {
      transcript: [],
      ...this.saved,
      accountId: live.account.id,
      // Recorded once the turn that tells them ran (run), for a conversation that may not have them.
      ...(resume && cachesTools ? {} : { tools: digests }),
    }
    return this.live
  }

  /** Max characters for a single tool result before spooling to `.brigade-tool-outputs/`. */
  private outputCapChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS

  /**
   * A connector call that sends files (an email's attachments, a Drive upload, a file an MCP
   * App gets a link to): the teammate names them by path, a list or a single one; they go to
   * the bucket first, and the call carries their ids in the same shape.
   */
  private async callWithFiles(call: Parameters<ConnectorCaller>[0]) {
    const operation = this.spec.connectors
      .find((c) => c.connectionId === call.connectionId)
      ?.operations.find((o) => o.name === call.operation)
    const input = call.input as Record<string, unknown> | null
    const sent = await withUploads(input, filesFieldsOf(operation), async (file) =>
      this.context.uploadFile({
        sessionId: this.spec.sessionId,
        teammateId: this.spec.teammate.id,
        name: basename(file),
        bytes: await this.readFile(file, ATTACHMENT_MAX, 'Files sent with a call'),
      }),
    )
    const output = await this.callConnector(sent === input ? call : { ...call, input: sent })
    // Spool oversized App results only on Pi (including small-context endpoints) and Antigravity;
    // Claude Code and Codex keep raw results without forcing an extra file read.
    const harness = this.spec.teammate.harness
    if (harness !== 'pi' && harness !== 'antigravity') return output
    return capToolOutput(output, {
      workDir: this.workDir,
      ...(this.runAs ? { runAs: this.runAs } : {}),
      toolName: call.toolName,
      maxChars: this.outputCapChars,
    })
  }

  /**
   * A file the teammate names, read as it sees it: as its user, and from its thread's own
   * /tmp in the thread's namespaces (thread-net.ts, readCommand). Relative to its folder.
   */
  private async readFile(file: string, max?: number, what?: string) {
    const net = this.runAs ? await threadNet(this.spec.sessionId) : null
    return readAs(
      resolvePath(this.workDir, file),
      this.runAs,
      max,
      what,
      net?.isolated ? net.thread : undefined,
    )
  }

  /**
   * A file the teammate names, read as readFile reads it but staged on this computer as it
   * comes, never held whole: sent from there as it streams (uploads.ts).
   */
  private async stageFile(file: string, max: number, what: string) {
    // On Windows Node reads it itself: spawning a POSIX head rested on the Git for Windows on the
    // runner's PATH, and a machine whose PATH fronted another msys tree could not load it at all
    // (0xC0000142), refusing every save to the library. Elsewhere head reads it as the teammate's
    // user, which Node here cannot.
    if (process.platform === 'win32') {
      const at = resolvePath(this.workDir, file)
      // Opened inside stageStream, once its staging folder exists: this stream emits 'error'
      // on a later turn when the file is missing, and making it before the awaited folder
      // left that error without a listener (a missing file stopped the whole runner).
      try {
        return await stageStream(() => createReadStream(at, { end: max }), max, what)
      } catch (error) {
        throw new Error(`Could not read ${file}: ${errorMessage(error)}`)
      }
    }
    const net = this.runAs ? await threadNet(this.spec.sessionId) : null
    const [command, args] = readCommand(
      resolvePath(this.workDir, file),
      max,
      this.runAs,
      net?.isolated ? net.thread : undefined,
    )
    const child = spawn(command, args, { cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString()
    })
    const exited = new Promise<number | null>((done) => {
      child.on('close', done)
      child.on('error', (error) => {
        stderr ||= error.message
        done(null)
      })
    })
    try {
      const staged = await stageStream(child.stdout, max, what)
      const code = await exited
      if (code !== 0) {
        await rm(staged.path, { force: true })
        throw new Error(`Could not read ${file}: ${stderr.trim() || `it ended with ${code}`}`)
      }
      return staged
    } catch (error) {
      child.kill()
      throw error
    }
  }

  /** After a failure: save what can be saved, so the next message starts clean. */
  private async drop() {
    const live = this.live
    await this.park().catch(async () => {
      await live?.session.destroy().catch(() => undefined)
      await live?.sandbox.destroy()
      // Its process gone without a stop (the memory guard killed it, it crashed) before any
      // stop kept the conversation: the next session continues what the harness wrote of it,
      // as after a restart (recover), rather than start a new one without it.
      const resume = this.saved?.resume ?? resumable(this.spec.teammate.harness, undefined)
      if (this.saved && resume && this.saved.resume !== resume) {
        this.saved.resume = resume
        await this.persist()
      }
    })
  }

  /**
   * A side chat's parent's saved state on this computer (sideStart): the same teammate's, named as
   * that thread names it (the thread alone for its starting teammate).
   */
  private async parentState(spec: ThreadSpec): Promise<SavedState | undefined> {
    if (!spec.side) return undefined
    const { parentId, starter } = spec.side
    const key = starter ? parentId : `${parentId}-${spec.teammate.id}`
    return readFile(join(dirname(this.stateFile), `${key}.json`), 'utf8').then(
      (text) => {
        const parsed = JSON.parse(text) as SavedState
        return parsed.accountId ? parsed : undefined
      },
      () => undefined,
    )
  }

  private async load(requireState = false) {
    if (this.saved) return
    const read = await readFile(this.stateFile, 'utf8').then(
      (text) => {
        const parsed = JSON.parse(text) as SavedState & { type?: string }
        // State written before accounts existed held only the resume payload.
        return parsed.accountId
          ? parsed
          : { accountId: this.spec.account.id, resume: parsed, transcript: [] }
      },
      (error: unknown) => {
        // A reply must not be confirmed before the original ask can be checked.
        if (requireState) throw error
        return undefined
      },
    )
    // Loaded meanwhile by another caller (a decision's settleHeld beside a turn): theirs stands,
    // with any change made to it since.
    if (this.saved) return
    this.saved = read
    for (const { toolCallId, ...call } of [
      ...(this.saved?.waiting ?? []),
      ...(this.saved?.handedOver?.calls ?? []),
    ])
      if (!this.toolCalls.has(toolCallId)) this.toolCalls.set(toolCallId, call)
    for (const [id, text] of this.saved?.handedOver?.texts ?? []) this.texts.set(id, text)
    for (const [raw, id] of this.saved?.handedOver?.textIds ?? []) this.textIds.set(raw, id)
    for (const [id, text] of this.saved?.handedOver?.reasoning ?? []) this.reasoning.set(id, text)
    for (const { approvalId, ...call } of this.saved?.approvals ?? [])
      if (!this.approvals.has(approvalId)) this.approvals.set(approvalId, call)
  }

  /**
   * Save the state as it is now. Writes go in order, each whole: a stop
   * without warning leaves the previous state or this one, never half of each.
   */
  private persist() {
    if (!this.saved) return Promise.resolve()
    // Readable by a runner from before this one too, should it be rolled back (closed-turn.ts).
    const text = JSON.stringify({
      ...this.saved,
      resume: readableByOlderRunners(this.saved.resume),
    })
    const write = async () => {
      await mkdir(dirname(this.stateFile), { recursive: true, mode: 0o700 })
      const temp = `${this.stateFile}.${randomUUID()}.tmp`
      await writeFile(temp, text, { mode: 0o600 })
      await rename(temp, this.stateFile)
    }
    const saved = this.saving.then(write, write)
    this.saving = saved.catch(() => undefined)
    return saved
  }

  /**
   * A call whose tool said it still waits for a person (the connection dropped while it waited):
   * kept, for a new session to be told it (handoff). Its tool and input are its start's.
   */
  private noteHeld(event: AgentEvent) {
    if (event.type === 'tool.started') {
      this.started.set(event.toolCallId, { toolName: event.toolName, input: event.input })
      return
    }
    if (event.type !== 'tool.finished') return
    const call = this.started.get(event.toolCallId)
    this.started.delete(event.toolCallId)
    const ticketId = call && event.isError ? stillWaiting(event.output) : undefined
    if (!call || !ticketId) return
    if (!this.saved) this.saved = { accountId: this.spec.account.id, transcript: [] }
    this.saved.held = keepHeld(this.saved.held, {
      toolCallId: event.toolCallId,
      toolName: call.toolName,
      input: call.input,
      at: event.at,
      ticketId,
    })
    void this.persist().catch((error) =>
      console.warn(`could not save thread state: ${errorMessage(error)}`),
    )
  }

  /**
   * A person decided a held call's ticket (thread.settle): its note goes, and the thread's
   * message with the decision says what to do now (a credential's approval asks for the call
   * again, which the note would forbid).
   */
  async settleHeld(ticketId: string) {
    await this.load()
    if (!this.saved) return
    const left = (this.saved.held ?? []).filter((h) => h.ticketId !== ticketId)
    if (left.length) this.saved.held = left
    else delete this.saved.held
    // Written even when the note was gone already: a decision sent again after a write that
    // failed finds it gone from memory, still on disk, where a restart would read it back.
    await this.persist()
  }

  private remember(role: 'user' | 'assistant', text: string) {
    if (!this.saved) this.saved = { accountId: this.spec.account.id, transcript: [] }
    const transcript = [...this.saved.transcript, { role, text }]
    while (transcript.length > 1 && JSON.stringify(transcript).length > TRANSCRIPT_CHARS)
      transcript.shift()
    this.saved.transcript = transcript
  }

  private emit(event: DistributiveOmit<AgentEvent, 'at'>) {
    const stamped = { ...event, at: new Date().toISOString() } as AgentEvent
    this.noteBackground(stamped)
    this.outbox.send(stamped)
  }

  /**
   * An event as it goes out, with the turn's tool stats (for the harness benchmark): each finished
   * tool call counts, the harness's own as much as the runner's, and the turn's end says how many
   * went out before it, held ones (a done block's call) included.
   */
  private out(event: AgentEvent) {
    // Tracked as events go out, held ones included: a done block's call and Codex's asks finish
    // through the outbox, never through the turn's mapper.
    if (event.type === 'tool.started') this.openCalls.add(event.toolCallId)
    if (event.type === 'tool.finished') this.openCalls.delete(event.toolCallId)
    if (event.type === 'tool.finished') {
      this.toolStats.calls++
      if (event.isError) this.toolStats.errors++
    }
    this.emitEvent(
      event.type === 'turn.completed'
        ? { ...event, toolCalls: this.toolStats.calls, toolErrors: this.toolStats.errors }
        : event,
    )
  }

  /** What the turn runs in the background now, from its events (background.ts). */
  private noteBackground(event: AgentEvent) {
    const background = backgroundTasks(event)
    if (background) {
      // The last of its work ended: what it reports may take a while to come (staleWait).
      if (background.length === 0 && this.background.length > 0) this.quietSince = Date.now()
      this.background = background
    }
    const waiting = backgroundWait(event)
    if (waiting !== undefined)
      this.waitingSince = waiting ? (this.waitingSince ?? Date.now()) : undefined
    if (event.type === 'turn.completed' || event.type === 'error') {
      this.background = []
      this.waitingSince = undefined
      this.quietSince = undefined
      this.steeredPending = false
    }
  }

  /** A child's report waits for the teammate's own sub-agents (reportWaitsFor). */
  /**
   * theme_add_file names a file of the teammate's: read as the teammate sees it, it goes to the
   * bucket first, and the call names the upload (docs/themes.md).
   */
  private async themeFileCall(
    call: Parameters<ScheduleCaller>[0],
  ): Promise<Parameters<ScheduleCaller>[0]> {
    const { operation } = call
    if (operation.name !== 'theme_add_file' || operation.upload) return call
    const upload = this.context.uploadThemeFile
    if (!upload) throw new Error("This computer's Brigade cannot send theme files yet.")
    const staged = await this.stageFile(operation.path, THEME_LIMITS.fileBytes, 'Theme files')
    try {
      const id = await upload({
        sessionId: this.spec.sessionId,
        teammateId: this.spec.teammate.id,
        name: basename(operation.path),
        file: staged,
      })
      return { ...call, operation: { ...operation, upload: { id } } }
    } finally {
      await rm(staged.path, { force: true })
    }
  }

  /**
   * A sub-thread's branches (start_child's `repos`), pushed to GitHub before it starts, so that it
   * finds them wherever it runs (docs/sub-threads.md). One that cannot be (uncommitted changes, a
   * branch nowhere) refuses the call, saying why.
   */
  private async subthreadBranches(call: Parameters<ScheduleCaller>[0]) {
    const { operation } = call
    if (operation.name !== 'start_child' || !operation.repos?.length) return call
    for (const repo of operation.repos)
      await pushForSubthread({
        spec: this.spec,
        workDir: this.workDir,
        ...(this.runAs ? { runAs: this.runAs } : {}),
        repository: repo.repository,
        branch: repo.branch,
      })
    return call
  }

  private reportsWhenDone(call: Parameters<ScheduleCaller>[0]) {
    const waits = call.operation.name === 'report' ? reportWaitsFor(this.background) : undefined
    if (waits) throw new Error(waits)
    return call
  }

  /**
   * The turn is over. With an ask set aside still open, the teammate still waits on the person.
   * An answer kept for a decision and not given yet counts too: a runner that stops before
   * giving it finds the thread in progress, and gives it then (Threads.pickUp).
   */
  private completed(finishReason: string) {
    this.emit({
      type: 'turn.completed',
      finishReason,
      ...(this.saved?.later?.length ? { waiting: true } : {}),
      // Its tool stats are set as it goes out (out), after the calls sent before it.
    })
  }
}

/**
 * The working directory and harness environment for an account: on a cloud
 * computer the teammate's own Linux user, home and private config directory.
 */
async function prepare(
  workDir: string,
  account: AccountRef,
  sessionId: string,
  runAs?: string,
  /**
   * The machine's own Codex login: the Codex thread the session resumes, whose home it keeps
   * (machineCodexEnv), or the home to run in, as the thread's running session does (sideReply).
   */
  codex: { thread?: string } | { home: string | undefined } = {},
) {
  if (!runAs) {
    await mkdir(workDir, { recursive: true })
    const codexHome =
      account.provider === 'codex' && account.source === 'machine'
        ? 'home' in codex
          ? codex.home
          : await machineCodexEnv(codex.thread)
        : undefined
    return harnessEnv({
      ...accountEnv(account),
      ...codexHomeEnv(codexHome),
      ...(account.provider === 'antigravity'
        ? await antigravityEnv({ account, accountDir: accountDir(account), home: homedir() })
        : {}),
      COMPOSE_PROJECT_NAME: composeProject(sessionId),
    })
  }
  await ensureUser(runAs)
  await execFileAsync('sudo', ['-n', '-u', runAs, 'mkdir', '-p', workDir], { cwd: '/' })
  // An OpenRouter key: Pi reads it in the runner (pi.ts), so nothing of the account goes to the
  // teammate, neither a linked folder nor its key.
  if (account.provider === 'openrouter' || account.provider === 'endpoint') {
    if (account.source !== 'brigade')
      throw new Error('Only accounts signed in through Brigade can run on a cloud computer')
    return harnessEnv({
      ...(await containerEnv(runAs, sessionId)),
      HOME: teammateHome(runAs),
      USER: runAs,
      LOGNAME: runAs,
    })
  }
  if (account.provider === 'antigravity') {
    // No shared bridge nor linked config folder: its login is copied into the teammate's own.
    if (account.source !== 'brigade')
      throw new Error('Only accounts signed in through Brigade can run on a cloud computer')
    const home = teammateHome(runAs)
    return harnessEnv({
      ...(await antigravityEnv({ account, accountDir: accountDir(account), home, runAs })),
      ...(await containerEnv(runAs, sessionId)),
      HOME: home,
      USER: runAs,
      LOGNAME: runAs,
    })
  }
  // Its bridge from the copy all teammates share, else installed in its home as before.
  await useSharedBridge(runAs, account.provider === 'codex' ? 'codex' : 'claude-code')
  const home = teammateHome(runAs)
  return harnessEnv({
    ...(await linkAccount(runAs, account)),
    ...accountToken(account),
    ...(await containerEnv(runAs, sessionId)),
    HOME: home,
    USER: runAs,
    LOGNAME: runAs,
  })
}

/**
 * A sandbox's setup for AI included's account under Claude Code or Codex (harness/included.ts):
 * its relay, and on a cloud computer the harness's bridge (prepare installs none for an OpenRouter
 * account) and the tunnel into the thread's network. Nothing for any other account or harness.
 */
async function relayedSandbox(account: AccountRef, harness: string, runAs?: string) {
  const relayed = relayedHarness(account, harness)
  if (!relayed) return {}
  if (runAs) await useSharedBridge(runAs, relayed === 'codex' ? 'codex' : 'claude-code')
  return { setup: includedSetup(relayed, runAs ? teammateHome(runAs) : undefined) }
}

/** Most a teammate saves to the library in one call. */
const READ_MAX = 10 * 1024 * 1024

/** Read a file as the teammate's user (or as this user on a member's machine), up to `max` bytes. */
async function readAs(
  file: string,
  runAs?: string,
  max = READ_MAX,
  what = 'Files saved to the library',
  /** Its thread, when it has namespaces of its own: its /tmp is read in them (readCommand). */
  thread?: string,
): Promise<Buffer> {
  // As stageFile: on Windows Node reads it, where head could not load (0xC0000142) and no
  // teammate user has to be borrowed; elsewhere head reads it as that user.
  if (process.platform === 'win32') {
    const bytes = await readFile(file).catch((error: unknown) => {
      throw new Error(`Could not read ${file}: ${errorMessage(error)}`)
    })
    if (bytes.byteLength > max)
      throw new Error(`${what} can be up to ${Math.round(max / (1024 * 1024))} MB`)
    return bytes
  }
  const [command, args] = readCommand(file, max, runAs, thread)
  const { stdout } = await execFileAsync(command, args, {
    cwd: '/',
    encoding: 'buffer',
    maxBuffer: max + 1024,
  }).catch((error: unknown) => {
    throw new Error(`Could not read ${file}: ${errorMessage(error)}`)
  })
  if (stdout.byteLength > max)
    throw new Error(`${what} can be up to ${Math.round(max / (1024 * 1024))} MB`)
  return stdout
}

const SHOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  `design-shot${extname(fileURLToPath(import.meta.url))}`,
)

/**
 * Render a design with the computer's Chrome, as the teammate: screenshots
 * next to its folder (in `.design-shots/<name>`), and the errors its page logged.
 */
async function renderDesign(
  folder: string,
  runAs: string | undefined,
  options: { viewports?: string[]; shots?: boolean; thumbnail?: boolean },
): Promise<ShotResult> {
  const dir = folder.replace(WINDOWS ? /[\\/]+$/ : /\/+$/, '')
  const input = JSON.stringify({
    folder: dir,
    out: join(dirname(dir), '.design-shots', basename(dir)),
    ...options,
  })
  const args = [SHOT, input]
  const { stdout } = await execFileAsync(
    runAs ? 'sudo' : process.execPath,
    runAs ? ['-n', '-u', runAs, process.execPath, ...args] : args,
    { cwd: '/', timeout: 180_000, maxBuffer: 1024 * 1024 },
  ).catch((error: { stderr?: string } & Error) => {
    throw new Error(
      `Could not render the design: ${(error.stderr || errorMessage(error)).trim().slice(0, 1000)}`,
    )
  })
  return JSON.parse(stdout) as ShotResult
}

const WIDGET_CHECK = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  `widget-check${extname(fileURLToPath(import.meta.url))}`,
)

/** Check a widget with the computer's Chrome, as the teammate (widget-check.ts). */
async function checkWidget(input: WidgetCheckInput, runAs?: string): Promise<WidgetCheckResult> {
  const args = [WIDGET_CHECK, JSON.stringify(input)]
  const { stdout } = await execFileAsync(
    runAs ? 'sudo' : process.execPath,
    runAs ? ['-n', '-u', runAs, process.execPath, ...args] : args,
    { cwd: '/', timeout: 120_000, maxBuffer: 1024 * 1024 },
  ).catch((error: { stderr?: string } & Error) => {
    throw new Error(
      `Could not check the widget: ${(error.stderr || errorMessage(error)).trim().slice(0, 1000)}`,
    )
  })
  return JSON.parse(stdout) as WidgetCheckResult
}

/** The files under a folder, as the teammate on a cloud computer: paths relative to it. */
async function listAs(folder: string, runAs?: string): Promise<string[]> {
  const dir = folder.replace(WINDOWS ? /[\\/]+$/ : /\/+$/, '')
  const args = [dir, '-type', 'f', '-print0']
  const { stdout } = await execFileAsync(
    runAs ? 'sudo' : 'find',
    runAs ? ['-n', '-u', runAs, 'find', ...args] : args,
    { cwd: '/', maxBuffer: 4 * 1024 * 1024 },
  ).catch((error: unknown) => {
    throw new Error(`Could not read the folder ${folder}: ${errorMessage(error)}`)
  })
  return stdout
    .split('\0')
    .filter((p) => p.startsWith(`${dir}/`))
    .map((p) => p.slice(dir.length + 1))
    .sort()
}

/** A path a teammate names, from its folder. On Windows, C:\…, Git Bash's /c/… or relative. */
const resolvePath = (workDir: string, file: string) =>
  WINDOWS ? toNative(file, workDir) : file.startsWith('/') ? file : join(workDir, file)

/**
 * One short harness run outside any thread, with no tools: a prompt in, its
 * final text out. Used to take memory from a thread that went quiet, to name a
 * new one, and to write a new project's brief from its website.
 */
export async function runOnce(input: {
  /** A thread's spec, or for a run of no thread an id to name it by, the account and harness. */
  spec: Pick<ThreadSpec, 'sessionId' | 'account'> & {
    teammate: Pick<ThreadSpec['teammate'], 'harness' | 'model'>
  }
  /**
   * Not even the harness's built-in tools (reading files, search): for a prompt
   * that holds text from outside, such as a website, which could ask for them.
   */
  noTools?: boolean
  workDir: string
  runAs?: string
  prompt: string
  signal: AbortSignal
  /** Instead of the teammate's model. */
  model?: string
  /** Names the run's session and sandbox, after the thread's id. */
  purpose?: string
  /** What the run is for, and the thread, when it is one's: its usage is reported (usage.ts). */
  usage: { kind: UsageRunKind; sessionId?: string; teammateId?: string }
}): Promise<string> {
  const { spec, workDir, runAs, purpose = 'memory' } = input
  requirePiAccount(spec.teammate, spec.account)
  // A Google account is held for the run (a removal waits for it, and stops it).
  if (spec.account.provider !== 'antigravity') return runHolding(input, input.signal)
  const hold = holdAccount(spec.account.id)
  try {
    refuseRemoved(spec.account)
    return await runHolding(input, AbortSignal.any([input.signal, hold.signal]))
  } finally {
    hold.release()
  }
}

async function runHolding(input: Parameters<typeof runOnce>[0], signal: AbortSignal) {
  const { spec, workDir, runAs, purpose = 'memory' } = input
  const env = {
    ...(await prepare(workDir, spec.account, spec.sessionId, runAs)),
    // Its prompt is read once: a one-hour cache write costs twice the input, a five-minute one 1.25 times.
    CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
  }
  const teammate = spec.teammate
  const codex = teammate.harness === 'codex'
  const { activeTools, mcp } = backgroundTools({
    kind: input.usage.kind,
    harness: teammate.harness,
    source: spec.account.source,
    env,
    runAs,
    noTools: input.noTools,
  })
  const settings = { auth: {}, ...mcp }
  const agent = new HarnessAgent({
    harness:
      teammate.harness === 'pi'
        ? createPiHarness({
            pi: await loadPi(),
            account: spec.account,
            effort: undefined,
            mcpServers: {},
            skills: [],
            ...(spec.account.provider === 'endpoint'
              ? { endpoint: await endpointOf(spec.account) }
              : {}),
          })
        : teammate.harness === 'antigravity'
          ? createAntigravityHarness({ mcpServers: {} })
          : codex
            ? createCodex({ ...settings, codexConfig: CODEX_SETTINGS })
            : createClaudeCode(settings),
    tools: {},
    activeTools,
    // AI included under Claude Code or Codex runs its one model whatever the run asks (withModel).
    ...(input.model && !relayedHarness(spec.account, teammate.harness)
      ? { model: teammate.harness === 'pi' ? piModel(spec.account, input.model) : input.model }
      : withModel(teammate, spec.account)),
    // Nothing to do but answer; Codex cannot ask, so it gets an empty directory.
    permissionMode: codex ? 'allow-all' : 'allow-reads',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: `${spec.sessionId}-${purpose}`,
    workingDirectory: workDir,
    port: await freePort(),
    env,
    ...(runAs ? { runAs, thread: spec.sessionId } : {}),
    ...(await relayedSandbox(spec.account, teammate.harness, runAs)),
  })
  const session = await agent.createSession({
    sessionId: `${spec.sessionId}-${purpose}-${Date.now()}`,
    sandboxSession: sandbox,
  })
  try {
    // A Google account removed while the run started (account.remove): it does not go on.
    if (spec.account.provider === 'antigravity') refuseRemoved(spec.account)
    let text = ''
    const mapper = new EventMapper(
      (event) => {
        if (event.type === 'message.done') text = event.text
        reportRunUsage(event, { ...input.usage, accountId: spec.account.id })
      },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      spec.account.provider === 'antigravity',
    )
    const result = await agent.stream({ session, prompt: input.prompt, abortSignal: signal })
    for await (const part of result.fullStream) mapper.map(part)
    if (mapper.exhausted) throw new Error('The account is out of usage')
    if (mapper.error) throw new Error(mapper.error)
    return text
  } finally {
    await session.destroy().catch(() => undefined)
    await sandbox.destroy()
  }
}

/** Longest a generate_image call waits for Codex. */
const IMAGE_TIMEOUT_MS = 5 * 60_000

/**
 * One image by Codex, for a teammate on another harness: a short Codex run on
 * the given account, in a folder of its own, told to use its image tool and
 * nothing else. Returns where Codex saved the image (in its own folder).
 */
export async function generateImage(input: {
  account: AccountRef
  sessionId: string
  workDir: string
  runAs?: string
  prompt: string
  /** Absolute paths of images to start from or match. */
  references: string[]
  signal?: AbortSignal
  /** The teammate whose generate_image call it is: its usage is reported (usage.ts). */
  teammateId?: string
}): Promise<{ savedPath: string; prompt?: string }> {
  const { account, runAs } = input
  // AI included runs no image model: its relay takes only the included model's Responses calls.
  if (isIncluded(account))
    throw new Error('AI included cannot generate images: pick a ChatGPT account')
  // Its own empty folder: Codex runs without asking, and has nothing of the thread's to change.
  const dir = join(input.workDir, '.codex-image')
  const env = await prepare(dir, account, input.sessionId, runAs)
  const agent = new HarnessAgent({
    harness: createCodex({
      auth: {},
      codexConfig: CODEX_SETTINGS,
      ...localMcp({ harness: 'codex', source: account.source, env, runAs, noTools: true }),
    }),
    model: codexDefaultFor(account.id),
    tools: {},
    permissionMode: 'allow-all',
    sandboxConfig: { workDir: '.' },
  })
  const sandbox = createLocalSandboxSession({
    id: `${input.sessionId}-image`,
    workingDirectory: dir,
    port: await freePort(),
    env,
    ...(runAs ? { runAs, thread: input.sessionId } : {}),
  })
  const session = await agent.createSession({
    sessionId: `${input.sessionId}-image-${Date.now()}`,
    sandboxSession: sandbox,
  })
  const prompt = [
    'Generate exactly one image with your image generation tool, as described below. ' +
      'Do nothing else: no other tools, no files, no commands, no questions.',
    input.references.length &&
      `First look at these images with your image viewer, and start from them or match them as the description says:\n${input.references.join('\n')}`,
    `Description:\n${input.prompt}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  try {
    let image: { savedPath: string; prompt?: string } | undefined
    let text = ''
    const mapper = new EventMapper((event) => {
      if (event.type === 'message.done') text = event.text
      reportRunUsage(event, {
        kind: 'image',
        accountId: account.id,
        sessionId: input.sessionId,
        ...(input.teammateId ? { teammateId: input.teammateId } : {}),
      })
    })
    const result = await agent.stream({ session, prompt, abortSignal: signal })
    for await (const part of result.fullStream) {
      mapper.map(part)
      const made = generatedImage(part)
      if (made)
        image = { savedPath: made.savedPath, ...(made.prompt ? { prompt: made.prompt } : {}) }
    }
    if (timeout.aborted) throw new Error('Codex took too long to make the image')
    if (mapper.exhausted) throw new Error('The Codex account is out of usage')
    if (mapper.error) throw new Error(mapper.error)
    if (!image) throw new Error(`Codex made no image${text ? `: ${text.slice(0, 500)}` : ''}`)
    return image
  } finally {
    await session.destroy().catch(() => undefined)
    await sandbox.destroy()
  }
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never
