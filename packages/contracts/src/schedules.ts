// Schedules: a teammate is prompted with the same instructions on a cron
// schedule, each firing in a fresh thread. The API and the dashboard check
// and compute runs with these same helpers.
import { Cron } from 'croner'
import { z } from 'zod'
import { AppOperations } from './apps.js'
import { BoardOperations } from './board.js'
import { ChiefOperations } from './chief-answers.js'
import { ChildOperations } from './children.js'
import { GoalOperations } from './goals.js'
import { ThemeOperations } from './themes.js'
import { InitiativeOperations } from './initiatives.js'
import { ListOperations } from './lists.js'
import { EFFORTS, HARNESS_MODELS, isHarnessModel } from './models.js'
import type { Effort, TeammateHarness } from './runner.js'
import { PlaybookOperations } from './playbooks.js'
import { ReviewOperations } from './reviews.js'
import { StartedThreadOperations } from './started-threads.js'
import { DoneOperations } from './thread-done.js'
import { TriggerOperations } from './triggers.js'
import { WakeupOperations } from './wakeups.js'

/** Runs closer together than this are refused. */
export const SCHEDULE_MIN_GAP_MINUTES = 5

const cronOf = (cron: string, timezone: string) =>
  new Cron(cron, { timezone, mode: '5-part', paused: true })

/** Whether the runtime knows this IANA timezone. */
export function isTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

/** The next `count` runs after `after`, in UTC instants. Throws on an invalid expression. */
export function nextRuns(cron: string, timezone: string, count: number, after = new Date()) {
  return cronOf(cron, timezone).nextRuns(count, after)
}

/** The first run after `after`, or null when the expression never fires again. */
export function nextRun(cron: string, timezone: string, after = new Date()) {
  return cronOf(cron, timezone).nextRun(after)
}

/** The last run strictly before `before`, or null when there is none. Throws on an invalid expression. */
export function previousRun(cron: string, timezone: string, before: Date) {
  return cronOf(cron, timezone).previousRuns(1, before)[0] ?? null
}

/** Why a cron expression cannot be used, or null when it can. */
export function cronProblem(cron: string, timezone: string): string | null {
  if (cron.trim().split(/\s+/).length !== 5)
    return 'A schedule has five fields: minute, hour, day of month, month, day of week'
  if (!isTimezone(timezone)) return `Unknown timezone "${timezone}"`
  let runs: Date[]
  try {
    runs = nextRuns(cron, timezone, 10)
  } catch (error) {
    return `Invalid schedule: ${error instanceof Error ? error.message : String(error)}`
  }
  if (runs.length === 0) return 'This schedule never runs'
  for (let i = 1; i < runs.length; i++)
    if (runs[i]!.getTime() - runs[i - 1]!.getTime() < SCHEDULE_MIN_GAP_MINUTES * 60_000)
      return `Runs must be at least ${SCHEDULE_MIN_GAP_MINUTES} minutes apart`
  return null
}

const Title = z.string().trim().min(1).max(200)
const Instructions = z.string().trim().min(1).max(20_000)
const CronExpression = z.string().trim().min(1).max(100)
const Timezone = z.string().trim().min(1).max(100)
// From models.ts rather than runner.ts's Effort and TeammateHarness: runner.ts imports this file.
const RunEffort = z.enum(EFFORTS.map((e) => e.id) as [Effort, ...Effort[]])
const ModelId = z.string().trim().min(1).max(300)

/**
 * The harness and model each run starts its teammate on (Session.harness and model, threadRun),
 * instead of the teammate's own. Its login's account is looked for as each run starts.
 */
export const ScheduleRun = z
  .object({
    harness: z.enum(Object.keys(HARNESS_MODELS) as [TeammateHarness, ...TeammateHarness[]]),
    model: ModelId,
  })
  .refine((r) => isHarnessModel(r.harness, r.model), {
    path: ['model'],
    message: 'Not a model this harness runs',
  })

/**
 * The harness a teammate's schedule tool means by a model's id alone: the teammate's own when it
 * lists it (Pi lists both Claude's and GPT's), else the vendor's own harness. Null: no harness has it.
 */
export function scheduleRunOf(own: TeammateHarness, model: string) {
  const lists = (h: TeammateHarness) => HARNESS_MODELS[h].some((m) => m.id === model)
  const harness = lists(own)
    ? own
    : (['claude_code', 'codex', 'antigravity'] as const).find((h) => lists(h))
  return harness ? { harness, model } : null
}

/** Every model a schedule may run on, by id, for a tool's error. */
export const scheduleModelIds = () => [
  ...new Set(Object.values(HARNESS_MODELS).flatMap((models) => models.map((m) => m.id))),
]

/** A cron expression and timezone that can run: five fields, a known zone, not too often. */
const valid = <T extends { cron?: string; timezone?: string }>(value: T, ctx: z.RefinementCtx) => {
  if (value.cron === undefined || value.timezone === undefined) return
  const problem = cronProblem(value.cron, value.timezone)
  if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['cron'] })
}

export const CreateSchedule = z
  .object({
    teammateId: z.string(),
    title: Title,
    instructions: Instructions,
    cron: CronExpression,
    timezone: Timezone,
    /** Its runs start in this project. */
    projectId: z.string().nullish(),
    /** The model its runs start on; omit for the teammate's own. */
    run: ScheduleRun.nullish(),
    /** How hard its runs think; omit for the harness's default. */
    effort: RunEffort.nullish(),
    /** Silent: its runs stay out of the sidebar until a person takes part or one needs a person. */
    quiet: z.boolean().optional(),
  })
  .superRefine(valid)

/** cron and timezone go together, so the pair is checked as one. */
export const UpdateSchedule = z
  .object({
    teammateId: z.string().optional(),
    title: Title.optional(),
    instructions: Instructions.optional(),
    cron: CronExpression.optional(),
    timezone: Timezone.optional(),
    projectId: z.string().nullable().optional(),
    /** null: back to the teammate's own model. */
    run: ScheduleRun.nullable().optional(),
    /** null: back to the harness's default. */
    effort: RunEffort.nullable().optional(),
    quiet: z.boolean().optional(),
  })
  .refine((v) => (v.cron === undefined) === (v.timezone === undefined), {
    message: 'Send cron and timezone together',
  })
  .superRefine(valid)

/** A teammate's schedule tools, sent by the runner and checked by the API. */
export const ScheduleOperation = z.discriminatedUnion('name', [
  // Internal runner preflight, never exposed as a tool to a model.
  z.object({
    name: z.literal('project_turn'),
    recovering: z.boolean().optional(),
    projectInputId: z.string().optional(),
  }),
  z.object({
    name: z.literal('create'),
    title: Title,
    instructions: Instructions,
    cron: CronExpression,
    timezone: Timezone.optional(),
    /** Each run reports to the thread it was made in, as its child, instead of standing alone. */
    attachToThread: z.boolean().optional(),
    /** A model's id its runs start on (scheduleRunOf); omit for the teammate's own. */
    model: ModelId.optional(),
    effort: RunEffort.optional(),
    /** Silent: its runs stay out of the sidebar until a person takes part or one needs a person. */
    quiet: z.boolean().optional(),
  }),
  z.object({ name: z.literal('list') }),
  z.object({
    name: z.literal('update'),
    scheduleId: z.string(),
    title: Title.optional(),
    instructions: Instructions.optional(),
    cron: CronExpression.optional(),
    timezone: Timezone.optional(),
    paused: z.boolean().optional(),
    /** null: back to the teammate's own model. */
    model: ModelId.nullable().optional(),
    /** null: back to the harness's default. */
    effort: RunEffort.nullable().optional(),
    quiet: z.boolean().optional(),
  }),
  ...WakeupOperations,
  ...ChildOperations,
  ...StartedThreadOperations,
  ...PlaybookOperations,
  ...ReviewOperations,
  ...TriggerOperations,
  ...ListOperations,
  ...AppOperations,
  ...BoardOperations,
  ...DoneOperations,
  ...ChiefOperations,
  ...GoalOperations,
  ...ThemeOperations,
  ...InitiativeOperations,
])
export type ScheduleOperation = z.infer<typeof ScheduleOperation>

const RUN_HEAD =
  'Nobody is watching this thread live: do the work below, and open a ticket if you need a person.'

/** The message a schedule's run starts its thread with (src/schedules.ts in the API). */
export function scheduledRunMessage(run: {
  title: string
  /** When it was due, as its owner reads it in the schedule's timezone. */
  due: string
  timezone: string
  /** The thread it reports to, when it is a child of one. */
  parentTitle?: string
  instructions: string
}) {
  return [
    `Scheduled run of "${run.title}", due ${run.due} (${run.timezone}). ${RUN_HEAD}` +
      (run.parentTitle !== undefined
        ? ` It reports to the thread “${run.parentTitle}”: when you are done, call \`report\` once, with ` +
          'status nothing when there is nothing new (that wakes nobody), report when there is something to tell, ' +
          'needs_person when the work cannot go on without a person, or failed.'
        : ''),
    '',
    run.instructions,
  ].join('\n')
}

const RUN_MESSAGE = new RegExp(
  `^Scheduled run of "(.*)", due (.+?) \\(([^()]+)\\)\\. ${RUN_HEAD.replace(/[.]/g, '\\.')}.*\\n\\n`,
)

/** A schedule's run message read back (scheduledRunMessage), for the dashboard's note; null for any other text. */
export function scheduledRunNote(text: string) {
  const m = RUN_MESSAGE.exec(text)
  if (!m) return null
  return {
    title: m[1]!,
    due: m[2]!,
    timezone: m[3]!,
    instructions: text.slice(m[0].length),
  }
}
