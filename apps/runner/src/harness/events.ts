// Maps AI SDK harness stream parts to Brigade's AgentEvent. Nothing outside
// this module sees an AI SDK type.
import { BRIGADE_CALL_TOOL, unwrapProxyCall } from './antigravity-tools.js'
import {
  ANSWER_MESSAGE_TOOL,
  MESSAGE_USER_TOOL,
  Ask,
  bareToolName,
  COMPLETE_THREAD_TOOL,
  doneLine,
  hasVisibleText,
  MaskedStream,
  OFFER_CHOICES_TOOL,
  Question,
  replyCard,
  serverOnlyUrl,
  SUGGEST_REPLIES_TOOL,
  type AgentEvent,
  type QuestionAnswer,
  type TicketAnswer,
  type TokenCounts,
} from '@brigade/contracts'
import { modelRefused } from '../codex-plan.js'
import { codexRestartRefused } from './codex-restart.js'
import { ASK_USER_TOOL, OPEN_TICKET_TOOL } from './tools.js'

/** The AI SDK's name for a harness's built-in question tool. */
export const QUESTION_TOOL = 'askUserQuestions'

/**
 * The call a done block at the end of a reply stands for (EventMapper, with `closes`): the
 * thread's runner sends it to Brigade as the turn ends (HarnessThread), rather than the teammate
 * call complete_thread and wait for its answer before it writes its reply.
 */
export const declaredDone = (
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'tool.started' }> =>
  event.type === 'tool.started' &&
  event.toolName === COMPLETE_THREAD_TOOL &&
  event.toolCallId.endsWith(`:${COMPLETE_THREAD_TOOL}`)

type AskUserInput = {
  id?: string
  question?: string
  header?: string
  options?: { id?: string; label?: string; description?: string }[]
  allowMultiple?: boolean
  allowFreeForm?: boolean
  secret?: boolean
}

/** Brigade's ask_user input as questions; ids filled in where the model left them out. */
export function askUserQuestions(input: unknown): Question[] | undefined {
  const raw = (input as { questions?: AskUserInput[] } | undefined)?.questions
  if (!Array.isArray(raw)) return undefined
  const parsed = Question.array().safeParse(
    raw.map((q, i) => ({
      id: q.id || `q${i + 1}`,
      question: q.question,
      ...(q.header ? { header: q.header } : {}),
      ...(q.options?.length
        ? {
            options: q.options.map((o, j) => ({
              id: o.id || `o${j + 1}`,
              label: o.label,
              ...(o.description ? { description: o.description } : {}),
            })),
          }
        : {}),
      ...(q.allowMultiple ? { allowMultiple: true } : {}),
      ...(q.secret
        ? { allowFreeForm: { secret: true } }
        : q.allowFreeForm
          ? { allowFreeForm: true }
          : {}),
    })),
  )
  return parsed.success ? parsed.data : undefined
}

/** The answer an answer_message call gives, if it gives one a person can read. */
export function answerText(input: unknown): string | undefined {
  const text = (input as { text?: unknown } | null | undefined)?.text
  return typeof text === 'string' && hasVisibleText(text) ? text.trim() : undefined
}

/** A decline with the person's own words: what they want in place of the ask. */
const INSTEAD =
  'The person answered with something else instead (in `instead`): drop what you asked for and do what they say. ' +
  'It is their message to you, as if they had written it in the thread.'

/** A person's answer to ask_user, in words the model reads: labels, not option ids. */
export function askUserResult(questions: Question[], answer: QuestionAnswer) {
  if (answer.action === 'declined')
    return answer.note
      ? { declined: true, instead: answer.note, note: INSTEAD }
      : {
          declined: true,
          note: 'The person declined to answer. Do not ask again; carry on or stop.',
        }
  return {
    answers: questions.flatMap((q) => {
      const a = answer.answers[q.id]
      if (!a) return []
      const labels = new Map(q.options?.map((o) => [o.id, o.label]) ?? [])
      return [
        {
          question: q.question,
          ...(a.optionIds.length
            ? { selected: a.optionIds.map((id) => labels.get(id) ?? id) }
            : {}),
          ...(a.freeform ? { answer: a.freeform } : {}),
        },
      ]
    }),
  }
}

/** What a teammate is told of a ticket nobody could answer. */
export const INVALID_TICKET =
  'Invalid ticket: give a title and 1 to 6 asks, each with the fields its type needs ' +
  '(approval: title, draft; decision: question; access: kind, what; action: title; input: question). ' +
  'An app.repository is for kind github only, as owner/name.'

/** The error for a ticket that asks for Apps closed to the thread's starter (spec.closedApps). */
export const closedAppsTicket = (kinds: string[]) =>
  `Not opened: ${kinds.join(', ')} ${kinds.length > 1 ? 'are' : 'is'} not open to this person's Brigade account yet. ` +
  'Brigade opens some Apps to people gradually (Gmail and Google Drive once Google ends its security review of ' +
  "Brigade), so nobody could grant it from a ticket. Don't ask for it again: tell the person in a line that " +
  "it isn't available to their account yet, and do the work another way (an App list_apps offers, or what " +
  'they paste or forward to you).'

/**
 * Why open_ticket's input can't open a ticket a person can answer, if it can't: invalid, or an
 * access ask for an App closed to the thread's starter.
 */
export function ticketRefused(input: unknown, closedApps: readonly string[] = []) {
  const ticket = ticketAsks(input)
  if (!ticket) return INVALID_TICKET
  const closed = [
    ...new Set(
      ticket.asks.flatMap((a) =>
        a.type === 'access' && a.app && closedApps.includes(a.app.kind) ? [a.app.kind] : [],
      ),
    ),
  ]
  return closed.length ? closedAppsTicket(closed) : undefined
}

/** open_ticket's input as a ticket; ids filled in where the model left them out. */
export function ticketAsks(input: unknown): { title: string; asks: Ask[] } | undefined {
  const raw = input as { title?: string; asks?: Record<string, unknown>[] } | undefined
  if (!Array.isArray(raw?.asks)) return undefined
  const asks = Ask.array().safeParse(
    raw.asks.map((a, i) => ({
      ...a,
      id: a.id || `a${i + 1}`,
      // An App ask names it by kind (an MCP server by its URL): that is enough for what it is.
      ...(!a.what && (a.app as { kind?: string } | undefined)?.kind
        ? {
            what:
              (a.app as { kind: string; url?: string }).kind === 'mcp'
                ? ((a.app as { url?: string }).url ?? 'an MCP server')
                : (a.app as { kind: string }).kind,
          }
        : {}),
      // A library ask names its folder or the whole document library.
      ...(!a.what && a.kind === 'library'
        ? {
            what:
              typeof (a.library as { path?: unknown } | undefined)?.path === 'string' &&
              (a.library as { path: string }).path.trim().replace(/^\/+|\/+$/g, '')
                ? `${(a.library as { path: string }).path.trim().replace(/^\/+|\/+$/g, '')}/ in the library`
                : 'the document library',
          }
        : {}),
      // An MCP server named by its id: with a URL no server has too, so that an API from before
      // app.server, which drops it, grants nothing rather than the first server of its name.
      ...((a.app as { kind?: string; server?: unknown } | undefined)?.kind === 'mcp' &&
      typeof (a.app as { server?: unknown }).server === 'string'
        ? {
            app: {
              ...(a.app as object),
              url: serverOnlyUrl((a.app as { server: string }).server),
            },
          }
        : {}),
      ...(Array.isArray(a.options)
        ? {
            options: (a.options as { id?: string }[]).map((o, j) => ({
              ...o,
              id: o.id || `o${j + 1}`,
            })),
          }
        : {}),
    })),
  )
  if (!asks.success || asks.data.length === 0) return undefined
  return { title: raw.title || 'A ticket', asks: asks.data }
}

/** A person's answer to open_ticket, in words the model reads. */
export function ticketResult(asks: Ask[], answer: TicketAnswer) {
  if (answer.action === 'declined')
    return answer.note
      ? { declined: true, instead: answer.note, note: INSTEAD }
      : {
          declined: true,
          note: 'The person declined the ticket. Do not do what it asked about; carry on without it or stop.',
        }
  return {
    replies: asks.flatMap((ask): Record<string, unknown>[] => {
      const reply = answer.replies[ask.id]
      if (!reply) return []
      if (ask.type === 'approval' && reply.type === 'approval') {
        if (reply.approved) return [{ ask: ask.title, approved: true }]
        return [
          {
            ask: ask.title,
            approved: false,
            changes: reply.changes ?? '',
            ...(reply.sendTo
              ? {
                  note: 'The person sent these changes to another teammate in this thread. Leave them to it.',
                }
              : {}),
          },
        ]
      }
      if (ask.type === 'decision' && reply.type === 'decision') {
        if (!ask.options) return [{ ask: ask.question, approved: reply.optionId === 'approve' }]
        const label = ask.options.find((o) => o.id === reply.optionId)?.label
        return [{ ask: ask.question, chose: label ?? reply.optionId }]
      }
      if (ask.type === 'access' && reply.type === 'access')
        return [
          {
            ask: `Access to ${ask.what}`,
            granted: reply.granted,
            ...(reply.granted && ask.app
              ? {
                  note:
                    `The person gave you ${ask.app.scope === 'read' ? 'read' : 'read and write'} access to ${ask.what} from the ticket. ` +
                    (ask.app.permission
                      ? `They signed in to it again to allow ${ask.app.permission}: try the refused call again. `
                      : '') +
                    (ask.app.kind === 'mcp'
                      ? 'Its tools are yours in this thread from now on: carry on with them.'
                      : ask.app.repository
                        ? `It reaches ${ask.app.repository}: check it out with checkout_repository and carry on.`
                        : `Its tools (${ask.app.kind}_…) are yours in this thread from now on: carry on with them.`),
                }
              : {}),
            ...(reply.granted && ask.kind === 'library'
              ? {
                  note:
                    `The person gave you ${(ask.library?.scope ?? 'read_write') === 'read' ? 'read' : 'read and write'} access to ` +
                    (ask.library?.path && reply.libraryScope !== 'library'
                      ? `${ask.library.path}/ in the document library`
                      : 'the document library') +
                    ' from the ticket. ' +
                    ((ask.library?.scope ?? 'read_write') === 'read_write'
                      ? 'The library write tools (`save_to_library`, `move_in_library`, `delete_from_library`) are yours in this thread from now on: carry on with them.'
                      : 'You can search and read it in this thread from now on: carry on.'),
                }
              : {}),
            ...(reply.granted && reply.credential
              ? {
                  credential: reply.credential,
                  note:
                    'The person granted this credential from the vault; it is yours to use in this thread. ' +
                    'Pass the id in its mention to fill_credential (a website login) or use_credential, and carry on.',
                }
              : {}),
          },
        ]
      if (ask.type === 'action' && reply.type === 'action')
        return [
          {
            ask: ask.title,
            done: reply.done,
            ...(reply.note ? { note: reply.note } : {}),
            ...(ask.browser && reply.done
              ? {
                  browser: 'The person used your browser. Look at the page again before you go on.',
                }
              : {}),
          },
        ]
      if (ask.type === 'input' && reply.type === 'input')
        return [{ ask: ask.question, answer: reply.text }]
      if (ask.type === 'variables' && reply.type === 'variables')
        return [
          {
            ask: `Preview variables of ${ask.repository}`,
            set: reply.set,
            skipped: reply.skipped,
            note:
              'Those set are kept for its preview: each start_preview gives them to the app (start it again to use ' +
              'them). You never see their values. Carry on without those skipped, or say what does not work without them.',
          },
        ]
      return []
    }),
  }
}

/** Codex's built-in image tool (named by Brigade's patch of its harness). */
export const IMAGE_TOOL = 'image_gen'

/** A picture the harness made: where it saved it, and the prompt it used. */
export function generatedImage(
  part: Part,
): { toolCallId: string; savedPath: string; prompt?: string } | undefined {
  if (part.type !== 'tool-result' || part.toolName !== IMAGE_TOOL) return
  const output = part.output as { savedPath?: unknown; revisedPrompt?: unknown } | undefined
  if (typeof output?.savedPath !== 'string') return
  return {
    toolCallId: part.toolCallId,
    savedPath: output.savedPath,
    ...(typeof output.revisedPrompt === 'string' ? { prompt: output.revisedPrompt } : {}),
  }
}

/**
 * The kind of a thinking block a Claude signature names, read as Claude Code reads it:
 * NARRATION for the server's summary of the text a model wrote between tool calls,
 * "thinking" for its reasoning. Undefined when the signature does not say.
 */
export function blockKind(signature: string): string | undefined {
  try {
    const envelope = protobufField(Buffer.from(signature, 'base64'), 2)
    const header = envelope && protobufField(envelope, 1)
    return header && protobufField(header, 8)?.toString('utf8')
  } catch {
    return undefined
  }
}
export const NARRATION = 'narration'

/** The first length-delimited field of a protobuf message with this number. */
function protobufField(bytes: Buffer, number: number): Buffer | undefined {
  let at = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; shift < 50; shift += 7) {
      const byte = bytes[at++]
      if (byte === undefined) throw new Error('Truncated')
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    throw new Error('Varint too long')
  }
  while (at < bytes.length) {
    const key = varint()
    const wire = key % 8
    if (wire === 0) varint()
    else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else if (wire === 2) {
      const length = varint()
      if (at + length > bytes.length) throw new Error('Truncated')
      if (Math.floor(key / 8) === number) return bytes.subarray(at, at + length)
      at += length
    } else throw new Error(`Wire type ${wire}`)
  }
  return undefined
}

const FILE_TOOLS = new Set([
  'write',
  'edit',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'fileChange',
])
const PLAN_TOOLS = new Set(['TodoWrite', 'todoWrite', 'update_plan'])
/** Low-level echoes of the model stream; their content already arrives as mapped parts. */
const DROPPED_RAW = new Set(['stream_event'])
/**
 * Claude Code's session start and status notes, which its bridge passes on since
 * harness-claude-code 1.0.191 for the permission mode they name: Brigade's is its own (allow-all),
 * and one of each for every turn would only add rows to the thread.
 */
const DROPPED_SYSTEM = new Set(['init', 'status'])
/** Longest guess at a person's next message kept: Claude Code's own are under 100 characters. */
const SUGGESTION_CHARS = 300

/**
 * How often a reply's streamed text goes out while it is written: what came meanwhile goes as one
 * message.delta. The stream gives a piece every few characters (12 on average), and each delta is
 * an event, stored as a row of its own: 44 for a reply, two thirds of every thread's events.
 * Grouped by 200 ms, 15 times fewer, and the reply still reads as it is written.
 */
export const DELTA_EVERY_MS = 200

/**
 * The harness's copy of a message (a sub-agent's, as Claude Code streams it) without the
 * signatures of its thinking blocks: an encrypted blob only Anthropic's API reads, often
 * longer than the thinking itself, that nothing in Brigade uses. The value as it was when it
 * holds none.
 */
export function withoutSignatures(value: unknown): unknown {
  const message = (value as { message?: { content?: unknown } } | null)?.message
  const content = message?.content
  if (!Array.isArray(content) || !content.some(signed)) return value
  return {
    ...(value as object),
    message: {
      ...message,
      content: content.map((block) => {
        if (!signed(block)) return block
        const { signature: _, ...rest } = block as { signature: unknown }
        return rest
      }),
    },
  }
}

const signed = (block: unknown) =>
  (block as { type?: unknown } | null)?.type === 'thinking' &&
  typeof (block as { signature?: unknown }).signature === 'string'

/** The bridge's word that the turn is answered and only Claude Code's guess is still to come. */
export const answered = (event: AgentEvent) =>
  event.type === 'raw' &&
  event.source === 'harness' &&
  (event.value as { subtype?: unknown } | null)?.subtype === 'brigade_answered'

type Part = { type: string; [key: string]: any }

const count = (n: unknown) =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined

/**
 * A stream's usage as the AI SDK totals it (LanguageModelUsage), as Brigade counts it. Both
 * harnesses put the cache's reads and writes in inputTokens. Nothing when it counted no token.
 */
export function tokenCounts(usage: any, model?: string): TokenCounts | undefined {
  const counts = {
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
    cacheReadTokens: count(usage?.inputTokenDetails?.cacheReadTokens),
    cacheWriteTokens: count(usage?.inputTokenDetails?.cacheWriteTokens),
    reasoningTokens: count(usage?.outputTokenDetails?.reasoningTokens),
  }
  if (counts.inputTokens === undefined && counts.outputTokens === undefined) return
  return {
    ...Object.fromEntries(Object.entries(counts).filter(([, n]) => n !== undefined)),
    ...(model ? { model: model.slice(0, 200) } : {}),
  }
}

export class EventMapper {
  finishReason = 'unknown'
  /** The model the harness says it ran, once a step finished. */
  model: string | undefined
  /** The first error the harness reported during this turn. */
  error: string | undefined
  /**
   * Set when the account ran out of usage during this turn, with what the harness said of it
   * when it did (an error's text: a rate limit event says nothing).
   */
  exhausted: { resetsAt: string | null; message?: string } | undefined
  /** The harness no longer has the conversation it was to resume (sessionLost); `error` says so. */
  lost = false
  /**
   * Codex refused the model on the account's ChatGPT plan (codex-plan.ts); `error` says so, shown
   * only if the turn is not run again on another model (HarnessThread.run).
   */
  refusedModel = false
  /** Calls of a pausing tool (open_ticket) with input nobody could answer. */
  rejected: { toolCallId: string; toolName: string; error: string }[] = []
  /** Calls already shown as started: one repeated after its result must not show twice. */
  private started = new Set<string>()
  /** Text blocks streaming in this turn, each one's deltas masked as they go out (MaskedStream). */
  private readonly streams = new Map<string, MaskedStream>()
  /** answer_message calls recorded as the teammate's message: their result shows nothing. */
  private answers = new Set<string>()
  /** Proxied Antigravity calls (brigade_call): their real tool name, kept for tool.finished. */
  private readonly proxied = new Map<string, string>()
  /** Streamed text not sent yet (DELTA_EVERY_MS), with when its first piece came. */
  private pending: { id: string; text: string; at: string } | undefined
  private pendingTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Recognise Claude Code's answer to resuming a conversation it no longer has: it deletes
   * those older than its cleanupPeriodDays setting (30 days by default). Or Codex's harness
   * refusing to start a thread over without its conversation (codex-restart.ts).
   */
  static sessionLost(message: string) {
    // Codex's: its thread can't go on with the tools it has now (codex-restart.ts).
    return /No conversation found with session ID/i.test(message) || codexRestartRefused(message)
  }

  /**
   * Recognise an out-of-usage error from a harness: Claude Code's, Codex's, Antigravity's
   * (Google's RESOURCE_EXHAUSTED, its weekly, five-hour and individual quotas), or OpenRouter's
   * through Pi (credits spent, or the key's spending limit reached).
   */
  static exhaustedBy(message: string, now = Date.now()): { resetsAt: string | null } | undefined {
    if (
      !/usage limit|limit reached|hit your (?:[\w-]+ )?limit|out of (usage|credits)|quota (?:exceeded|reached)|rate_limit_error|too many requests|resource.?exhausted|exhausted your (?:[\w-]+ )?(?:quota|capacity)|(?:weekly|five-hour|5-hour) quota|insufficient credits|requires more credits|key limit exceeded/i.test(
        message,
      )
    )
      return
    const epoch = message.match(/\|(\d{10})\b/)?.[1]
    if (epoch) return { resetsAt: new Date(Number(epoch) * 1000).toISOString() }
    const relative = message.match(
      /resets?\s+in\s+((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?|s(?:ec(?:onds?|s)?)?)\s*)+)/i,
    )?.[1]
    if (relative) {
      let ms = 0
      for (const [, raw, unit] of relative.matchAll(/(\d+)\s*([dhms])/gi)) {
        const value = Number(raw)
        const u = unit!.toLowerCase()
        if (u === 'd') ms += value * 86_400_000
        else if (u === 'h') ms += value * 3_600_000
        else if (u === 'm') ms += value * 60_000
        else if (u === 's') ms += value * 1_000
      }
      if (ms > 0) return { resetsAt: new Date(now + ms).toISOString() }
    }
    return { resetsAt: null }
  }

  /**
   * An out-of-usage error that no wait ends (402 as its HTTP status, not "retry after 402
   * seconds"): credits spent (OpenRouter's, an API key's balance),
   * a key's spending limit, a payment due. Unlike a rate limit, its thread pauses at once.
   */
  static outOfCredits(message: string) {
    return /(?:^|API Error:?|status(?: code)?:?|HTTP(?:\/[\d.]+)?|code:?)\s*402\b|payment required|out of credits|insufficient (?:credits|balance|funds)|requires more credits|credit balance is too low|insufficient_quota|key limit exceeded/i.test(
      message,
    )
  }

  /**
   * Antigravity's ACP stream reports an individual quota stop as a short warning text block
   * (`⚠ Individual quota reached. Please upgrade your subscription... Resets in 3h47m25s.`)
   * rather than an error event. Match only Antigravity's exact `⚠ … quota reached` wording so
   * warnings like `⚠ GitHub API rate limit reached` are never mistaken for an exhausted account.
   */
  static exhaustedReply(text: string, now = Date.now()): { resetsAt: string | null } | undefined {
    const trimmed = text.trim()
    if (
      trimmed.length > 400 ||
      trimmed.split('\n').length > 4 ||
      !/^⚠\uFE0F?\s*(?:[\w-]+\s+)?quota reached(?:\.|!|\s|$)/i.test(trimmed)
    )
      return
    return EventMapper.exhaustedBy(trimmed, now)
  }

  constructor(
    private readonly send: (event: AgentEvent) => void,
    /**
     * Tool calls seen so far in the thread. Shared across turns: a call that
     * waited for approval finishes in the next turn, which needs its input.
     */
    private readonly toolCalls = new Map<string, { toolName: string; input: unknown }>(),
    /**
     * Text and thinking blocks under way, by id. Kept by the thread: a block an update
     * handed over halfway ends in the next runner, whole (HarnessThread.handOver).
     */
    private readonly texts = new Map<string, string>(),
    private readonly reasoning = new Map<string, string>(),
    /** The person's message given to the running turn last (its messageId), if any. */
    private readonly steered: () => string | undefined = () => undefined,
    /**
     * Whether a done block declares the thread done (declaredDone): in the turn of a thread a
     * person talks to, not in a child, a playbook's or a schedule's run, nor in a run beside it.
     * Elsewhere the block is only taken out of the reply.
     */
    private readonly closes = false,
    /**
     * App kinds closed to the thread's starter, as its latest spec says (spec.closedApps): a
     * ticket for one is refused. Read at each call, as Codex's ticket tool reads it.
     */
    private readonly closedApps: () => readonly string[] = () => [],
    /**
     * Emitted message id for each text block under way (raw harness block id -> unique message id).
     * Shared with the thread so a block handed over mid-stream finishes under the same id in the
     * next runner, while harnesses that reset block counters per turn (ACP's `acp-text-N`) never
     * collide across turns or streams.
     */
    private readonly textIds = new Map<string, string>(),
    /** Builds the emitted message id for a newly started block (defaults to the harness's own id). */
    private readonly makeMessageId: (raw: string) => string = (raw) => raw,
    /**
     * Whether standalone `⚠ … quota reached` text blocks end the turn as out of usage:
     * enabled for Antigravity only, whose ACP stream reports quota stops as assistant text.
     */
    private readonly detectTextQuota = false,
  ) {}

  /**
   * Emitted message id for a text block under way. A block handed over from an older runner
   * without `textIds` already streamed under its raw id, so it keeps that id until `text-end`.
   */
  private messageId(raw: string): string {
    const existing = this.textIds.get(raw)
    if (existing) return existing
    const id = this.texts.has(raw) ? raw : this.makeMessageId(raw)
    this.textIds.set(raw, id)
    return id
  }

  /**
   * Send the streamed text not sent yet, as one message.delta, masked (MaskedStream) as each of
   * its pieces was. Done before any other event (emit), once DELTA_EVERY_MS passed, and by
   * whoever reads the stream when it ends, whatever way it ended.
   */
  flush() {
    clearTimeout(this.pendingTimer)
    this.pendingTimer = undefined
    const pending = this.pending
    this.pending = undefined
    if (pending?.text)
      this.send({
        at: pending.at,
        type: 'message.delta',
        id: pending.id,
        text: pending.text,
        masked: true,
      })
  }

  /**
   * Every event but streamed text goes out here, after the text not sent yet: events keep their
   * order. Only parts that make an event send it: the stream's low-level echoes (DROPPED_RAW),
   * which come between the pieces of a reply, do not.
   */
  private emit(event: AgentEvent) {
    this.flush()
    this.send(event)
  }

  /** A regular reply or an update sent with message_user. An update never closes the chat. */
  private reply(at: string, id: string, raw: string, said = false) {
    const { text, replies, choices, done } = replyCard(raw, { allowMerge: !said })
    this.emit({ at, type: 'message.done', id, text, ...(said ? { said: true as const } : {}) })
    // A card written at the end of the reply, recorded as the card tools recorded one: threads read it as before.
    const card = replies
      ? { toolName: SUGGEST_REPLIES_TOOL, input: replies, shown: replies.replies.length }
      : choices && {
          toolName: OFFER_CHOICES_TOOL,
          input: choices,
          shown: choices.options.length,
        }
    if (card) {
      const toolCallId = `${id}:${card.toolName}`
      this.emit({
        at,
        type: 'tool.started',
        toolCallId,
        toolName: card.toolName,
        input: card.input,
      })
      this.emit({
        at,
        type: 'tool.finished',
        toolCallId,
        toolName: card.toolName,
        output: { shown: card.shown },
        isError: false,
      })
    }
    // Declared done, after the reply and its card: recorded as complete_thread was, its
    // result to come from Brigade (declaredDone).
    if (!said && done !== undefined && this.closes)
      this.emit({
        at,
        type: 'tool.started',
        toolCallId: `${id}:${COMPLETE_THREAD_TOOL}`,
        toolName: COMPLETE_THREAD_TOOL,
        input: { summary: doneLine(done, text) },
      })
  }

  map(part: Part) {
    const at = new Date().toISOString()
    switch (part.type) {
      case 'text-delta': {
        const id = this.messageId(part.id)
        const before = this.texts.get(part.id) ?? ''
        const full = before + part.text
        this.texts.set(part.id, full)
        // Masked with the text before it, a secret over several deltas whole (MaskedStream). A
        // block this mapper did not start (a new turn, a turn handed over) goes on from its text
        // so far, as if it had all gone out: what was held of it shows with its message.done.
        let stream = this.streams.get(part.id)
        if (!stream) this.streams.set(part.id, (stream = new MaskedStream(before)))
        const text = stream.next(part.text)
        if (!text) return
        // Hold back a short block starting with `⚠` on Antigravity until text-end decides whether
        // it is a CLI quota warning (exhaustedReply), so it never leaks as a stray assistant bubble.
        const trimmed = full.trimStart()
        const holdWarning = this.detectTextQuota && trimmed.startsWith('⚠') && trimmed.length <= 400
        // Then grouped (DELTA_EVERY_MS): what goes out of it meanwhile, as one delta.
        const pending = this.pending
        if (pending && pending.id === id) {
          pending.text += text
          if (!holdWarning && !this.pendingTimer)
            this.pendingTimer = setTimeout(() => this.flush(), DELTA_EVERY_MS)
          return
        }
        // Another block's text (two replies in a row): the first one's goes first.
        this.flush()
        this.pending = { id, text, at }
        if (!holdWarning) this.pendingTimer = setTimeout(() => this.flush(), DELTA_EVERY_MS)
        return
      }
      case 'text-end': {
        const id = this.messageId(part.id)
        this.streams.delete(part.id)
        const raw = this.texts.get(part.id) ?? ''
        this.texts.delete(part.id)
        this.textIds.delete(part.id)
        const exhaustedReply = this.detectTextQuota ? EventMapper.exhaustedReply(raw) : undefined
        if (exhaustedReply) {
          if (this.pending?.id === id) {
            clearTimeout(this.pendingTimer)
            this.pendingTimer = undefined
            this.pending = undefined
          }
          this.exhausted = {
            resetsAt: exhaustedReply.resetsAt ?? this.exhausted?.resetsAt ?? null,
            message: raw.trim(),
          }
          return
        }
        return this.reply(at, id, raw)
      }
      case 'reasoning-delta':
        return void this.reasoning.set(part.id, (this.reasoning.get(part.id) ?? '') + part.text)
      case 'reasoning-end': {
        const text = this.reasoning.get(part.id)
        this.reasoning.delete(part.id)
        if (!text) return
        // What the teammate wrote between tool calls, which the server may send back
        // summarized as a thinking block: the person reads it as the teammate's words.
        const signature = part.providerMetadata?.['claude-code']?.signature
        if (
          typeof signature === 'string' &&
          blockKind(signature) === NARRATION &&
          hasVisibleText(text)
        )
          return this.emit({ at, type: 'message.done', id: this.makeMessageId(part.id), text })
        this.emit({ at, type: 'raw', source: 'reasoning', value: text })
        return
      }
      case 'tool-call': {
        // Adapters may repeat a call around approvals, or after its result.
        if (this.toolCalls.has(part.toolCallId) || this.started.has(part.toolCallId)) return
        this.started.add(part.toolCallId)
        const unwrapped = unwrapProxyCall(part.toolName, part.input)
        const toolName = unwrapped ? unwrapped.toolName : part.toolName
        const input = unwrapped ? unwrapped.input : part.input
        if (unwrapped) this.proxied.set(part.toolCallId, toolName)
        this.toolCalls.set(part.toolCallId, { toolName, input })
        // An answer to a person's message given to the turn: the teammate's message, which
        // answers the one given to it last, word for word. Without an answer, an error step.
        // What a project chat's lead tells the person in a turn their message did not start: its
        // message too, marked as what that turn says to them.
        const said = bareToolName(toolName) === MESSAGE_USER_TOOL
        const answer =
          said || bareToolName(toolName) === ANSWER_MESSAGE_TOOL ? answerText(input) : undefined
        if (answer) {
          this.answers.add(part.toolCallId)
          if (said) return this.reply(at, part.toolCallId, answer, true)
          const answers = this.steered()
          return this.emit({
            at,
            type: 'message.done',
            id: part.toolCallId,
            text: answer,
            ...(answers ? { answers } : {}),
          })
        }
        // The harness's own question tool: a person answers, then the turn continues.
        if (toolName === QUESTION_TOOL || toolName === ASK_USER_TOOL) {
          const questions =
            toolName === ASK_USER_TOOL
              ? askUserQuestions(input)
              : Question.array().safeParse(input?.questions).data
          if (questions)
            return this.emit({
              at,
              type: 'question.asked',
              questionId: part.toolCallId,
              questions,
            })
        }
        // Brigade's ticket tool: a person answers every ask, then the turn continues.
        if (toolName === OPEN_TICKET_TOOL) {
          const refused = ticketRefused(input, this.closedApps())
          const ticket = refused ? undefined : ticketAsks(input)
          if (ticket)
            return this.emit({
              at,
              type: 'ticket.opened',
              requestId: part.toolCallId,
              title: ticket.title,
              asks: ticket.asks,
            })
          // Nobody could answer it: the turn gets the error back instead of waiting.
          this.rejected.push({
            toolCallId: part.toolCallId,
            toolName,
            error: refused ?? INVALID_TICKET,
          })
        }
        this.emit({
          at,
          type: 'tool.started',
          toolCallId: part.toolCallId,
          toolName,
          input,
        })
        if (PLAN_TOOLS.has(toolName) && Array.isArray(input?.todos)) {
          this.emit({
            at,
            type: 'plan.updated',
            items: input.todos.map((t: { content?: string; status?: string }) => ({
              content: String(t.content ?? ''),
              status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending',
            })),
          })
        }
        return
      }
      case 'tool-approval-request': {
        const unwrapped = unwrapProxyCall(part.toolCall.toolName, part.toolCall.input)
        return this.emit({
          at,
          type: 'approval.requested',
          approvalId: part.approvalId,
          toolCallId: part.toolCall.toolCallId,
          toolName: unwrapped ? unwrapped.toolName : part.toolCall.toolName,
          input: unwrapped ? unwrapped.input : part.toolCall.input,
        })
      }
      case 'tool-result': {
        const call = this.toolCalls.get(part.toolCallId)
        this.toolCalls.delete(part.toolCallId)
        const proxied =
          this.proxied.get(part.toolCallId) ??
          (bareToolName(part.toolName) === BRIGADE_CALL_TOOL ? call?.toolName : undefined)
        this.proxied.delete(part.toolCallId)
        const toolName = proxied ?? part.toolName
        if (this.answers.delete(part.toolCallId)) return
        this.emit({
          at,
          type: 'tool.finished',
          toolCallId: part.toolCallId,
          toolName,
          output: part.output,
          isError: false,
        })
        const path = call?.input as
          { file_path?: string; notebook_path?: string; path?: string } | undefined
        const file = path?.file_path ?? path?.notebook_path ?? path?.path
        if (FILE_TOOLS.has(toolName) && file)
          this.emit({ at, type: 'file.changed', path: file, toolName })
        return
      }
      case 'tool-error': {
        const call = this.toolCalls.get(part.toolCallId)
        this.toolCalls.delete(part.toolCallId)
        const proxied =
          this.proxied.get(part.toolCallId) ??
          (bareToolName(part.toolName) === BRIGADE_CALL_TOOL ? call?.toolName : undefined)
        this.proxied.delete(part.toolCallId)
        const toolName = proxied ?? part.toolName
        if (this.answers.delete(part.toolCallId)) return
        return this.emit({
          at,
          type: 'tool.finished',
          toolCallId: part.toolCallId,
          toolName,
          output: toolErrorText(part.error),
          isError: true,
        })
      }
      case 'tool-output-denied': {
        const call = this.toolCalls.get(part.toolCallId)
        this.toolCalls.delete(part.toolCallId)
        const proxied =
          this.proxied.get(part.toolCallId) ??
          (bareToolName(part.toolName) === BRIGADE_CALL_TOOL ? call?.toolName : undefined)
        this.proxied.delete(part.toolCallId)
        const toolName = proxied ?? part.toolName
        return this.emit({
          at,
          type: 'tool.finished',
          toolCallId: part.toolCallId,
          toolName,
          output: 'Denied',
          isError: true,
        })
      }
      case 'finish': {
        this.finishReason = part.finishReason
        const usage = tokenCounts(part.totalUsage, this.model)
        if (usage) this.emit({ at, type: 'usage.updated', ...usage })
        return
      }
      case 'finish-step': {
        // The model the harness ran, as it named it: the account's own when Brigade set none.
        const model = part.response?.modelId
        if (typeof model === 'string' && model) this.model = model
        return
      }
      case 'error': {
        const message = errorMessage(part.error)
        // What app-server last wrote before it exited is a log, not the provider's answer.
        const exited = message.startsWith(CODEX_EXITED)
        const exhausted = exited ? undefined : EventMapper.exhaustedBy(message)
        // Its text rarely says when the limit resets; the rate limit event before it may have.
        if (exhausted)
          return void (this.exhausted = {
            resetsAt: exhausted.resetsAt ?? this.exhausted?.resetsAt ?? null,
            message,
          })
        this.error ??= message
        // No failure of the teammate's: the thread goes on in a new session (HarnessThread.run).
        if (exited) return this.emit({ at, type: 'error', message })
        if (EventMapper.sessionLost(message)) return void (this.lost = true)
        if (modelRefused(message)) return void (this.refusedModel = true)
        return this.emit({ at, type: 'error', message })
      }
      case 'raw': {
        const value = part.rawValue
        if (DROPPED_RAW.has(value?.type)) return
        if (value?.type === 'system' && DROPPED_SYSTEM.has(value.subtype)) return
        if (value?.type === 'rate_limit_event') {
          const info = value.rate_limit_info ?? {}
          const status =
            info.status === 'rejected'
              ? 'rejected'
              : info.status === 'allowed_warning'
                ? 'warning'
                : 'allowed'
          if (status === 'rejected') {
            this.exhausted = {
              resetsAt: info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : null,
              ...(this.exhausted?.message ? { message: this.exhausted.message } : {}),
            }
          }
          return this.emit({ at, type: 'usage.updated', status, limits: limits(info) })
        }
        // Claude Code's guess at the person's next message, once the turn is over. Its own
        // commands (/compact) mean nothing in a thread.
        if (value?.type === 'prompt_suggestion') {
          const text = typeof value.suggestion === 'string' ? value.suggestion.trim() : ''
          if (!text || text.startsWith('/')) return
          return this.emit({ at, type: 'message.suggested', text: text.slice(0, SUGGESTION_CHARS) })
        }
        return this.emit({ at, type: 'raw', source: 'harness', value: withoutSignatures(value) })
      }
      // Stream lifecycle parts carry nothing a person needs to see.
      case 'start':
      case 'start-step':
      case 'text-start':
      case 'reasoning-start':
      case 'tool-input-start':
      case 'tool-input-delta':
      case 'tool-input-end':
      case 'tool-approval-response': // the runner records who answered when the answer arrives
      case 'abort':
        return
      default:
        return this.emit({ at, type: 'raw', source: part.type, value: part })
    }
  }
}

function limits(
  info:
    { unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> } | undefined,
) {
  return Object.entries(info?.unifiedWindows ?? {}).map(([window, w]) => ({
    window,
    utilization: w.utilization ?? 0,
    resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
  }))
}

/**
 * What a failed tool call says: an Error's message, a string as is, or, as Pi reports its own tools'
 * failures, the text of a tool result ({ content: [{ type: 'text', text }] }), never "[object
 * Object]".
 */
export function toolErrorText(error: unknown): string {
  if (error instanceof Error || typeof error === 'string') return errorMessage(error)
  const value = error as { message?: unknown; content?: unknown } | null | undefined
  if (typeof value?.message === 'string') return value.message
  if (Array.isArray(value?.content)) {
    const text = value.content
      .map((part: { type?: string; text?: unknown }) =>
        part?.type === 'text' && typeof part.text === 'string' ? part.text : '',
      )
      .filter(Boolean)
      .join('\n')
    if (text) return text
  }
  return error == null ? 'Failed' : errorMessage(error)
}

/** What the error of a Codex that exited during a turn starts with (errorMessage). */
export const CODEX_EXITED = 'Codex stopped unexpectedly'

export function errorMessage(error: unknown): string {
  // Read the bridge message before formatting the error. A path can include
  // quotes, and neither the path nor the stack belongs in the recovery text.
  let message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message
  if (
    typeof message === 'string' &&
    message.trimStart().startsWith('{') &&
    message.includes('Codex app-server')
  ) {
    try {
      message = JSON.parse(message).message
    } catch {
      // Plain text. Keep the original error below.
    }
  }
  if (
    typeof message === 'string' &&
    /^Codex app-server thread\/(?:start|resume|fork) failed: failed to load configuration: /.test(
      message,
    )
  ) {
    const duplicate = /[/\\]config\.toml:(\d+):\d+: duplicate key/.exec(message)
    if (duplicate)
      return `Codex found a duplicate setting in config.toml at line ${duplicate[1]}. Keep only one definition and retry, or add ChatGPT separately in Settings → AI Accounts and make it the default.`
    if (/[/\\]config\.toml: (?:invalid|incomplete) utf-8/i.test(message))
      return 'Codex could not read config.toml. Save it as UTF-8 and retry, or add ChatGPT separately in Settings → AI Accounts and make it the default.'
  }
  // Why it exited is only in what it last wrote (its secrets already removed by the bridge).
  const exit =
    typeof message === 'string' &&
    /^Codex app-server exited (?:before the turn completed )?\(code (\w+), signal (\w+)\)\.\n?([\s\S]*)$/.exec(
      message,
    )
  if (exit) {
    const [, code, signal, said] = exit
    const how = code !== 'null' ? ` (exit code ${code})` : signal !== 'null' ? ` (${signal})` : ''
    return (
      `${CODEX_EXITED}${how}. Try again. If it keeps happening, contact Brigade support with this message.` +
      (said ? `\n\nCodex's last output:\n${said}` : ' Codex gave no reason.')
    )
  }
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  // An error as a harness's bridge sends it: its message, never its stack.
  if (
    typeof message === 'string' &&
    message &&
    Object.keys(error as object).every((key) => ['name', 'message', 'stack'].includes(key))
  )
    return message
  return JSON.stringify(error)
}
