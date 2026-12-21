'use client'
import {
  cronProblem,
  EFFORTS,
  type Effort,
  effortLevels,
  type HarnessRun,
  harnessOpen,
  nextRuns,
  type RunOutcome,
  threadRun,
} from '@brigade/contracts'
import cronstrue from 'cronstrue'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { TeammateAvatar, useDashboard } from '@/components/dashboard'
import { HarnessLogo } from '@/components/harness-logo'
import { ProjectIcon, ProjectSelect } from '@/components/projects'
import { threadHarnesses } from '@/components/thread-model'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { api, harnessLabel, teammateModelLabel, type Schedule } from '@/lib/api'
import { pickableModels, useEndpointModels } from '@/lib/pickable-models'

/** How a routine's run ended, as a dot. */
export const OUTCOME: Record<RunOutcome, { label: string; dot: string }> = {
  running: { label: 'Running', dot: 'bg-primary animate-pulse' },
  report: { label: 'Reported', dot: 'bg-success' },
  nothing: { label: 'Nothing to do', dot: 'bg-success' },
  ended: { label: 'Ended', dot: 'bg-success' },
  needs_person: { label: 'Needs a person', dot: 'bg-warning' },
  needs_parent: { label: 'Needs its parent', dot: 'bg-primary' },
  failed: { label: 'Failed', dot: 'bg-destructive-text' },
  cancelled: { label: 'Cancelled', dot: 'bg-muted-foreground/40' },
}

/** The browser's timezone: a new schedule's default. */
export const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** The cron expression in words, e.g. "At 07:00, only on Monday". */
export function describeCron(cron: string) {
  try {
    return cronstrue.toString(cron, { use24HourTimeFormat: true })
  } catch {
    return cron
  }
}

/** A time in the schedule's own timezone, e.g. "Mon 12 Oct, 07:00". */
export function scheduleTime(iso: string | Date, timezone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso))
}

/** The short name of a timezone, e.g. "Paris" for Europe/Paris. */
export const zoneName = (timezone: string) =>
  (timezone.split('/').pop() ?? timezone).replace(/_/g, ' ')

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

type Preset = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom'
type When = { preset: Preset; time: string; minute: string; day: string; cron: string }

const PRESETS: { id: Preset; label: string }[] = [
  { id: 'hourly', label: 'Every hour' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'weekly', label: 'Every week' },
  { id: 'custom', label: 'Custom (cron)' },
]

const pad = (n: string) => n.padStart(2, '0')

/** The cron expression a preset writes. */
function toCron(when: When) {
  const [h = '9', m = '0'] = when.time.split(':').map((part) => String(Number(part)))
  switch (when.preset) {
    case 'hourly':
      return `${Number(when.minute) || 0} * * * *`
    case 'daily':
      return `${m} ${h} * * *`
    case 'weekdays':
      return `${m} ${h} * * 1-5`
    case 'weekly':
      return `${m} ${h} * * ${when.day}`
    case 'custom':
      return when.cron.trim()
  }
}

/** The preset a cron expression came from, or custom. */
function fromCron(cron: string): When {
  const base: When = { preset: 'custom', time: '09:00', minute: '0', day: '1', cron }
  const hourly = cron.match(/^(\d{1,2}) \* \* \* \*$/)
  if (hourly) return { ...base, preset: 'hourly', minute: hourly[1]! }
  const timed = cron.match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/)
  if (!timed) return base
  const time = `${pad(timed[2]!)}:${pad(timed[1]!)}`
  if (timed[3] === '*') return { ...base, preset: 'daily', time }
  if (timed[3] === '1-5') return { ...base, preset: 'weekdays', time }
  return { ...base, preset: 'weekly', time, day: timed[3]! }
}

/** A Select's value for a schedule's model: "default" (the teammate's own) or harness:model. */
const DEFAULT = 'default'
const runKey = (run: HarnessRun | null) => (run ? `${run.harness}:${run.model}` : DEFAULT)
function runOfKey(key: string): HarnessRun | null {
  if (key === DEFAULT) return null
  const [harness, ...model] = key.split(':')
  return { harness: harness as HarnessRun['harness'], model: model.join(':') }
}

/** Its runs' model, while its harness still lists it; null: the teammate's own. */
function savedRun(schedule: Schedule | undefined): HarnessRun | null {
  if (!schedule?.harness || !schedule.model) return null
  const own = { harness: schedule.harness, model: null }
  const run = threadRun(own, schedule)
  return run === own ? null : run
}

function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

/** A new schedule, or changes to one the member owns. */
export function ScheduleDialog({
  open,
  onOpenChange,
  schedule,
  onSaved,
  projectId: initialProject,
  cron: initialCron,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Unset: a new schedule. */
  schedule?: Schedule
  onSaved: (schedule: Schedule) => void
  /** A new schedule's project, e.g. from a project page. */
  projectId?: string
  /** A new schedule's time, e.g. from a slot clicked in the calendar. */
  cron?: string
}) {
  const { teammates, projects, me } = useDashboard()
  const endpoints = useEndpointModels()
  const [projectId, setProjectId] = useState('none')
  const [teammateId, setTeammateId] = useState<string>()
  const [title, setTitle] = useState('')
  const [instructions, setInstructions] = useState('')
  const [when, setWhen] = useState<When>(fromCron('0 9 * * 1-5'))
  const [timezone, setTimezone] = useState('UTC')
  const [run, setRun] = useState<string>(DEFAULT)
  const [effort, setEffort] = useState<string>(DEFAULT)
  const [quiet, setQuiet] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const zones = useMemo(() => Intl.supportedValuesOf('timeZone'), [])

  useEffect(() => {
    if (!open) return
    setTeammateId(schedule?.teammateId)
    setTitle(schedule?.title ?? '')
    setInstructions(schedule?.instructions ?? '')
    setWhen(fromCron(schedule?.cron ?? initialCron ?? '0 9 * * 1-5'))
    setTimezone(schedule?.timezone ?? localTimezone())
    setProjectId(schedule ? (schedule.projectId ?? 'none') : (initialProject ?? 'none'))
    setRun(runKey(savedRun(schedule)))
    setEffort(schedule?.effort ?? DEFAULT)
    setQuiet(schedule?.quiet ?? false)
    setError(undefined)
  }, [open, schedule, initialProject, initialCron])

  // As the dialog opened: only a change to them is sent.
  const initialRun = runKey(savedRun(schedule))
  const initialEffort = schedule?.effort ?? DEFAULT
  const teammate = teammateId ?? teammates[0]?.id
  const chosen = teammates.find((t) => t.id === teammate)
  const harnesses = threadHarnesses(me.features, chosen?.harness, runOfKey(run)?.harness)
  // Ultra and Persistent only for a model that takes them. Picked on one, then another model
  // chosen: Max, as its runs would run (modelEffort), shown and saved as such.
  const runOn = runOfKey(run) ?? (chosen ? { harness: chosen.harness, model: chosen.model } : null)
  const blockedPi = runOn?.harness === 'pi' && !harnessOpen(me.features, runOn)
  const levels = runOn ? effortLevels(runOn.harness, runOn.model) : []
  const offered = (id: string) =>
    !['ultra', 'persistent'].includes(id) || levels.includes(id as Effort)
  const effortNow = !runOn || offered(effort) ? effort : 'max'
  const efforts = EFFORTS.filter((e) => offered(e.id) || (!runOn && e.id === effort))
  const reports = schedule?.parentSession
  const cron = toCron(when)
  const problem = cron ? cronProblem(cron, timezone) : 'Enter a cron expression'
  const upcoming = problem ? [] : nextRuns(cron, timezone, 3)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || problem || blockedPi) return
    setBusy(true)
    setError(undefined)
    try {
      const body = {
        teammateId: teammate,
        title,
        instructions,
        cron,
        timezone,
        // Only what was changed here: a model or effort a teammate set meanwhile stays.
        ...(run !== initialRun ? { run: runOfKey(run) } : {}),
        ...(effortNow !== initialEffort
          ? { effort: effortNow === DEFAULT ? null : (effortNow as Effort) }
          : {}),
        ...(quiet !== (schedule?.quiet ?? false) ? { quiet } : {}),
        // Reporting to a thread, it stays in that thread's project.
        ...(reports ? {} : { projectId: projectId === 'none' ? null : projectId }),
      }
      const saved = schedule
        ? await api<Schedule>(`/schedules/${schedule.id}`, { method: 'PATCH', body })
        : await api<Schedule>('/schedules', { body })
      onOpenChange(false)
      onSaved(saved)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const set = (patch: Partial<When>) => setWhen((w) => ({ ...w, ...patch }))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-y-auto sm:max-w-xl">
        <form onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{schedule ? 'Edit schedule' : 'New schedule'}</DialogTitle>
            <DialogDescription>
              Each run starts a fresh thread with these instructions, on your AI accounts.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Title" htmlFor="schedule-title">
              <Input
                id="schedule-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Weekly PR digest"
                required
                maxLength={200}
                autoFocus
              />
            </Field>
            <Field label="Teammate" htmlFor="schedule-teammate">
              <Select value={teammate} onValueChange={setTeammateId}>
                <SelectTrigger id="schedule-teammate" className="w-full">
                  <SelectValue placeholder="Choose a teammate" />
                </SelectTrigger>
                <SelectContent>
                  {teammates.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      <TeammateAvatar teammate={t} className="size-5" />
                      {t.name}
                      <span className="text-xs text-muted-foreground">{teammateModelLabel(t)}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          {reports
            ? schedule?.project && (
                <Field
                  label="Project"
                  hint={`Its runs report to “${reports.title}”, so it stays in that thread's project.`}
                >
                  <p className="flex min-w-0 items-center gap-2 text-sm">
                    <ProjectIcon project={schedule.project} className="size-4 text-[0.625rem]" />
                    <span className="truncate">{schedule.project.name}</span>
                  </p>
                </Field>
              )
            : (projects.some((p) => !p.archivedAt) || schedule?.projectId) && (
                <Field label="Project" htmlFor="schedule-project">
                  <ProjectSelect
                    id="schedule-project"
                    value={projectId}
                    onChange={setProjectId}
                    className="sm:w-full"
                  />
                </Field>
              )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Model" htmlFor="schedule-model">
              <Select value={run} onValueChange={(v) => v && setRun(v)}>
                <SelectTrigger id="schedule-model" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value={DEFAULT}
                    disabled={
                      chosen?.harness === 'pi' &&
                      !harnessOpen(me.features, { harness: 'pi', model: chosen.model })
                    }
                  >
                    Default
                    {chosen && (
                      <span className="text-xs text-muted-foreground">
                        {teammateModelLabel(chosen)}
                      </span>
                    )}
                  </SelectItem>
                  {harnesses.map((harness) => (
                    <SelectGroup key={harness}>
                      <SelectSeparator />
                      <SelectLabel className="flex items-center gap-2">
                        <HarnessLogo harness={harness} className="size-3.5" />
                        {harnessLabel(harness)}
                      </SelectLabel>
                      {pickableModels(harness, endpoints, me.features).map((m) => (
                        <SelectItem key={m.id} value={runKey({ harness, model: m.id })}>
                          {m.label}
                          {endpoints.includes(m) && (
                            <span className="text-xs text-muted-foreground">{m.description}</span>
                          )}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {blockedPi && (
              <p role="alert" className="text-sm text-destructive-text">
                Choose an OpenRouter or endpoint model for Pi or select another harness.
              </p>
            )}
            <Field label="Effort" htmlFor="schedule-effort">
              <Select value={effortNow} onValueChange={(v) => v && setEffort(v)}>
                <SelectTrigger id="schedule-effort" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT}>Default</SelectItem>
                  {efforts.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field
            label="Instructions"
            htmlFor="schedule-instructions"
            hint="Each run starts with no memory of earlier ones: name the inputs, the steps, and where the result goes."
          >
            <Textarea
              id="schedule-instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="List the pull requests merged in acme/web last week and email a short digest to the team."
              rows={5}
              required
              className="max-h-72"
            />
          </Field>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="When" htmlFor="schedule-preset">
              <Select value={when.preset} onValueChange={(v) => set({ preset: v as Preset })}>
                <SelectTrigger id="schedule-preset" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PRESETS.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {when.preset === 'hourly' && (
              <Field label="Minute past the hour" htmlFor="schedule-minute">
                <Input
                  id="schedule-minute"
                  type="number"
                  min={0}
                  max={59}
                  value={when.minute}
                  onChange={(e) => set({ minute: e.target.value })}
                />
              </Field>
            )}
            {(when.preset === 'daily' || when.preset === 'weekdays') && (
              <Field label="At" htmlFor="schedule-time">
                <Input
                  id="schedule-time"
                  type="time"
                  value={when.time}
                  onChange={(e) => set({ time: e.target.value })}
                  required
                />
              </Field>
            )}
            {when.preset === 'custom' && (
              <Field label="Cron expression" htmlFor="schedule-cron">
                <Input
                  id="schedule-cron"
                  value={when.cron}
                  onChange={(e) => set({ cron: e.target.value })}
                  placeholder="0 7 * * 1"
                  className="font-mono"
                  required
                />
              </Field>
            )}
          </div>
          {when.preset === 'weekly' && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="On" htmlFor="schedule-day">
                <Select value={when.day} onValueChange={(day) => set({ day })}>
                  <SelectTrigger id="schedule-day" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {DAYS.map((d, i) => (
                      <SelectItem key={d} value={String(i)}>
                        {d}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="At" htmlFor="schedule-time">
                <Input
                  id="schedule-time"
                  type="time"
                  value={when.time}
                  onChange={(e) => set({ time: e.target.value })}
                  required
                />
              </Field>
            </div>
          )}
          <Field label="Timezone" htmlFor="schedule-timezone">
            <Input
              id="schedule-timezone"
              list="schedule-timezones"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              required
            />
            <datalist id="schedule-timezones">
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          </Field>
          {/* Reporting to a thread, its runs are out of the sidebar already, under that thread. */}
          {!reports && (
            <div className="flex flex-col gap-1">
              <label className="flex items-center gap-2.5 text-sm">
                <Switch checked={quiet} onCheckedChange={setQuiet} />
                Silent
              </label>
              <p className="text-xs text-muted-foreground">
                Runs stay out of the sidebar and notifications unless they need you.
              </p>
            </div>
          )}

          <div className="rounded-lg bg-secondary/60 px-3 py-2.5 text-sm" aria-live="polite">
            {problem ? (
              <p className="text-destructive-text">{problem}</p>
            ) : (
              <>
                <p className="font-medium">
                  {describeCron(cron)} ({zoneName(timezone)})
                </p>
                <p className="text-muted-foreground">
                  Next: {upcoming.map((d) => scheduleTime(d, timezone)).join(' · ')}
                </p>
              </>
            )}
          </div>

          {error && <p className="text-sm text-destructive-text">{error}</p>}
          <DialogFooter>
            <Button
              type="submit"
              disabled={
                busy ||
                blockedPi ||
                Boolean(problem) ||
                !title.trim() ||
                !instructions.trim() ||
                !teammate
              }
            >
              {busy ? 'Saving…' : schedule ? 'Save changes' : 'Create schedule'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
