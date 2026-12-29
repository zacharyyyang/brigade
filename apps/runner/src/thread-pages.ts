// The pages a thread has open in its teammate's browser, by address, kept beside its tab ids
// (browser-relay.ts writes them). The browser stops while a thread waits (unused for a while, the
// computer out of memory or asleep) and its tab ids mean nothing to the next one: these addresses
// let a person who takes control find the page again (browser-focus.ts --open).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type ThreadPage = { id: string; url: string }

export const PAGES_SUFFIX = '.pages'
/** Beside the tab ids, but no .json: those are read, and removed after a day, as tab ids. */
export const pagesFile = (tabsFile: string) => tabsFile.replace(/\.json$/, '') + PAGES_SUFFIX

const isPage = (page: unknown): page is ThreadPage => {
  const { id, url } = (page ?? {}) as Partial<ThreadPage>
  return typeof id === 'string' && typeof url === 'string' && /^https?:\/\//.test(url)
}

/** The kept pages, the one worked on last at the end. */
export function parsePages(text: string): ThreadPage[] {
  try {
    const pages: unknown = JSON.parse(text)
    return Array.isArray(pages) ? pages.filter(isPage) : []
  } catch {
    return []
  }
}

export function readPages(tabsFile: string) {
  try {
    return parsePages(readFileSync(pagesFile(tabsFile), 'utf8'))
  } catch {
    return []
  }
}

export function writePages(tabsFile: string, pages: ThreadPage[]) {
  mkdirSync(dirname(tabsFile), { recursive: true, mode: 0o700 })
  writeFileSync(pagesFile(tabsFile), JSON.stringify(pages), { mode: 0o600 })
}

/**
 * A browser that quits closes its tabs one by one before its connection: a tab is forgotten only
 * once the browser is still there this long after (stopping it takes up to 10 s).
 */
const FORGET_MS = 10_000
/** As many as are kept: those of browsers long gone make way. */
const PAGES_MAX = 20

/** Follows a thread's pages through its browser's events, and keeps them. */
export function trackPages(tabsFile: string, forgetMs = FORGET_MS) {
  let pages = readPages(tabsFile)
  const closing = new Map<string, NodeJS.Timeout>()
  const save = (next: ThreadPage[]) => {
    pages = next.slice(-PAGES_MAX)
    try {
      writePages(tabsFile, pages)
    } catch {
      // A full disk must not cut the thread off its browser.
    }
  }
  const forget = (id: string) => {
    clearTimeout(closing.get(id))
    closing.delete(id)
    if (pages.some((page) => page.id === id)) save(pages.filter((page) => page.id !== id))
  }
  return {
    /** The tab shows `url` now. Blank and error pages leave the address it had. */
    at(id: string, url: unknown) {
      const page = { id, url }
      if (!isPage(page)) return
      const last = pages.at(-1)
      if (last?.id === id && last.url === url) return
      save([...pages.filter((other) => other.id !== id), page])
    },
    /** The thread turned to this tab. */
    front(id: string) {
      const page = pages.find((other) => other.id === id)
      if (page) this.at(id, page.url)
    },
    /** The thread closed this tab itself. */
    forget,
    /** The tab closed: by the page, a person or the browser quitting. */
    closed(id: string) {
      if (closing.has(id)) return
      const timer = setTimeout(() => forget(id), forgetMs)
      timer.unref()
      closing.set(id, timer)
    },
    /** The thread let go of a browser that still runs: the tabs it closed are gone for good. */
    left() {
      for (const id of [...closing.keys()]) forget(id)
    },
    /** The browser itself is gone: the tabs that closed with it are to be opened again. */
    browserGone() {
      for (const timer of closing.values()) clearTimeout(timer)
      closing.clear()
    },
  }
}
