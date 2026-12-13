// Writes the CODEX_MODELS block of packages/contracts/src/models.ts from the Codex CLI's own
// catalog (`codex debug models`): a model the CLI gains lands in Brigade's picker without a hand
// edit. Wording already written for a listed model is kept; ids, order and a new model's default
// effort follow the CLI. Run `pnpm sync:codex-models` after a CLI update, then
// `pnpm --filter @brigade/contracts build`.
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(new URL('../packages/contracts/src/models.ts', import.meta.url))
const START = '// <codex-models:start>'
const END = '// <codex-models:end>'

// Codex lists these for its own use, not as models a teammate can pick.
const SKIP = new Set(['codex-auto-review', 'gpt-reserve'])
// Brigade's effort names; the CLI's ultra and persistent run at max here.
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

const catalog = JSON.parse(
  execSync('codex debug models', { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }),
)
const entries = catalog.models.filter((m) => !SKIP.has(m.slug))
if (entries.length === 0) throw new Error('codex debug models listed no models')

const source = readFileSync(file, 'utf8')
const start = source.indexOf(START)
const end = source.indexOf(END)
if (start < 0 || end < 0 || end < start) throw new Error('models.ts has no codex-models block')

// A model already listed: its wording, its effort override, and whether it was one line.
const kept = new Map()
for (const m of source.slice(start + START.length, end).matchAll(/\{([^{}]*)\}/g)) {
  const body = m[1]
  const id = body.match(/id: '([^']+)'/)?.[1]
  if (!id) continue
  kept.set(id, {
    label: body.match(/label: '((?:[^'\\]|\\.)*)'/)?.[1],
    description: body.match(/description: '((?:[^'\\]|\\.)*)'/)?.[1],
    effort: body.match(/effort: '([^']+)'/)?.[1],
    oneLine: !m[0].includes('\n'),
  })
}

/** "GPT-6.3-Astra" as Brigade writes it: "GPT-6.3 Astra". */
const display = (name) => name.replace(/^GPT-(\d[\d.]*)-(.*)$/, 'GPT-$1 $2')
const effortOf = (level) =>
  level === 'ultra' || level === 'persistent' ? 'max' : EFFORTS.has(level) ? level : undefined
const quote = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

const lines = entries.map((model) => {
  const old = kept.get(model.slug)
  const label = old?.label ?? display(model.display_name)
  const description = old?.description ?? model.description ?? ''
  const effort = old?.effort ?? effortOf(model.default_reasoning_level)
  const effortLine = effort ? `, effort: '${effort}'` : ''
  if (old?.oneLine)
    return `  { id: '${model.slug}', label: '${quote(label)}', description: '${quote(description)}'${effortLine} },`
  return [
    '  {',
    `    id: '${model.slug}',`,
    `    label: '${quote(label)}',`,
    `    description: '${quote(description)}',`,
    ...(effort ? [`    effort: '${effort}',`] : []),
    '  },',
  ].join('\n')
})

const next =
  source.slice(0, start + START.length) + '\n' + lines.join('\n') + '\n  ' + source.slice(end)
writeFileSync(file, next)

const before = new Set(kept.keys())
const after = new Set(entries.map((m) => m.slug))
const added = [...after].filter((id) => !before.has(id))
const dropped = [...before].filter((id) => !after.has(id))
console.log(
  `codex models: ${entries.length} listed` +
    (added.length ? `, added ${added.join(', ')}` : '') +
    (dropped.length ? `, dropped ${dropped.join(', ')}` : ''),
)