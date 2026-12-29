import {
  accountRuns,
  APP_FEATURES,
  BROWSER_PROFILE_PROTOCOL,
  Effort,
  type Feature,
  loginOf,
  PI_PROTOCOL,
  ANTIGRAVITY_PROTOCOL,
  OPENROUTER_PROTOCOL,
  PI_ENDPOINT_PROTOCOL,
  teammateHarness,
  loginName,
  folderExceptions,
  libraryAccessFor,
  MCP_PROTOCOL,
  type HarnessId,
  type TeammateHarness,
  type ThreadSpec,
  runModel,
  threadRun,
  THREAD_RUN_PROTOCOL,
  type HarnessRun,
  piOpen,
  piRunsOn,
  PI_KEYS_ONLY,
} from '@brigade/contracts'
import { HTTPException } from 'hono/http-exception'
import { mayWrite } from './account-sharing.js'
import { resolveThreadBrowserProfile } from './browser-profiles.js'
import { chiefActs, personRules } from './chief-rules.js'
import { usableIn } from './apps.js'
import { hubs } from './hub.js'
import { customMcp } from './mcp-servers.js'
import { isMcp } from './mcp-tools.js'
import { catalogVersion, grantOperations, takesCatalogs } from './catalogs.js'
import { threadAttachments } from './attachments.js'
import { chiefRoster } from './chief.js'
import { runnerEffort } from './runner-effort.js'
import { prisma, type ScopedDb } from './db.js'
import type { WorkspaceScope } from './scope.js'
import type { ConnectorKind } from './connectors/types.js'
import { connectors } from './connectors/index.js'
import { threadAddress } from './connectors/email.js'
import { threadDesignSystems } from './designs.js'
import { threadSkills } from './skills.js'
import { playbookAccount, threadPlaybook } from './playbooks.js'
import { wantsMachine } from './preview-machines.js'
import { appOpen, featuresOfMember } from './features.js'
import { isChat, rosterOf } from './project-chat.js'
import type { Settling } from './project-dispatch.js'
import { gitAccess } from './git.js'
import { specItems } from './lists.js'
import { folderRules } from './library-folders.js'
import { threadInitiative } from './initiatives.js'
import { projectCatalog, threadProject } from './projects.js'
import { accountRef, usableAccounts } from './routes/accounts.js'
import { sideOf } from './side-chats.js'

/** A teammate of the workspace by id or name, so "Ada" works as well as its id. */
export async function findTeammate(db: ScopedDb, ref: string) {
  return (
    (await db.teammate.findFirst({ where: { id: ref, archivedAt: null } })) ??
    (await db.teammate.findFirst({
      where: { name: { equals: ref.trim(), mode: 'insensitive' }, archivedAt: null },
    }))
  )
}

/** Why no teammate has that name, with the names it may be: the team, as a teammate reads it. */
export async function noSuchTeammate(db: ScopedDb, ref: string) {
  const team = await db.teammate.findMany({
    where: { archivedAt: null },
    select: { name: true },
    orderBy: { name: 'asc' },
  })
  return `No teammate is called "${ref}". The team: ${team.map((t) => t.name).join(', ')}.`
}

/**
 * Harness permission mode for a thread: built-in tools run without asking, on
 * any computer. Brigade does not ask before an action unless the teammate
 * opens a ticket (connector writes are still checked by the API).
 */
function permissionMode(_kind: 'cloud' | 'member_machine'): ThreadSpec['permissionMode'] {
  return 'allow-all'
}

export async function loadThread(db: ScopedDb, id: string) {
  const thread = await db.session.findFirst({
    where: { id },
    include: {
      teammate: true,
      computer: true,
      teammates: { include: { teammate: true }, orderBy: { joinedAt: 'asc' } },
      parent: { select: { id: true, title: true, parentId: true } },
      startedBy: { select: { suggestions: true, autoMerge: true, role: true } },
    },
  })
  if (!thread) throw new HTTPException(404, { message: 'Thread not found' })
  return thread
}

export type LoadedThread = Awaited<ReturnType<typeof loadThread>>
export type ThreadTeammate = LoadedThread['teammate']

/** The teammate a message that mentions nobody goes to: whoever was asked last. */
export function currentTeammate(thread: LoadedThread): ThreadTeammate {
  const latest = thread.teammates.reduce<LoadedThread['teammates'][number] | undefined>(
    (best, t) => (!best || t.lastTurnAt > best.lastTurnAt ? t : best),
    undefined,
  )
  return latest?.teammate ?? thread.teammate
}

/** A teammate of the thread by id; the thread's own when unknown or gone. */
export function teammateIn(thread: LoadedThread, teammateId: string | undefined): ThreadTeammate {
  return thread.teammates.find((t) => t.teammateId === teammateId)?.teammate ?? thread.teammate
}

/**
 * The teammate a runner says is acting in a thread: it must be in the thread.
 * Unset (an older runner): the thread's starting teammate.
 */
export async function actingTeammate(
  db: ScopedDb,
  session: { id: string; teammateId: string },
  teammateId: string | undefined,
) {
  const seat = await db.threadTeammate.findFirst({
    where: { sessionId: session.id, teammateId: teammateId ?? session.teammateId },
    include: { teammate: true },
  })
  if (seat) return seat.teammate
  return teammateId ? null : db.teammate.findFirst({ where: { id: session.teammateId } })
}

export const noAccount = (harness: string) =>
  new HTTPException(409, {
    message: `No ${loginName(harness === 'codex' || harness === 'antigravity' || harness === 'openrouter' || harness === 'endpoint' ? harness : 'claude_code')} account you can use on this computer is ready. Add or sign in to one under Accounts.`,
  })

/** The thread's latest arrival on its computer, as a spec says it (ThreadSpec.moved). */
export function movedOf(thread: {
  movedAt: Date | null
  movedFrom: string | null
  movedSeq: number | null
  computer: { kind: string; name: string }
}) {
  if (!thread.movedAt) return undefined
  return {
    at: thread.movedAt.toISOString(),
    from: thread.movedFrom ?? 'another computer',
    to: thread.computer.kind === 'cloud' ? 'the cloud computer' : thread.computer.name,
    seq: thread.movedSeq ?? 0,
  }
}

/** The App accounts a teammate is granted, with their App: usableGrants picks a thread's. */
export const teammateGrants = (db: ScopedDb, teammateId: string) =>
  db.grant.findMany({
    where: { teammateId, connection: { status: { not: 'removed' } } },
    include: {
      connection: {
        include: { app: { select: { disabledTools: true, mcp: true, updatedAt: true } } },
      },
    },
  })

/**
 * The granted accounts a teammate uses in a thread: its spec's connectors, and list_apps'
 * own (src/app-calls.ts). A member's own account (reach mine) only in the threads they
 * started. In a playbook's thread, only the Apps it declares, and no more than the access it
 * declares for each: a mail written to trap it cannot reach any other App its teammate has.
 * Brigade's own addresses: a project's inbox only in its project's threads, an agent's address
 * only for that agent, shown as the variant this thread writes from (riley.lovarank@).
 */
export async function usableGrants(
  db: ScopedDb,
  thread: { startedByMemberId: string; projectId: string | null },
  teammateId: string,
  granted: Awaited<ReturnType<typeof teammateGrants>>,
  playbook: Parameters<typeof playbookAccount>[0] | null,
) {
  const mailIds = granted.filter((g) => g.connection.kind === 'email').map((g) => g.connection.id)
  const mail = mailIds.length
    ? await db.mailAddress.findMany({ where: { connectionId: { in: mailIds }, releasedAt: null } })
    : []
  const mailAddress = new Map<string, string>()
  for (const address of mail) {
    if (!address.connectionId) continue
    if (address.kind === 'inbox' && address.projectId !== thread.projectId) continue
    if (address.kind === 'agent' && address.teammateId !== teammateId) continue
    mailAddress.set(
      address.connectionId,
      (await threadAddress(db, address.connectionId, thread.projectId)) ?? '',
    )
  }
  return granted
    .filter((g) => usableIn(g.connection, thread))
    .filter((g) => g.connection.kind !== 'email' || mailAddress.has(g.connection.id))
    .map((g) =>
      g.connection.kind === 'email'
        ? {
            ...g,
            connection: {
              ...g.connection,
              externalAccount: mailAddress.get(g.connection.id) || g.connection.externalAccount,
            },
          }
        : g,
    )
    .flatMap((g) => {
      if (!playbook) return [g]
      // An App one of its roles accepts; where a setting picks the role's account (its inbox,
      // its analytics tool), that account alone. A server added by its URL only when picked.
      const access = playbookAccount(playbook, g.connection)
      if (!access) return []
      return [access === 'read' ? { ...g, scope: 'read' as const } : g]
    })
}

/**
 * Pi and Antigravity run only where they are open to the thread's person and its runner knows them;
 * Pi on an OpenRouter model, only where the runner knows OpenRouter accounts.
 */
export async function harnessAllowed(
  thread: LoadedThread,
  harness: TeammateHarness,
  model: string | null,
) {
  if (harness === 'pi') await piAllowed(thread, loginOf(harness, model))
  if (harness === 'antigravity') await antigravityAllowed(thread)
}

/**
 * The harness and model the teammate's turn under way in the thread started on: its latest
 * turn.started since the pick was saved (Session.runSeq: a turn started before had ended then, the
 * pick being saved only between turns, whether it completed or failed), with no turn.completed
 * after it; as the teammate's own when it is that, or a model its harness still lists. None before
 * such a turn, or from a runner before PI_PROTOCOL, whose turn.started names neither.
 */
async function runningOn(
  thread: { id: string; runSeq: number | null },
  teammate: HarnessRun & { id: string },
) {
  const row = await prisma.sessionEvent.findFirst({
    where: {
      sessionId: thread.id,
      type: 'turn.started',
      seq: { gt: thread.runSeq ?? -1 },
      data: { path: ['teammateId'], equals: teammate.id },
    },
    orderBy: { seq: 'desc' },
    select: { seq: true, data: true },
  })
  // That turn ended (turn.completed after it): none is under way, and the next one takes the pick,
  // though the thread already shows running for a message waiting for its turn.
  if (
    row &&
    (await prisma.sessionEvent.count({
      where: { sessionId: thread.id, type: 'turn.completed', seq: { gt: row.seq } },
    }))
  )
    return undefined
  const started = row?.data as { harness?: string; model?: string | null } | undefined
  if (!started?.harness) return undefined
  const ran = { harness: started.harness, model: started.model ?? null }
  // The teammate's own: as it is saved (Claude Code's Default is null, not the model it ran).
  if (ran.harness === teammate.harness && ran.model === runModel(teammate.harness, teammate.model))
    return { harness: teammate.harness, model: teammate.model }
  // A model its harness no longer lists: the teammate's own.
  return threadRun(teammate, ran)
}

/**
 * A computer's runner makes its agent anew on a change of the thread's model (THREAD_RUN_PROTOCOL);
 * unknown (offline): yes, as most have updated by the time it connects.
 */
export async function takesThreadRun(workspaceId: string, computerId: string) {
  const protocol = await hubs
    .get(workspaceId)
    .runnerProtocol(computerId)
    .catch(() => undefined)
  return protocol === undefined || protocol >= THREAD_RUN_PROTOCOL
}

/** The runner this far is too old for a thread's own model. */
export const tooOldForThreadRun = () =>
  new HTTPException(409, {
    message:
      "This computer's Brigade is too old to change the model in a thread. It updates by itself after a quiet while; try again then.",
  })

/** Why a thread's model can't change now: a turn runs, waits or is queued, or it moves. */
const notBetweenTurns = (thread: { teammate: { name: string } }) =>
  new HTTPException(409, {
    message: `${thread.teammate.name}'s model changes between turns: try again once this one ends.`,
  })

/**
 * Keep a thread's pick, only while nothing runs, waits, is queued for its computer or moves in it,
 * checked in the same statement as the write: a prompt or a move that came in since the checks
 * above is not given another model than the one it was made with.
 */
export async function saveThreadRun(thread: LoadedThread, run: HarnessRun | null) {
  const saved = await prisma.$executeRaw`
    UPDATE "Session"
    SET harness = ${run?.harness ?? null}, model = ${run?.model ?? null}, "runSeq" = "lastSeq"
    WHERE id = ${thread.id} AND "workspaceId" = ${thread.workspaceId}
      AND status NOT IN ('running', 'starting', 'waiting', 'paused') AND move IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "RunnerCommand" c
        WHERE c."sessionId" = ${thread.id} AND c.status = 'pending' AND c.type = 'thread.prompt'
      )`
  if (!saved) throw notBetweenTurns(thread)
}

/**
 * A turn runs, is queued, waits on a person, or is paused to go on later (an account out of
 * usage) in it: its model stays as it is until that ends.
 */
const threadBusy = (status: string) =>
  status === 'running' || status === 'starting' || status === 'waiting' || status === 'paused'

/**
 * A harness and model picked for a thread (ThreadRun): open to its person, with an account of its
 * login they may use on the thread's computer, so that its next turn can run. Only between turns:
 * a queued message, an answer to a waiting call or a turn resumed after a restart would otherwise
 * run on another model, or in another harness's session, than the one it started in.
 */
export async function threadRunAllowed(db: ScopedDb, thread: LoadedThread, run: HarnessRun | null) {
  if (threadBusy(thread.status) || thread.move) throw notBetweenTurns(thread)
  if (!run) return
  if (!(await takesThreadRun(thread.workspaceId, thread.computer.id))) throw tooOldForThreadRun()
  await harnessAllowed(thread, run.harness, run.model)
  const login = loginOf(run.harness, run.model)
  const [account] = await usableAccounts(db, {
    memberId: thread.startedByMemberId,
    computerId: thread.computerId,
    harness: run.harness,
    model: run.model,
  })
  if (!account) throw noAccount(login)
}

/**
 * Both Pi flags allow OpenRouter and OpenAI-compatible endpoints. A runner older than PI_PROTOCOL could not read
 * its spec. On an OpenRouter model, on one that knows OpenRouter accounts (OPENROUTER_PROTOCOL).
 */
async function piAllowed(thread: LoadedThread, login: HarnessId) {
  const features = await featuresOfMember(thread.startedByMemberId, thread.workspaceId)
  if (!piRunsOn(features, login))
    throw new HTTPException(409, {
      message: piOpen(features)
        ? PI_KEYS_ONLY
        : 'Teammates on Pi are not open to this workspace. Switch it to Claude Code or Codex.',
    })
  const protocol = await hubs
    .get(thread.workspaceId)
    .runnerProtocol(thread.computer.id)
    .catch(() => undefined)
  if (protocol !== undefined && protocol < PI_PROTOCOL)
    throw new HTTPException(409, {
      message:
        "This computer's Brigade is too old to run a teammate on Pi. It updates by itself after a quiet while; try again then.",
    })
  if (login === 'openrouter' && protocol !== undefined && protocol < OPENROUTER_PROTOCOL)
    throw new HTTPException(409, {
      message:
        "This computer's Brigade is too old to run OpenRouter models. It updates by itself after a quiet while; try again then.",
    })
  if (login === 'endpoint' && protocol !== undefined && protocol < PI_ENDPOINT_PROTOCOL)
    throw new HTTPException(409, {
      message:
        "This computer's Brigade is too old to run an OpenAI-compatible endpoint's models. It updates by itself after a quiet while; try again then.",
    })
}

/**
 * A teammate on Antigravity runs only where the antigravity_harness feature is open to the person
 * the thread works for, and on a runner that knows Antigravity (ANTIGRAVITY_PROTOCOL).
 */
async function antigravityAllowed(thread: LoadedThread) {
  if (
    !(await featuresOfMember(thread.startedByMemberId, thread.workspaceId)).has(
      'antigravity_harness',
    )
  )
    throw new HTTPException(409, {
      message:
        'Teammates on Antigravity are not open to this workspace. Switch it to Claude Code or Codex.',
    })
  const protocol = await hubs
    .get(thread.workspaceId)
    .runnerProtocol(thread.computer.id)
    .catch(() => undefined)
  if (protocol !== undefined && protocol < ANTIGRAVITY_PROTOCOL)
    throw new HTTPException(409, {
      message:
        "This computer's Brigade is too old to run a teammate on Antigravity. It updates by itself after a quiet while; try again then.",
    })
}

/**
 * The thread's spec, with the account it should run on next: its current
 * account if still usable, else the next one its starter may run on (src/account-sharing.ts).
 */
export async function specFor(
  db: ScopedDb,
  thread: LoadedThread,
  options: { requireUsage?: boolean; teammate?: ThreadTeammate; settling?: Settling } = {},
): Promise<ThreadSpec> {
  // The teammate whose turn it is; by default the one asked last. The one that started the thread
  // runs on the harness and model picked for it in its composer, if any (threadRun).
  const whose = options.teammate ?? currentTeammate(thread)
  // As a teammate runs it: no teammate row holds an account's login (StoredHarness).
  const asked = { ...whose, harness: teammateHarness(whose.harness) }
  // Not on a runner that would keep a warm session on the teammate's own model (THREAD_RUN_PROTOCOL).
  // While a turn is under way (an answer, a resume, a message queued behind it), the run it
  // started on: a pick saved in a race with it never moves it to another model or session.
  // Its first turn (a new thread starts `starting`, with no turn.started yet) takes the pick.
  // Before its first turn, the pick stays whatever the runner: the hub holds a prompt on a thread's
  // own model for an updated one (sendKept). A runner too old that connected between the start's
  // check and this would otherwise run a schedule's run, or a thread started on a model, on the
  // teammate's own, though the thread says otherwise.
  const pick =
    asked.id === thread.teammateId &&
    thread.harness &&
    ((await takesThreadRun(thread.workspaceId, thread.computer.id)) ||
      !(await prisma.sessionEvent.findFirst({
        where: { sessionId: thread.id, type: 'turn.started' },
        select: { seq: true },
      })))
      ? threadRun(asked, thread)
      : asked
  const picked =
    asked.id !== thread.teammateId
      ? asked
      : threadBusy(thread.status)
        ? ((await runningOn(thread, asked)) ?? pick)
        : pick
  const teammate = { ...asked, harness: picked.harness, model: picked.model }
  // What the spec names as the thread's own pick: none when it is the teammate's own.
  const model =
    picked.harness !== asked.harness || picked.model !== asked.model ? picked.model : null
  await harnessAllowed(thread, teammate.harness, teammate.model)
  // The login its turns run on: Pi's is its model's vendor's (loginOf).
  const login = loginOf(teammate.harness, teammate.model)
  // Each a trip to the database, none waiting on another: asked together.
  const [
    [account, ...fallbacks],
    granted,
    roster,
    rules,
    attachments,
    designSystems,
    project,
    projects,
    [imageAccount],
    playbook,
    items,
  ] = await Promise.all([
    usableAccounts(db, {
      memberId: thread.startedByMemberId,
      computerId: thread.computerId,
      harness: teammate.harness,
      preferredId: thread.accountId,
      model: teammate.model,
    }),
    // The connections this teammate is granted, as tool specs. Never a credential.
    teammateGrants(db, teammate.id),
    teammate.kind === 'chief' ? chiefRoster(db) : [],
    folderRules(db),
    threadAttachments(db, thread.id),
    threadDesignSystems(db, teammate.id, thread.projectId),
    threadProject(db, thread.projectId),
    projectCatalog(db),
    login === 'codex'
      ? []
      : usableAccounts(db, {
          memberId: thread.startedByMemberId,
          computerId: thread.computerId,
          harness: 'codex',
        }),
    threadPlaybook(db, thread.playbookRunId, thread.playbookTeammate),
    specItems(db, thread.id),
  ])
  // Takeover and terminals need no usage: they may use the thread's current account as is.
  const current =
    account ??
    (options.requireUsage === false && thread.accountId
      ? await db.account
          .findFirst({ where: { id: thread.accountId } })
          .then((a) => (a && accountRuns(a, teammate.harness, teammate.model) ? a : null))
      : null)
  if (!current) throw noAccount(login)
  // Chief's daily pass for a person (src/chief-pass.ts): it reads and answers by their rules, with
  // no App, repository or computer of anyone's to act on.
  const passing = !!thread.chiefPassId && teammate.kind === 'chief'
  // The person the thread works for (src/chief-rules.ts): once Chief acts on their rules
  // (chiefActs), they reach its teammates, and with their pass on, each is told what Chief's answers
  // in their name are, in their own threads, where a pass answers. While rules are calibrated, only
  // their pass reads them, to recommend: teammates ask as before. Not in a playbook's run, which its
  // playbook says how to run, nor in a pass, whose brief has them, nor in a thread several people
  // ask in: whose rules would they be?
  const asker = await askedBy(db, thread.id)
  const personId = asker === SEVERAL_ASKERS ? null : (asker ?? thread.startedByMemberId)
  const person = personId && !playbook && !passing ? await personRules(db, personId) : null
  // The pass's person, or the thread's: whether their rules act. Asked only of someone with rules,
  // a pass on, or a pass running.
  const rulesAct = passing
    ? await chiefActs(thread.startedByMemberId, thread.workspaceId)
    : !!personId &&
      (!!person?.text || !!person?.pass) &&
      (await chiefActs(personId, thread.workspaceId))
  const personRule = rulesAct && person?.text ? { person: person.person, text: person.text } : null
  const chiefAnswers = rulesAct && !!person?.pass && thread.origin === 'member' && !thread.parentId
  const grants = passing ? [] : await usableGrants(db, thread, teammate.id, granted, playbook)
  const github = grants.some(
    (g) => g.connection.kind === 'github' && g.connection.status === 'active',
  )
  // A machine of its own (the preview_machines feature, which its starter turned on): its preview
  // runs there, and its teammates get the tools to run heavy commands there. Not in Chief's pass.
  const machine = !passing && thread.computer.kind === 'cloud' && (await wantsMachine(thread))
  const features = await featuresOfMember(thread.startedByMemberId, thread.workspaceId)
  // Apps (docs/apps.md; `tools` on the wire): for teammates of a thread whose starter has the feature.
  const tools = !passing && features.has('apps')
  // Mobile device simulators (docs/devices.md): behind the `devices` feature flag.
  const devices = !passing && features.has('devices')
  const closedApps = await closedAppKinds(db, thread, features)
  // The harnesses its teammates may run on, named in the instructions (Questions about Brigade).
  const harnesses: TeammateHarness[] = [
    'claude_code',
    'codex',
    ...(piOpen(features) ? (['pi'] as const) : []),
    ...(features.has('antigravity_harness') ? (['antigravity'] as const) : []),
  ]
  // Missions (docs/missions.md): the mission the thread works for, when its starter has the feature.
  // Not in Chief's pass nor a playbook's run, which their own briefs steer.
  const mission = passing || playbook ? null : await threadInitiative(db, thread)
  const missions = !passing && !playbook && features.has('missions')
  // Themes (docs/themes.md): the starter's own look, in a thread they started, when they have it,
  // while nobody else asks there (the API checks again at each call).
  const themes =
    !passing &&
    !playbook &&
    thread.origin === 'member' &&
    features.has('themes') &&
    (await shownAccounts(db, thread)).person === thread.startedByMemberId
  // An MCP connector's tools come from its server; a runner too old to know its kind gets none.
  const protocol = await hubs.get(thread.workspaceId).runnerProtocol(thread.computerId)
  const scope = { organizationId: thread.organizationId, workspaceId: thread.workspaceId }
  const catalogs = takesCatalogs(protocol)
  const specs = await Promise.all(
    grants
      .filter((g) => connectors[g.connection.kind] || g.connection.kind === 'mcp')
      .filter((g) => !isMcp(g.connection.kind) || (protocol ?? MCP_PROTOCOL) >= MCP_PROTOCOL)
      .map(async (g) => ({
        connectionId: g.connection.id,
        // Only kinds with operations get here; a custom app's webhook connection has none. A
        // server added by its URL goes by its tools' prefix, so two of them stay apart.
        kind:
          customMcp(g.connection.app)?.prefix ??
          (g.connection.kind as Exclude<typeof g.connection.kind, 'webhook'>),
        label: g.connection.label,
        externalAccount: g.connection.externalAccount,
        scope: g.scope,
        // Refused by its provider: the teammate is told to ask for a reconnect (instructions.ts).
        ...(g.connection.status === 'needs_reauth' ? { unavailable: 'signed_out' as const } : {}),
        // Named by their App's catalog, which the runner fetches once (src/catalogs.ts): listed
        // here, an App's tools came to megabytes in every spec. Whole for an older runner.
        ...(catalogs
          ? { operations: [], catalog: { version: catalogVersion(g.connection) } }
          : { operations: await grantOperations(db, scope, g.connection, g.scope) }),
      })),
  )
  // An App's skills only for teammates that can use one of its accounts here.
  const skills = await threadSkills(
    db,
    teammate.id,
    thread.projectId,
    new Set(grants.map((g) => g.connection.appId)),
    playbook?.installationId ?? null,
  )
  // Brigade's own skills an admin turned off here (src/routes/skills.ts, /builtin).
  const off = await db.workspace.findFirst({ select: { builtinSkillsOff: true } })
  // Shared browser profile active for this turn (BROWSER_PROFILE_PROTOCOL, cloud computers only).
  // Checked per (teammate, profile) so ungranted teammates in a thread stay on their private browser.
  const browserProfile =
    !passing &&
    thread.computer.kind === 'cloud' &&
    features.has('shared_browsers') &&
    (protocol ?? BROWSER_PROFILE_PROTOCOL) >= BROWSER_PROFILE_PROTOCOL
      ? await resolveThreadBrowserProfile(db, {
          threadBrowserProfileId: thread.browserProfileId,
          threadBrowserPrivate: thread.browserPrivate,
          teammateId: teammate.id,
          teammateDefaultBrowserProfileId: teammate.defaultBrowserProfileId,
        })
      : null
  return {
    connectors: specs,
    account: accountRef(current),
    fallbacks: fallbacks.map(accountRef),
    imageAccount: imageAccount ? accountRef(imageAccount) : null,
    sessionId: thread.id,
    teammate: {
      id: teammate.id,
      name: teammate.name,
      instructions: teammate.instructions,
      harness: teammate.harness,
      model: teammate.model,
      kind: teammate.kind,
    },
    permissionMode: permissionMode(thread.computer.kind),
    effort: runnerEffort(Effort.nullable().catch(null).parse(thread.effort), protocol),
    model,
    // Another than its own as its turns name it: Codex's Default and GPT-6.2 Sol by name are one.
    picked:
      picked.harness !== asked.harness ||
      runModel(picked.harness, picked.model) !== runModel(asked.harness, asked.model),
    // A guess at the person's next message after each turn, on the starter's account: in a
    // thread a member started, while they keep it on. Older runners ignore it.
    suggestions:
      teammate.harness === 'claude_code' &&
      thread.origin === 'member' &&
      !playbook &&
      thread.startedBy.suggestions,
    // Whose pull requests merge on their own (autoMergeHold): owners and admins who turned it on.
    // Older runners ignore it, and offer the merge button.
    autoMerge:
      thread.startedBy.autoMerge &&
      (thread.startedBy.role === 'owner' || thread.startedBy.role === 'admin'),
    starter: teammate.id === thread.teammateId,
    teammates: thread.teammates.map((t) => ({ id: t.teammate.id, name: t.teammate.name })),
    // In its pass, Chief brings nobody in.
    roster: passing ? [] : roster,
    library: teammate.libraryAccess,
    libraryFolders: folderExceptions({ id: teammate.id, library: teammate.libraryAccess }, rules),
    private: thread.private,
    // A child reports to it; older runners ignore it, and its last message stands for its report.
    // A side chat reports to nobody: its parent is in `side`.
    parent:
      thread.parent && !thread.side ? { id: thread.parent.id, title: thread.parent.title } : null,
    // A side chat (docs/side-panel.md): its parent's folder and conversation. Older runners ignore
    // it, and the API opens none on them (SIDE_CHAT_PROTOCOL).
    side: await sideOf(thread, thread, teammate.id),
    // Where it sits in its tree (docs/sub-threads.md): what the runner offers it of start_child.
    // Older runners ignore it.
    tree: {
      level: !thread.parent ? 0 : thread.parent.parentId ? 2 : 1,
      rootId: thread.rootId ?? thread.parent?.parentId ?? thread.parent?.id ?? thread.id,
    },
    // A project's chat (docs/project-chat.md): what its threads are at, read anew for each prompt.
    ...(isChat(thread)
      ? { chat: { roster: await rosterOf(db, thread.id, options.settling) } }
      : {}),
    // Chief's answers in the person's name, by their pass: false when it is off, and the
    // instructions are as before.
    chiefAnswers,
    // Their rules, once they act: none, and the instructions are as before. Older runners ignore them.
    rules: personRule,
    // What Chief tells of their rules: that they act, or that its pass only recommends by them.
    rulesAct,
    // A pass that only recommends is told so by its brief too, whatever its runner.
    ...(passing ? { pass: { id: thread.chiefPassId!, acts: rulesAct } } : {}),
    // What the instructions and tools offer depends on it (schedules, wake-ups, a merge's wake-up).
    origin: thread.origin,
    // Older runners ignore it, and offer no command on the machine.
    machine,
    tools,
    devices,
    // Older runners ignore them, and offer no mission tools.
    missions,
    themes,
    closedApps,
    // Older runners ignore it.
    harnesses,
    mission,
    playbook: playbook
      ? {
          installationId: playbook.installationId,
          runId: playbook.runId,
          name: playbook.name,
          apps: playbook.apps,
          roles: playbook.roles
            .filter((r) => !r.plain)
            .map((r) => {
              const picked = grants.find((g) => r.accounts?.has(g.connection.id))?.connection
              return {
                name: r.name,
                kinds: r.kinds,
                account: picked ? (picked.externalAccount ?? picked.label) : null,
              }
            }),
          dryRun: playbook.dryRun,
          ...(playbook.teammates ? { teammates: playbook.teammates } : {}),
        }
      : null,
    attachments,
    // Only those of lists this teammate may read, with the files it may: the thread's items are
    // anyone's who joins it.
    items: items.flatMap(({ files, ...item }) => {
      const who = { id: teammate.id, library: teammate.libraryAccess }
      if (libraryAccessFor(item.path, who, rules) === 'none') return []
      const readable = files?.filter((path) => libraryAccessFor(path, who, rules) !== 'none') ?? []
      return [{ ...item, ...(readable.length ? { files: readable } : {}) }]
    }),
    designSystems,
    skills,
    builtinSkillsOff: off?.builtinSkillsOff ?? [],
    project,
    projects,
    // Taken in once by the computer it moved to; older runners ignore it.
    ...(thread.movedAt ? { moved: movedOf(thread) } : {}),
    // A GitHub grant also reaches its repositories through git, via the API's proxy.
    ...(github && !passing
      ? {
          git: gitAccess(
            { sessionId: thread.id, teammateId: teammate.id, computerId: thread.computerId },
            teammate,
          ),
        }
      : {}),
    ...(browserProfile ? { browserProfile } : {}),
  }
}

/**
 * Whose requests a thread's teammate works on (Session.askedByMemberId): the one member who
 * wrote, answered or decided in it, or who had asked for the work a teammate passed on to it;
 * SEVERAL_ASKERS once another took part. Null when no person asked (a trigger's, a routine's
 * thread). Threads from before it was kept: the author of their latest person's input.
 */
export async function askedBy(db: ScopedDb, sessionId: string): Promise<string | null> {
  const thread = await db.session.findFirst({
    where: { id: sessionId },
    select: { askedByMemberId: true },
  })
  if (thread?.askedByMemberId) return thread.askedByMemberId
  return askedByEvents(db, sessionId)
}

/**
 * Which App accounts a teammate is shown and offered in a thread (list_apps, list_triggers,
 * create_trigger): scoped to the person the thread works for, never to the teammate, which works
 * for every member and in threads an event or a routine started. The workspace's shared accounts
 * (reach workspace) always; a member's own (reach mine) only its starter's, while nobody else asks
 * in it (an event's or a routine's thread runs on its starter's accounts, and nobody asks there).
 * Once another member asks, no member's own account shows, as none answers there
 * (connector-calls.ts). person: whose own accounts show; null, nobody's.
 */
/**
 * The App kinds behind a feature the thread's starter lacks (src/features.ts) with no active
 * account in the workspace a ticket could grant them from (one shown in the thread, as list_apps
 * shows them): the runner refuses an access ticket for one, which nobody could grant. An account
 * of it already connected, such as a mailbox an owner with the feature shared, stays askable; an
 * expired one doesn't, since a grant needs it active and its Reconnect needs the feature.
 */
export async function closedAppKinds(
  db: ScopedDb,
  thread: { id: string; startedByMemberId: string },
  features: Set<Feature>,
) {
  const closed = Object.keys(APP_FEATURES).filter((kind) => !appOpen(kind, features))
  if (!closed.length) return []
  const [accounts, { shown }] = await Promise.all([
    db.connection.findMany({
      where: { status: 'active', kind: { in: closed as ConnectorKind[] } },
      select: { kind: true, reach: true, createdByMemberId: true },
    }),
    shownAccounts(db, thread),
  ])
  const connected = new Set(accounts.filter(shown).map((c) => c.kind as string))
  return closed.filter((kind) => !connected.has(kind))
}

export async function shownAccounts(
  db: ScopedDb,
  thread: { id: string; startedByMemberId: string },
) {
  const asker = await askedBy(db, thread.id)
  const person = !asker || asker === thread.startedByMemberId ? thread.startedByMemberId : null
  return {
    person,
    shown: (c: { reach: string; createdByMemberId: string }) =>
      c.reach === 'workspace' || c.createdByMemberId === person,
  }
}

/** The person's inputs that tell whose request a thread from before askedByMemberId works on. */
const personInputs = (sessionId: string) => ({
  where: {
    sessionId,
    type: { in: ['message.user', 'question.answered', 'ticket.answered', 'approval.resolved'] },
  },
  orderBy: { seq: 'desc' as const },
  select: { data: true },
  take: 20,
})

/** The member who wrote the latest of them. */
const latestAsker = (rows: { data: unknown }[]) => {
  for (const { data } of rows) {
    const memberId = (data as { memberId?: string | null } | null)?.memberId
    if (memberId) return memberId
  }
  return null
}

/** Whose request a thread from before Session.askedByMemberId works on: its latest person's input. */
async function askedByEvents(db: ScopedDb, sessionId: string) {
  return latestAsker(await db.sessionEvent.findMany(personInputs(sessionId)))
}

/** Several members asked in a thread: no one member's own App account answers it any more. */
export const SEVERAL_ASKERS = '*'

/**
 * A member wrote, answered or decided in a thread. Its teammate works on its asker's requests
 * alone while nobody else takes part; once another member does, on several members' for good
 * (SEVERAL_ASKERS), whatever is queued or under way: a member's own Apps stay out of it. Taken
 * under the thread's row lock, so two members at once both count.
 */
export async function noteAsker(db: ScopedDb, sessionId: string, memberId: string) {
  const thread = await db.session.findFirst({ where: { id: sessionId }, select: { id: true } })
  if (!thread) return
  await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ askedByMemberId: string | null }[]>`
      SELECT "askedByMemberId" FROM "Session" WHERE id = ${thread.id} FOR UPDATE`
    if (!row) return
    // Unknown (a thread from before it was kept): read from what people wrote in it.
    // On the transaction's own connection: it holds the lock, and needs no other from the pool.
    const before =
      row.askedByMemberId ?? latestAsker(await tx.sessionEvent.findMany(personInputs(thread.id)))
    const next = !before || before === memberId ? memberId : SEVERAL_ASKERS
    if (next !== row.askedByMemberId)
      await tx.session.update({ where: { id: thread.id }, data: { askedByMemberId: next } })
  })
}

/** Prompting or approving: its starter, or any member but a viewer once it is open (mayWrite). */
export function requireMayPrompt(
  scope: WorkspaceScope,
  thread: {
    startedByMemberId: string
    chatOfProjectId: string | null
    othersMayPrompt: boolean
    computer: { kind: string }
    controlledByMemberId: string | null
  },
) {
  if (!mayWrite(thread, scope)) {
    throw new HTTPException(403, {
      message:
        scope.role === 'viewer'
          ? 'You can view this workspace but not change it. Ask an owner or admin.'
          : 'Only the member who started this thread writes in it. Fork it to continue.',
    })
  }
  if (thread.controlledByMemberId) {
    throw new HTTPException(409, {
      message: 'A person has control of this thread. It continues when they hand it back.',
    })
  }
}
