// Brings a thread's own tab to the front of its teammate's browser, so people
// watching the thread's desktop see the page it works on, not another thread's.
// With --open, for a person who takes control: opens the page the thread was on
// again when none of its tabs is left (its browser stopped while it waited).
// Runs as the browser's Linux user (the only user that can reach it).
//
// Usage: browser-focus <chrome-port> <tabs-file> [--open]
import { readFileSync, writeFileSync } from 'node:fs'
import { readPages, writePages } from './thread-pages.js'

type Target = { id: string; type: string }

const [port, tabsFile, option] = process.argv.slice(2)
/** A browser that does not answer is given up on after this. */
const TIMEOUT_MS = 5_000

async function main() {
  if (!port || !tabsFile) throw new Error('usage: browser-focus <chrome-port> <tabs-file> [--open]')
  let owned: string[] = []
  try {
    owned = JSON.parse(readFileSync(tabsFile, 'utf8')) as string[]
  } catch {
    // The thread never opened a tab, or they were closed after a day.
  }
  const pages = readPages(tabsFile)
  if (owned.length === 0 && pages.length === 0) return
  const base = `http://127.0.0.1:${port}/json`
  const call = (path: string, method = 'GET') =>
    fetch(`${base}/${path}`, { method, signal: AbortSignal.timeout(TIMEOUT_MS) })
  const live = new Set(
    ((await (await call('list')).json()) as Target[])
      .filter((t) => t.type === 'page')
      .map((t) => t.id),
  )
  // The page it worked on last, else the tab it opened last.
  const tab =
    pages.findLast((page) => live.has(page.id))?.id ?? owned.findLast((id) => live.has(id))
  if (option !== '--open') {
    if (tab) await call(`activate/${tab}`)
    return
  }
  // Its tab is there: browser.focus shows it, unless someone else uses the screen.
  const page = pages.at(-1)
  if (tab || !page) return
  const response = await call(`new?${encodeURIComponent(page.url)}`, 'PUT')
  if (!response.ok) throw new Error(`the browser refused to open a tab (${response.status})`)
  const { id } = (await response.json()) as Target
  // The thread's own from now on: its teammate finds it once handed back.
  writeFileSync(tabsFile, JSON.stringify([...owned, id]), { mode: 0o600 })
  writePages(tabsFile, [...pages.slice(0, -1), { id, url: page.url }])
  await call(`activate/${id}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
