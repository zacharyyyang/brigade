#!/usr/bin/env node
// brigade-runner: links this computer to a workspace and runs its threads.
//
//   brigade-runner link <code> [--api <url>] [--name <name>]
//   brigade-runner [start] [--concurrency <n>]
import { createReadStream, createWriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { hostname, totalmem } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  NODE_VERSION,
  nodeAtLeast,
  RunnerLinkResult,
  themeFileType,
  type AgentEvent,
  type ApiToRunner,
  type ThreadSpec,
} from '@brigade/contracts'
import {
  ACCOUNTS_DIR,
  ALREADY_RUNNING_EXIT_CODE,
  claimRunner,
  CLOUD,
  HOME,
  loadConfig,
  machineId,
  paths,
  saveConfig,
  VERSION,
} from './config.js'
import { watchAbuse } from './abuse.js'
import { needsTimes, stampLogs } from './log-times.js'
import { useWindowsTools } from './windows.js'
import { Accounts, machineLogins } from './accounts.js'
import { closeRelay } from './endpoint-relay.js'
import { reportIdentity } from './account-identity.js'
import { missingCli, vendorCli } from './vendor-cli.js'
import { sendOnceConnected } from './send-once-connected.js'
import { SignInRelay } from './sign-in-relay.js'
import { cleanRemoved, fenceRemoved } from './harness/antigravity.js'
import { Attachments } from './attachments.js'
import { SpecParts } from './spec-parts.js'
import { Connection } from './connection.js'
import { describeProject } from './describe.js'
import { codeFiles } from './code-files.js'
import { measureGoal } from './goal-measure.js'
import { findSource, readThreadFile, writeThreadFile } from './files.js'
import { Folders, ThreadGone, type FolderName } from './folders.js'
import { BackupStore } from './backup-store.js'
import { ComputerBackups } from './computer-backups.js'
import { Library } from './library.js'
import {
  BROWSER_START_PAGE,
  browserCandidates,
  deleteProfileBrowser,
  ensureBrowser,
  openThreadPage,
  ownerUser,
  focusThreadTab,
  startBrowsersAfter,
  stopIdleBrowsers,
} from './browsers.js'
import { desktopClipboard } from './desktop.js'
import { changedFilesSince, Terminals } from './terminals.js'
import {
  stripApiKeys,
  stripRunnerMemoryEnv,
  usePersonPath,
  type Transcript,
} from './harness/index.js'
import { EventFiles } from './event-files.js'
import { arrivalOf, Outbox } from './outbox.js'
import { SeenCommands } from './seen-commands.js'
import { imageStore } from './reply-images.js'
import { bundleStore, cleanStaging, libraryMessage, uploadForTeammate } from './uploads.js'
import { MemoryGuard, memoryRoom, turnsAtOnce } from './memory-guard.js'
import { runnerCgroups } from './preview-cgroup.js'
import { MachineHolds } from './machine-holds.js'
import { MachineRuns } from './machine-runs.js'
import { DeviceManager } from './devices/index.js'
import { Previews } from './previews.js'
import { processGroups } from './process-groups.js'
import { syncHoldersAfterRestore } from './thread-net.js'
import { restoring } from './disk.js'
import { Threads, threadFolder } from './threads.js'
import { prefetch, sweep } from './repos.js'
import { Updater } from './updater.js'
import { sendUsageRunsTo } from './usage.js'
import { UsageLogs } from './usage-logs.js'
import { noteHandOver, takeHandOver } from './hand-over.js'
import { configureIncludedAi } from './included-ai.js'

/** While an update hands its turns over, how long the calls under way get to finish on the connection. */
const CALLS_GRACE_MS = 8_000

// Brigade sets no API key anywhere; harnesses use this computer's subscription logins.
stripApiKeys()
stripRunnerMemoryEnv()
if (!CLOUD) usePersonPath()
// Windows: Git for Windows' git and bash, which the installer put beside the runner.
useWindowsTools()

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    api: { type: 'string', default: 'http://localhost:3001' },
    name: { type: 'string', default: hostname() },
    /** Turns at once at most; by default from the computer's memory (turnsAtOnce). */
    concurrency: { type: 'string' },
    version: { type: 'boolean' },
    /** Set on a workspace cloud computer: no member's own logins live there. */
    cloud: { type: 'boolean' },
  },
})

if (values.version) {
  console.log(VERSION)
  process.exit(0)
}

const [command = 'start', ...rest] = positionals

if (command === 'link') await link(rest[0])
else if (command === 'start') await start()
else {
  console.error(`Unknown command "${command}". Use "link <code>" or "start".`)
  process.exit(1)
}

async function link(code: string | undefined) {
  // Linked before to this API: the API replaces that computer rather than adding a second one.
  const previous = await loadConfig()
  if (!code) {
    console.error(
      'Usage: brigade-runner link <code> [--api <url>]  (get a code from the dashboard)',
    )
    process.exit(1)
  }
  const response = await fetch(new URL('/runner/link', values.api), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code,
      name: values.name,
      platform: `${process.platform}-${process.arch}`,
      version: VERSION,
      ...(CLOUD ? {} : { machineId: machineId() }),
      ...(previous && previous.apiUrl === values.api ? { computerId: previous.computerId } : {}),
    }),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    console.error(`Could not link: ${(body as { error?: string }).error ?? response.statusText}`)
    process.exit(1)
  }
  const result = RunnerLinkResult.parse(body)
  await saveConfig({
    apiUrl: values.api,
    token: result.token,
    computerId: result.computerId,
    workspaceName: result.workspaceName,
    ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
  })
  console.log(
    `Linked "${values.name}" to workspace "${result.workspaceName}". Start it with: brigade-runner start`,
  )
}

async function start() {
  if (needsTimes()) stampLogs()
  const config = await loadConfig()
  if (!config) {
    console.error(
      `Not linked yet. Run: brigade-runner link <code> --api <url>   (state lives in ${HOME})`,
    )
    process.exit(1)
  }
  // AI included's account runs through the API's proxy, on this runner's token (included-ai.ts).
  configureIncludedAi(config)
  const other = await claimRunner()
  if (other) {
    console.error(`A runner is already running from ${HOME} (pid ${other}). Stop it first.`)
    process.exit(ALREADY_RUNNING_EXIT_CODE)
  }
  // The installer moves an installed runner onto it at its next update; one run from source does not.
  if (!nodeAtLeast(process.version))
    console.warn(
      `running on Node.js ${process.version}, older than ${NODE_VERSION}: it misses security fixes`,
    )
  // Before any preview starts again on a port one of them may still hold. The harnesses of
  // turns an update handed over stay, for their threads to take up.
  // The apps of previews handed over too: the next runner takes them up (Previews.adopt).
  const kept = new Set([
    ...takeHandOver(),
    ...Previews.handedOverGroups(join(paths.state, 'previews.json')),
  ])
  await processGroups.reap(kept).then(
    (left) => left && console.log(`stopped what the runner before this one left running: ${left}`),
    (error: unknown) =>
      console.warn(`could not look for what the runner before left: ${String(error)}`),
  )
  const outbox = new Outbox(paths.outbox)
  const eventFiles = new EventFiles({ store: imageStore(config), outbox })
  const library = new Library(config)
  void library.cleanTemp()
  // Files staged for a save the runner before never sent.
  void cleanStaging().catch(() => undefined)
  const attachments = new Attachments(config)
  void attachments.cleanCache()
  const specParts = new SpecParts(config)
  void specParts.cleanCache()
  // Git backups GitHub would not take, kept in the API's bucket.
  const bundles = bundleStore(config)
  // Thread folders archived to free disk, in the API's bucket until their thread comes back.
  // The bytes go straight to and from R2 through signed URLs.
  const folderRequest = async (f: FolderName, path: string, init: RequestInit = {}) => {
    const url = new URL(
      `/runner/folders/${encodeURIComponent(f.sessionId)}/${encodeURIComponent(f.teammateId)}${path}`,
      config.apiUrl,
    )
    return fetch(url, {
      ...init,
      // A signed URL it redirects to is followed without the runner's token.
      redirect: 'manual',
      headers: { authorization: `Bearer ${config.token}`, ...init.headers },
    })
  }
  const refused = (what: string, response: Response) =>
    new Error(`the ${what} refused the folder archive (${response.status})`)
  const sizeBody = (size: number): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ size }),
  })
  const fileBody = (file: string) =>
    ({
      body: Readable.toWeb(createReadStream(file)) as ReadableStream,
      duplex: 'half',
    }) as RequestInit
  const backupStore = CLOUD ? new BackupStore(config, join(paths.state, 'backups-temp')) : undefined
  const folders = new Folders({
    archives: {
      put: async (f, file, size) => {
        const ticket = await folderRequest(f, '/upload', sizeBody(size))
        if (ticket.status === 410) throw new ThreadGone(`thread ${f.sessionId} was deleted`)
        if (!ticket.ok) throw refused('API', ticket)
        const { url, headers } = (await ticket.json()) as {
          url: string | null
          headers?: Record<string, string>
        }
        const length = { 'content-length': String(size) }
        const upload = url
          ? await fetch(url, {
              method: 'PUT',
              ...fileBody(file),
              headers: { ...headers, ...length },
            })
          : await folderRequest(f, '', {
              method: 'PUT',
              ...fileBody(file),
              headers: { 'content-type': 'application/gzip', ...length },
            })
        if (!upload.ok) throw refused(url ? 'bucket' : 'API', upload)
        // The API checks the bucket has all of it before the folder is removed.
        const done = await folderRequest(f, '/done', sizeBody(size))
        if (!done.ok) throw refused('API', done)
      },
      get: async (f, file) => {
        let response = await folderRequest(f, '')
        const location = response.headers.get('location')
        if (response.status >= 300 && response.status < 400 && location)
          response = await fetch(location)
        // 410: the thread was deleted, and its archive with it.
        if (response.status === 404 || response.status === 410) return false
        if (!response.ok || !response.body) throw refused('API', response)
        await pipeline(
          Readable.fromWeb(response.body as NodeReadableStream),
          createWriteStream(file, { mode: 0o600 }),
        )
        return true
      },
      delete: async (f) => {
        const response = await folderRequest(f, '', { method: 'DELETE' })
        if (!response.ok) throw refused('API', response)
      },
      gone: async (f) => {
        // The same request as get: it answers 410 before looking for an archive.
        const response = await folderRequest(f, '')
        await response.body?.cancel()
        return response.status === 410
      },
    },
    inUse: (sessionId): boolean =>
      threads.inUse(sessionId) ||
      previews.has(sessionId) ||
      devices.has(sessionId) ||
      !!machineRuns?.active(sessionId),
    quiet: (name) => previews.archive(name.sessionId),
    // While on disk, a cloud computer's thread folders are backed up too, for a computer that
    // replaces this one (computer-backups.ts), with what their turns run in the background.
    ...(backupStore
      ? {
          backups: {
            put: (name: FolderName, file: string, done: Parameters<BackupStore['putFolder']>[2]) =>
              backupStore.putFolder(name, file, done),
            get: (name: FolderName, file: string) => backupStore.getFolder(name, file),
          },
          background: (name: FolderName) => threads.background(name.sessionId, name.teammateId),
        }
      : {}),
    stateFile: join(paths.state, 'folders.json'),
    tempDir: join(paths.state, 'folder-archives'),
    reserveFile: join(paths.state, 'disk-reserve'),
    // Still full: kept on the computer for Brigade's operators, until there is room (DISK_PROTOCOL).
    reportDisk: (disk) => connection.send({ type: 'disk', ...disk }),
  })
  // Before a thread's folder is used outside a turn: put back when it was archived.
  const folderReady = (sessionId: string, teammateIds: string[]) =>
    Promise.all(teammateIds.map((teammateId) => folders.ready({ sessionId, teammateId })))
  let connection: Connection
  // A call waiting for a person shows as an approval in its thread, then as the decision.
  const approvalHooks = (
    sessionId: string,
    teammateId: string,
    call: { toolCallId: string; toolName: string; input: unknown },
  ) => {
    const emit = (event: AgentEvent) =>
      connection.sendEvent(outbox.push(sessionId, { ...event, teammateId }))
    return {
      onPending: (ticketId: string, reason?: string, always?: boolean) =>
        emit({
          at: new Date().toISOString(),
          type: 'approval.requested',
          approvalId: ticketId,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input,
          ...(reason ? { reason } : {}),
          ...(always ? { always: true } : {}),
        }),
      onDecision: (d: { ticketId: string; approved: boolean; memberId: string }) =>
        emit({
          at: new Date().toISOString(),
          type: 'approval.resolved',
          approvalId: d.ticketId,
          approved: d.approved,
          memberId: d.memberId,
        }),
    }
  }
  // Threads' machines of their own (preview_machines), on a cloud computer: their previews and the
  // commands teammates run there share each, which stops once neither uses it. Which may be up,
  // and when each may stop, outlive the runner: the next one stops them then.
  const holds = CLOUD
    ? new MachineHolds(
        {
          up: (sessionId, publicKey) => connection.previewMachineUp(sessionId, publicKey),
          sleep: (sessionId) => connection.previewMachine(sessionId, 'sleep'),
          touch: (sessionId, busy) => connection.previewMachine(sessionId, 'touch', busy),
        },
        { stateFile: join(paths.state, 'machine-holds.json') },
      )
    : null
  const machineRuns = holds
    ? new MachineRuns({
        holds,
        home: paths.state,
        stateFile: join(paths.state, 'machine-runs.json'),
        // The thread's attached files, at the same place in the teammate's copy there: the machine
        // fetches each from the bucket, at the signed URL the API's redirect gives the runner.
        files: {
          of: (seat) => threads.attachmentsFor(seat.sessionId, seat.teammateId),
          api: config,
        },
        // Files a command makes for the library go there from the machine: the API signs where it
        // PUTs each, then the hub saves it as the teammate, as it does save_to_library's.
        library: {
          api: config,
          save: (seat, operation) =>
            connection.callLibrary({
              sessionId: seat.sessionId,
              teammateId: seat.teammateId,
              operation,
            }),
        },
      })
    : null
  // Mobile device simulators (iOS Simulator / Android Emulator) on the member's computer (docs/devices.md).
  const devices = new DeviceManager({
    stateRoot: join(paths.state, 'devices'),
    cloud: CLOUD,
    emitChanged: (sessionId, info, teammateId) =>
      connection.sendEvent(
        outbox.push(sessionId, {
          at: new Date().toISOString(),
          type: 'device.changed',
          ...(teammateId ? { teammateId } : {}),
          ...info,
        }),
      ),
    onScreen: (streamId, screen) =>
      connection.sendIfConnected({ type: 'device.screen', streamId, screen }),
    onInputClosed: (streamId, reason) =>
      connection.sendIfConnected({
        type: 'device.input.closed',
        streamId,
        ...(reason ? { reason } : {}),
      }),
    onPeerExpired: (peerSessionId, reason) =>
      connection.sendIfConnected({
        type: 'device.peer.expired',
        peerSessionId,
        ...(reason ? { reason } : {}),
      }),
    // 410 when the thread is deleted, whatever teammate is named (routes/runner-folders.ts).
    threadGone: async (sessionId) => {
      const response = await folderRequest({ sessionId, teammateId: '-' }, '')
      await response.body?.cancel()
      return response.status === 410
    },
  })
  // Apps teammates run for people to try. On a cloud computer the API has their ports hosted.
  const previews = new Previews({
    emit: (sessionId, event) => connection.sendEvent(outbox.push(sessionId, event)),
    expose: CLOUD ? (sessionId, ports) => connection.exposePreview(sessionId, ports) : null,
    viewUrl: CLOUD ? (sessionId, port) => connection.previewUrl(sessionId, port) : null,
    recipes: (sessionId, teammateId, operation) =>
      connection.callPreview({ sessionId, teammateId, operation }),
    seat: (sessionId, teammateId) => ({
      sessionId,
      teammateId,
      ...threadFolder(teammateId, sessionId),
    }),
    stateFile: join(paths.state, 'previews.json'),
    // Someone watching the thread's device uses its preview too: a mobile app there talks to its
    // server directly, not through the preview's proxy.
    busy: (sessionId) => threads.inUse(sessionId) || devices.watched(sessionId),
    // Where a mobile app's preview opens: simulators on a member's own computer.
    ...(CLOUD ? {} : { devices: devices.forPreviews() }),
    // Previews on a machine of their own, for threads whose starter chose them (preview_machines).
    ...(holds
      ? {
          machines: {
            up: (sessionId, publicKey) => holds.up(sessionId, 'preview', publicKey),
            sleep: (sessionId) => holds.release(sessionId, 'preview'),
            touch: (sessionId) => holds.touch(sessionId),
            home: paths.state,
          },
        }
      : {}),
  })
  // What a cloud computer keeps only on its disk, backed up to Brigade, and put back on one
  // that replaces it before anything runs there.
  const backups = backupStore
    ? new ComputerBackups({
        store: backupStore,
        folders,
        stateFile: join(paths.state, 'backups.json'),
        tempDir: join(paths.state, 'backups-temp'),
      })
    : undefined
  if (backups) startBrowsersAfter(() => backups.ready())
  // On a cloud computer, the memory guard's (below): a turn waits for memory before it starts.
  const memoryGuard = CLOUD && process.env.BRIGADE_MEMORY_GUARD !== '0'
  const concurrency = Number(values.concurrency) || turnsAtOnce(totalmem(), memoryGuard)
  console.log(`up to ${concurrency} turns at once${memoryGuard ? ', as memory allows' : ''}`)
  // What teammates' turns spend, from the harness's own logs on this computer.
  const usageLogs = new UsageLogs({
    send: (responses) => connection.sendUsage(responses),
    stateFile: join(paths.state, 'usage-logs.json'),
  })
  const threads = new Threads({
    concurrency,
    previews,
    devices,
    ...(machineRuns ? { machineRuns } : {}),
    folders,
    streamEnded: (teammateId, sessionId, workDir) =>
      usageLogs.turnEnded(teammateId, sessionId, workDir),
    accountUsed: (account) =>
      void reportIdentity(account, (message) => connection.sendIfConnected(message)),
    ...(memoryGuard ? { memoryRoom } : {}),
    ...(backups
      ? {
          restored: {
            ready: () => backups.ready(),
            takeNote: (teammateId: string) => backups.takeNote(teammateId),
          },
        }
      : {}),
    // The images a reply shows, straight to the API's bucket through a signed URL.
    storeImage: imageStore(config),
    emit: (sessionId, event) => connection.sendEvent(outbox.push(sessionId, event)),
    // Connector calls go to the API. A write waiting for a person shows as an approval in the thread.
    callConnector: (sessionId, teammateId, call) =>
      connection.callConnector(
        {
          sessionId,
          teammateId,
          connectionId: call.connectionId,
          operation: call.operation,
          input: call.input,
        },
        approvalHooks(sessionId, teammateId, call),
      ),
    // So do credentials: released once a member mentioned them, a person approves, or a grant allows it.
    requestCredential: (sessionId, teammateId, { toolCallId, toolName, input, ...request }) =>
      connection.requestCredential(
        { sessionId, teammateId, ...request },
        approvalHooks(sessionId, teammateId, { toolCallId, toolName, input }),
      ),
    attachments,
    handoff: (sessionId, fromTeammateId, teammateIds) =>
      connection.send({ type: 'thread.handoff', sessionId, fromTeammateId, teammateIds }),
    context: {
      libraryDir: (teammateId) => library.view(teammateId),
      fetchLibrary: (teammateId, path) => library.fetch(teammateId, path),
      memoryFor: (teammateId) => library.memoryFor(teammateId),
      bundles,
      uploadFile: (input) => attachments.upload(input),
      // A theme's image or font (docs/themes.md), staged: to the bucket, checked once in.
      uploadThemeFile: async ({ file, ...seat }) =>
        (
          await uploadForTeammate(config, {
            purpose: 'theme_file',
            ...seat,
            contentType: themeFileType(seat.name) ?? '',
            file,
          })
        ).id,
      skillFile: (hash) => attachments.skillFile(hash),
      conversation: async (sessionId, teammateId) => {
        const response = await folderRequest({ sessionId, teammateId }, '/conversation')
        if (!response.ok) throw new Error(`the API refused the conversation (${response.status})`)
        return ((await response.json()) as { transcript: Transcript }).transcript
      },
    },
    // A save's bytes and a proposal's files go to the bucket first: the socket carries only their references.
    callLibrary: async (sessionId, teammateId, { operation }) =>
      connection.callLibrary({
        sessionId,
        teammateId,
        operation: await libraryMessage(config, { sessionId, teammateId }, operation),
      }),
    callSchedule: (sessionId, teammateId, { operation, toolCallId, toolName, input }) =>
      connection.callSchedule(
        { sessionId, teammateId, operation },
        approvalHooks(sessionId, teammateId, { toolCallId, toolName, input }),
      ),
    memoryUpdate: (update) => connection.send(update),
    memoryTidy: (tidy) => connection.send(tidy),
    title: (update) => connection.send(update),
  })
  sendUsageRunsTo((run) => connection.send(run))
  // A teammate's browser that nobody uses stops, unless a person has control of one of its threads.
  const controlled = (user: string) =>
    threads.controlledBrowsers().some(({ id, owner }) => ownerUser(id, owner) === user)
  if (CLOUD) stopIdleBrowsers(controlled)
  // Teammates' abuse of the cloud computer (mail, scans, mining), for Brigade's operators.
  if (CLOUD && process.env.BRIGADE_ABUSE_WATCH !== '0')
    watchAbuse((report) => connection.sendIfConnected(report))
  // On a cloud computer, the computer running out of memory as a whole: an idle browser, a preview
  // or a turn is stopped, with the reason, before it stops answering at all.
  if (memoryGuard) {
    new MemoryGuard({
      candidates: async () => [
        ...(await previews.memoryCandidates()),
        ...(await browserCandidates(controlled)),
        ...(await Promise.all(
          ((await runnerCgroups())?.turns ?? []).map(async (turn) => {
            const memory = await turn.cgroup.resident()
            return {
              kind: 'turn' as const,
              memory,
              // Its turn fails, and goes on by itself once the computer has memory again.
              stop: async (why: string) => {
                const held = `${why}, and it held the most (${(memory / 1024 ** 3).toFixed(1)} GB)`
                if (turn.thread) threads.stoppedForMemory(turn.thread, held)
                await turn.cgroup.kill()
              },
            }
          }),
        )),
      ],
    }).start()
  }
  // Said once connected again when the connection is down (sign-in-relay.ts).
  const signIns = new SignInRelay((message) => connection.sendIfConnected(message))
  const accounts = new Accounts({
    prompt: (loginId, prompt) => signIns.post({ type: 'account.login.prompt', loginId, ...prompt }),
    done: (loginId, done) => signIns.post({ type: 'account.login.done', loginId, ...done }),
    progress: (loginId, step) => signIns.post({ type: 'account.login.progress', loginId, step }),
  })
  const loginFailed = (loginId: string, error: unknown) =>
    signIns.post({ type: 'account.login.done', loginId, ok: false, error: String(error) })

  const terminals = new Terminals({
    output: (terminalId, data) => connection.send({ type: 'terminal.output', terminalId, data }),
    exit: (terminalId, code) => connection.send({ type: 'terminal.exit', terminalId, code }),
    event: (sessionId, event) => connection.sendEvent(outbox.push(sessionId, event)),
    note: (sessionId, text) => threads.noteFromOutside(sessionId, text),
    inControl: (sessionId) => threads.inControl(sessionId),
  })
  // A thread that moved here: its events go on after the API's, and what this runner kept of it from before goes.
  const arrive = (spec: Pick<ThreadSpec, 'sessionId' | 'moved'>) => {
    if (!spec.moved || !outbox.arrive(spec.sessionId, spec.moved.at, spec.moved.seq)) return
    threads.forget(spec.sessionId)
    // The thread says where it went, numbered after the API's last event.
    connection.sendEvent(
      outbox.push(spec.sessionId, {
        at: new Date().toISOString(),
        type: 'raw',
        source: 'runner',
        value: `Moved from ${spec.moved.from} to ${spec.moved.to ?? 'this computer'}.`,
      }),
    )
  }
  const arriveFolder = (spec: ThreadSpec) =>
    spec.moved
      ? folders.arrive({ sessionId: spec.sessionId, teammateId: spec.teammate.id }, spec.moved)
      : Promise.resolve()
  /** The first welcome's taking up of what the runner before this one left, then its stops. */
  let settling: Promise<void> | undefined
  const onCommand = async (message: ApiToRunner) => {
    const arrival = arrivalOf(message)
    if (arrival) arrive(arrival)
    switch (message.type) {
      case 'welcome': {
        // What sign-ins could not say while away (its hello kept them).
        signIns.flush()
        // A computer that replaces another: what it had comes back before any turn starts here.
        if (message.restore) {
          const restore = message.restore
          if (!backups) connection.send({ type: 'computer.restored', id: restore.id, problems: [] })
          else
            void backups.restore(restore).then(
              (problems) =>
                connection.send({ type: 'computer.restored', id: restore.id, problems }),
              (error: unknown) => console.error('restoring the replaced computer failed', error),
            )
        }
        // Turns and messages a restart cut off go on, in order; what the API could not say how to continue is closed.
        const last = (sessionId: string) => outbox.lastUnacknowledged(sessionId)
        const unacknowledged = (sessionId: string) => outbox.unacknowledgedFor(sessionId)
        for (const spec of [
          ...(message.resume ?? []),
          ...(message.requeue ?? []).map((p) => p.thread),
          ...(message.retries ?? []).map((r) => r.thread),
        ])
          arrive(spec)
        threads.resumeLost(message.resume ?? [], message.runningThreads ?? [], last)
        // The previews an update handed over or stopped (once, after it), and the commands it
        // stopped following; once those hold their machines again, the machines nobody holds
        // stop when the runner before this one would have stopped them (after the first welcome).
        const tookUp = Promise.allSettled([previews.startAgain(), machineRuns?.resume()])
        settling ??= tookUp.then(() => holds?.rearm())
        threads.requeueLost(message.requeue ?? [], unacknowledged)
        threads.resumeRetries(message.retries ?? [], unacknowledged)
        const requeued = new Set(
          (message.requeue ?? []).map((p) => `${p.thread.sessionId}:${p.messageId}`),
        )
        threads.dropLost(
          (message.queuedMessages ?? []).filter(
            (q) => !requeued.has(`${q.sessionId}:${q.messageId}`),
          ),
          unacknowledged,
        )
        return threads.closeLost(message.runningThreads ?? [], last)
      }
      case 'thread.settle':
        return threads.settleApproval(message)
      case 'thread.prompt':
      case 'thread.approval':
      case 'thread.answer':
      case 'thread.ticket':
      case 'thread.interrupt':
      case 'thread.queued':
      case 'thread.retry':
        try {
          await threads.handle(message, (sessionId) => outbox.unacknowledgedFor(sessionId))
        } catch (error) {
          connection.send({
            type: 'command.failed',
            commandId: message.commandId,
            error: String(error),
          })
        }
        return
      case 'thread.release':
        return threads
          .handOver(message.sessionId, message.teammateIds)
          .then(
            () => ({ ok: true }),
            (error: unknown) => ({ ok: false, error: String(error) }),
          )
          .then(async (result) => {
            // Its last events reach the API before it moves: none are numbered twice.
            for (let i = 0; i < 60 && !outbox.settled(message.sessionId); i++) await sleep(500)
            connection.send({
              type: 'thread.release.result',
              requestId: message.requestId,
              ...result,
            })
          })
      case 'thread.takeover':
        return arriveFolder(message.thread)
          .then(() => folderReady(message.thread.sessionId, [message.thread.teammate.id]))
          .catch((error) =>
            console.warn(`could not put the thread's folder back: ${String(error)}`),
          )
          .then(() => {
            const { thread, memberId } = message
            threads.takeover(thread, memberId, message.interrupt)
            // Not waited for: Chrome may take a while, and control is theirs already.
            if (!CLOUD || !message.openPage) return
            const profile = thread.browserProfile
            void openThreadPage(
              profile
                ? { ...profile, owner: 'profile' }
                : { id: thread.teammate.id, name: thread.teammate.name },
              thread.sessionId,
              () => threads.inControl(thread.sessionId),
            ).catch((error) =>
              console.warn(`could not open ${thread.sessionId}'s page again: ${String(error)}`),
            )
          })
      case 'thread.handback':
        return threads.handback(message.thread, message.memberId, message.note, (since) =>
          changedFilesSince(message.thread, since),
        )
      case 'terminal.open':
        // Closed while its folder arrives: it never starts (Terminals.opening).
        terminals.opening(message.terminalId)
        return arriveFolder(message.thread)
          .then(() => folderReady(message.thread.sessionId, [message.thread.teammate.id]))
          .then(() =>
            terminals.start(
              message.terminalId,
              message.thread,
              message.memberId,
              message.cols,
              message.rows,
              message.memberName,
            ),
          )
          .catch((error) => {
            terminals.abandon(message.terminalId)
            connection.send({
              type: 'terminal.output',
              terminalId: message.terminalId,
              data: `\r\n${String(error)}\r\n`,
            })
            connection.send({ type: 'terminal.exit', terminalId: message.terminalId, code: null })
          })
      case 'terminal.input':
        return terminals.input(message.terminalId, message.data)
      case 'terminal.resize':
        return terminals.resize(message.terminalId, message.cols, message.rows)
      case 'terminal.close':
        return terminals.close(message.terminalId)
      case 'account.login.start':
        return accounts
          .start(message.loginId, message.account, message.baseUrl)
          .catch((error) => loginFailed(message.loginId, error))
      case 'account.login.code':
        // Its link was seen: said again, it would show over the code being checked.
        signIns.answered(message.loginId)
        try {
          accounts.submit(message.loginId, message.code)
        } catch (error) {
          loginFailed(message.loginId, error)
        }
        return
      case 'account.login.cancel':
        return accounts.cancel(message.loginId)
      case 'account.remove': {
        // Nothing new starts on it, its sessions stop, then its login goes (and Antigravity's
        // copies of it, listed until each is gone).
        const account = message.account
        if (account.provider === 'endpoint') closeRelay(account.id)
        return (account.provider === 'antigravity' ? fenceRemoved(account.id) : Promise.resolve())
          .then(() => threads.parkAccount(account.id))
          .then(() => accounts.remove(account))
      }
      case 'computer.backup': {
        const reply = (ok: boolean, error?: string) =>
          connection.send({
            type: 'computer.backup.result',
            requestId: message.requestId,
            ok,
            ...(error ? { error: error.slice(0, 4000) } : {}),
          })
        if (!backups) return reply(false, 'Not a cloud computer')
        return backups.backUp({ closeBrowsers: true }).then(
          (failed) => reply(failed.length === 0, failed.join('\n') || undefined),
          (error: unknown) => reply(false, String(error)),
        )
      }
      case 'desktop.clipboard':
        if (!CLOUD)
          return connection.send({
            type: 'desktop.clipboard.result',
            requestId: message.requestId,
            error: 'Not a cloud computer',
          })
        return desktopClipboard(message.text).then(
          (text) =>
            connection.send({
              type: 'desktop.clipboard.result',
              requestId: message.requestId,
              text,
            }),
          (error) =>
            connection.send({
              type: 'desktop.clipboard.result',
              requestId: message.requestId,
              error: String(error),
            }),
        )
      case 'preview.control':
        if (message.action === 'touch') return previews.touch(message.sessionId)
        if (message.action === 'stop')
          return void previews.stop(message.sessionId, message.reason ?? 'Stopped by a person')
        return previews
          .restart(message.sessionId, { devices: message.devices === true })
          .catch((error) => console.warn(`preview restart failed: ${String(error)}`))
      case 'preview.start':
        return folderReady(message.sessionId, message.teammateIds)
          .then(() =>
            previews.startFor(message.sessionId, message.teammateIds, message.repository, {
              devices: message.devices === true,
            }),
          )
          .then(
            (result) =>
              connection.send({
                type: 'preview.start.result',
                requestId: message.requestId,
                ok: true,
                result,
              }),
            (error: unknown) =>
              connection.send({
                type: 'preview.start.result',
                requestId: message.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
      case 'preview.logs':
        try {
          return connection.send({
            type: 'preview.logs.result',
            requestId: message.requestId,
            ok: true,
            text: previews.logs(message.sessionId),
            origin: previews.origin(message.sessionId),
          })
        } catch (error) {
          return connection.send({
            type: 'preview.logs.result',
            requestId: message.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      case 'device.list':
        return devices.list(message.sessionId).then(
          (result) =>
            connection.send({
              type: 'device.list.result',
              requestId: message.requestId,
              ok: true,
              platforms: result.platforms,
              devices: result.devices,
              open: result.open,
              ...(result.detail ? { detail: result.detail } : {}),
            }),
          (error: unknown) =>
            connection.send({
              type: 'device.list.result',
              requestId: message.requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
        )
      case 'device.open':
        return devices
          .open({
            sessionId: message.sessionId,
            deviceId: message.deviceId,
            platform: message.platform,
            boot: message.boot,
            turn: message.turn,
            forAgent: false,
          })
          .then(
            ({ device }) =>
              connection.send({
                type: 'device.open.result',
                requestId: message.requestId,
                ok: true,
                device,
              }),
            (error: unknown) =>
              connection.send({
                type: 'device.open.result',
                requestId: message.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
      case 'device.close':
        return devices
          .close({
            sessionId: message.sessionId,
            deviceId: message.deviceId,
            shutdown: message.shutdown,
          })
          .then(
            () =>
              connection.send({
                type: 'device.close.result',
                requestId: message.requestId,
                ok: true,
              }),
            (error: unknown) =>
              connection.send({
                type: 'device.close.result',
                requestId: message.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
      case 'device.screenshot':
        return devices
          .screenshot({
            sessionId: message.sessionId,
            deviceId: message.deviceId,
          })
          .then(
            ({ png, width, height }) => {
              const data = png.toString('base64')
              if (data.length > 8 * 1024 * 1024) {
                return connection.send({
                  type: 'device.screenshot.result',
                  requestId: message.requestId,
                  ok: false,
                  error: 'Screenshot exceeds WebSocket transfer size limit',
                })
              }
              return connection.send({
                type: 'device.screenshot.result',
                requestId: message.requestId,
                ok: true,
                data,
                width,
                height,
              })
            },
            (error: unknown) =>
              connection.send({
                type: 'device.screenshot.result',
                requestId: message.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
      case 'device.webrtc.offer':
        return devices
          .webrtcOffer({
            sessionId: message.sessionId,
            deviceId: message.deviceId,
            platform: message.platform,
            peerSessionId: message.peerSessionId,
            sdp: message.sdp,
            turn: message.turn,
          })
          .then(
            (sdp) =>
              connection.send({
                type: 'device.webrtc.answer',
                requestId: message.requestId,
                ok: true,
                sdp,
              }),
            (error: unknown) =>
              connection.send({
                type: 'device.webrtc.answer',
                requestId: message.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
      case 'device.webrtc.close':
        return devices
          .webrtcClose({
            deviceId: message.deviceId,
            platform: message.platform,
            peerSessionId: message.peerSessionId,
          })
          .catch(() => undefined)
      case 'device.input.open':
        return devices.openInputBridge({
          streamId: message.streamId,
          sessionId: message.sessionId,
          deviceId: message.deviceId,
          platform: message.platform,
        })
      case 'device.input.send':
        return devices.sendInput(message.streamId, message.event)
      case 'device.input.close':
        return devices.closeInputBridge(message.streamId)
      case 'device.peer.heartbeat':
        return devices.heartbeatPeer(message.peerSessionId)
      case 'project.describe':
        return describeProject(message).then((result) => connection.send(result))
      case 'repos.changed':
        return prefetch(message.repository, message.fetch)
      case 'library.changed':
        return library.sync()
      case 'thread.note':
        return threads.noteFromOutside(message.sessionId, message.text)
      case 'goal.measure':
        // Not awaited: a test suite may take minutes, and the connection's other messages go on.
        return void measureGoal(message)
          .then((result) => connection.send(result))
          .catch((error) => console.warn(`goal measurement failed: ${String(error)}`))
      case 'thread.deleted':
        await previews.stop(message.sessionId, 'The thread was deleted')
        await devices.close({ sessionId: message.sessionId }).catch(() => undefined)
        await machineRuns?.forgetThread(message.sessionId)
        threads.forget(message.sessionId)
        return folders
          .removeThread(message.sessionId)
          .catch((error) =>
            console.warn(`could not remove the folders of a deleted thread: ${String(error)}`),
          )
      case 'thread.file.read':
        return folderReady(message.sessionId, message.teammateIds)
          .then(() => readThreadFile(message))
          .then(
            (result) => connection.send(result),
            (error) =>
              connection.send({
                type: 'thread.file.result',
                requestId: message.requestId,
                ok: false,
                error: String(error),
              }),
          )
      case 'thread.file.write':
        return folderReady(message.sessionId, [message.teammateId])
          .then(() => writeThreadFile(message))
          .then(
            (result) => connection.send(result),
            (error) =>
              connection.send({
                type: 'thread.file.written',
                requestId: message.requestId,
                ok: false,
                error: String(error),
              }),
          )
      case 'thread.code':
        return folderReady(message.sessionId, [message.teammateId])
          .then(() => codeFiles(message))
          .then(
            (result) => connection.send(result),
            (error) =>
              connection.send({
                type: 'thread.code.result',
                requestId: message.requestId,
                ok: false,
                error: String(error),
              }),
          )
      case 'thread.source.find':
        return folderReady(message.sessionId, [message.teammateId])
          .then(() => findSource(message))
          .then(
            (result) => connection.send(result),
            (error) =>
              connection.send({
                type: 'thread.source.result',
                requestId: message.requestId,
                ok: false,
                error: String(error),
              }),
          )
      case 'browser.open':
        if (!CLOUD) return
        return ensureBrowser(
          message.profileId
            ? {
                id: message.profileId,
                name: message.profileName ?? 'Shared',
                owner: 'profile',
              }
            : {
                id: message.teammateId!,
                name: message.teammateName ?? 'Teammate',
                owner: 'teammate',
              },
          message.url ?? BROWSER_START_PAGE,
        ).then(
          () => undefined,
          (error) =>
            connection.send({
              type: 'command.failed',
              commandId: message.commandId,
              error: String(error),
            }),
        )
      case 'browser.focus':
        if (!CLOUD) return
        return focusThreadTab(
          message.profileId ?? message.teammateId,
          message.sessionId,
          message.profileId ? 'profile' : 'teammate',
        ).catch((error) =>
          console.warn(`could not bring ${message.sessionId}'s tab to the front: ${error}`),
        )
      case 'browser.profile.delete':
        if (!CLOUD) return
        return deleteProfileBrowser(message.profileId).catch((error) =>
          console.warn(`could not remove shared browser profile ${message.profileId}: ${error}`),
        )
    }
  }

  // On a member's own machine, report which harnesses are already signed in there; on a
  // cloud computer, which root setup it has. Each connect also refreshes the library.
  // A machine with no claude to ask (only the Claude app): its own copy is installed in the
  // background, once, and its logins read again then, rather than holding hello for minutes.
  let claudeInstall: Promise<unknown> | undefined
  const readLoginsOnceClaude = () => {
    if (CLOUD || claudeInstall || !missingCli('claude')) return
    claudeInstall = vendorCli('claude', { install: true })
      // Read once welcomed, never before: newer than any hello it follows (send-once-connected.ts).
      .then(() =>
        sendOnceConnected(
          () => connection.welcome,
          () => machineLogins(),
          (logins) => connection.sendIfConnected({ type: 'machine.logins', logins }),
        ),
      )
      .catch((error) => console.warn(`could not install Claude Code to read its login: ${error}`))
  }
  const hello = async () => {
    void library.sync()
    // Sign-ins that go on across a dropped connection, or have yet to say how they ended.
    // At most what hello takes (100): those running first.
    const going = {
      signIns: [...new Set([...accounts.running, ...signIns.waiting])].slice(0, 100),
    }
    if (!CLOUD) {
      readLoginsOnceClaude()
      return { ...going, machineLogins: await machineLogins(), machineId: machineId() }
    }
    const setup = await readFile('/var/lib/brigade/setup', 'utf8').catch(() => '')
    return setup.trim() ? { ...going, setup: setup.trim() } : going
  }
  // An update waits only for what a restart would cut short and cannot hand over: a terminal,
  // a sign-in. The turns running then go on in their harnesses, which the new runner takes up
  // (hand-over.ts); previews too, where they are (Previews.handOver).
  const updater = new Updater({
    apiUrl: config.apiUrl,
    quiet: () => terminals.count === 0 && !accounts.busy,
    handOver: async () => {
      // From now on the API holds this computer's commands for the new runner.
      connection.send({ type: 'runner.restarting' })
      // The calls under way finish on this connection; past a while, closing it ends them.
      const closing = setTimeout(() => connection.close(), CALLS_GRACE_MS)
      noteHandOver(await threads.handOverTurns())
      clearTimeout(closing)
      terminals.closeAll()
      await devices.stopAll().catch(() => undefined)
      // Previews go on: the next runner takes them up where they are.
      await previews.handOver()
      // Commands on threads' machines go on there: the next runner follows them.
      machineRuns?.detach()
      connection.close()
    },
  })
  connection = new Connection(
    config,
    outbox,
    // Its specs filled in first, in the order commands came.
    specParts.inOrder(onCommand),
    hello,
    (bundle, required) => updater.offer(bundle, required),
    // Images and PDFs in events go to the bucket first: the socket carries their names only.
    (events, send) => eventFiles.take(events, send),
    new SeenCommands(join(paths.state, 'commands-seen.json')),
    // The API forgot the device input streams it relayed: their sockets to the device hub close.
    () => devices.connectionLost(),
  )
  // The previews the runner before this one handed over as it updated go on here, before
  // anything looks for quiet threads (their containers, their namespaces); what needs the API
  // waits for the connection (startAgain).
  void previews.adopt()
  // Device helpers left by the runner before this one go, and the devices threads had open
  // (before an update, a crash) are theirs again.
  void devices.start()
  connection.start()

  // Free disk now and then: checkouts of quiet threads that hold nothing GitHub lacks.
  const sweepRepos = () =>
    void sweep((sessionId) => threads.inUse(sessionId)).catch((error) =>
      console.warn(`repository sweep failed: ${String(error)}`),
    )
  setTimeout(sweepRepos, 10 * 60_000).unref()
  setInterval(sweepRepos, 6 * 60 * 60_000).unref()
  // Google accounts whose removal did not finish (a copy left, a restart in between): again.
  const cleanAgy = () =>
    void cleanRemoved({ accountsDir: ACCOUNTS_DIR, copies: CLOUD }).catch((error) =>
      console.warn(String(error)),
    )
  setTimeout(cleanAgy, 60_000).unref()
  setInterval(cleanAgy, 60 * 60_000).unref()
  // On a cloud computer, archive the folders of the threads quiet longest when the disk fills up.
  folders.start()
  // Once boat has restored the disk, the threads' namespaces let go of its restore's mounts.
  if (CLOUD) syncHoldersAfterRestore(() => restoring())
  // And back up what lives only on this cloud computer's disk, now and then.
  backups?.start()
  // Once connected: what turns spent while the runner was away, then every few minutes.
  setTimeout(() => usageLogs.start(), 60_000).unref()

  const shutdown = async () => {
    console.log('stopping: saving thread state')
    terminals.closeAll()
    await devices.stopAll().catch(() => undefined)
    // Reported before the connection closes; the outbox keeps it otherwise.
    await previews.stopAll('The computer stopped')
    machineRuns?.detach()
    connection.close()
    await threads.stop()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  // Windows has no SIGTERM: Brigade.app, which starts the runner there with an IPC channel, asks
  // over it, and an app gone (its channel closed) stops the runner as SIGTERM would.
  if (process.send) {
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      void shutdown()
    }
    process.on('message', (message) => message === 'brigade:stop' && stop())
    process.once('disconnect', stop)
  }
}
