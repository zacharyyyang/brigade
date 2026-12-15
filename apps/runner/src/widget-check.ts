// Check a widget before it is shown (show_widget, preview_widget; docs/widgets.md), with the
// computer's Chrome, as the teammate who made it: run as its own process so it reads the page
// and writes screenshots with the teammate's rights, as design-shot.ts does.
//   node widget-check.js '<json: Input>'
// Prints the result as JSON. The page runs under the rules it will have in the thread (its CSP),
// so what they block shows here.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import {
  WIDGET_HEIGHT_MAX,
  WIDGET_PAGE_CSP,
  WIDGET_PAGE_MAX,
  looksLikeHtml,
  widgetPageDocument,
  widgetPageTooLarge,
  widgetSketchDocument,
} from '@brigade/contracts'
import { chromium, type Page } from 'playwright-core'
import { CHROMES } from './chromes.js'

export type WidgetCheckInput = {
  /** A page: its HTML file. */
  file?: string
  /** A sketch: its HTML, the body of its document. */
  html?: string
  /** Where screenshots go, and what they are named after. */
  out: string
  name: string
  /** A screenshot at each; the page's own width when it has one. */
  widths: number[]
  /** The page's height, when it fills the window. */
  height?: number
  /** The thread's theme it is opened with: light unless asked. */
  scheme?: 'light' | 'dark'
  /** JPEG for the thread's placeholder, PNG for the teammate's own look. */
  format?: 'jpeg' | 'png'
  /** A second screenshot in dark mode, for a thread seen dark (show_widget's placeholder). */
  darkShot?: boolean
}

export type WidgetShot = {
  width: number
  height: number
  file: string
  /** The dark mode one, when asked and the page looks different in it. */
  dark?: string
}

export type WidgetCheckResult = {
  /** What stops it: script errors, what its rules blocked, an empty page. */
  errors: string[]
  /** Worth a look, but shown anyway: console errors, files that failed to load. */
  warnings: string[]
  shots: WidgetShot[]
}

/** The page's height as its frame measures it (the bridge's measure): margins and overflow in. */
const MEASURE = `(() => {
  const body = document.body
  if (!body) return 0
  const style = getComputedStyle(body)
  const box = body.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom)
  return Math.ceil(Math.max(box, body.scrollHeight))
})()`

/**
 * Whether anything shows: text, an image, a drawing or a control, or a box CSS paints (a
 * background, a border, a shadow), such as a sketch of colored blocks.
 */
const DRAWN = `(() => {
  const body = document.body
  if (!body) return false
  if (body.innerText.trim()) return true
  const media = 'img,svg,canvas,video,picture,input,button,textarea,select,iframe,object,embed'
  const paints = (s) => {
    const clear = (c) => !c || c === 'transparent' || /rgba?\\([^)]*,\\s*0\\)$/.test(c)
    return !clear(s.backgroundColor) || s.backgroundImage !== 'none' || s.boxShadow !== 'none' ||
      ['Top', 'Right', 'Bottom', 'Left'].some((side) =>
        parseFloat(s['border' + side + 'Width']) > 0 && s['border' + side + 'Style'] !== 'none' &&
        !clear(s['border' + side + 'Color']))
  }
  // Its own box, or one its ::before or ::after draws (text, or a painted box).
  const pseudo = (e, which) => {
    const s = getComputedStyle(e, which)
    if (s.display === 'none' || s.content === 'none' || s.content === 'normal') return false
    return paints(s) || s.content.replace(/^["']|["']$/g, '').trim() !== ''
  }
  return [body, ...body.querySelectorAll('*')].some((e) => {
    const r = e.getBoundingClientRect()
    if (!(r.width > 0 && r.height > 0)) return false
    const s = getComputedStyle(e)
    if (s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false
    return e.matches(media) || paints(s) || pseudo(e, '::before') || pseudo(e, '::after')
  })
})()`

/** The window a page is first measured in, when it has no height of its own. */
const TALL_HEIGHT = 800
/** A page as tall as a window this short too is one that fills any window. */
const PROBE_HEIGHT = 120

async function main(input: WidgetCheckInput): Promise<WidgetCheckResult> {
  let document: string
  let page = false
  if (input.file) {
    const bytes = await readFile(input.file)
    const html = bytes.toString('utf8')
    if (!looksLikeHtml(html)) throw new Error(`${input.file} is not an HTML page`)
    document = widgetPageDocument(html)
    // The thread keeps the page with its bridge: the limit is on that.
    if (Buffer.byteLength(document) > WIDGET_PAGE_MAX) throw new Error(widgetPageTooLarge())
    page = true
  } else if (input.html !== undefined) {
    document = widgetSketchDocument(input.html, { vars: {}, scheme: input.scheme ?? 'light' })
  } else throw new Error('Give a file or HTML')

  const executablePath = CHROMES.find((p) => p && existsSync(p))
  if (!executablePath) throw new Error('No Chrome on this computer to check the widget')
  await mkdir(input.out, { recursive: true })

  // Served over HTTP on a private port, under the page's rules: as the thread will serve it.
  const server = createServer((req, res) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/') return res.writeHead(404).end()
    res
      .writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // As sandboxed as in the thread: an opaque origin (no storage, no cookies), scripts
        // and, for a page, forms; a page under its rules too (a sketch's are in its document).
        'content-security-policy': page
          ? `sandbox allow-scripts allow-forms; ${WIDGET_PAGE_CSP}`
          : 'sandbox allow-scripts',
      })
      .end(document)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // The theme as the thread gives it, in the address; `?dark` makes it a new load.
  const address = (scheme: 'light' | 'dark') =>
    `${origin}/${scheme === 'dark' ? '?dark' : ''}#theme=${encodeURIComponent(JSON.stringify({ scheme, vars: {} }))}`
  const settle = async (tab: Page) => {
    await tab.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined)
    await tab.evaluate('document.fonts && document.fonts.ready').catch(() => undefined)
  }
  const scheme = input.scheme ?? 'light'
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    // Cloud computers run Chrome without its user-namespace sandbox; the page is the teammate's own.
    ...(process.platform === 'linux' ? { chromiumSandbox: false } : {}),
  })
  const errors = new Set<string>()
  const warnings = new Set<string>()
  const shots: WidgetShot[] = []
  try {
    for (const width of input.widths) {
      const tab = await browser.newPage({
        viewport: { width, height: input.height ?? TALL_HEIGHT },
        colorScheme: scheme,
      })
      tab.on('pageerror', (e) => errors.add(`script error: ${e.message}`))
      tab.on('console', (m) => {
        if (m.type() !== 'error') return
        const text = m.text()
        // What the rules blocked works here only as it will in the thread: not at all.
        if (/Content Security Policy|Refused to/i.test(text))
          errors.add(`blocked in the thread: ${text.slice(0, 300)}`)
        else warnings.add(`console: ${text.slice(0, 300)}`)
      })
      tab.on('requestfailed', (r) => {
        if (r.url() === `${origin}/favicon.ico`) return
        warnings.add(`failed to load ${r.url().slice(0, 200)}: ${r.failure()?.errorText}`)
      })
      // A page that sends itself elsewhere: stopped in the thread (its shell), and here.
      let away: string | undefined
      await tab.route(
        (url) => url.origin !== origin,
        (route) => {
          const request = route.request()
          // Scripts, styles and fonts from public CDNs still load, as in the thread.
          if (!request.isNavigationRequest() || request.frame() !== tab.mainFrame())
            return route.continue()
          away ??= request.url()
          return route.abort('blockedbyclient')
        },
      )
      await tab.goto(address(scheme), { waitUntil: 'load', timeout: 30_000 })
      await settle(tab)
      if (away) {
        errors.add(
          `the page sends itself to another address (${away.slice(0, 200)}): in the thread that is stopped, and the visual replaced with a notice`,
        )
        await tab.close()
        break
      }
      if (!((await tab.evaluate(DRAWN)) as boolean)) {
        // A page that draws nothing is refused; for a sketch, which may draw in ways this
        // cannot see, it is only a warning.
        if (!page) warnings.add('nothing seems to show in it: look at the screenshot')
        else {
          errors.add('the page is empty: nothing shows in it')
          await tab.close()
          break
        }
      }
      let height = input.height
      if (!height) {
        height = (await tab.evaluate(MEASURE)) as number
        // As tall as the window: either it grows to fill it (min-h-screen), and is as tall as
        // its content in a short one, or it is the window's height whatever the window (100vh,
        // h-screen, height: 100%), and its frame would only ever be as tall as it starts.
        const fills = height >= TALL_HEIGHT - 2
        if (fills) {
          await tab.setViewportSize({ width, height: PROBE_HEIGHT })
          await tab.waitForTimeout(150)
          height = (await tab.evaluate(MEASURE)) as number
        }
        if (page && fills && height <= PROBE_HEIGHT + 2) {
          errors.add(
            "the page is as tall as the window it is in (100vh, h-screen or height: 100% on its root), so its frame can't size to it: pass height, the height it is made for, e.g. 800",
          )
          await tab.close()
          break
        }
        height = Math.max(height, 1)
      }
      const shown = Math.min(height, input.height ? height : WIDGET_HEIGHT_MAX)
      await tab.setViewportSize({ width, height: shown })
      await tab.waitForTimeout(150)
      const format = input.format ?? 'png'
      const file = join(input.out, `${input.name}-${width}.${format === 'jpeg' ? 'jpg' : 'png'}`)
      await tab.screenshot({
        path: file,
        type: format,
        ...(format === 'jpeg' ? { quality: 80 } : {}),
      })
      let dark: string | undefined
      if (input.darkShot && scheme === 'light') {
        // Loaded anew in dark mode, at the same size; kept only when it looks different.
        await tab.emulateMedia({ colorScheme: 'dark' })
        await tab.goto(address('dark'), { waitUntil: 'load', timeout: 30_000 })
        await settle(tab)
        await tab.waitForTimeout(150)
        const darkFile = file.replace(/(\.\w+)$/, '-dark$1')
        const bytes = await tab.screenshot({
          path: darkFile,
          type: format,
          ...(format === 'jpeg' ? { quality: 80 } : {}),
        })
        if (!bytes.equals(await readFile(file))) dark = darkFile
        else await rm(darkFile, { force: true })
      }
      shots.push({ width, height, file, ...(dark ? { dark } : {}) })
      await tab.close()
    }
  } finally {
    await browser.close()
    server.close()
  }
  return {
    errors: [...errors].slice(0, 20),
    warnings: [...warnings].slice(0, 20),
    shots,
  }
}

const raw = process.argv[2]
if (raw) {
  main(JSON.parse(raw) as WidgetCheckInput).then(
    (result) => process.stdout.write(JSON.stringify(result)),
    (error: unknown) => {
      process.stderr.write(error instanceof Error ? error.message : String(error))
      process.exit(1)
    },
  )
}
