// Messages on the one WebSocket between a runner and the API.
import { z } from 'zod'
import { StoredAnswer } from './answers.js'
import { TerminalCols, TerminalRows } from './terminals.js'
import { MessageAttachment, ThreadAttachmentRef } from './attachments.js'
import { ThreadBrowserProfile } from './browser-profiles.js'
import { CredentialUse, TeammateCredentialSave } from './credentials.js'
import { TeammateDesignSystem, ThreadDesignSystem } from './design.js'
import {
  DeviceInfo,
  DeviceInputEvent,
  DevicePlatform,
  DevicePlatformAvailability,
  DeviceScreenState,
  DeviceSummary,
  DeviceTurnConfig,
} from './devices.js'
import { QuestionAnswer, ReplyTo, SequencedEvent, TicketAnswer, TokenCounts } from './events.js'
import {
  FILE_VIEW_MAX,
  LibraryAccess,
  LibraryPath,
  MemoryEdit,
  MemoryFileRef,
  NO_MEMORY_EDIT,
  CODE_FIND_MAX,
  CODE_CHANGES_MAX,
  CODE_LIST_MAX,
  CodeChange,
  CodeEntry,
  SourceMatch,
} from './library.js'
import { MemoryLayout } from './memory.js'
import {
  PROJECT_LOGO_CANDIDATES_MAX,
  PROJECT_SITE_TEXT_MAX,
  ProjectCatalogEntry,
  ThreadProject,
} from './projects.js'
import {
  PREVIEW_PORTS_MAX,
  PreviewAction,
  PreviewMachineAction,
  PreviewOperation,
  PreviewPort,
  PreviewStartOutcome,
  SshPublicKey,
} from './previews.js'
import { ThreadPlaybook } from './playbooks.js'
import { ScheduleOperation } from './schedules.js'
import { SkillProposal, ThreadSkill } from './skills.js'
import { TaskAnswer } from './project-chat.js'
import { TaskOperation } from './legacy-tasks.js'
import { TeammateKind } from './chief.js'
import { UsageRunKind } from './usage.js'

/** Longest clipboard text carried between a person's browser and a desktop. */
export const CLIPBOARD_MAX = 1_000_000

/**
 * A login's provider: the vendor CLI it signs in with (Claude Code, Codex, or Antigravity's `agy`
 * for a Google account, behind the antigravity_harness feature), or an API key only Pi runs on
 * (behind the pi_harness feature): OpenRouter's (from OPENROUTER_PROTOCOL on), or an
 * OpenAI-compatible endpoint's, with its address (`endpoint`, from ENDPOINT_PROTOCOL on).
 */
export const HarnessId = z.enum(['claude_code', 'codex', 'antigravity', 'openrouter', 'endpoint'])

/**
 * What runs a teammate's turns. Claude Code, Codex and Antigravity (Google's `agy acp`, behind the
 * antigravity_harness feature) are each their own login's CLI. Pi (behind the pi_harness feature)
 * runs inside the runner on one of the Claude, Codex or OpenRouter logins, the one its model is
 * from (loginOf in models.ts). A new harness goes here, with its login in loginOf.
 */
export const TeammateHarness = z.enum(['claude_code', 'codex', 'pi', 'antigravity'])
export type TeammateHarness = z.infer<typeof TeammateHarness>

/** Most responses in one usage.responses. */
export const LOGGED_RESPONSES_MAX = 500

/**
 * One model response of a teammate's turn in a thread, from the harness's own session log: named
 * by the id its provider gave it, with what it spent. Input counts the cache's reads and writes.
 */
export const LoggedResponse = z.object({
  id: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(64),
  teammateId: z.string().min(1).max(64),
  /** The account it ran on; unset for the computer's own login (a member's machine). */
  accountId: z.string().min(1).max(64).optional(),
  provider: HarnessId,
  model: z.string().max(200).optional(),
  /** When the response came. */
  at: z.iso.datetime(),
  inputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
})
export type LoggedResponse = z.infer<typeof LoggedResponse>
export type HarnessId = z.infer<typeof HarnessId>

/**
 * How hard the model thinks (Claude Code `effort`, Codex `reasoningEffort`); a
 * thread without one runs at the harness's own default. EFFORTS names them. Ultra and
 * Persistent only on the models that take them (HarnessModel.efforts), from EFFORT_PROTOCOL on:
 * others run the nearest they take (modelEffort).
 */
export const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
export type Effort = z.infer<typeof Effort>

/**
 * An OpenAI-compatible endpoint's address: its API's base, the one `/chat/completions` and
 * `/models` hang off (https://api.together.xyz/v1). http only for this computer itself.
 */
export const EndpointUrl = z
  .url({ protocol: /^https?$/ })
  .max(500)
  .refine(
    (url) => {
      const { protocol, hostname, username, password } = new URL(url)
      // No query nor fragment, not even an empty one: `/models` goes after the path.
      if (username || password || url.includes('?') || url.includes('#')) return false
      return protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
    },
    { message: 'An https address (http only for localhost), without a login, query or #' },
  )
/** The model ids an endpoint lists, at most 300. */
export const EndpointModels = z.array(z.string().min(1).max(200)).max(300)

/** A harness login on the computer. The runner finds its config directory from these; never a credential. */
export const AccountRef = z.object({
  id: z.string(),
  provider: HarnessId,
  /** machine: the login already on this machine. brigade: signed in through Brigade. */
  source: z.enum(['machine', 'brigade']),
  /**
   * AI included (INCLUDED_AI_PROTOCOL): an OpenRouter account that comes with the workspace's plan,
   * with no key of its own on the computer. Pi runs it through the API's proxy, on the runner's
   * token; the API meters it against the plan's credits.
   */
  included: z.boolean().optional(),
})
export type AccountRef = z.infer<typeof AccountRef>

/** A connection the teammate is granted, as tools. Never its credential. */
/**
 * Set on a catalog the API could not list now (an MCP server down or signed out): empty for this
 * turn, and not to be kept, so the next turn asks again.
 */
export const CATALOG_INCOMPLETE_HEADER = 'x-brigade-catalog-incomplete'
/**
 * Set beside CATALOG_INCOMPLETE_HEADER when the server refused the account (an expired key): its
 * owner must reconnect it, where an incomplete catalog alone means the server did not answer.
 */
export const CATALOG_SIGNED_OUT_HEADER = 'x-brigade-catalog-signed-out'

export const ConnectorGrant = z.object({
  connectionId: z.string(),
  /** gmail, google_calendar, google_drive, google_docs, google_sheets, google_search_console, google_analytics, stripe, github, or an MCP App's kind such as cloudflare (MCP_PROTOCOL). */
  kind: z.string(),
  label: z.string(),
  externalAccount: z.string().nullable(),
  scope: z.enum(['read', 'read_write']),
  /**
   * Why the teammate cannot use this account now, told in its instructions so that it asks for a
   * reconnect, or says the App is down, rather than work around tools it cannot find. signed_out:
   * the provider refused it (the API sets it from the account's state, the runner from its
   * catalog, CATALOG_SIGNED_OUT_HEADER). unreachable: its MCP server did not list its tools now
   * (the runner, from CATALOG_INCOMPLETE_HEADER). Ignored by older runners.
   */
  unavailable: z.enum(['signed_out', 'unreachable']).optional(),
  /**
   * CATALOG_PROTOCOL: `operations` is left empty and the runner fetches them, the App's catalog
   * for this scope (GET /runner/catalogs/<connectionId>?scope=<scope>&version=<version>), then
   * keeps them while `version` is the same. An MCP App's tools come from its server: what it
   * lists can change without any version here, so its version also turns over each hour.
   */
  catalog: z.object({ version: z.string().min(1).max(200) }).optional(),
  operations: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      write: z.boolean(),
      inputSchema: z.record(z.string(), z.unknown()),
      /**
       * The input field holding paths of files on the computer to send with the call
       * (e.g. an email's attachments). The runner uploads them and passes their ids.
       */
      filesField: z.string().optional(),
      /**
       * Every such field, when there are several (an MCP tool's paths of files it gets links to,
       * the API's file-links.ts): the runner uploads each one's. Without it, filesField alone.
       */
      filesFields: z.array(z.string()).optional(),
    }),
  ),
})
export type ConnectorGrant = z.infer<typeof ConnectorGrant>

/**
 * Git through the API's proxy (see the API's routes/git.ts). The token is a
 * capability for that proxy, limited to one thread and teammate and checked
 * against its grants on every request; never a GitHub credential.
 */
export const GitAccess = z.object({
  /** The proxy's base URL; a repository is at <url><owner>/<name>.git. */
  url: z.url(),
  token: z.string(),
  /** Who the teammate's commits are by on a cloud computer. */
  author: z.object({ name: z.string(), email: z.string() }),
})
export type GitAccess = z.infer<typeof GitAccess>

/**
 * The parts of a thread's spec that can be large and change seldom, sent by reference from
 * SPEC_PARTS_PROTOCOL on: a connector's operations carry their input schemas, a skill its
 * instructions, a project its memory. Commands stay small whatever a workspace has granted.
 */
export const SPEC_PARTS = ['connectors', 'skills', 'project', 'designSystems'] as const
export type SpecPart = (typeof SPEC_PARTS)[number]
const PartHash = z.string().regex(/^[0-9a-f]{64}$/)

/** What a runner needs to start or continue a thread. Never a secret, except git's proxy token. */
export const ThreadSpec = z.object({
  sessionId: z.string(),
  teammate: z.object({
    id: z.string(),
    name: z.string(),
    instructions: z.string(),
    harness: TeammateHarness,
    model: z.string().nullable(),
    kind: TeammateKind.default('teammate'),
  }),
  /** The thread's effort for every teammate in it; null: the harness's default. */
  effort: Effort.nullable().default(null),
  /**
   * The model the thread runs this teammate on instead of its own (threadRun), already in
   * `teammate.harness` and `teammate.model`; null: its own. In the agent's key, so a change
   * applies from the next turn.
   */
  model: z.string().nullable().default(null),
  /**
   * The teammate runs on the thread's pick rather than its own harness and model (threadRun): its
   * turns say so (turn.started `picked`), and the thread marks its first one. Older APIs leave it out.
   */
  picked: z.boolean().default(false),
  /**
   * After each turn, the harness guesses what the person may write next (message.suggested).
   * Set on Claude Code, in a thread a member started who keeps suggestions on: the guess
   * counts toward their account's usage.
   */
  suggestions: z.boolean().default(false),
  /** allow-reads: ask before writes and commands. allow-all: never ask. */
  permissionMode: z.enum(['allow-reads', 'allow-edits', 'allow-all']),
  /** The account to run on, then the starter's other accounts with usage left, in order. */
  account: AccountRef,
  fallbacks: z.array(AccountRef),
  /**
   * A teammate not on Codex: the starter's Codex account with usage left, if any,
   * which makes images for it (generate_image). Codex teammates make their own.
   */
  imageAccount: AccountRef.nullable().default(null),
  /** Connector tools; every call goes back to the API, which checks and makes it. */
  connectors: z.array(ConnectorGrant).default([]),
  /**
   * The teammate that started the thread. Others in it get their own harness
   * session and saved state, keyed by thread and teammate.
   */
  starter: z.boolean().default(true),
  /** Everyone in the thread, so each teammate knows who else is in it. */
  teammates: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  /**
   * For the chief: every teammate of the workspace, with its role (the first
   * line of its instructions). Mentioning one brings it into the thread.
   */
  roster: z.array(z.object({ id: z.string(), name: z.string(), role: z.string() })).default([]),
  /** The teammate's grant on the workspace library: read it and search, or also save to it. */
  library: LibraryAccess.default('read'),
  /**
   * Folders where the teammate's access differs from `library`: read-only,
   * or open to saving. Folders it may not see are left out.
   */
  libraryFolders: z
    .array(z.object({ path: z.string(), access: z.enum(['read', 'read_write']) }))
    .default([]),
  /** A private thread does not write to workspace memory, and its summary is not searchable. */
  private: z.boolean().default(false),
  /** Set in a playbook's thread (its run's root or a child): the playbook, whose Apps alone it has. */
  playbook: ThreadPlaybook.nullish(),
  /** Set in a child thread: the thread it was started from, which its report goes to. */
  parent: z.object({ id: z.string(), title: z.string() }).nullish(),
  /**
   * SUBTHREADS_PROTOCOL: where the thread sits in its tree (docs/sub-threads.md): its level (0 at
   * the top, 1 a sub-thread, 2 a sub-thread's) and the thread at the top. An API that sends it takes
   * start_child's new fields, needs_parent and follow_thread on any thread; an older one, none.
   */
  tree: z.object({ level: z.number().int().min(0), rootId: z.string() }).nullish(),
  /**
   * PROJECT_CHAT_PROTOCOL: a project's chat (docs/project-chat.md): its teammate leads the work
   * there. `roster`: every thread it leads and what each is at, as the prompt was sent (chatRoster),
   * which the runner gives it with the turn, unseen in the thread.
   */
  chat: z.object({ roster: z.string().max(40_000) }).nullish(),
  /**
   * SIDE_CHAT_PROTOCOL: a side chat (docs/side-panel.md, Side chat): a conversation beside the
   * thread `parentId`, on the same teammate, computer and folder. It works in that thread's
   * folder; its first turn starts from a copy of that thread's conversation (`starter`: the
   * teammate is that thread's starting one, whose saved state is named by the thread alone), and
   * is told `note` and `digest` first. Older runners ignore it: the API opens none on them.
   */
  side: z
    .object({
      parentId: z.string(),
      parentTitle: z.string(),
      starter: z.boolean(),
      /** What the parent did since its last finished turn, built by code (sideDigest). */
      digest: z.string().default(''),
    })
    .nullish(),
  /**
   * The person of the thread has Chief's daily pass on, and Chief acts on their rules (the
   * chief_acts feature, docs/chief-answers.md): Chief may answer their teammates' questions in their
   * name. Teammates are told what such an answer is. Unset: nothing of it, as before.
   */
  chiefAnswers: z.boolean().default(false),
  /**
   * The rules of the person the thread works for (docs/chief-answers.md), in their words, when
   * Chief acts on them (chief_acts): the teammate decides what they settle, and asks them only the
   * rest. Unset: none, as before; while rules are calibrated, only Chief's pass reads them.
   */
  rules: z.object({ person: z.string(), text: z.string() }).nullish(),
  /**
   * Whether the person's rules act (chief_acts): what Chief tells them of their rules and pass.
   * Unset: they do not, and the pass only recommends.
   */
  rulesAct: z.boolean().nullish(),
  /**
   * CHIEF_PASS_PROTOCOL: Chief's thread going through what waits on its person, by its pass's id.
   * acts: it may answer and retry in their name (chief_acts); else, and when unset, it only
   * recommends.
   */
  pass: z.object({ id: z.string(), acts: z.boolean().optional() }).nullish(),
  /**
   * What started the thread: a person, a trigger's event, a schedule's run or another thread.
   * Schedules, triggers and wake-ups are set up only where a person started it, and a merge wakes
   * only a thread a person or a trigger started. Older APIs leave it out: read as a person's.
   */
  origin: z.enum(['member', 'trigger', 'schedule', 'child']).nullish(),
  /**
   * The thread has a machine of its own beside the cloud computer (the preview_machines feature,
   * which its starter turned on): its preview runs there, and its teammates run heavy commands
   * there (run_on_machine). Older APIs leave it out: none, as before.
   */
  machine: z.boolean().default(false),
  /**
   * The thread's starter has Tools (the tools feature, docs/apps.md): its teammates may make
   * them. Older APIs leave it out: none.
   */
  tools: z.boolean().default(false),
  /**
   * The mission the thread works for (docs/missions.md), when its starter has the missions feature:
   * its teammates plan actions and record what went out there. Older APIs leave it out: none.
   */
  /**
   * Its starter has Missions (the missions feature): in a thread a person started, at the top, its
   * teammate may make one of the work delegated there (create_mission). Older APIs leave it out.
   */
  missions: z.boolean().default(false),
  /**
   * Its starter has Themes (the themes feature, docs/themes.md): in a thread a person started, its
   * teammates may restyle the starter's dashboard (theme_read, theme_set…). Older APIs leave it out.
   */
  themes: z.boolean().default(false),
  /**
   * Its starter has Device simulators (the devices feature, docs/devices.md): teammates get
   * device_list, device_open, device_screenshot and device_close. Older APIs leave it out.
   */
  devices: z.boolean().default(false),
  /**
   * The App kinds closed to its starter (a feature they lack, src/features.ts in the API): list_apps
   * leaves them out, and the runner refuses an access ticket that asks for one, which nobody could
   * grant. Older APIs leave it out: none closed.
   */
  closedApps: z.array(z.string()).default([]),
  /**
   * The harnesses teammates may run on for its starter: Claude Code and Codex, and those their
   * features open (pi_harness, antigravity_harness). The instructions name them, so a teammate
   * never takes its own harness for the only one. Older APIs leave it out: Claude Code and Codex.
   */
  harnesses: z.array(TeammateHarness).default([]),
  mission: z
    .object({
      id: z.string(),
      title: z.string(),
      objective: z.string(),
      /** Its owner, the teammate it is delegated to. */
      teammate: z.object({ id: z.string(), name: z.string() }),
      /** Its number, when it follows one. */
      number: z.object({ label: z.string(), unit: z.string().nullable() }).nullable(),
    })
    .nullish(),
  /**
   * Its starter turned Auto-merge on and may merge (docs/decisions.md): Brigade merges the thread's
   * pull requests once they are ready, so its teammates say so rather than offer a merge button.
   * Older APIs leave it out: off.
   */
  autoMerge: z.boolean().default(false),
  /** Set when the teammate is granted a GitHub connection: its repositories through git. */
  git: GitAccess.optional(),
  /**
   * Shared browser profile active for this turn (BROWSER_PROFILE_PROTOCOL). Unset or null: the
   * teammate's own private Chrome profile.
   */
  browserProfile: ThreadBrowserProfile.nullish(),
  /** Every file given to the thread so far: each is put in the teammate's working folder before its turn. */
  attachments: z.array(ThreadAttachmentRef).default([]),
  /**
   * The list items it works on (docs/lists.md): lines of library files, by id, with the library
   * paths of the files under each (documentFilePath).
   */
  items: z
    .array(
      z.object({
        id: z.string(),
        path: z.string(),
        text: z.string(),
        done: z.boolean(),
        files: z.array(z.string()).optional(),
      }),
    )
    .nullish(),
  /** The workspace's design systems, for designs the teammate makes. */
  designSystems: z.array(ThreadDesignSystem).default([]),
  /** The workspace's skills that apply to this thread (enabled, and for its teammate and project). */
  skills: z.array(ThreadSkill).default([]),
  /**
   * Brigade's own skills an admin turned off for the workspace (BUILTIN_SKILLS, `switchable`): the
   * runner leaves them out, and the instructions that point to them. Older APIs leave it out: all on.
   */
  builtinSkillsOff: z.array(z.string()).default([]),
  /** The project the thread works in: its brief, memory, folder and repositories. */
  project: ThreadProject.nullish(),
  /** The workspace's projects (not archived), so a mention of one can be followed. */
  projects: z.array(ProjectCatalogEntry).default([]),
  /**
   * The thread came to this computer from another (MOVE_PROTOCOL). Each arrival
   * once: what this computer kept of the thread from before is out of date. Its
   * folders come from their archives, its conversation from the API (the events
   * up to `seq`), and its events go on numbered after `seq`.
   */
  moved: z
    .object({
      /** When it arrived: tells one arrival from the next. */
      at: z.string(),
      /** The computer it came from, by name. */
      from: z.string(),
      /** This computer, by name, as members see it. */
      to: z.string().optional(),
      /** The thread's last event before it moved. */
      seq: z.number().int().nonnegative(),
    })
    .nullish(),
  /**
   * SPEC_PARTS_PROTOCOL: these parts are left empty above and named by the SHA-256 of their JSON
   * instead; the runner fetches each (GET /runner/spec-parts/<sha256>) and fills it in before
   * anything reads the spec.
   */
  parts: z.partialRecord(z.enum(SPEC_PARTS), PartHash).optional(),
})
export type ThreadSpec = z.infer<typeof ThreadSpec>

/** Work a teammate had running in the background in a thread (a shell, a Monitor, an agent). */
export const BackgroundWork = z.object({
  kind: z.enum(['agent', 'command']),
  description: z.string().max(500),
})
export type BackgroundWork = z.infer<typeof BackgroundWork>

/**
 * A thread folder's backup is in the bucket (POST /runner/folders/<thread>/<teammate>/backup/done):
 * its size, what ran in the background then, and the thread's arrival the folder holds (the
 * ThreadSpec.moved it took in; none if it never moved), so a folder not yet taken in never
 * replaces the backup it should come from.
 */
export const FolderBackupDone = z.object({
  size: z.number().int().positive(),
  background: z.array(BackgroundWork).max(50).default([]),
  arrived: z.string().max(40).optional(),
})
export type FolderBackupDone = z.infer<typeof FolderBackupDone>

/** A teammate's backups (POST /runner/teammates/<teammate>/backups/<kind>): its crontab and user services, its browser. */
export const TEAMMATE_BACKUP_KINDS = ['tasks', 'browser'] as const
export type TeammateBackupKind = (typeof TEAMMATE_BACKUP_KINDS)[number]

/** The files of an account's login, as backed up in the vault (POST /runner/accounts/<id>/login). */
export const ACCOUNT_LOGIN_FILES = [
  '.oauth-token',
  '.credentials.json',
  'auth.json',
  // Antigravity's Google login (antigravity.ts), kept beside the account's folder by the runner.
  'antigravity-oauth-token',
  // An OpenRouter account's API key (openrouter.ts), the runner's alone.
  'openrouter-api-key',
  // An OpenAI-compatible endpoint's address, API key and models (endpoint.ts), the runner's alone.
  'endpoint.json',
] as const
export const AccountLogin = z.object({
  files: z
    .array(
      z.object({
        name: z.enum(ACCOUNT_LOGIN_FILES),
        /** base64 */
        content: z.string().max(100_000),
      }),
    )
    .max(ACCOUNT_LOGIN_FILES.length),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})
export type AccountLogin = z.infer<typeof AccountLogin>

// Runner -> API
/**
 * Who a login is signed in as, from the vendor's own CLI (`claude auth status`, Codex's
 * `account/read`). Never the credential. `org` tells apart two subscriptions under one email:
 * Claude's organization id, the ChatGPT account Codex's limits are counted on.
 */
const LoginIdentity = {
  email: z.string().optional(),
  plan: z.string().optional(),
  org: z.string().optional(),
}

/** A harness signed in on a member's own machine, as its CLI says. Never a credential. */
const MachineLogin = z.object({
  provider: HarnessId,
  loggedIn: z.boolean(),
  ...LoginIdentity,
})

export const RunnerToApi = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    /** Last buffered event per thread. Recovery waits for contiguous replay through it. */
    replayThrough: z
      .array(
        z.object({
          sessionId: z.string(),
          seq: z.number().int().positive(),
          /** A buffered start or successful account switch with no subsequent turn boundary. */
          started: z
            .object({ seq: z.number().int().positive(), teammateId: z.string() })
            .optional(),
        }),
      )
      .optional(),
    protocolVersion: z.number().int(),
    version: z.string(),
    platform: z.string(),
    /** SHA-256 of the bundle it was installed from. Unset: running from source, never updated. */
    bundle: z.string().optional(),
    /** On a cloud computer: SHA-256 of the root setup last applied (see cloud-bootstrap). */
    setup: z.string().optional(),
    /** On a member's machine: this machine and runner home, hashed (see RunnerLink). */
    machineId: z.string().max(128).optional(),
    /**
     * When this runner process started, by its clock. Previews do not outlive their runner,
     * so one its events said was running before then stopped with the previous process.
     */
    startedAt: z.iso.datetime().optional(),
    /** On a member's machine: which harnesses are already signed in there. Never a credential. */
    machineLogins: z.array(MachineLogin).optional(),
    /**
     * The sign-ins (loginId) this runner process still runs, or whose outcome it has yet to say:
     * a connection that dropped and came back keeps them, their link or code still good. Unset
     * (an older runner): every sign-in on the computer is taken as lost, as after a restart.
     */
    signIns: z.array(z.string()).max(100).optional(),
  }),
  /**
   * On a member's machine, after hello: its logins read again once the runner could (its own
   * Claude Code installed, on a machine without the `claude` command), as hello's machineLogins.
   */
  z.object({ type: z.literal('machine.logins'), logins: z.array(MachineLogin) }),
  /**
   * Who an account on this computer is signed in as, read after a turn on it: the usage menu shows
   * one subscription signed in on several computers once (src/subscriptions.ts in the API). An
   * older API drops it.
   */
  z.object({ type: z.literal('account.identity'), accountId: z.string(), ...LoginIdentity }),
  z.object({ type: z.literal('events'), events: z.array(SequencedEvent) }),
  /**
   * The threads whose events the API has not acknowledged for minutes, with since when (the
   * oldest one's time), sent when that list changes: their pages say so. From protocol 26.
   */
  z.object({
    type: z.literal('events.waiting'),
    threads: z.array(z.object({ sessionId: z.string(), since: z.iso.datetime() })).max(1000),
  }),
  /**
   * A goal's command measurement is done (GOAL_PROTOCOL, goal.measure): its exit code (null when it
   * could not run or timed out) and the end of what it printed. Sent once; the API gives up on one
   * that never comes.
   */
  z.object({
    type: z.literal('goal.measured'),
    measureId: z.string(),
    sessionId: z.string(),
    exitCode: z.number().int().nullable(),
    output: z.string().max(8_000),
    error: z.string().max(2_000).optional(),
  }),
  /** Still here, every 30 s: the API forgets a runner it stops hearing from (HEARTBEAT_PROTOCOL). */
  z.object({ type: z.literal('heartbeat') }),
  /**
   * Still here, every 30 s, instead of heartbeat (KEEPALIVE_PROTOCOL): sent exactly as KEEPALIVE,
   * a workspace's hub object answers it with the same without waking (setWebSocketAutoResponse),
   * and knows when it last did.
   */
  z.object({ type: z.literal('keepalive') }),
  /**
   * A cloud computer's disk after the runner freed what it could (DISK_PROTOCOL): still
   * full, and how full (0 to 1). Said when that changes and every 10 minutes. While full, the
   * largest entries of teammates' homes, largest first: what an operator would free by hand.
   * An older runner leaves them out.
   */
  z.object({
    type: z.literal('disk'),
    full: z.boolean(),
    used: z.number().min(0).max(1),
    largest: z
      .array(z.object({ path: z.string().max(1000), bytes: z.number().int().nonnegative() }))
      .max(20)
      .optional(),
  }),
  /**
   * Abuse seen on a cloud computer (the runner's abuse.ts, docs/abuse.md), said when there is
   * some, every 2 minutes at most: what the egress limits stopped since the last report, in
   * packets; miners found among teammates' processes, and whether they were killed; teammates
   * whose processes keep most of the CPU for long. For Brigade's operators (the abuse: alert).
   */
  z.object({
    type: z.literal('abuse'),
    blocked: z.object({
      smtp: z.number().int().nonnegative(),
      metadata: z.number().int().nonnegative(),
      scan: z.number().int().nonnegative(),
      mining: z.number().int().nonnegative(),
    }),
    miners: z
      .array(
        z.object({
          user: z.string().max(64),
          pid: z.number().int().nonnegative(),
          command: z.string().max(300),
          /** Its program's name, killed; or only an argument, told and left running. */
          evidence: z.enum(['name', 'arguments']).optional(),
          killed: z.boolean(),
        }),
      )
      .max(50),
    cpu: z
      .array(
        z.object({
          user: z.string().max(64),
          share: z.number().nonnegative(),
          minutes: z.number().nonnegative(),
        }),
      )
      .max(50),
  }),
  /**
   * The runner restarts into an update and hands its turns over to the next one (protocol 29):
   * until that one connects, the API holds the computer's commands, and it stays online.
   */
  z.object({ type: z.literal('runner.restarting') }),
  z.object({ type: z.literal('command.failed'), commandId: z.string(), error: z.string() }),
  /**
   * The commands it took, by commandId (OUTBOX_PROTOCOL): the API stops sending them again. Also
   * sent for one it had seen already, which it ignored.
   */
  z.object({ type: z.literal('command.ack'), commandIds: z.array(z.string()).min(1).max(500) }),
  z.object({ type: z.literal('terminal.output'), terminalId: z.string(), data: z.string() }),
  z.object({
    type: z.literal('terminal.exit'),
    terminalId: z.string(),
    code: z.number().int().nullable(),
  }),
  /**
   * A sign-in waits for its vendor's CLI to install on the computer first (a minute or two, once:
   * vendor-cli.ts), before its prompt. An older API drops it as unknown: the page goes on saying
   * the sign-in is starting, as before.
   */
  z.object({
    type: z.literal('account.login.progress'),
    loginId: z.string(),
    step: z.enum(['installing']),
  }),
  /** The vendor's sign-in page to open, and for device flows the code to enter there. */
  z.object({
    type: z.literal('account.login.prompt'),
    loginId: z.string(),
    url: z.url(),
    userCode: z.string().optional(),
    /** paste: the vendor shows a code to paste back. device: the user enters userCode at url. */
    flow: z.enum(['paste', 'device']),
  }),
  z.object({
    type: z.literal('account.login.done'),
    loginId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    ...LoginIdentity,
    /** An OpenAI-compatible endpoint's models, as its `/models` listed them (ENDPOINT_PROTOCOL). */
    models: EndpointModels.optional(),
  }),
  /** A file read for thread.file.read, or why not. */
  z.object({
    type: z.literal('thread.file.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    path: z.string().optional(),
    teammateId: z.string().optional(),
    size: z.number().int().optional(),
    /** Unset for a binary file. */
    text: z.string().optional(),
    /** An image's bytes, base64, when asked for one. */
    data: z.string().optional(),
    truncated: z.boolean().optional(),
    /** A whole text file's SHA-256 (CODE_EDIT_PROTOCOL), for a save to name. */
    hash: z.string().optional(),
  }),
  /** A file written for thread.file.write, or why not: `conflict` when it changed since `base`. */
  z.object({
    type: z.literal('thread.file.written'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    conflict: z.boolean().optional(),
    hash: z.string().optional(),
  }),
  /** Where thread.source.find found the text, best first. */
  z.object({
    type: z.literal('thread.source.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    matches: z.array(SourceMatch).max(20).optional(),
  }),
  /** What thread.code found, or why not. */
  z.object({
    type: z.literal('thread.code.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    /** list: the folder's entries, folders first; `more` when cut at CODE_LIST_MAX. */
    entries: z.array(CodeEntry).max(CODE_LIST_MAX).optional(),
    more: z.boolean().optional(),
    /** find: files whose path holds the query, best first. */
    files: z.array(z.string()).max(CODE_FIND_MAX).optional(),
    /** grep: lines holding the query. */
    matches: z.array(SourceMatch).max(CODE_FIND_MAX).optional(),
    /** hashes: each path's SHA-256, null when it is gone or no longer a text file to edit. */
    hashes: z.record(z.string(), z.string().nullable()).optional(),
    /**
     * changes: files that differ from where their repository's branch left its default
     * branch (`base`), else from its last commit; `more` when cut at CODE_CHANGES_MAX.
     */
    changes: z.array(CodeChange).max(CODE_CHANGES_MAX).optional(),
    /** changes: the last commits of the folder's repositories (and their bases), to see when one is made. */
    head: z.string().optional(),
    /** changes, revert: the default branch they compare to, or were put back as ("main"); unset: their last commits. */
    base: z.string().optional(),
    /** original: the file as changes compares it to; null when it is in none. */
    original: z.string().nullable().optional(),
  }),
  /** A thread handed over after thread.release: its folders archived and gone from here, or why not. */
  z.object({
    type: z.literal('thread.release.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
  /** A computer.backup is done (BACKUP_PROTOCOL): `error` says what could not be backed up. */
  z.object({
    type: z.literal('computer.backup.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().max(4000).optional(),
  }),
  /**
   * The welcome's restore is done (BACKUP_PROTOCOL): what could not come back, by teammate
   * (each is told at its next turn too).
   */
  z.object({
    type: z.literal('computer.restored'),
    id: z.string(),
    problems: z
      .array(z.object({ teammateId: z.string().optional(), text: z.string().max(1000) }))
      .max(200),
  }),
  /** The desktop's clipboard text after a desktop.clipboard command, or why it failed. */
  z.object({
    type: z.literal('desktop.clipboard.result'),
    requestId: z.string(),
    text: z.string().max(CLIPBOARD_MAX).optional(),
    error: z.string().optional(),
  }),
  /** A harness called a connector tool. The API checks grant, scope, approval and caps, then calls. */
  z.object({
    type: z.literal('connector.call'),
    callId: z.string(),
    sessionId: z.string(),
    /** The teammate making the call. Unset: the thread's starting teammate. */
    teammateId: z.string().optional(),
    connectionId: z.string(),
    operation: z.string(),
    input: z.unknown(),
  }),
  /**
   * A teammate lists the credentials it may use (never their secrets), asks for
   * one to use, or saves one. The API releases a credential the teammate is
   * granted once a member mentioned it in the thread, a person approved, or its
   * grant lets it use it without asking; it keeps a saved one once a person
   * approves. Answered like a connector call.
   */
  z.object({
    type: z.literal('credential.request'),
    callId: z.string(),
    sessionId: z.string(),
    teammateId: z.string().optional(),
    action: z.enum(['list', 'release', 'save']),
    credentialId: z.string().optional(),
    use: CredentialUse.optional(),
    /** save: the credential to keep, its secret read from the file the teammate named. */
    save: TeammateCredentialSave.optional(),
    /** Shown to the person approving, e.g. the page the password goes into. */
    purpose: z.string().max(500).optional(),
  }),
  /**
   * A teammate searches the library, memory and past thread summaries,
   * saves, moves or deletes library files, registers a design system it saved
   * there, or proposes a skill.
   * The API checks its grant. Answered like a connector call.
   */
  z.object({
    type: z.literal('library.call'),
    callId: z.string(),
    sessionId: z.string(),
    teammateId: z.string().optional(),
    operation: z.discriminatedUnion('name', [
      z.object({
        name: z.literal('search'),
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(20).default(8),
      }),
      z
        .object({
          name: z.literal('save'),
          path: LibraryPath,
          /** The file, uploaded for the library first (POST /runner/uploads, then its complete). */
          upload: z.object({ id: z.string().min(1).max(64) }).optional(),
          /**
           * The file's bytes, base64: runners before DIRECT_UPLOAD_PROTOCOL only. Remove once
           * MIN_PROTOCOL_VERSION reaches it.
           */
          content: z.string().optional(),
          contentType: z.string().max(200).optional(),
          /**
           * save_to_library's: written only if nobody but this thread saved the file since it last
           * did (or, never having, since it started), checked as it commits; else refused with
           * the library's text and its `sha256`.
           */
          guard: z.literal(true).optional(),
          /** Written only over this SHA-256 of the file, the one such a refusal gave. */
          base: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        })
        .refine((op) => (op.upload === undefined) !== (op.content === undefined), {
          message: 'an upload or the content, one of them',
        }),
      /** Move or rename a file, or a folder with everything in it. */
      z.object({ name: z.literal('move'), path: LibraryPath, to: LibraryPath }),
      /** Put a file, or a folder with everything in it, in the trash. */
      z.object({ name: z.literal('delete'), path: LibraryPath }),
      /** Register a design system whose folder is saved, or change one. */
      z.object({ name: z.literal('design_system'), designSystem: TeammateDesignSystem }),
      /** Files of a design a person changed since this thread last saved them: asked before saving it. */
      z.object({ name: z.literal('design_edits'), path: LibraryPath }),
      /** Propose a skill, or a change to one: it waits for a person's approval in a ticket. */
      z.object({ name: z.literal('skill_proposal'), proposal: SkillProposal }),
      /**
       * A tool's state (docs/apps.md): its shared keys, and those of the person the thread works
       * for. Read only.
       */
      z.object({ name: z.literal('tool_state'), path: LibraryPath }),
    ]),
  }),
  /**
   * A task tool of a runner before protocol 52 (the Tasks board is gone): the API answers it with
   * what replaced it (src/legacy-tasks.ts). Answered like a connector call.
   */
  z.object({
    type: z.literal('task.call'),
    callId: z.string(),
    sessionId: z.string(),
    teammateId: z.string().optional(),
    operation: TaskOperation,
  }),
  /**
   * A teammate creates, lists or changes schedules from a member's thread.
   * The API checks the thread and teammate. Answered like a connector call.
   */
  z.object({
    type: z.literal('schedule.call'),
    callId: z.string(),
    sessionId: z.string(),
    teammateId: z.string().optional(),
    operation: ScheduleOperation,
  }),
  /**
   * A teammate starts a preview on a cloud computer: the public addresses of
   * its ports, to give the app before it starts (an app calling its own API
   * needs that API's address). Answered like a connector call, with
   * { origins: { [port]: origin } }; origins carry no token. With `token`,
   * also { urls: { [port]: url } }: what a person opens, for the runner to
   * check the preview as one before anyone is told it is ready. Never logged.
   */
  z.object({
    type: z.literal('preview.expose'),
    callId: z.string(),
    sessionId: z.string(),
    ports: z.array(PreviewPort).min(1).max(PREVIEW_PORTS_MAX),
    token: z.boolean().optional(),
  }),
  /**
   * A teammate reads the saved preview recipe of a repository, or saves the
   * one its thread's preview runs. Answered like a connector call: get with
   * { recipe } (null when none), save with { saved: true }.
   */
  z.object({
    type: z.literal('preview.call'),
    callId: z.string(),
    sessionId: z.string(),
    teammateId: z.string().optional(),
    operation: PreviewOperation,
  }),
  /**
   * The thread's preview machine (preview_machines, docs/previews.md), on a cloud computer.
   * up: made or started, the runner's key let in, answered like a connector call with
   * PreviewMachineUp ({ machine: null } runs the preview on the computer as before). sleep:
   * stopped, its disk kept. touch: still in use. An API before it answers that it could not read
   * the call, and the runner runs the preview on the computer.
   */
  z.object({
    type: z.literal('preview.machine'),
    callId: z.string(),
    sessionId: z.string(),
    action: PreviewMachineAction,
    /**
     * touch: a command runs there (machine-runs.ts), which the runner follows and whose files it
     * brings back: its computer stays up meanwhile, as with a thread running. Older APIs ignore it.
     */
    busy: z.boolean().optional(),
    /** up: the runner's key, let into the machine. */
    publicKey: SshPublicKey.optional(),
  }),
  /** What came of preview.start, or why it could not. */
  z.object({
    type: z.literal('preview.start.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    result: PreviewStartOutcome.optional(),
  }),
  /** A preview's recent output, for preview.logs, or why not. */
  z.object({
    type: z.literal('preview.logs.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    text: z.string().optional(),
    /**
     * Where a person opens it on a member's machine (http://<thread>.localhost:<port>); unset
     * from runners before it, whose previews open at localhost.
     */
    origin: z.string().max(200).optional(),
  }),
  /** The brief, name and logo project.describe asked for, or why not. */
  z.object({
    type: z.literal('project.describe.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    brief: z.string().max(5000).optional(),
    /** The project's name, as the site calls itself. */
    name: z.string().max(80).optional(),
    /** Which of the logos asked about is the site's own, by its place in the list. */
    logo: z.number().int().min(0).max(PROJECT_LOGO_CANDIDATES_MAX).optional(),
  }),
  /**
   * A thread went quiet: what a short harness run took from it. The summary
   * replaces the thread's; the edits apply to the memory files.
   */
  z.object({
    type: z.literal('memory.update'),
    sessionId: z.string(),
    summary: z.string().trim().min(1).max(4000),
    workspace: MemoryEdit.default(NO_MEMORY_EDIT),
    /** For the thread's project's memory; unset when it has none. */
    project: MemoryEdit.optional(),
    teammates: z
      .array(z.object({ teammateId: z.string(), edit: MemoryEdit }))
      .max(10)
      .default([]),
  }),
  /**
   * A memory file laid out again by a tidy run, on the account of a thread that
   * went quiet: its core within budget, the rest in topics, repeats merged, what
   * is outdated archived. `lastTidied` is when the file was last tidied as the
   * run saw it: the API drops the layout if it was tidied again since.
   */
  z.object({
    type: z.literal('memory.tidy'),
    sessionId: z.string(),
    file: MemoryFileRef,
    lastTidied: z.string().nullable(),
    layout: MemoryLayout,
  }),
  /**
   * A teammate's reply mentioned others in the thread: they answer next, in
   * order. The API checks they are in the thread, the caps and the chain limit.
   * The chief may also mention teammates not in it yet: they join it first.
   */
  z.object({
    type: z.literal('thread.handoff'),
    sessionId: z.string(),
    fromTeammateId: z.string(),
    teammateIds: z.array(z.string()).min(1).max(5),
  }),
  /**
   * A title for a new thread, from a short harness run on its first message.
   * The API keeps it only while the thread still has the title `from`: a
   * person's rename always wins.
   */
  z.object({
    type: z.literal('thread.title'),
    sessionId: z.string(),
    from: z.string(),
    title: z.string().trim().min(1).max(120),
  }),
  /**
   * What a harness run outside a teammate's turn spent (UsageRunKind): a thread's memory, its
   * title, a project's brief, an image. On the account it ran on; the thread it was for, if any.
   */
  z.object({
    type: z.literal('usage.run'),
    kind: UsageRunKind,
    accountId: z.string(),
    sessionId: z.string().optional(),
    teammateId: z.string().optional(),
    at: z.iso.datetime(),
    ...TokenCounts.shape,
  }),
  /**
   * What a teammate's turns spent, response by response, as the harness's own session log on the
   * computer records it (apps/runner/src/usage-logs.ts). Sent again, a response counts once.
   * Answered with connector.result, after which the runner moves past them.
   */
  z.object({
    type: z.literal('usage.responses'),
    callId: z.string(),
    responses: z.array(LoggedResponse).max(LOGGED_RESPONSES_MAX),
  }),
  /** Answers device.list on a member's computer (docs/devices.md). */
  z.object({
    type: z.literal('device.list.result'),
    requestId: z.string(),
    ok: z.boolean(),
    platforms: z.array(DevicePlatformAvailability).optional(),
    devices: z.array(DeviceSummary).optional(),
    open: z.array(DeviceInfo).optional(),
    detail: z.string().optional(),
    error: z.string().optional(),
  }),
  /** Answers device.open on a member's computer. */
  z.object({
    type: z.literal('device.open.result'),
    requestId: z.string(),
    ok: z.boolean(),
    device: DeviceInfo.optional(),
    error: z.string().optional(),
  }),
  /** Answers device.close on a member's computer. */
  z.object({
    type: z.literal('device.close.result'),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
  /** Answers device.webrtc.offer with the simulator's SDP answer. */
  z.object({
    type: z.literal('device.webrtc.answer'),
    requestId: z.string(),
    ok: z.boolean(),
    sdp: z.string().optional(),
    error: z.string().optional(),
  }),
  /** Answers device.screenshot with base64 PNG (capped well below Cloudflare's WS limit). */
  z.object({
    type: z.literal('device.screenshot.result'),
    requestId: z.string(),
    ok: z.boolean(),
    data: z
      .string()
      .max(8 * 1024 * 1024)
      .optional(),
    width: z.number().int().nonnegative().optional(),
    height: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  }),
  /** Screen state and input readiness from a thread's device simulator input bridge. */
  z.object({
    type: z.literal('device.screen'),
    streamId: z.string(),
    screen: DeviceScreenState,
  }),
  z.object({
    type: z.literal('device.input.closed'),
    streamId: z.string(),
    reason: z.string().optional(),
  }),
  /** A WebRTC viewer's peer session expired or was closed on the runner; the browser should reconnect. */
  z.object({
    type: z.literal('device.peer.expired'),
    peerSessionId: z.uuid(),
    reason: z.string().optional(),
  }),
])
export type RunnerToApi = z.infer<typeof RunnerToApi>

// API -> runner
/** A message for a thread, or a teammate handing it on. */
export const ThreadPrompt = z.object({
  type: z.literal('thread.prompt'),
  commandId: z.string(),
  /** API checks a lead's follow-up against this assignment when it queues the command. */
  projectTask: z
    .object({
      chatId: z.string(),
      id: z.string(),
      version: z.number().int(),
      /** Close this cap ticket only when the assignment and command are saved together. */
      capApproval: z.object({ ticketId: z.string(), memberId: z.string() }).optional(),
    })
    .optional(),
  /** In a project's chat: the task its text settles, in the same step as the API queues it. */
  taskAnswer: TaskAnswer.optional(),
  /** In a project's chat: the cap ticket that held it, closed in the step that queues it. */
  capApproval: z.object({ ticketId: z.string(), memberId: z.string() }).optional(),
  /** When the person sent it, however long a cap or a move held it since. */
  sentAt: z.string().optional(),
  /** The teammate that answers first. */
  thread: ThreadSpec,
  text: z.string(),
  memberId: z.string().nullable(),
  /** Teammates that answer after it, in order, each told what was said before its turn. */
  then: z.array(ThreadSpec).default([]),
  /** Set when a teammate handed the thread on: nobody wrote `text`, so it is not shown as a message. */
  handoff: z.boolean().optional(),
  /** The files that came with this message (all the thread's are in each spec). */
  attachments: z.array(ThreadAttachmentRef).default([]),
  /** The sender's id for the message: it names it while queued, and in message.user. */
  messageId: z.string().max(64).optional(),
  /** Give it to the first teammate during its running turn, if it is running one; else queue it. */
  steer: z.boolean().optional(),
  /**
   * Answered on the side already (message.side), and sent again by a person who wants it run
   * after all: it gets no side reply again.
   */
  settled: z.boolean().optional(),
  /** The earlier message it replies to: quoted to the teammate, shown above it. */
  replyTo: ReplyTo.optional(),
  /**
   * A new thread's first message: the title it has now (its first line). The
   * runner suggests a better one with a short harness run (thread.title).
   */
  nameThread: z.string().optional(),
})
export type ThreadPrompt = z.infer<typeof ThreadPrompt>

/** A raw event's source for a thread.note: settles what was asked before it, as a reply does. */
export const THREAD_NOTE_SOURCE = 'note'

/**
 * A raw event's source for a turn that waits for a free slot on its computer, the runner
 * running as many turns as it may at once: its value is a TurnWaiting. Its turn.started ends the wait.
 */
export const TURN_WAITING_SOURCE = 'turn.waiting'
export type TurnWaiting = { teammateId: string; running: number }

/**
 * A raw event's source for a turn that waits for its computer to have memory for it (the
 * runner's memoryRoom), said as soon as it waits: its value is a TurnWaitingMemory. Its
 * turn.started ends the wait. A dashboard that does not know it shows nothing of it.
 */
export const TURN_MEMORY_SOURCE = 'turn.memory'
export type TurnWaitingMemory = { teammateId: string }

/**
 * A raw event's source for a turn that gets its thread's files ready before it starts: the
 * folder it brings from the computer the thread left, the files attached to the thread. Its
 * value is a TurnPreparing; its turn.started ends it, or, when no turn follows (a thread taken
 * back after a restart that waits on a person), another with done.
 */
export const TURN_PREPARING_SOURCE = 'turn.preparing'
export type TurnPreparing = { teammateId: string; done?: boolean }

/**
 * A raw event's source for the teammates whose turns wait to answer after another teammate's
 * (a handoff, a message to several), in the order they answer: its value is a TurnNext, sent
 * each time that list changes, empty once the last of them started. A dashboard that does not
 * know it shows nothing of it.
 */
export const TURN_NEXT_SOURCE = 'turn.next'
export type TurnNext = { teammateIds: string[] }

/**
 * A failed thread whose runner said it would retry on its own (`error.retrying: true`), sent in
 * `welcome.retries` (RETRY_RESUME_PROTOCOL) so a restart during backoff, memory wait, or folder
 * restore resumes the retry instead of stranding the thread in failed.
 */
export const RetryToResume = z.object({
  thread: ThreadSpec,
  /** The retriable error the thread failed on. */
  error: z.string(),
  /** 1-based retry attempt to run next (errors + interrupted restarts since the last boundary). */
  tries: z.number().int().min(1),
  /** ISO timestamp of the latest retrying error, used to respect remaining backoff when still due. */
  failedAt: z.iso.datetime(),
  /**
   * Set when the failure happened before `turn.started` (e.g. folder restore): the input the
   * turn never received, delivered directly on the resumed retry rather than as a crashed turn.
   */
  unstarted: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('prompt'),
        text: z.string().optional(),
        messageId: z.string().optional(),
      }),
      z.object({
        kind: z.literal('approval'),
        approvalId: z.string(),
        approved: z.boolean(),
        reason: z.string().optional(),
      }),
      z.object({
        kind: z.literal('answer'),
        questionId: z.string(),
        answer: QuestionAnswer,
      }),
      z.object({
        kind: z.literal('ticket'),
        requestId: z.string(),
        answer: TicketAnswer,
      }),
    ])
    .optional(),
})
export type RetryToResume = z.infer<typeof RetryToResume>

export const ApiToRunner = z.discriminatedUnion('type', [
  /** The answer to a keepalive (RunnerToApi), from a hub object that did not wake for it. */
  z.object({ type: z.literal('keepalive') }),
  /** bundle: the SHA-256 of the runner bundle the API serves; a runner with another one updates. */
  z.object({
    type: z.literal('welcome'),
    runnerId: z.string(),
    computerId: z.string(),
    /** Its workspace: the runner names it when it connects (KEEPALIVE_PROTOCOL), to reach its hub. */
    workspaceId: z.string().optional(),
    bundle: z.string().optional(),
    /** Threads the API has as running here. One with no turn here was lost to a restart. */
    runningThreads: z.array(z.string()).optional(),
    /** Messages the API has as queued here. One the runner does not hold was lost to a restart. */
    queuedMessages: z.array(z.object({ sessionId: z.string(), messageId: z.string() })).optional(),
    /**
     * Protocol 16: threads in progress here (running, or waiting on a person),
     * each as the teammate whose turn it is, to continue a turn the runner lost.
     * Running ones left out are closed as before.
     */
    resume: z.array(ThreadSpec).optional(),
    /** Protocol 16: of the queued messages, those to queue again when lost, in order. The others are cancelled. */
    requeue: z.array(ThreadPrompt).optional(),
    /** Protocol 70 (RETRY_RESUME_PROTOCOL): failed threads whose automatic retry was cut off by a restart. */
    retries: z.array(RetryToResume).optional(),
    /**
     * BACKUP_PROTOCOL: this computer replaces another. Before any turn or browser starts, the
     * runner puts back what Brigade backed up there: account logins, then each teammate's crontab,
     * user services and browser profile. Answered with computer.restored; sent again on each
     * hello until then, and done once per id.
     */
    restore: z
      .object({
        id: z.string(),
        /** The teammates whose backups to put back. */
        teammateIds: z.array(z.string()).max(500),
        /** Shared browser profiles whose sign-in backups to put back (BROWSER_PROFILE_PROTOCOL). */
        browserProfileIds: z.array(z.string()).max(500).default([]),
        /** The accounts of this computer whose logins to put back. */
        accountIds: z.array(z.string()).max(500),
        /**
         * The thread folders backed up on this computer: those of a teammate with a crontab or
         * user services come back before those start, as they may run in them.
         */
        folders: z
          .array(z.object({ sessionId: z.string(), teammateId: z.string() }))
          .max(10_000)
          .default([]),
      })
      .optional(),
  }),
  /** The library or memory changed: fetch the manifest again. */
  z.object({ type: z.literal('library.changed') }),
  /**
   * Measure a goal (GOAL_PROTOCOL, docs/goals.md): run its contract's command in the thread's working
   * folder of `teammateId`, as that teammate, at most `timeoutSeconds`; answered with goal.measured.
   * Not a turn: the teammate does not see it.
   */
  z.object({
    type: z.literal('goal.measure'),
    measureId: z.string(),
    sessionId: z.string(),
    teammateId: z.string(),
    command: z.string().min(1).max(2_000),
    timeoutSeconds: z.number().int().min(10).max(1_800),
  }),
  /**
   * Something happened in the thread outside a turn (NOTE_PROTOCOL), shown as a raw
   * event from THREAD_NOTE_SOURCE, e.g. its pull
   * request was merged from its card: a line in the thread, and what each teammate
   * is told at the start of its next turn.
   */
  z.object({
    type: z.literal('thread.note'),
    sessionId: z.string(),
    text: z.string().min(1).max(2000),
  }),
  /**
   * The thread moves to another computer (MOVE_PROTOCOL): park its teammates,
   * archive their folders to the API's bucket, then forget it here. Answered
   * with thread.release.result once every event of it is acknowledged.
   */
  z.object({
    type: z.literal('thread.release'),
    requestId: z.string(),
    sessionId: z.string(),
    teammateIds: z.array(z.string()).min(1).max(20),
  }),
  /**
   * Back up everything that lives only on this cloud computer's disk now (BACKUP_PROTOCOL): thread
   * folders changed since their last backup, teammates' crontabs, user services and browser
   * profiles (browsers closed first), account logins. Before an idle stop and a replacement;
   * answered with computer.backup.result.
   */
  z.object({ type: z.literal('computer.backup'), requestId: z.string() }),
  /**
   * The thread was deleted (DELETE_PROTOCOL): its preview stops, and on a cloud
   * computer the folders and containers its teammates had there go.
   */
  z.object({ type: z.literal('thread.deleted'), sessionId: z.string() }),
  /**
   * A repository got a push on GitHub: bring the teammates' caches of it up to
   * date, if this computer has any. Each token is fetch-only, for a few minutes.
   */
  z.object({
    type: z.literal('repos.changed'),
    repository: z.string(),
    fetch: z.array(z.object({ teammateId: z.string(), url: z.url(), token: z.string() })).max(50),
  }),
  /**
   * Read a file a thread mentions, for a person viewing it: relative to a
   * teammate's working folder for the thread (tried in order), or an absolute
   * path inside one of them or the library mirror. Text up to FILE_VIEW_MAX;
   * with `image`, an image's or PDF's bytes (VIEWABLE_FILE) up to IMAGE_VIEW_MAX instead.
   */
  z.object({
    type: z.literal('thread.file.read'),
    requestId: z.string(),
    sessionId: z.string(),
    teammateIds: z.array(z.string()).min(1).max(10),
    path: z.string().min(1).max(1000),
    image: z.boolean().optional(),
  }),
  /**
   * A person saves a text file of a teammate's working folder for the thread
   * (CODE_EDIT_PROTOCOL): relative to it, or an absolute path inside it, never the
   * library mirror. With `base`, only while the file's SHA-256 is still that.
   */
  z.object({
    type: z.literal('thread.file.write'),
    requestId: z.string(),
    sessionId: z.string(),
    teammateId: z.string(),
    path: z.string().min(1).max(1000),
    text: z.string().max(FILE_VIEW_MAX),
    base: z.string().optional(),
  }),
  /**
   * Find where an element of the thread's preview is written (CODE_EDIT_PROTOCOL):
   * its text, searched in the preview's folder of the teammate's working folder.
   */
  z.object({
    type: z.literal('thread.source.find'),
    requestId: z.string(),
    sessionId: z.string(),
    teammateId: z.string(),
    cwd: z.string().max(500),
    text: z.string().min(1).max(500),
    components: z.array(z.string().max(100)).max(8).optional(),
  }),
  /**
   * The code panel's view of a teammate's working folder for the thread
   * (CODE_TREE_PROTOCOL): a folder's entries (list, `path` relative to it, '' for
   * itself), files by name (find), lines by text (grep), or open files' hashes, to
   * see when one changed (hashes). From CODE_CHANGES_PROTOCOL on, the files that
   * differ from the last commit of their repository (changes), a file as in that
   * commit (original), and files put back as they are in it (revert); newer runners
   * compare to where the branch left its default branch instead, and say so (base). Never
   * outside the working folder.
   */
  z.object({
    type: z.literal('thread.code'),
    requestId: z.string(),
    sessionId: z.string(),
    teammateId: z.string(),
    op: z.enum(['list', 'find', 'grep', 'hashes', 'changes', 'original', 'revert']),
    path: z.string().max(1000).optional(),
    query: z.string().max(200).optional(),
    paths: z.array(z.string().max(1000)).max(CODE_CHANGES_MAX).optional(),
  }),
  /**
   * A person restarts or stops a thread's preview; touch: someone has it open,
   * which keeps it from expiring.
   */
  z.object({
    type: z.literal('preview.control'),
    sessionId: z.string(),
    action: z.union([PreviewAction, z.literal('touch')]),
    /** Why it stops, for a person (a pull request merged); else "Stopped by a person". */
    reason: z.string().max(200).optional(),
    /**
     * restart: whoever restarts it may drive the computer's simulators (as preview.start's
     * `devices`): a mobile app opens on one again. Unset: it does not.
     */
    devices: z.boolean().optional(),
  }),
  /**
   * A person starts a thread's preview without a turn: again as it last
   * started, or from the saved setup of a repository one of these teammates
   * (first the one to try first) has checked out in it. Answered with
   * preview.start.result once it is starting; its events tell the rest.
   */
  z.object({
    type: z.literal('preview.start'),
    requestId: z.string(),
    sessionId: z.string(),
    teammateIds: z.array(z.string()).min(1).max(10),
    repository: z.string().max(200).optional(),
    /**
     * Whoever starts it has Device simulators (the devices feature): a mobile app's preview
     * opens on one (PreviewRecipe.device). Unset from APIs before it: it does not.
     */
    devices: z.boolean().optional(),
  }),
  /** A thread's preview output, for a person viewing it. */
  z.object({ type: z.literal('preview.logs'), requestId: z.string(), sessionId: z.string() }),
  /**
   * Write a new project's brief from its website's text: a short run on a
   * member's account with the harness's small model, and no tools at all.
   */
  z.object({
    type: z.literal('project.describe'),
    requestId: z.string(),
    account: AccountRef,
    url: z.string().max(2000),
    /** The site's pages as text, already cut to size by the API. */
    text: z.string().max(PROJECT_SITE_TEXT_MAX),
    /** The images the site offers as its logo, each said in words: where it is, its alt, its file. */
    logos: z.array(z.string().max(300)).max(PROJECT_LOGO_CANDIDATES_MAX).default([]),
  }),
  /** The API now serves another runner bundle (sent to every connected runner). */
  z.object({ type: z.literal('update.available'), bundle: z.string() }),
  z.object({
    type: z.literal('update.required'),
    minProtocolVersion: z.number().int(),
    bundle: z.string().optional(),
  }),
  /** Highest contiguous seq stored per thread. The runner drops buffered events up to it. */
  z.object({ type: z.literal('ack'), sessionId: z.string(), seq: z.number().int() }),
  ThreadPrompt,
  z.object({
    type: z.literal('thread.approval'),
    commandId: z.string(),
    thread: ThreadSpec,
    approvalId: z.string(),
    approved: z.boolean(),
    reason: z.string().optional(),
    memberId: z.string(),
  }),
  /**
   * A held call decided once no tool waited on it (the API's src/held-calls.ts): its approval, whose
   * id is its ticket's, shows decided. It starts no turn: the thread hears the result apart.
   */
  z.object({
    type: z.literal('thread.settle'),
    commandId: z.string(),
    sessionId: z.string(),
    teammateId: z.string(),
    approvalId: z.string(),
    approved: z.boolean(),
    memberId: z.string().nullable(),
    /** The thread's latest arrival here (ThreadSpec.moved): taken in first, as a spec's is. */
    moved: ThreadSpec.shape.moved,
  }),
  /** A person's answer to the harness's question. */
  z.object({
    type: z.literal('thread.answer'),
    commandId: z.string(),
    thread: ThreadSpec,
    questionId: z.string(),
    answer: QuestionAnswer,
    memberId: z.string(),
  }),
  /** A person's answer to a ticket the teammate opened (open_ticket). */
  z.object({
    type: z.literal('thread.ticket'),
    commandId: z.string(),
    thread: ThreadSpec,
    requestId: z.string(),
    answer: TicketAnswer,
    memberId: z.string(),
  }),
  /** A person asks the teammate whose turn failed to try it again (RETRY_PROTOCOL). */
  z.object({
    type: z.literal('thread.retry'),
    /** A project turn blocked before it could consume its prompt or decision. */
    unstarted: RetryToResume.shape.unstarted,
    /** Ordered inputs for one retry. One spec per additional responder, as for a prompt. */
    projectInputs: z
      .array(
        z.object({
          id: z.string(),
          teammateId: z.string(),
          input: z.union([
            RetryToResume.shape.unstarted.unwrap(),
            // Still queued at restart. Unlike an already read prompt this
            // must go through the normal message queue, with its files.
            ThreadPrompt.pick({ text: true, memberId: true, replyTo: true }).extend({
              kind: z.literal('queued'),
              messageId: z.string(),
              attachmentIds: z.array(z.string()),
              then: z.array(z.string()),
            }),
          ]),
        }),
      )
      .optional(),
    then: z.array(ThreadSpec).optional(),
    commandId: z.string(),
    thread: ThreadSpec,
    /** The error the turn stopped on, as the thread shows it: the teammate is told it. */
    error: z.string().max(10_000).optional(),
    memberId: z.string(),
  }),
  z.object({
    type: z.literal('thread.interrupt'),
    commandId: z.string(),
    sessionId: z.string(),
    /** Stop only this turn (turn.started's turnId). Unset: whichever runs. */
    turnId: z.string().optional(),
  }),
  /**
   * A queued message: cancel it, change its text, or steer it into the
   * teammate's running turn (it stays queued if that cannot be done). From
   * SIDE_REPLY_PROTOCOL, for a message answered on the side: keep, to leave it for after
   * the turn rather than have it given to it; queue, to have one its side reply settled
   * run after all (steer gives it to the running turn).
   */
  z.object({
    type: z.literal('thread.queued'),
    moved: ThreadSpec.shape.moved,
    /** An open project message can be held by the API across a restart. */
    projectQueued: z
      .object({
        waitingFor: z.enum(['turn', 'person']),
        attachments: z.array(MessageAttachment).optional(),
        replyTo: ReplyTo.optional(),
      })
      .optional(),
    commandId: z.string(),
    sessionId: z.string(),
    messageId: z.string(),
    action: z.enum(['cancel', 'edit', 'steer', 'keep', 'queue']),
    /** The new text, for edit. */
    text: z.string().max(100_000).optional(),
    memberId: z.string(),
  }),
  /**
   * Open a window of the teammate's (or a shared profile's) browser on the computer's desktop,
   * e.g. for a person to sign it in to a site. Cloud computers only.
   */
  z.object({
    type: z.literal('browser.open'),
    commandId: z.string(),
    teammateId: z.string().optional(),
    teammateName: z.string().optional(),
    /** Shared browser profile to open instead of a teammate's private browser (BROWSER_PROFILE_PROTOCOL). */
    profileId: z.string().optional(),
    profileName: z.string().optional(),
    url: z.url({ protocol: /^https?$/ }).optional(),
  }),
  /**
   * Bring the thread's own tab to the front of its teammate's (or shared profile's) browser, for
   * people watching the thread's desktop (FOCUS_PROTOCOL). Cloud computers only.
   */
  z.object({
    type: z.literal('browser.focus'),
    teammateId: z.string(),
    sessionId: z.string(),
    /** Shared browser profile used by this thread, when any (BROWSER_PROFILE_PROTOCOL). */
    profileId: z.string().optional(),
  }),
  /**
   * Remove a deleted shared browser profile from the cloud computer: stops its Chrome and removes
   * its profile data (BROWSER_PROFILE_PROTOCOL).
   */
  z.object({
    type: z.literal('browser.profile.delete'),
    commandId: z.string(),
    profileId: z.string(),
  }),
  /**
   * The cloud computer's desktop clipboard, for a person in control copying
   * and pasting through the desktop view: set it to `text`, or read it.
   */
  z.object({
    type: z.literal('desktop.clipboard'),
    requestId: z.string(),
    text: z.string().max(CLIPBOARD_MAX).optional(),
  }),
  /** A person takes control of a thread: the teammate stops, now or after its current turn. */
  z.object({
    type: z.literal('thread.takeover'),
    commandId: z.string(),
    thread: ThreadSpec,
    memberId: z.string(),
    interrupt: z.boolean(),
    /**
     * Open the page the thread was on again if its browser stopped since: the desktop is free for it
     * (nobody records a task there, no other member has control). Unset: not opened.
     */
    openPage: z.boolean().optional(),
  }),
  /** Control returns to the teammate, with the person's note and the files changed meanwhile. */
  z.object({
    type: z.literal('thread.handback'),
    commandId: z.string(),
    thread: ThreadSpec,
    memberId: z.string(),
    note: z.string(),
  }),
  /**
   * A terminal in the thread's directory: on a cloud computer as the teammate's user, on a member's
   * own computer (TERMINAL_PROTOCOL) as that member, in their login shell. Output streams back.
   */
  z.object({
    type: z.literal('terminal.open'),
    terminalId: z.string(),
    thread: ThreadSpec,
    memberId: z.string(),
    /** Who opened it, for the note the thread gets of what they ran (TERMINAL_PROTOCOL). */
    memberName: z.string().max(200).optional(),
    cols: TerminalCols,
    rows: TerminalRows,
  }),
  /** The terminal's new size (TERMINAL_PROTOCOL): set on its shell's terminal, which redraws. */
  z.object({
    type: z.literal('terminal.resize'),
    terminalId: z.string(),
    cols: TerminalCols,
    rows: TerminalRows,
  }),
  z.object({
    type: z.literal('terminal.input'),
    terminalId: z.string(),
    data: z.string().max(65_536),
  }),
  z.object({ type: z.literal('terminal.close'), terminalId: z.string() }),
  /** Device simulator requests from the dashboard on a member's computer (docs/devices.md). */
  z.object({
    type: z.literal('device.list'),
    requestId: z.string(),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('device.open'),
    requestId: z.string(),
    sessionId: z.string(),
    deviceId: z.string().min(1).max(256),
    platform: DevicePlatform,
    boot: z.boolean().optional(),
    turn: DeviceTurnConfig.optional(),
  }),
  z.object({
    type: z.literal('device.close'),
    requestId: z.string(),
    sessionId: z.string(),
    deviceId: z.string().min(1).max(256).optional(),
    shutdown: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('device.screenshot'),
    requestId: z.string(),
    sessionId: z.string(),
    deviceId: z.string().min(1).max(256).optional(),
  }),
  z.object({
    type: z.literal('device.webrtc.offer'),
    requestId: z.string(),
    sessionId: z.string(),
    deviceId: z.string().min(1).max(256),
    platform: DevicePlatform,
    peerSessionId: z.uuid(),
    sdp: z.string().min(1).max(256_000),
    turn: DeviceTurnConfig.optional(),
  }),
  z.object({
    type: z.literal('device.webrtc.close'),
    sessionId: z.string(),
    deviceId: z.string().min(1).max(256),
    platform: DevicePlatform,
    peerSessionId: z.uuid(),
  }),
  z.object({
    type: z.literal('device.input.open'),
    streamId: z.string(),
    sessionId: z.string(),
    deviceId: z.string().min(1).max(256),
    platform: DevicePlatform,
  }),
  z.object({
    type: z.literal('device.input.send'),
    streamId: z.string(),
    event: DeviceInputEvent,
  }),
  z.object({ type: z.literal('device.input.close'), streamId: z.string() }),
  z.object({ type: z.literal('device.peer.heartbeat'), peerSessionId: z.uuid() }),
  /** The connector call (or credential request) waits for a person's approval (ticket). */
  z.object({
    type: z.literal('connector.pending'),
    callId: z.string(),
    ticketId: z.string(),
    target: z.string(),
    /** Why a person must decide, when it is not the usual approval, e.g. a reached cap. */
    reason: z.string().optional(),
    /** The person may also allow it for good: a credential's grant, without asking. */
    always: z.boolean().optional(),
  }),
  /** Answers a connector call or a credential request. A released credential's secret is in output. */
  z.object({
    type: z.literal('connector.result'),
    callId: z.string(),
    ok: z.boolean(),
    output: z.unknown().optional(),
    /** In place of `output`: the answer is large, and waits in storage (ANSWERS_PROTOCOL). */
    stored: StoredAnswer.optional(),
    error: z.string().optional(),
    /** Set when a person decided on the call. */
    decision: z
      .object({ ticketId: z.string(), approved: z.boolean(), memberId: z.string() })
      .optional(),
    /** Files the call brought into the thread (e.g. an email's attachment): put in the caller's folder first. */
    attachments: z.array(ThreadAttachmentRef).optional(),
  }),
  /** Run the vendor's own login command into this account's config directory. */
  z.object({
    type: z.literal('account.login.start'),
    loginId: z.string(),
    account: AccountRef,
    /** An OpenAI-compatible endpoint's address, to check its key against (ENDPOINT_PROTOCOL). */
    baseUrl: EndpointUrl.optional(),
  }),
  /** The one-time code from the vendor's page. Relayed, never stored or logged. */
  z.object({
    type: z.literal('account.login.code'),
    loginId: z.string(),
    code: z.string().max(4000),
  }),
  z.object({ type: z.literal('account.login.cancel'), loginId: z.string() }),
  /** Sign the account out and delete its config directory. */
  z.object({ type: z.literal('account.remove'), account: AccountRef }),
])
export type ApiToRunner = z.infer<typeof ApiToRunner>
