'use client'
// The harness and model a thread runs its starting teammate on instead of the teammate's own
// (threadRun): in the composer's + menu, and next to send once it is not the teammate's, as the
// model's name, which opens the list again. Any harness open to the person: another than the
// teammate's runs on that provider's account, in a new session told the conversation so far.
import {
  HARNESS_MODELS,
  type HarnessRun,
  loginName,
  loginOf,
  harnessOpen,
  modelLabel,
  runModel,
  type TeammateHarness,
  threadRun,
  piOpen,
} from '@brigade/contracts'
import { Check, ChevronRight, TriangleAlert } from 'lucide-react'
import { Fragment, useState } from 'react'
import { useDashboard } from '@/components/dashboard'
import { HarnessLogo } from '@/components/harness-logo'
import { ModelSearchField, modelMatches, NoModelFound } from '@/components/model-search'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Hint } from '@/components/ui/tooltip'
import { harnessLabel } from '@/lib/api'
import { pickableModels, useEndpointModels } from '@/lib/pickable-models'
import { cn } from '@/lib/utils'

/** The thread's pick (null: the teammate's own), whose it is, and a change to it. */
export type ModelPick = {
  computerId?: string | undefined
  value: HarnessRun | null
  /** The teammate's name, and the harness and model it runs on everywhere else. */
  name: string
  own: HarnessRun
  /** The harnesses offered (threadHarnesses). */
  harnesses: TeammateHarness[]
  /**
   * Why a login can't be picked (no account of it on the thread's computer), or undefined when it
   * can. Unset: every login is offered, and the API says if one has no account.
   */
  unusable?: (run: HarnessRun) => string | undefined
  /** The model its account ran when asked for none (Account.defaultModel): Default's name on Claude Code. */
  accountModel?: string | null
  /** Why it can't change now (a turn runs or waits in the thread); unset: it can. */
  locked?: string
  onPick: (run: HarnessRun | null) => void
  /** Make the thread's pick the teammate's own model everywhere: for owners and admins only. */
  onSave?: (run: HarnessRun) => void
}

/** What a teammate on these harnesses runs commands like, said under the harness's name. */
const CAVEATS: Partial<Record<TeammateHarness, string>> = {
  codex: 'Runs commands and edits files without asking.',
  antigravity: 'Runs commands and edits files without asking.',
}

/**
 * The harnesses a thread may run its teammate on: Claude Code and Codex, and Antigravity and Pi
 * where their feature is open to this person (the API checks the starter's), or already in use.
 */
export function threadHarnesses(
  features: readonly string[] | undefined,
  ...using: (TeammateHarness | undefined)[]
): TeammateHarness[] {
  const has = (h: TeammateHarness, feature: string) =>
    !!features?.includes(feature) || using.includes(h)
  return [
    'claude_code',
    'codex',
    ...(has('antigravity', 'antigravity_harness') ? (['antigravity'] as const) : []),
    ...(piOpen(features) || using.includes('pi') ? (['pi'] as const) : []),
  ]
}

/** What the thread runs on: its pick, while its harness still lists the model, else the teammate's own. */
export const pickedRun = (m: ModelPick): HarnessRun =>
  threadRun(m.own, { harness: m.value?.harness ?? null, model: m.value?.model ?? null })

const same = (a: HarnessRun, b: HarnessRun) => a.harness === b.harness && a.model === b.model

/** Off the teammate's own: shown next to send. */
export const modelChanged = (m: ModelPick) => !same(pickedRun(m), m.own)

/**
 * A model id as people know it: the list's name, also for an id with a date after it
 * (claude-opus-5-5-20261001), else the id itself.
 */
function knownLabel(harness: TeammateHarness, id: string) {
  const known = (HARNESS_MODELS[harness] as readonly { id: string; label: string }[]).find(
    (m) => id === m.id || id.startsWith(`${m.id}-`),
  )
  return known?.label ?? id
}

/**
 * A run's model as people know it. On Claude Code's Default, the account's own: the model its
 * latest turn on it ran (`accountModel`), else "Account default" until one ran.
 */
function runLabel(run: HarnessRun, accountModel?: string | null) {
  const model = runModel(run.harness, run.model)
  if (model !== null) return modelLabel(run.harness, model)
  return accountModel ? knownLabel(run.harness, accountModel) : 'Account default'
}

/** The list: a search, Default (the teammate's own), then each harness's models under its name. */
function ModelItems({ model, onPicked }: { model: ModelPick; onPicked?: () => void }) {
  const picked = pickedRun(model)
  const pick = (run: HarnessRun | null) => {
    onPicked?.()
    model.onPick(run)
  }
  const changed = !same(picked, model.own)
  const { me } = useDashboard()
  const endpoints = useEndpointModels(model.computerId)
  const [query, setQuery] = useState('')
  const ownLabel = runLabel(model.own, model.accountModel)
  const showDefault =
    (model.own.harness !== 'pi' || harnessOpen(me.features, model.own)) &&
    (loginOf(model.own.harness, model.own.model) !== 'endpoint' ||
      endpoints.some((m) => m.id === model.own.model)) &&
    modelMatches(query, 'Default', ownLabel, harnessLabel(model.own.harness))
  // Each harness's models the search finds; the teammate's own is Default, above.
  const groups = model.harnesses
    .map((harness) => ({
      harness,
      models: pickableModels(harness, endpoints, me.features).filter(
        (m) =>
          !(harness === model.own.harness && m.id === model.own.model) &&
          modelMatches(query, m.label, m.description, harnessLabel(harness)),
      ),
    }))
    .filter((g) => g.models.length)
  return (
    <>
      <ModelSearchField query={query} onQuery={setQuery} />
      {!showDefault && groups.length === 0 && <NoModelFound />}
      {showDefault && (
        <DropdownMenuItem onSelect={() => pick(null)}>
          Default
          <span className="ml-auto truncate pl-3 text-xs text-muted-foreground">{ownLabel}</span>
          <Check aria-label="Picked" className={cn(!same(picked, model.own) && 'invisible')} />
        </DropdownMenuItem>
      )}
      {groups.map(({ harness, models }, i) => (
        <Fragment key={harness}>
          {(showDefault || i > 0) && <DropdownMenuSeparator />}
          <DropdownMenuLabel className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
            <HarnessLogo harness={harness} className="size-3.5" />
            {harnessLabel(harness)}
            {CAVEATS[harness] && harness !== model.own.harness && (
              <Hint label={CAVEATS[harness]!}>
                <TriangleAlert
                  aria-label={CAVEATS[harness]}
                  className="ml-auto size-3.5 text-warning"
                />
              </Hint>
            )}
          </DropdownMenuLabel>
          {models.map((m) => {
            const run = { harness, model: m.id }
            const why = model.unusable?.(run)
            return (
              <DropdownMenuItem
                key={m.id}
                disabled={!!why}
                title={why ?? m.description}
                onSelect={() => pick(run)}
              >
                <span className="truncate">{m.label}</span>
                {why && (
                  <span className="ml-auto truncate pl-3 text-xs text-muted-foreground">
                    No account
                  </span>
                )}
                <Check
                  aria-label="Picked"
                  className={cn(!why && 'ml-auto', !same(picked, run) && 'invisible')}
                />
              </DropdownMenuItem>
            )
          })}
        </Fragment>
      ))}
      {/* Off the teammate's own, an admin can keep it: it becomes the teammate's model everywhere. */}
      {changed && model.onSave && (
        <div className="sticky -bottom-1 -mx-1 -mb-1 border-t bg-popover p-1">
          <DropdownMenuItem
            className="text-primary focus:text-primary"
            onSelect={() => {
              onPicked?.()
              model.onSave!(picked)
            }}
          >
            <span className="truncate">
              Make {modelLabel(picked.harness, picked.model)} {model.name}’s model
            </span>
          </DropdownMenuItem>
        </div>
      )}
    </>
  )
}

/** Why no account of a login can be used, as the list says it. */
export const noAccountLine = (login: ReturnType<typeof loginOf>) =>
  `No ${loginName(login)} account on this computer`

const LIST =
  'max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] w-64 max-w-[calc(100vw-1rem)] overflow-y-auto'

/**
 * The + menu's Model line: it opens the list in the menu's place, as Effort opens its slider (a
 * submenu beside it ran off a phone's screen).
 */
export function ModelLine({ model, onOpen }: { model: ModelPick; onOpen: () => void }) {
  const picked = pickedRun(model)
  return (
    <DropdownMenuItem
      disabled={!!model.locked}
      {...(model.locked ? { title: model.locked } : {})}
      onSelect={(e) => {
        // Stay open: the list takes the menu's place.
        e.preventDefault()
        onOpen()
      }}
    >
      <HarnessLogo harness={picked.harness} />
      Model
      <span className="ml-auto max-w-32 truncate pl-3 text-xs text-muted-foreground">
        {runLabel(picked, model.accountModel)}
      </span>
      <ChevronRight aria-hidden className="text-muted-foreground" />
    </DropdownMenuItem>
  )
}

/** The list in the + menu's place, from ModelLine. */
export function ModelList({ model, onPicked }: { model: ModelPick; onPicked?: () => void }) {
  return <ModelItems model={model} {...(onPicked ? { onPicked } : {})} />
}

/** The menu holding the list: as wide as a phone allows, scrolling within the screen. */
export const MODEL_LIST = LIST

/** Next to send, off the teammate's own: the model's name, opening the list. */
export function ModelButton({ model, className }: { model: ModelPick; className?: string }) {
  if (!modelChanged(model)) return null
  const picked = pickedRun(model)
  const label = modelLabel(picked.harness, picked.model)
  return (
    <DropdownMenu>
      <Hint label={model.locked ?? `${label} on ${harnessLabel(picked.harness)} in this thread`}>
        <DropdownMenuTrigger asChild disabled={!!model.locked}>
          <button
            type="button"
            className={cn(
              'flex h-8 max-w-36 min-w-0 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent disabled:hover:bg-transparent',
              className,
            )}
          >
            <HarnessLogo harness={picked.harness} className="size-3 shrink-0" />
            <span className="truncate">{label}</span>
          </button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="top" align="end" className={LIST}>
        <ModelItems model={model} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
