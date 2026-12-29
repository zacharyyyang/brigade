// A browser tab (components/browser-panel) in a real Chrome, with Brigade.app's bridge played by
// the page: the app's view sits above everything the page draws, so it must go while something
// is laid over it, such as the computer expanded over the window, and come back after.
// Skipped where no Chrome is installed (CHROME_PATH, else /usr/bin/google-chrome).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { after, before, describe, test } from 'node:test'
import { build, type Plugin } from 'esbuild'
import { type Browser, chromium, type Page } from 'playwright-core'

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const skip = existsSync(CHROME) ? false : `no Chrome at ${CHROME}`
const WEB = fileURLToPath(new URL('..', import.meta.url))

const STUBS: Record<string, string> = {
  '@/components/browser-bar': `export const BrowserBar = () => null
    export const RecentPages = () => null`,
  '@/components/side-panel': `import { createElement } from 'react'
    export const useSideAway = () => false
    export const SidePanel = ({ children }) => createElement('aside', {
      style: { position: 'fixed', top: 0, right: 0, bottom: 0, width: 400, display: 'flex', flexDirection: 'column' },
    }, children)`,
}

const stubs: Plugin = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /^@\// }, (args) =>
      args.path in STUBS
        ? { path: args.path, namespace: 'stub' }
        : b.resolve(`./${args.path.slice(2)}`, { resolveDir: WEB, kind: args.kind }),
    )
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
      contents: STUBS[args.path],
      loader: 'js',
      resolveDir: WEB,
    }))
  },
}

// `window.view` is whether the app's view shows, as the panel last asked.
const PAGE = `
import { createRoot } from 'react-dom/client'
import { BrowserPanel } from '@/components/browser-panel'
const off = () => () => {}
window.brigadeDesktop = {
  browser: {
    onState: off, onOpenTab: off, onFocusAddress: off,
    show: () => { window.view = 'shown' },
    hide: () => { window.view = 'hidden' },
    freeze: async () => undefined,
  },
}
const noop = () => {}
createRoot(document.getElementById('root')).render(
  <BrowserPanel threadId="t" id="b" url="https://example.com/" shown
    onChange={noop} onOpenTab={noop} onClose={noop} />,
)
`

let browser: Browser
let page: Page

const view = (state: string) =>
  page.waitForFunction((s) => (window as any).view === s, state, { timeout: 3000 })

/** Lays an element on the body, as a portal does. */
const lay = (attributes: Record<string, string>, style: string) =>
  page.evaluate(
    ([attributes, style]) => {
      const el = document.createElement('div')
      el.id = 'over'
      for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value)
      el.style.cssText = style
      document.body.append(el)
    },
    [attributes, style] as const,
  )
const lift = () => page.evaluate(() => document.getElementById('over')?.remove())

describe('browser tab under something of the page', { skip }, () => {
  before(async () => {
    const bundle = await build({
      stdin: { contents: PAGE, loader: 'tsx', resolveDir: WEB },
      bundle: true,
      write: false,
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      tsconfig: `${WEB}/tsconfig.json`,
      plugins: [stubs],
      logLevel: 'silent',
    })
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
    page = await browser.newPage()
    // No Tailwind here: the room left for the view takes the panel's height by this alone.
    await page.setContent('<style>.flex-1 { flex: 1 }</style><div id="root"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await view('shown')
  })
  after(async () => {
    await browser?.close()
  })

  test('a view over the whole window hides it, and it comes back after', async () => {
    await lay({ 'data-overlay': '', role: 'region' }, 'position:fixed;inset:0')
    await view('hidden')
    await lift()
    await view('shown')
  })

  test('a dialog over it hides it, one beside it does not', async () => {
    await lay({ role: 'dialog' }, 'position:fixed;inset:0')
    await view('hidden')
    await lift()
    await view('shown')
    await lay({ role: 'dialog' }, 'position:fixed;top:0;left:0;width:100px;height:100px')
    await page.waitForTimeout(200)
    assert.equal(await page.evaluate(() => (window as any).view), 'shown')
    await lift()
  })
})
