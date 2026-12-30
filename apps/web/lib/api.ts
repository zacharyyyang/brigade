'use client'
import {
  type Effort,
  TeammateHarness,
  loginOf,
  modelLabel,
  playbookApprovalOf,
  type FolderRule,
} from '@brigade/contracts'
import type {
  ApiToBrowser,
  ChildReport,
  OnboardingAnswers,
  Choices,
  ProjectSummary,
  AssetTicket,
  AttachmentInfo,
  CredentialGrant,
  CredentialKind,
  CredentialSummary,
  DocumentAsset,
  Feature,
  FileUploadInfo,
  FileUploadTicket,
  LibraryFile,
  MergeStatus,
  PlaybookHomeLine,
  PlaybookPromotionPayload,
  ChiefDecisionView,
  ChatPause,
  GoalView,
  PullReview,
  ResumeUsagePausedResult,
  RunOutcome,
  ReviewPolicy,
  SkillProposalPayload,
  TriggerProposalPayload,
  UploadPurpose,
  UploadTicket,
} from '@brigade/contracts'
import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { API_URL } from './config'
import { readThreadList, type ListRefresh } from './thread-list-requests'
import { listen } from './use-live'

export type { AttachmentInfo } from '@brigade/contracts'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The reply's JSON body, for what it says beyond `error`. */
    readonly body?: unknown,
  ) {
    super(message)
  }
}

/** The header that makes a call one workspace's, whatever the session shows (src/scope.ts in the API). */
export const WORKSPACE_PIN_HEADER = 'x-brigade-workspace'

/**
 * The workspace this page's calls are bound to: an installed app's window in Brigade.app
 * (/app/apps/window?workspace=…, docs/apps.md) works in the workspace the app came from, even
 * when the session shows another one, or switches while the window is open.
 */
export function pinnedWorkspace(location?: { pathname: string; search: string }) {
  const where = location ?? (typeof window === 'undefined' ? undefined : window.location)
  if (!where || where.pathname !== '/app/apps/window') return undefined
  return new URLSearchParams(where.search).get('workspace') || undefined
}

/** Call the Brigade API with the session cookie. */
export async function api<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const pinned = pinnedWorkspace()
  const response = await fetch(`${API_URL}/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    credentials: 'include',
    headers: {
      ...(init.body !== undefined && { 'content-type': 'application/json' }),
      ...(pinned && { [WORKSPACE_PIN_HEADER]: pinned }),
    },
    body: init.body === undefined ? null : JSON.stringify(init.body),
  })
  if (response.status === 204) return undefined as T
  const body = await readBody(response)
  if (!response.ok)
    throw new ApiError(
      (body as { error?: string } | undefined)?.error ?? response.statusText,
      response.status,
      body ?? {},
    )
  // A reply that came cut off, or that is not JSON (a page some proxy answered with): an error,
  // never `{}` taken for what was asked, where a list then fails to iterate.
  if (body === undefined) throw new ApiError('The reply could not be read', response.status)
  return body as T
}

/** A reply's JSON body: `{}` when it is empty, undefined when it cannot be read or parsed. */
async function readBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => undefined)
  if (text === undefined) return undefined
  if (!text.trim()) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * Send a request body with XMLHttpRequest, as fetch reports no upload
 * progress. Resolves to the parsed JSON body, if any.
 */
function send(
  request: { method: string; url: string; headers?: Record<string, string>; credentials: boolean },
  body: XMLHttpRequestBodyInit,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(request.method, request.url)
    xhr.withCredentials = request.credentials
    for (const [name, value] of Object.entries(request.headers ?? {}))
      xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onload = () => {
      const json = (() => {
        try {
          return xhr.responseText ? (JSON.parse(xhr.responseText) as unknown) : undefined
        } catch {
          return undefined
        }
      })()
      if (xhr.status >= 200 && xhr.status < 300) return resolve(json)
      const error = (json as { error?: string } | undefined)?.error
      reject(new ApiError(error ?? `Upload failed (${xhr.status || xhr.statusText})`, xhr.status))
    }
    xhr.onerror = () => reject(new ApiError('Upload failed: storage is unreachable', 0))
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'))
    signal?.addEventListener('abort', () => xhr.abort())
    xhr.send(body)
  })
}

/**
 * Upload one file for a message, reporting progress from 0 to 1. Sent with
 * the message by its id. Straight to the bucket when the API hands out a
 * signed URL; otherwise through the API.
 */
export async function uploadAttachment(
  file: File,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<AttachmentInfo> {
  const ticket = await api<UploadTicket>('/attachments/uploads', {
    body: { name: file.name || 'file', size: file.size, contentType: file.type },
  })
  if (!ticket.direct) {
    const form = new FormData()
    form.append('file', file)
    const url = `${API_URL}/api/attachments`
    return (await send(
      { method: 'POST', url, credentials: true },
      form,
      onProgress,
      signal,
    )) as AttachmentInfo
  }
  const id = ticket.attachment.id
  try {
    await send(
      { method: ticket.method, url: ticket.url, headers: ticket.headers, credentials: false },
      file,
      onProgress,
      signal,
    )
    return await api<AttachmentInfo>(`/attachments/${id}/complete`, { body: {} })
  } catch (error) {
    // The half-done upload goes; the API would sweep it later anyway.
    void api(`/attachments/${id}`, { method: 'DELETE' }).catch(() => undefined)
    throw error
  }
}

/**
 * Upload a file for the library, a skill import or a logo straight to the
 * bucket, reporting progress from 0 to 1. Resolves once the API checked it;
 * then use it by its id (`uploadId`). Without R2 the API signs a URL of its own.
 */
export async function uploadFile(
  purpose: UploadPurpose,
  file: Blob & { name?: string },
  options: { name?: string; onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
): Promise<FileUploadInfo> {
  const ticket = await api<FileUploadTicket>('/uploads', {
    body: {
      purpose,
      name: options.name || file.name || 'file',
      size: file.size,
      contentType: file.type,
    },
  })
  try {
    const url = ticket.url.startsWith('/') ? `${API_URL}${ticket.url}` : ticket.url
    await send(
      { method: ticket.method, url, headers: ticket.headers, credentials: false },
      file,
      options.onProgress ?? (() => {}),
      options.signal,
    )
    return await api<FileUploadInfo>(`/uploads/${ticket.id}/complete`, { body: {} })
  } catch (error) {
    // The half-done upload goes; the API would sweep it later anyway.
    void api(`/uploads/${ticket.id}`, { method: 'DELETE' }).catch(() => undefined)
    throw error
  }
}

/** A data URL's bytes, as a Blob of its type. */
export function blobOfDataUrl(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',')
  const head = dataUrl.slice(5, comma)
  const type = head.split(';')[0] ?? ''
  const data = dataUrl.slice(comma + 1)
  if (!head.endsWith(';base64')) return new Blob([decodeURIComponent(data)], { type })
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type })
}

/** Upload a file from the computer to the library at `path`. */
export async function uploadToLibrary(path: string, file: File): Promise<LibraryFile> {
  const upload = await uploadFile('library', file, { name: path })
  return api<LibraryFile>('/library/files', { body: { path, uploadId: upload.id } })
}

/**
 * A new library file at the first free path of `pathFor(1)`, `pathFor(2)`…: skips those in
 * `taken`, and tries the next when the API answers 409 (a file made there meanwhile), so it never
 * replaces one. `save` writes it create-only at a path.
 */
export async function createInLibrary(
  pathFor: (n: number) => string,
  taken: ReadonlySet<string>,
  save: (path: string) => Promise<LibraryFile>,
): Promise<LibraryFile> {
  for (let n = 1, tries = 0; tries < 20; n++) {
    const path = pathFor(n)
    if (taken.has(path)) continue
    tries++
    try {
      return await save(path)
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e
    }
  }
  throw new Error('No free name was found for it. Try again.')
}

/** A copy of a file's bytes as a new library file, at the first free path (createInLibrary). */
export async function uploadNewToLibrary(
  file: File,
  pathFor: (n: number) => string,
  taken: ReadonlySet<string>,
): Promise<LibraryFile> {
  const upload = await uploadFile('library', file, { name: pathFor(1) })
  return createInLibrary(pathFor, taken, (path) =>
    api<LibraryFile>('/library/files', { body: { path, uploadId: upload.id, createOnly: true } }),
  )
}

/**
 * Upload one file into a document, from the editor. Resolves to what its
 * block refers to it by (`asset:<id>`). Straight to the bucket when the API
 * hands out a signed URL; otherwise through the API.
 */
export async function uploadDocumentAsset(documentId: string, file: File): Promise<DocumentAsset> {
  const ticket = await api<AssetTicket>('/library/assets/uploads', {
    body: { documentId, name: file.name || 'file', size: file.size, contentType: file.type },
  })
  if (!ticket.direct) {
    const form = new FormData()
    form.append('file', file)
    form.append('documentId', documentId)
    const url = `${API_URL}/api/library/assets`
    return (await send({ method: 'POST', url, credentials: true }, form, () => {})) as DocumentAsset
  }
  await send(
    { method: ticket.method, url: ticket.url, headers: ticket.headers, credentials: false },
    file,
    () => {},
  )
  // A half-done upload is swept by the API after an hour.
  return api<DocumentAsset>(`/library/assets/${ticket.asset.id}/complete`, { body: {} })
}

/** Where a document's block finds its file: `asset:<id>` is one uploaded to the document. */
export const documentFileUrl = (url: string) =>
  url.startsWith('asset:') ? `${API_URL}/api/library/assets/${url.slice(6)}` : url

/** A file given to a thread (or an unsent upload), as itself; `download` saves it instead. */
export const attachmentUrl = (id: string, download = false) =>
  `${API_URL}/api/attachments/${id}/content${download ? '?download' : ''}`

/** An image in a teammate's working folder for a thread, for an `<img>`. */
export const threadImageUrl = (threadId: string, path: string, teammateId?: string) =>
  `${API_URL}/api/threads/${threadId}/image?${new URLSearchParams({ path, ...(teammateId ? { teammateId } : {}) })}`

/** An image or PDF a teammate's tool returned, kept apart from the thread's events (STORED_FILE). */
export const storedFileUrl = (threadId: string, name: string) =>
  `${API_URL}/api/threads/${threadId}/files/${name}`

/** GET requests sent ahead, by path: see `preload`. */
const ahead = new Map<string, Promise<unknown>>()

// The complete query, the member/workspace generation and any app window pin belong
// to a read. A speculative read and an ordinary reader use the same flight.
function readKey(path: string) {
  return JSON.stringify([answersGeneration, pinnedWorkspace(), path])
}

function readPath<T>(path: string, refresh: ListRefresh) {
  const key = readKey(path)
  if (refresh) ahead.delete(key)
  // Every GET shares its flight with identical reads in progress: a page opens with several
  // components asking for the same data and reads arriving at once. A change heard during it
  // starts the next flight (readThreadList), so a reload is never served the earlier answer.
  return readThreadList(
    key,
    async () => {
      // A queued read must never run with another workspace's session.
      if (key !== readKey(path)) throw new DOMException('Workspace changed', 'AbortError')
      const value = await api<T>(path)
      if (key !== readKey(path)) throw new DOMException('Workspace changed', 'AbortError')
      return value
    },
    refresh,
  )
}

/**
 * Send a GET request ahead of what will ask for it. The dashboard waits for the member
 * before it shows a page, and a page's requests would then be a second trip to the API:
 * sent with the member's instead, they come back with it. What asks for it as it opens
 * takes it (`preloaded`); one left untaken goes after a few seconds, as it gets stale.
 */
export function preload(path: string) {
  const key = readKey(path)
  if (ahead.has(key)) return
  const request = readPath(path, false)
  // Its error goes to what takes it.
  request.catch(() => undefined)
  ahead.set(key, request)
  setTimeout(() => ahead.get(key) === request && ahead.delete(key), 10_000)
}

/** Settles once the request `preload` sent for this path has, leaving it for what takes it. */
export const preloadSettled = (path: string) =>
  ahead.get(readKey(path))?.then(
    () => undefined,
    () => undefined,
  ) ?? Promise.resolve()

/** The request `preload` sent for this path, once: undefined when there is none. */
export function preloaded<T>(path: string) {
  const key = readKey(path)
  const request = ahead.get(key)
  ahead.delete(key)
  return request as Promise<T> | undefined
}

/**
 * What each path last answered, in this tab, for this person in this workspace: a page opened
 * again (Back most of all) shows it at once while it asks again. On iPhone, Safari's Back shows a
 * picture of the page until it is drawn about as full as it was left, or for 3 seconds: a page
 * that opened on its skeleton every time kept that picture, frozen, for those 3 seconds.
 */
const answers = new Map<string, unknown>()
/** Paths kept, the least recently used going first. */
const ANSWERS_KEPT = 100
let answersScope: string | undefined
/** Counts scopes left: an answer asked for in one left since is not kept. */
let answersGeneration = 0

function keepAnswer(path: string, data: unknown) {
  answers.delete(path)
  answers.set(path, data)
  if (answers.size > ANSWERS_KEPT) answers.delete(answers.keys().next().value!)
}

/**
 * Asked for now, for the person and workspace kept for now: `keep` keeps its answer, and says
 * whether it is still theirs (false: another one since, or signed out, and it is dropped).
 */
export function askingNow() {
  const generation = answersGeneration
  return (path: string, value: unknown) => {
    if (generation !== answersGeneration) return false
    if (answersScope !== undefined) keepAnswer(path, value)
    return true
  }
}

/** The answer kept for a path, if any. */
export const keptAnswer = <T>(path: string) => answers.get(path) as T | undefined

/**
 * Whose answers are kept (person and workspace): another one, or none (signed out), forgets
 * them all, so no one sees what was kept for someone else.
 */
export function setAnswersScope(scope: string | undefined) {
  if (scope === answersScope) return
  // Leaving someone's scope drops what was asked for them; the first one set (the dashboard
  // opening, before /me is in) is that of what was asked meanwhile.
  if (answersScope !== undefined) answersGeneration++
  answersScope = scope
  answers.clear()
}

/**
 * A path's answer, from the request `preload` sent ahead when `opening` and there is one: an
 * ApiError when `accept` says it is not of the shape asked for (`{}` or `{ items }` for a list),
 * so it never replaces, or is kept as, the last answer that was.
 */
export async function answerOf<T>(
  path: string,
  {
    opening = false,
    refresh = false,
    accept,
  }: { opening?: boolean; refresh?: ListRefresh; accept?: (value: unknown) => boolean } = {},
): Promise<T> {
  const value = await ((opening && !refresh ? preloaded<T>(path) : undefined) ??
    readPath<T>(path, refresh))
  if (accept && !accept(value)) throw new ApiError('The reply is not what was asked for', 200)
  return value
}

/** For `useApi`'s `accept`: the answer is a list (an array). */
export const isList = (value: unknown): value is unknown[] => Array.isArray(value)

/**
 * Fetch on mount (taking the request sent ahead, if any); `reload` refetches, and so does each
 * dashboard socket message of a type in `live`, and each time that socket is back after dropping.
 * Opens on the path's last answer in this tab, when there is one, while it asks again.
 */
export function useApi<T>(
  path: string | null,
  live?: readonly ApiToBrowser['type'][],
  /** Whether an answer has the shape asked for: one that has not is an error (`answerOf`). */
  accept?: (value: unknown) => boolean,
) {
  // A kept answer of another shape (kept by a page that asked for it without `accept`) is none.
  const keptFor = (at: string | null) => {
    const kept = at ? keptAnswer<T>(at) : undefined
    return kept !== undefined && (!accept || accept(kept)) ? kept : undefined
  }
  const [data, setState] = useState<T | undefined>(() => keptFor(path))
  const [error, setError] = useState<ApiError | undefined>()
  // Another path: its kept answer shows at once, when there is one.
  const [shown, setShown] = useState(path)
  if (shown !== path) {
    setShown(path)
    const kept = keptFor(path)
    if (kept !== undefined) setState(kept)
  }
  const pathRef = useRef(path)
  pathRef.current = path
  const acceptRef = useRef(accept)
  acceptRef.current = accept
  const setData = useCallback((next: SetStateAction<T | undefined>) => {
    setState((current) => {
      const value =
        typeof next === 'function' ? (next as (c: T | undefined) => T | undefined)(current) : next
      const at = pathRef.current
      if (at && value !== undefined && answersScope !== undefined) keepAnswer(at, value)
      return value
    })
  }, [])
  const load = useCallback(
    async (refresh: ListRefresh) => {
      if (!path) return
      // Asked for one person in one workspace: kept and shown only if still theirs once it is in.
      const keep = askingNow()
      const key = readKey(path)
      try {
        const value = await answerOf<T>(path, {
          opening: !refresh,
          refresh,
          accept: acceptRef.current,
        })
        if (!keep(path, value)) return
        if (pathRef.current === path) setState(value)
        setError(undefined)
      } catch (e) {
        if (key !== readKey(path)) return
        setError(e instanceof ApiError ? e : new ApiError(String(e), 0))
      }
    },
    [path],
  )
  const reload = useCallback(() => load(true), [load])
  useEffect(() => {
    void load(false)
  }, [load])
  const types = live?.join(' ') ?? ''
  useEffect(() => {
    if (!path || !types) return
    const heard = types.split(' ')
    return listen(
      (message) => {
        if (heard.includes(message.type)) void load(message)
      },
      (event) => void load(event),
    )
  }, [path, types, load])
  return { data, error, reload, setData }
}

/**
 * Asks again at `at` (a time the API gave), when what it said changes then without an event:
 * a failed thread starts waiting on a person once its runner's own retries are over.
 */
export function useRecheck(at: string | null | undefined, reload: () => Promise<void>) {
  useEffect(() => {
    if (!at) return
    const timer = setTimeout(() => void reload(), Math.max(0, Date.parse(at) - Date.now()) + 1_000)
    return () => clearTimeout(timer)
  }, [at, reload])
}

// Response shapes used by the dashboard.
export type Me = {
  user: { id: string; name: string; email: string; image: string | null }
  /** What they answered to onboarding's questions; null: never asked (POST /me/onboarding). */
  onboardingAnswers: OnboardingAnswers | null
  /**
   * A guest (docs/guests.md): Brigade.app made the account without a sign-in, until they save it
   * with an email. Absent from APIs before it.
   */
  guest?: boolean
  organizations: { id: string; name: string; slug: string; role: string }[]
  activeOrganizationId: string | null
  role: 'owner' | 'admin' | 'member' | 'viewer' | null
  /** Their first workspace's setup was cut: onboarding finishes it (POST /me/first-workspace). */
  setupPending?: boolean
  /** `logo`: its stored logo's version (workspaceLogoPath); null: its letter shows. */
  workspaces: { id: string; name: string; logo: string | null }[]
  activeWorkspaceId: string | null
  memberId: string | null
  /** The member has an AI account here that has worked: nothing runs without one. */
  aiReady: boolean
  /** Their message box suggests what they may write next (message.suggested). */
  suggestions: boolean
  /** Brigade merges what teammates open in their threads once it is ready (owners and admins). */
  autoMerge: boolean
  /**
   * The previews of their threads run on a machine of their own (docs/previews.md); shown only to
   * members with the preview_machines feature. Absent from APIs before it.
   */
  previewMachines?: boolean
  /** Chief's daily pass for them (docs/chief-answers.md): Today shows what it did. */
  chiefPass?: boolean
  /** Features hidden until ready that this person has (docs/feature-flags.md); absent in the demo. */
  features?: Feature[]
}

/** Settings › Members (GET /api/members): invitations only for owners and admins. */
export type MembersResponse = {
  members: {
    id: string
    name: string
    email: string
    image: string | null
    role: 'owner' | 'admin' | 'member' | 'viewer'
    joinedAt: string
  }[]
  invitations: {
    id: string
    email: string
    role: 'owner' | 'admin' | 'member' | 'viewer'
    invitedBy: string
    expiresAt: string
  }[]
}

/** An invitation as its invited person sees it at /invite/<id> (GET /api/invitations/:id). */
export type InvitationView =
  | { id: string; forYou: false; signedInAs: string }
  | {
      id: string
      forYou: true
      signedInAs: string
      organization: string
      invitedBy: string
      role: 'owner' | 'admin' | 'member' | 'viewer'
      /** A member of it already. */
      member: boolean
    }

/** The invitations open for the signed-in address (GET /api/invitations). */
export type OpenInvitation = {
  id: string
  organization: string
  invitedBy: string
  role: 'owner' | 'admin' | 'member' | 'viewer'
}

export type Teammate = {
  id: string
  name: string
  /** Free text shown as a badge beside its name, e.g. "Software engineer"; empty for none. */
  title: string
  /** An emoji drawn as its avatar; null: a pebble drawn from its id. */
  avatar?: string | null
  /** chief: the teammate every workspace has, which sets up the team and routes work. */
  kind: 'teammate' | 'chief'
  instructions: string
  harness: TeammateHarness
  model: string | null
  permissionPolicy: { connectorWrites?: 'allow' | 'ask' | 'deny' } | null
  caps: Caps | null
  libraryAccess?: 'read' | 'read_write'
  defaultBrowserProfileId?: string | null
  createdAt: string
}

export type Caps = {
  threadsPerDay?: number | null
  computerHoursPerDay?: number | null
  writeCallsPerConnectionPerDay?: number | null
}

export type Computer = {
  id: string
  name: string
  kind: 'cloud' | 'member_machine'
  status: 'pending' | 'creating' | 'starting' | 'running' | 'stopped' | 'error' | 'destroyed'
  online: boolean
  /** Its runner restarts into an update: online all along, but nothing runs for a minute. */
  restarting: boolean
  runner: { version: string | null; platform: string | null; lastSeenAt: string | null } | null
  /** Whether its connected runner runs the bundle the API serves, or updates to it once idle. */
  runnerUpdate: 'current' | 'waiting' | null
  /** A cloud computer's latest move onto a new VM, under way or done. */
  replacement?: ComputerReplacement | null
}

/** A cloud computer moved onto a new VM (the API's cloud-replace.ts). */
export type ComputerReplacement = {
  id: string
  phase: 'backing_up' | 'creating' | 'restoring' | 'done' | 'failed'
  createdAt: string
  finishedAt: string | null
  /** How the old computer's last backup went. */
  backup: string | null
  /** What did not come back on the new one. */
  problems: { text: string }[]
  /** Why it is held up, while it is tried again. */
  error: string | null
}

/** What a thread waits on outside Brigade (a Multica issue), as the bridge last saw it. */
export type ExternalWork = {
  system: 'multica'
  id: string
  identifier: string
  status: 'queued' | 'in_progress' | 'in_review'
  title: string
  at: string
}

export type ThreadSummary = {
  id: string
  title: string
  status: string
  updatedAt: string
  /** The teammate that started the thread. */
  teammate: { id: string; name: string }
  /** Everyone in it, the starting teammate first. */
  teammates: { teammate: { id: string; name: string } }[]
  startedBy: { id: string; user: { name: string } }
  /** Where it runs: the workspace computer, or a member's own machine. */
  computer: { kind: string; name: string }
  projectId: string | null
  /** The project it is the chat of (docs/project-chat.md), of the member who started it. */
  chatOfProjectId?: string | null
  /** What started it: a person's own thread can go to their project chat. */
  origin?: 'member' | 'trigger' | 'schedule' | 'child'
  createdAt: string
  /** People's messages after the first, and the teammates' answers. */
  replies: number
  lastReplyAt: string | null
  /** Its open pull requests that wait on a person: to review and merge, or stuck. */
  pullsWaiting?: number
  /** A teammate replied since this member last looked at it. */
  unread?: boolean
  /** Set while it waits on work outside Brigade: the sidebar shows it at work meanwhile. */
  external?: ExternalWork | null
  /** When this member pinned it: under Pinned in their sidebar. */
  pinnedAt?: string | null
  /** Where this member dragged it under Pinned: lowest first, then by when pinned. */
  pinPosition?: number | null
  /** Set while archived: out of the sidebar until someone writes in it. */
  archivedAt?: string | null
  /**
   * When the work asked in it was declared done (docs/board.md), by its teammate or a person,
   * with a line on what was delivered; a person's new message reopens it.
   */
  doneAt?: string | null
  doneSummary?: string | null
  /**
   * When this member snoozed it: out of their list (the filter's Snoozed shows it) and of what
   * waits on them until `snoozedUntil`, or until something new happens in it.
   */
  laterAt?: string | null
  snoozedUntil?: string | null
  /** When it came back from this member's snooze, lately: the list puts it by that time. */
  returnedAt?: string | null
  /** Others than its starter may write in it, so rename and archive it. */
  othersMayPrompt?: boolean
  /** Since when its events have not reached Brigade: its computer keeps sending them. */
  eventsWaitingSince?: string | null
  /** Its child threads it waits for, at work: it shows as working. */
  childrenWorking?: number
  /** Its child threads a teammate started (not a schedule's runs): the sidebar shows them under it. */
  children?: SidebarChild[]
  /** Its preview is starting or running, on a computer that is up. */
  previewRunning?: boolean
  /** When its next wake-up fires (a teammate checks on something then), while one is pending. */
  wakeAt?: string | null
  /** The list whose items it works on (docs/lists.md): the sidebar shows it under that list. */
  list?: { documentId: string; title: string } | null
}

/** A list this member pinned in their sidebar (GET /lists/pins): under Pinned, with its threads. */
export type PinnedList = {
  documentId: string
  title: string
  pinnedAt: string
  /** Where it sits under Pinned, in the same order as a thread's pinPosition. */
  position: number
}

/** A child thread under its parent in the sidebar: newest activity first. */
export type SidebarChild = {
  id: string
  title: string
  status: string
  updatedAt: string
  /** A teammate replied since this member last looked at it. */
  unread: boolean
  /** Its preview is starting or running, on a computer that is up. */
  previewRunning?: boolean
  /** Where it runs: the workspace computer, or a member's own machine. Missing from an older API. */
  computer?: { kind: string; name: string }
  /** When its next wake-up fires (a teammate checks on something then), while one is pending. */
  wakeAt?: string | null
  /** Its own child threads, for a thread under a list's row (lib/list-groups.ts). */
  children?: SidebarChild[]
  /**
   * What its menu in the sidebar needs (thread-menu.tsx), as a thread's own row has it. Missing
   * from an API older than the menu: the row shows none then.
   */
  startedBy?: { id: string }
  othersMayPrompt?: boolean
  pinnedAt?: string | null
  laterAt?: string | null
  snoozedUntil?: string | null
  doneAt?: string | null
  /** The thread it was started from; none for a list's thread, which is a thread of its own. */
  parent?: { id: string } | null
  /**
   * It reviews a pull request: the sidebar leaves it out, unless it needs the member or is open
   * (lib/sub-threads.ts). Its parent's pull request card opens it.
   */
  review?: boolean
}

/** A thread started from another (start_child, or a schedule's run that reports there), shown in it. */
export type ThreadChild = {
  id: string
  title: string
  status: string
  origin: 'child' | 'schedule'
  /** Its parent waits for its report, with the others it waits for. */
  awaited: boolean
  report: ChildReport | null
  reportDeliveredAt: string | null
  /** A person talked with it and it has not reported: its last message goes to the parent then. */
  reportDueAt: string | null
  /** This member may write in it, so send its report now. */
  mayPrompt: boolean
  createdAt: string
  teammate: { id: string; name: string }
  schedule: { id: string; title: string } | null
  /** Open tickets in it: its parent shows them, since it is out of the sidebar. */
  tickets: { id: string; type: string; title: string; createdAt: string }[]
}

/** A side chat beside a thread (docs/side-panel.md): `used` once a message was sent in it. */
export type SideChatSummary = {
  id: string
  title: string
  status: string
  createdAt: string
  used: boolean
}

export type Thread = Omit<ThreadSummary, 'teammates' | 'replies' | 'lastReplyAt'> & {
  /** Its latest goal (docs/goals.md), for its banner; null when it never had one. */
  goal?: GoalView | null
  startedByMemberId: string
  othersMayPrompt: boolean
  /** Adds nothing to workspace memory; its summary is the starter's only. */
  private: boolean
  /** How hard its teammates think, from the next turn on; null: the harness's default. */
  effort: Effort | null
  /** The harness and model its starting teammate runs on in it, from the next turn on; null: its own. */
  harness: string | null
  model: string | null
  /** Shared browser profile explicitly chosen for this thread; null inherits the teammate's default. */
  browserProfileId?: string | null
  /** Explicitly forces the teammate's private browser, overriding its default shared profile. */
  browserPrivate?: boolean
  browserProfile?: { id: string; name: string; oneThreadAtATime: boolean } | null
  controlledByMemberId: string | null
  mayPrompt: boolean
  /**
   * Whether this member may open a terminal in it now: on the cloud computer when they may take
   * control (with or without it), on a member's own computer when it is theirs. Unset from an
   * older API.
   */
  mayTerminal?: boolean
  lastSeq: number
  /** In a child a person talked with: when its last message goes to the parent, unless sent sooner. */
  reportDueAt: string | null
  /** Who declared it done, by name, while it is. */
  doneBy?: string | null
  /** The choices card a person dismissed without picking: it and those before it are closed. */
  choicesDismissedSeq?: number | null
  teammate: {
    id: string
    name: string
    title: string
    harness: string
    model: string | null
    defaultBrowserProfileId?: string | null
    defaultBrowserProfile?: { id: string; name: string; oneThreadAtATime: boolean } | null
  }
  teammates: {
    joinedAt: string
    lastTurnAt: string
    teammate: { id: string; name: string; harness: string; model: string | null }
  }[]
  /** Where it runs, and whether that computer is there now (online, restarting into an update). */
  computer: {
    id: string
    name: string
    kind: string
    status: Computer['status']
    online: boolean
    restarting: boolean
  }
  account: {
    id: string
    label: string
    status: string
    /** The model Claude Code ran on it when asked for none; unset from an older API. */
    defaultModel?: string | null
  } | null
  origin: 'member' | 'trigger' | 'schedule' | 'child'
  trigger: { id: string; label: string; event: string } | null
  schedule: { id: string; title: string } | null
  /** The thread it was started from: it reports there, and is shown there rather than in the sidebar. */
  parent: { id: string; title: string } | null
  /** A project's chat: why its threads' news is held, while it is. */
  chatPause?: ChatPause | null
  /** Other threads its report wakes too (follow_thread), oldest first. */
  followers: { id: string; title: string }[]
  /**
   * Threads whose reports wake this one, oldest first; `every`: each report, not only the next.
   * An older API sends none.
   */
  following?: { id: string; title: string; every: boolean }[]
  /** Its child threads, newest first. */
  children: ThreadChild[]
  /**
   * A side chat (docs/side-panel.md): a conversation beside its parent (`parent`), in a tab of
   * the parent's panel. An older API says nothing: none.
   */
  side?: boolean
  /** Its side chats, oldest first, each a tab of its panel. An older API sends none. */
  sideChats?: SideChatSummary[]
  /** Chief's answers in the person's name here (docs/chief-answers.md), each beside its note. */
  chiefDecisions?: ChiefDecisionView[]
  /** Schedules whose runs report here, as its children. */
  reportingSchedules: { id: string; title: string; pausedAt: string | null }[]
  tickets: Pick<Ticket, 'id' | 'type' | 'title' | 'payload' | 'createdAt'>[]
  /** Every file given to the thread, oldest first. */
  attachments: AttachmentInfo[]
  /** The thread a teammate started it from (start_thread), while there is one. */
  startedFrom?: { id: string; title: string } | null
  /** The project it works in: its brief, memory and folder come with each turn. */
  project: ProjectSummary | null
  /** When its teammates asked to be prompted here again, soonest first. */
  wakeups: { id: string; teammateId: string; note: string; wakeAt: string }[]
  /** Sign-up addresses it made (Email App) whose mail still comes to it alone, until waitUntil. */
  mailAliases: {
    id: string
    local: string
    address: string
    purpose: string
    waitUntil: string
    teammateId: string | null
  }[]
  /** Its latest emails sent from Brigade's addresses; a scheduled one can be cancelled until sendAt. */
  mailMessages: {
    id: string
    /** Gmail's: its account. Null: from Brigade's address. */
    connectionId: string | null
    to: string[]
    subject: string
    status: 'scheduled' | 'sent' | 'delivered' | 'bounced' | 'cancelled' | string
    sendAt: string | null
    error: string | null
    fromAddress: string
    createdAt: string
  }[]
  /** Emails sent from it whose replies wake it, until `until`; the latest sent first. */
  replyWatches: {
    id: string
    teammateId: string
    to: string
    subject: string
    until: string
    connection: { kind: Connection['kind']; externalAccount: string | null; label: string }
  }[]
  /**
   * While it moves to another computer: where to, and how far. waiting: once the
   * turn running ends. releasing: its computer hands its files over. arriving:
   * the message goes once the new computer is online (waitingFor) and its runner
   * new enough to take the thread in (it updates itself once idle).
   */
  move: {
    to: string
    phase: 'waiting' | 'releasing' | 'arriving'
    since: string
    waitingFor?: 'online' | 'update'
  } | null
}

/** A teammate prompted with the same instructions on a cron schedule, on its owner's accounts. */
export type Schedule = {
  id: string
  teammateId: string
  title: string
  instructions: string
  cron: string
  timezone: string
  ownerMemberId: string
  createdByTeammateId: string | null
  pausedAt: string | null
  nextRunAt: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
  teammate: { id: string; name: string; harness: Teammate['harness']; archivedAt: string | null }
  owner: { id: string; user: { name: string } }
  createdByTeammate: { id: string; name: string } | null
  projectId: string | null
  project: ProjectRef | null
  /** Its latest thread. */
  lastRun: { id: string; status: string; createdAt: string } | null
  /** Its latest runs, oldest first, with how each ended. */
  recentRuns: { id: string; outcome: RunOutcome; createdAt: string }[]
  /** The thread its runs report to, as its children; null: each run is a thread of its own. */
  parentSession: { id: string; title: string } | null
  /** The harness and model its runs start on; null: the teammate's own. */
  harness: Teammate['harness'] | null
  model: string | null
  /** How hard its runs think; null: the harness's default. */
  effort: Effort | null
  /** Silent: its runs stay out of the sidebar until a person takes part or one needs a person. */
  quiet: boolean
}

export type AccountLogin = {
  /** installing: its computer installs the vendor's CLI first, once, before the link. */
  state: 'starting' | 'installing' | 'open_url' | 'verifying' | 'done' | 'failed'
  url?: string
  userCode?: string
  flow?: 'paste' | 'device'
  error?: string
}

export type Account = {
  id: string
  provider: 'claude_code' | 'codex' | 'antigravity' | 'openrouter' | 'endpoint'
  source: 'machine' | 'brigade'
  /** An OpenAI-compatible endpoint's address and the models it listed at its sign-in. */
  endpoint?: { baseUrl: string; models: string[] } | null
  /**
   * AI included's account (provider openrouter): it runs the included models only, Claude Code's
   * and Codex's own included model too (accountRuns, runningAccounts).
   */
  included?: boolean
  label: string
  email: string | null
  plan: string | null
  status: 'signing_in' | 'unverified' | 'ready' | 'needs_sign_in' | 'exhausted'
  exhaustedUntil: string | null
  isDefault: boolean
  lastUsage: { window: string; utilization: number; resetsAt: string | null }[] | null
  /** When lastUsage was read (ISO). */
  lastUsageAt?: string | null
  /** The model Claude Code ran on it when asked for none (its own default); unset until one ran. */
  defaultModel?: string | null
  /**
   * Its subscription, by the id of one of its logins: a subscription signed in on several
   * computers is one row per computer, and shows once. Unset from an older API.
   */
  subscription?: string
  computer: { id: string; name: string; kind: 'cloud' | 'member_machine' }
  login: AccountLogin | null
  /** Added by the signed-in member. */
  mine: boolean
  /** The workspace's, usable by every member (on the cloud computer). */
  shared: boolean
  /** Who added it. */
  addedBy: string
  /** Paused threads waiting on a usage limit for this account's provider that the member can resume. */
  pausedThreads?: number
}

export type ComputersResponse = {
  cloudAvailable: boolean
  /** Billing is on: the cloud computer comes with the workspace's Cloud plan (Settings › Billing). */
  billing: boolean
  /**
   * The workspace may have its cloud computer running: it has the plan (on Starter, with hours
   * left this period), or billing is off.
   */
  cloudEntitled: boolean
  /** Starter's hours are used up: the cloud computer sleeps until then (ISO). */
  cloudHoursUsedUp?: string | null
  /** On Starter, the cloud computer's hours this period, starting over at `resetsAt`. */
  cloudHours?: { used: number; included: number; resetsAt: string } | null
  computers: Computer[]
}

/**
 * Computers a thread can run on: online machines, and the workspace computer unless broken
 * (it resumes on demand) or its plan ended (it stays stopped until the plan comes back).
 */
export const usableComputers = (data: ComputersResponse | undefined) =>
  (data?.computers ?? []).filter(
    (c) =>
      c.online ||
      (c.kind === 'cloud' &&
        data!.cloudEntitled &&
        ['running', 'stopped', 'starting'].includes(c.status)),
  )

/**
 * Open a Stripe page (Checkout, the billing portal). Stripe does not show in a frame, and the
 * dashboard is one in a thread's preview: there it opens in a new tab, opened at once, on the
 * click, so the browser does not block it while its address is asked for. Call it on a click.
 */
export async function openStripe(address: () => Promise<string>) {
  const framed = window.self !== window.top
  const tab = framed ? window.open('', '_blank') : null
  try {
    const url = await address()
    if (tab) tab.location.href = url
    else if (framed) window.open(url, '_blank')
    else window.location.assign(url)
  } catch (error) {
    tab?.close()
    throw error
  }
}

/**
 * Stripe Checkout for the workspace's Cloud plan: opens it, coming back to `from` after. Max
 * (`cloud`), Your own AI (`starter`) or AI included (`included`).
 */
export function subscribeToCloud(
  from: 'billing' | 'onboarding' = 'billing',
  tier: 'cloud' | 'starter' | 'included' = 'cloud',
) {
  return openStripe(
    async () => (await api<{ url: string }>('/billing/checkout', { body: { from, tier } })).url,
  )
}

// Stripe collects the card before the trial starts. Open the tab during the click.
export function startTrial(from: 'billing' | 'onboarding') {
  return openStripe(
    async () => (await api<{ url: string }>(`/billing/trial?from=${from}`, { method: 'POST' })).url,
  )
}

/** From Starter to Max, confirmed in Stripe's portal. Call it on a click. */
export function upgradeToCloud() {
  return openStripe(
    async () => (await api<{ url: string }>('/billing/upgrade', { method: 'POST' })).url,
  )
}

export const computerName = (c: { kind: string; name: string }) =>
  c.kind === 'cloud' ? 'Cloud computer' : c.name

/** A Google Ads customer account a Google sign-in reaches (GET /connections/:id/google-ads/customers). */
export type GoogleAdsCustomer = {
  id: string
  loginCustomerId: string
  name: string | null
  currency?: string
  timeZone?: string
  /** Only in the list of what the account reaches. */
  manager?: boolean
  status?: string
  managerName?: string | null
}

/** A Meta ad account a Facebook sign-in reaches (GET /connections/:id/meta-ads/accounts). */
export type MetaAdAccount = {
  /** act_<digits> */
  id: string
  name: string | null
  currency?: string
  timeZone?: string
  business?: string | null
  /** Only in the list of what the account reaches: ACTIVE, DISABLED, CLOSED… */
  status?: string
}

export type Connection = {
  id: string
  appId: string
  /** mine: used only in threads the member who connected it started. workspace: in every thread. */
  reach: 'mine' | 'workspace'
  /** Gmail shared with the workspace: its mail shows in the Inbox. */
  inbox: boolean
  createdByMemberId: string
  /** webhook: a custom app that posts events to Brigade. Inbound only. */
  kind:
    | 'gmail'
    | 'google_calendar'
    | 'google_drive'
    | 'google_docs'
    | 'google_sheets'
    | 'google_search_console'
    | 'google_analytics'
    | 'google_ads'
    | 'google_play'
    | 'meta_ads'
    | 'stripe'
    | 'github'
    | 'webhook'
    | 'cloudflare'
    | 'google_cloud'
    | 'google_drive_mcp'
    | 'google_docs_mcp'
    | 'google_sheets_mcp'
    | 'neon'
    | 'supabase'
    | 'atlassian'
    | 'notion'
    | 'linear'
    | 'mixpanel'
    | 'resend'
    | 'replicate'
    | 'openrouter'
    | 'posthog'
    | 'dataforseo'
    | 'ahrefs'
    | 'revenuecat'
    | 'expo'
    | 'vercel'
    | 'email'
    | 'mcp'
  label: string
  externalAccount: string | null
  /** Where a person manages the account at the provider, e.g. a GitHub installation's settings. */
  externalUrl: string | null
  /** What its owner picked after signing in: Google Ads' customer accounts, Meta's ad accounts. */
  settings?: { customers?: GoogleAdsCustomer[]; accounts?: MetaAdAccount[] } | null
  status: 'active' | 'needs_reauth' | 'removed'
  createdAt: string
  grants: { teammateId: string; scope: 'read' | 'read_write' }[]
  /** How its triggers' events reach Brigade: one per watched resource. */
  subscriptions: {
    resource: string
    mode: 'push' | 'poll'
    error: string | null
    expiresAt: string | null
  }[]
}
/** An App added to the workspace. Its accounts are the connections with its id. */
export type App = {
  id: string
  /** A connector kind for a built-in App, custom:<id> for a custom app. */
  key: string
  /** A custom app's name; built-in Apps take theirs from the catalog. */
  name: string | null
  /** An MCP server added by its URL: where it is and how its accounts sign in. */
  mcp: McpServerApp | null
  disabledTools: string[]
  createdByMemberId: string
  /** The skills that came with it, for teammates that have it. */
  skills: { name: string; description: string }[]
}
/** An MCP server added by its URL, as its App keeps it. Never a secret. */
export type McpServerApp = {
  url: string
  auth: 'oauth' | 'api_key' | 'none'
  transport: 'streamable' | 'sse'
  /** api_key: the header its key goes in; null for Authorization, as a Bearer token. */
  header: string | null
  /** oauth: the client ID a member registered at the provider, for servers that register none. */
  clientId: string | null
  icons: string[]
  description: string | null
  /** The tools its server last listed, named as teammates call them. */
  tools: { name: string; description: string; write: boolean }[]
}
export type { McpInspection } from '@brigade/contracts'
/** A built-in App as the catalog describes it. */
export type AppEntry = {
  name: string
  description: string
  developer: string | null
  category: string
  tools: { name: string; description: string; write: boolean }[]
  /** Where its skills come from, e.g. a GitHub repository. */
  source: string | null
  /** A server per data region (Mixpanel): the member picks one as an account signs in. */
  regions: { id: string; label: string }[] | null
}
export type ConnectionsResponse = {
  apps: App[]
  catalog: Record<Connection['kind'], AppEntry>
  /** Member names, by id: who connected each account. */
  members: Record<string, string>
  available: Record<Connection['kind'], boolean>
  /**
   * Apps behind a feature this member lacks (docs/feature-flags.md): not offered, not connectable.
   * Absent from the demo's recording, made before it.
   */
  hidden?: Connection['kind'][]
  connections: Connection[]
}

export type { CredentialKind, CredentialSummary as Credential } from '@brigade/contracts'
export type { CredentialGrant, CredentialGrantLevel } from '@brigade/contracts'

/** A credential with the teammates granted it, as the Vault lists it. */
export type CredentialWithGrants = CredentialSummary & { grants: CredentialGrant[] }

/** Everything the access matrix shows: GET /security/access. */
export type AccessOverview = {
  teammates: {
    id: string
    name: string
    harness: Teammate['harness']
    libraryAccess: 'read' | 'read_write'
    connectorWrites: 'allow' | 'ask' | 'deny'
  }[]
  connections: {
    id: string
    kind: Connection['kind']
    label: string
    externalAccount: string | null
    status: Connection['status']
    lastUsedAt: string | null
  }[]
  connectionGrants: { teammateId: string; connectionId: string; scope: 'read' | 'read_write' }[]
  credentials: (CredentialWithGrants & { lastUsedAt: string | null; creatorActive: boolean })[]
  members: Record<string, string>
  /** Library folders with access rules of their own. */
  libraryFolders: FolderRule[]
}

/** One entry of the Activity feed: GET /security/activity. */
export type ActivityItem = {
  id: string
  at: string
  actor: { type: 'member' | 'teammate' | 'runner' | 'system'; id: string }
  action: string
  target: { type: string; id: string }
  data: Record<string, unknown>
}
export type ActivityPage = {
  items: ActivityItem[]
  names: Record<'teammate' | 'member' | 'credential' | 'connection', Record<string, string>>
  next: string | null
}
export type {
  LibraryActor,
  LibraryFile,
  LibraryFolder,
  LibraryPreview,
  LibraryTree,
  LibraryVersion,
  TrashedFile,
  MemoryFile,
  MemoryOverview,
  SearchHit,
  ThreadSummary as MemorySummary,
} from '@brigade/contracts'

export type CredentialUse = {
  id: string
  at: string
  teammate: string
  sessionId: string | null
  use: 'browser' | 'env' | null
  /**
   * mention: a member mentioned it in the thread. approval: a person approved the request.
   * thread: a person approved it earlier in the thread. grant: it may use it without asking.
   */
  via: 'mention' | 'approval' | 'thread' | 'grant'
}

/** An event on a connection that starts a thread for a teammate. */
export type Trigger = {
  id: string
  label: string
  connectionId: string
  /** The catalog id, e.g. payment_received. */
  event: string
  options: Record<string, string>
  /** What the teammate does with each event, first in each thread. */
  instructions: string | null
  /** Custom apps only. */
  verification: 'hmac' | 'none' | null
  url: string | null
  hasSecret: boolean
  createdAt: string
  /** Null: nobody, a mailbox's rule that keeps its mail in the Inbox for a person. */
  teammate: { id: string; name: string } | null
  projectId: string | null
  project: ProjectRef | null
}

export type TriggerOption = {
  name: string
  label: string
  placeholder?: string
  help?: string
  required?: boolean
}
export type TriggerKind = {
  event: string
  label: string
  description: string
  options: TriggerOption[]
}
export type TriggerCatalog = {
  catalog: Record<Connection['kind'], TriggerKind[]>
  /** push: the vendor sends events. poll: Brigade asks every minute. */
  kinds: Record<Connection['kind'], { delivery: 'push' | 'poll'; unavailable: string | null }>
}

export type TimelineState = 'working' | 'waiting' | 'blocked' | 'done'
export type Timeline = {
  from: string
  to: string
  totals: Record<TimelineState, number>
  threads: {
    id: string
    title: string
    status: string
    origin: 'member' | 'trigger' | 'schedule'
    segments: { state: TimelineState; from: string; to: string; note?: string }[]
    doneAt?: string
  }[]
  usage: {
    since: string
    caps: Caps | null
    threads: number
    computerHours: number
    writeCalls: Record<string, number>
  }
}

export type RunLogEntry = {
  at: string
  source: 'event' | 'call' | 'ticket' | 'audit'
  type: string
  seq?: number
  data: Record<string, unknown>
}
export type RunLog = { entries: RunLogEntry[]; members: Record<string, string> }

export type ConnectionCall = {
  id: string
  sessionId: string
  operation: string
  write: boolean
  target: string
  result: string
  error: string | null
  ticketId: string | null
  createdAt: string
  teammate: { name: string }
}

/** A computer's routines that did not run while it was off: the latest missed firing of each. */
export type OfflineRunsPayload = {
  computerId: string
  missed: { scheduleId: string; title: string; dueAt: string; due: string }[]
  /** Brigade Cloud is sold here: it keeps routines running while the computer is off. */
  cloudOffer: boolean
}

export type Ticket = {
  id: string
  type: 'approval' | 'question' | 'request' | 'sign_in' | 'cap' | 'usage_limit' | 'disk_full'
  status: 'open' | 'approved' | 'denied' | 'resolved'
  title: string
  payload: {
    connection?: string
    connectionId?: string
    operation?: string
    target?: string
    input?: unknown
    resetsAt?: string
    /** usage_limit: what the provider said when it refused the turn. */
    message?: string
    reason?: string
    /** A mission action's draft to approve before its deadline (docs/missions.md). */
    missionAction?: {
      actionId: string
      missionId: string
      mission: string
      title: string
      dueAt: string
      approveBy: string
    }
    draft?: string
    /** A member asks an owner or admin to activate a playbook they installed. */
    playbookActivation?: boolean
    playbookInstallationId?: string
    /** An approval a playbook's run asked for: grouped with its playbook's (playbookApprovalOf). */
    playbookRunId?: string
    playbookActionKey?: string | null
    /** Decided with others at once: left out of the playbook's measured trust. */
    decidedInBulk?: boolean
    /** Brigade proposes a playbook's action act on its own: its owner, an owner or an admin decides. */
    playbookPromotion?: PlaybookPromotionPayload
    /** What a task of a project's chat waits on its owner for (docs/project-chat.md). */
    projectTask?: { id: string; goal: string }
    source?: 'harness'
    toolName?: string
    /** A harness ticket's teammate, and what it asks: a question's or a ticket's asks. */
    teammateId?: string
    questionId?: string
    questions?: unknown[]
    requestId?: string
    asks?: unknown[]
    pending?: { text: string; memberId: string | null }
    cap?: keyof Caps
    limit?: number
    used?: number
    accountId?: string
    provider?: Account['provider']
    memberId?: string
    triggerId?: string
    pullRequest?: { repository: string; number: number }
    /** Routines a computer that was off missed (apps/api/src/offline-runs.ts). */
    offlineRuns?: OfflineRunsPayload
    scheduleIds?: string[]
    /** A credential's ticket: use one, grant one, keep one a teammate saved, or change one. */
    credentialAction?: 'use' | 'grant' | 'create' | 'update'
    credentialId?: string
    credential?: string
    /** Its creator: with an admin, the one who may grant it or change it. */
    credentialOwnerId?: string
    /** May also be allowed for good. */
    always?: boolean
    kind?: CredentialKind
    details?: CredentialSummary['details']
    changes?: Record<string, string>
    secretReplaced?: boolean
  } & Partial<SkillProposalPayload> &
    Partial<TriggerProposalPayload>
  createdAt: string
  resolvedAt: string | null
  session: {
    id: string
    title: string
    origin: 'member' | 'trigger' | 'schedule' | 'child'
    status?: string
    accountId?: string | null
    startedByMemberId: string
    othersMayPrompt?: boolean
    projectId: string | null
    /** A child thread's parent: out of the sidebar, its ticket marks the parent there. */
    parentId: string | null
    /**
     * The thread at the top it sits under: its parent, or a child's review's parent's parent.
     * Unset from an older API: its parent stands for it.
     */
    rootId?: string
    /** Archived: its tickets no longer wait on anyone, until it comes back. */
    archivedAt: string | null
    /** Its thread (a child's: its parent) put away for later by this member: none waits on them. */
    laterAt?: string | null
    teammate: { id: string; name: string; harness?: string; model?: string | null }
    /** Where it runs, and who has taken it over: Home's takeover from a ticket. */
    computer?: { kind: string }
    controlledByMemberId?: string | null
  } | null
  /**
   * A playbook's open approvals, listed as one: this ticket (their latest) stands for them all.
   * `count`: how many are open; `yours`: how many of them wait on this member (waitsOn).
   */
  playbook?: { id: string; name: string; count: number; yours: number } | null
}

/** Which login provider a usage-limit ticket belongs to. */
export function usageLimitProvider(t: Ticket): Account['provider'] {
  if (t.payload.provider) return t.payload.provider
  const harness = TeammateHarness.safeParse(t.session?.teammate.harness)
  if (harness.success) return loginOf(harness.data, t.session?.teammate.model ?? null)
  return 'claude_code'
}

/**
 * What a ticket is one item of, wherever things waiting on a person are listed or counted
 * (Home, the sidebar's count, the badge): itself, its playbook's approvals all as one, or
 * a provider's usage-limit pauses all as one.
 */
export const waitingItemKey = (t: Ticket) => {
  const playbook = playbookApprovalOf(t)
  if (playbook) return `playbook:${playbook.installationId}`
  if (t.type === 'usage_limit') return `usage_limit:${usageLimitProvider(t)}`
  return `ticket:${t.id}`
}

/** Clear out-of-usage marks and resume paused threads for an account or provider. */
export const resumeUsagePaused = (input: { accountId?: string; provider?: Account['provider'] }) =>
  api<ResumeUsagePausedResult>('/accounts/resume-paused', { body: input })

/** One-line summary of a bulk usage-limit resume for status banners. */
export function resumeSummary(result: ResumeUsagePausedResult) {
  if (result.total === 0) {
    if (result.offline > 0)
      return `${result.offline} paused ${result.offline === 1 ? 'thread' : 'threads'} on an offline computer`
    return 'Usage marked as back'
  }
  const base = result.total === 1 ? 'Resumed 1 thread' : `Resuming ${result.total} threads`
  return result.offline > 0 ? `${base} · ${result.offline} offline` : base
}

/** A pull request that waits on a person, from /pulls/attention, with where its review stands. */
export type PullWaiting = {
  repository: string
  number: number
  title: string
  mergeStatus: MergeStatus
  updatedAt: string
  session: { id: string; title: string } | null
  authorTeammate: { id: string; name: string } | null
  review: PullReview | null
}

/** Home's loose ends: nobody is blocked, but nothing moves on its own (apps/api/src/home.ts). */
export type LooseEnd =
  | {
      kind: 'proposal'
      key: string
      at: string
      thread: { id: string; title: string }
      teammate: { id: string; name: string }
      /** The first button's words: a click sends them. Null for choices, picked in the thread. */
      reply: string | null
      offers: string[]
    }
  | {
      kind: 'stalled'
      key: string
      at: string
      thread: { id: string; title: string }
      teammate: { id: string; name: string }
      quietSince: string
      offline: boolean
    }

/** A failed thread waiting on this member (apps/api/src/failed.ts, from /home/waiting). */
export type FailedThread = {
  id: string
  title: string
  teammate: { id: string; name: string }
  /** Since when it waits on them: its last error, or past the retries its runner may still make. */
  at: string
  /** Its last error's first line, when it said something. */
  error: string | null
}

/** A routine waiting on its owner: its last firing could not start, or its latest run failed. */
export type FailingRoutine = {
  scheduleId: string
  title: string
  /** Its latest run, when it failed: where to try it again. */
  runId: string | null
  /** The thread that run reports to, when it reports to one. */
  runParentId: string | null
  couldNotStart: boolean
  at: string
  error: string | null
}

/**
 * Choices a teammate's reply ended on that this member has to pick from (apps/api/src/
 * choices-waiting.ts, from /home/waiting).
 */
export type ChoiceWaiting = {
  /** Its thread. */
  id: string
  title: string
  teammate: { id: string; name: string }
  /** Its card's event: what dismissing it names. */
  seq: number
  /** When they were offered. */
  at: string
  choices: Choices
  /** True when built from `suggest_replies`: clicking an option sends its exact text. */
  directReply?: boolean
}

/**
 * What waits on this member beside their tickets and pull requests (/home/waiting): what failed,
 * and choices to pick from.
 */
export type HomeWaiting = {
  choices: ChoiceWaiting[]
  threads: FailedThread[]
  routines: FailingRoutine[]
  /** When one that a retry of its own may still mend starts waiting: ask again then. */
  recheckAt: string | null
}

/**
 * The failed threads and routines waiting on this member, as Home lists and the sidebar counts
 * them: a failed thread with a ticket waiting on them is that ticket's item, not one more.
 */
export function failuresWaiting(waiting: HomeWaiting | undefined, tickets: Ticket[]) {
  const ticketed = new Set(tickets.flatMap((t) => (t.session ? [t.session.id] : [])))
  return {
    threads: (waiting?.threads ?? []).filter((t) => !ticketed.has(t.id)),
    routines: waiting?.routines ?? [],
  }
}

/**
 * The choices waiting on this member, as Home lists and the sidebar counts them: a thread with a
 * ticket or a pull request waiting on them is that item, not one more (as on the Board).
 */
export function choicesWaiting(
  waiting: HomeWaiting | undefined,
  tickets: Ticket[],
  pulls: PullWaiting[],
) {
  const held = new Set([
    ...tickets.flatMap((t) => (t.session ? [t.session.id] : [])),
    ...pulls.flatMap((p) => (p.session ? [p.session.id] : [])),
  ])
  return (waiting?.choices ?? []).filter((c) => !held.has(c.id))
}

/** A thread with a teammate's reply the member has not read (apps/api/src/home.ts). */
export type HomeResult = {
  kind: 'thread'
  at: string
  thread: { id: string; title: string; status: string }
  teammate: { id: string; name: string }
  /** A pull request it opened or merged since the member last looked. */
  pull: { repository: string; number: number; state: string } | null
}

export type HomeFeed = {
  looseEnds: LooseEnd[]
  results: HomeResult[]
  /** A line per active playbook that ran in the last 7 days. */
  playbooks: PlaybookHomeLine[]
}

export const isAdmin = (me: Me) => me.role === 'owner' || me.role === 'admin'
/** Reads the workspace, changes nothing (the API's src/viewers.ts). */
export const isViewer = (me: Me) => me.role === 'viewer'

/** A credential's ticket only its creator or an admin decides: sharing it, or changing it. */
export const credentialManagersOnly = (t: Ticket) =>
  t.payload.credentialAction === 'grant' || t.payload.credentialAction === 'update'

/** Whether this member may write in / resume this ticket's thread (mirrors API's mayWrite). */
export function mayPromptTicketSession(session: NonNullable<Ticket['session']>, me: Me): boolean {
  if (me.role === 'viewer') return false
  return (
    session.startedByMemberId === me.memberId ||
    Boolean(session.othersMayPrompt) ||
    session.computer?.kind === 'cloud'
  )
}

/** Whether an open ticket waits on this member: the same rules that give them actions below. */
export function waitsOn(t: Ticket, me: Me) {
  if (t.status !== 'open' || t.session?.archivedAt || t.session?.laterAt) return false
  const admin = isAdmin(me)
  const starter = t.session?.startedByMemberId === me.memberId
  // What a project's chat asks its own member: nobody else can answer it.
  if (t.payload.projectTask) return starter
  // A skill shapes what every teammate does, and a playbook acts alone: an admin's call.
  // So does a trigger: outside events would start work on someone's accounts.
  if (
    t.type === 'approval' &&
    (t.payload.skillAction || t.payload.playbookActivation || t.payload.triggerAction)
  )
    return admin
  if (t.type === 'approval')
    return credentialManagersOnly(t)
      ? admin || t.payload.credentialOwnerId === me.memberId
      : admin || starter
  if (t.type === 'cap') return admin
  if ((t.type === 'question' || t.type === 'request') && t.payload.source === 'harness')
    return admin || starter
  return admin || (t.payload.memberId ? t.payload.memberId === me.memberId : starter)
}

export const harnessLabel = (harness: string) =>
  harness === 'codex'
    ? 'Codex'
    : harness === 'pi'
      ? 'Pi'
      : harness === 'antigravity'
        ? 'Antigravity'
        : harness === 'openrouter'
          ? 'OpenRouter'
          : harness === 'endpoint'
            ? 'OpenAI-compatible'
            : 'Claude'

/**
 * What a teammate runs on, as people name it: its model ("Opus 5.5"), else the
 * harness ("Claude"), since the default model depends on the account.
 */
export const teammateModelLabel = (t: { harness: string; model: string | null }) => {
  const harness = TeammateHarness.safeParse(t.harness)
  return t.model && harness.success ? modelLabel(harness.data, t.model) : harnessLabel(t.harness)
}

/**
 * Show the workspace computer's desktop in a new tab, optionally with a window
 * of a teammate's browser opened on it first. The tab opens at once, in the
 * click, so popup blockers allow it; its address follows when ready.
 */
export async function openDesktop(
  computerId: string,
  browser?: { teammateId: string; url?: string },
) {
  const tab = window.open('about:blank', '_blank')
  if (tab) tab.opener = null
  try {
    if (browser)
      await api(`/teammates/${browser.teammateId}/browser`, {
        body: browser.url ? { url: browser.url } : {},
      })
    const { url } = await api<{ url: string }>(`/computers/${computerId}/desktop`, {
      method: 'POST',
    })
    if (tab) tab.location.href = url
    else window.location.href = url
  } catch (error) {
    tab?.close()
    throw error
  }
}

export type {
  CheckRun,
  DiffFile,
  MergeMethod,
  PullRequestDetail,
  PullRequestList,
  PullRequestState,
  PullRequestSummary,
  PullRequestTracking,
  PullReview,
  MergeStatus,
  ReviewPolicy,
  TeammateReview,
} from '@brigade/contracts'

/** The dashboard's page for a pull request. */
export const pullHref = (repository: string, number: number) => `/app/pulls/${repository}/${number}`
/** A repository the workspace's GitHub connections reach. */
export type RepositoryOption = { repository: string; private: boolean; connection: string }

export type { ProjectSummary }

/** A project as rows that belong to one name it. */
export type ProjectRef = { id: string; name: string; icon: string | null; logo?: string | null }

/** A project page's data: its repositories with their saved previews, memory and file count. */
export type ProjectDetail = ProjectSummary & {
  brief: string
  /** The website the project is about. */
  url: string | null
  folder: string | null
  preferredConnections: { id: string; label: string; kind: string }[]
  /** Whether its pull requests get a review by another teammate: the teammate decides, or only when asked. */
  reviewPolicy: ReviewPolicy
  repositories: {
    repository: string
    preview: { command: string; cwd: string | null; port: number } | null
  }[]
  memory: { documentId: string; lines: number } | null
  files: number
}

/** `?project=` for a list: a project's id, "none", or nothing for all. */
export const projectQuery = (project: string | undefined, join: '?' | '&' = '?') =>
  project ? `${join}project=${encodeURIComponent(project)}` : ''

/** One of Brigade's own addresses (the Email App): an agent's, or a project's inbox. */
export type MailAddress = {
  id: string
  kind: 'agent' | 'inbox'
  name: string
  address: string
  on: boolean
  connectionId: string | null
  teammate: { id: string; name: string } | null
  project: { id: string; name: string } | null
  /** An agent's address in each project it was used in: riley.lovarank@… */
  variants: { projectId: string; project: string; address: string }[]
  /** Its address on one of the workspace's domains, when it has one: it receives and sends as it. */
  publicAddress: string | null
  displayName: string | null
  domain: {
    id: string
    name: string
    status: 'pending' | 'verified' | 'failed' | string
    receiving: 'direct' | 'forward'
    records: {
      record: string
      type: string
      name: string
      value: string
      priority?: number
      status: string
    }[]
    checkedAt: string | null
  } | null
  createdAt: string
}

export type EmailState = {
  /** Whether this Brigade server can run the Email App (Resend configured). */
  available: boolean
  unavailable: string | null
  domain: string
  /** Whether the workspace turned it on (an owner or admin). */
  enabled: boolean
  appId: string | null
  addresses: MailAddress[]
}

export type { MailJournalEntry } from '@brigade/contracts'
