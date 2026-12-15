// Widgets a teammate shows in a thread (show_widget, docs/widgets.md). Two kinds:
// - a sketch: HTML written in the call (`html`, events.ts's Widget), framed by the dashboard
//   from the event itself (srcdoc);
// - a page: a whole HTML file on the teammate's computer (`path`), up to 25 MB, such as a
//   bundle of a repository's real components. The runner checks it in Chrome, then uploads it
//   with a screenshot as the thread's own files (never the library); the call's result names
//   them, and the dashboard frames the page live from the sandbox origin (DESIGN_URL).
import { z } from 'zod'
import { ATTACHMENT_MAX } from './attachments.js'
import { addToHead } from './design.js'
import { Widget } from './events.js'

/** A page's file, at most: a thread's file. */
export const WIDGET_PAGE_MAX = ATTACHMENT_MAX

/** Taller than this, a widget's frame scrolls. */
export const WIDGET_HEIGHT_MAX = 1600

/** The width a page with none of its own is checked at: about the thread's column. */
export const WIDGET_COLUMN_WIDTH = 720

export const WidgetPage = z.object({
  title: z.string().min(1).max(120),
  /** The HTML file on the teammate's computer, from its working folder or absolute. */
  path: z.string().trim().min(1).max(1000),
  /** The width it is made for (a 1280px screen): scaled down to the column when wider. */
  width: z.number().int().min(320).max(2560).optional(),
  /** Its height at that width, for a page that fills the window (100vh, h-screen). */
  height: z.number().int().min(100).max(2400).optional(),
})
export type WidgetPage = z.infer<typeof WidgetPage>

/** What show_widget takes: a sketch (`html`) or a page (`path`), never both. */
export const ShowWidget = z.union([Widget.strict(), WidgetPage.strict()])
export type ShowWidget = z.infer<typeof ShowWidget>

/** A page shown, as the call's result names it. */
export type WidgetPageRef = {
  /** The page's file, a thread attachment. */
  page: string
  /** Its screenshot, shown until the page is in view. */
  shot?: string
  /** Its screenshot in dark mode, when it looks different in it. */
  shotDark?: string
  width?: number
  /** Its height at its width, as checked. */
  height?: number
}

/** The call's result: the ids and sizes the runner returned (`widgetPage`, `widgetShot`…). */
export function widgetPageRef(output: string): WidgetPageRef | null {
  const id = (key: string) =>
    new RegExp(`"${key}"\\s*:\\s*"([A-Za-z0-9_-]{1,64})"`).exec(output)?.[1]
  const size = (key: string) => {
    const found = new RegExp(`"${key}"\\s*:\\s*(\\d{1,5})`).exec(output)?.[1]
    return found ? Number(found) : undefined
  }
  const page = id('widgetPage')
  if (!page) return null
  const shot = id('widgetShot')
  const shotDark = id('widgetShotDark')
  const width = size('widgetWidth')
  const height = size('widgetHeight')
  return {
    page,
    ...(shot ? { shot } : {}),
    ...(shotDark ? { shotDark } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
  }
}

/** Fonts a widget may load besides Google Fonts. */
const FONT_HOSTS = ['https://api.fontshare.com', 'https://cdn.fontshare.com']
const SCRIPT_CDNS = [
  'https://cdn.jsdelivr.net',
  'https://cdnjs.cloudflare.com',
  'https://unpkg.com',
  'https://esm.sh',
]

/**
 * What a page may do: run its own scripts and scripts from public CDNs, load styles and fonts
 * from Google Fonts, Fontshare and jsDelivr, and nothing else. No network requests, images only
 * from the page itself (data: and blob: URLs), no forms sent, no frames. The API adds `sandbox`
 * and `frame-ancestors`; the runner's check runs the page under the same rules.
 */
export const WIDGET_PAGE_CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' blob: ${SCRIPT_CDNS.join(' ')}`,
  `style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net ${FONT_HOSTS[0]}`,
  `font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net ${FONT_HOSTS.join(' ')}`,
  'img-src data: blob:',
  'media-src data: blob:',
  'connect-src data: blob:',
  'worker-src blob:',
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/** A sketch's rules, as its frame's meta tag sets them. */
export const WIDGET_SKETCH_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com data:',
  'img-src data: blob:',
  "connect-src 'none'",
].join('; ')

/**
 * Shared by both bridges: errors, height and links. A link to another site opens in a new tab
 * through the dashboard (the frame may open none itself); the page's own links do nothing, but
 * for anchors within it.
 */
const BRIDGE_COMMON = String.raw`
  var root = document.documentElement
  var post = function (message) {
    message.source = 'brigade-widget'
    parent.postMessage(message, '*')
  }
  var failed = false
  var fail = function (message) {
    if (failed) return
    failed = true
    post({ type: 'error', message: String(message).slice(0, 300) })
  }
  addEventListener('error', function (event) { fail(event.message || 'Script error') })
  addEventListener('unhandledrejection', function (event) {
    fail((event.reason && event.reason.message) || event.reason || 'Unhandled rejection')
  })
  var last = -1
  var report = function (height) {
    if (height === last) return
    last = height
    post({ type: 'height', height: height })
  }
  addEventListener('click', function (event) {
    if (event.defaultPrevented || !event.target || !event.target.closest) return
    var link = event.target.closest('a[href]')
    if (!link) return
    var href = link.getAttribute('href') || ''
    if (href.charAt(0) === '#') return
    var url
    try { url = new URL(href, location.href) } catch (error) { return }
    event.preventDefault()
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== location.origin)
      post({ type: 'open', url: url.href })
  })
`

/**
 * Runs in a sketch's frame, before its HTML: the dashboard's theme variables come with each
 * change, and the body's height is measured (the frame's document sets it to flow-root).
 */
export const WIDGET_SKETCH_BRIDGE = String.raw`(function () {${BRIDGE_COMMON}
  var measure = function () { report(Math.ceil(document.body.getBoundingClientRect().height)) }
  addEventListener('DOMContentLoaded', function () {
    new ResizeObserver(measure).observe(document.body)
    measure()
  })
  addEventListener('message', function (event) {
    var data = event.data
    if (event.source !== parent || !data || data.source !== 'brigade-dashboard' || data.type !== 'theme') return
    for (var name in data.vars) root.style.setProperty(name, data.vars[name])
    root.style.colorScheme = data.scheme
    dispatchEvent(new Event('themechange'))
  })
})()`

/**
 * Put first in a page's <head> by the runner. A page keeps its own look: the dashboard's theme
 * is only offered, as \`window.brigadeTheme\` ({ scheme, vars }) and the html element's
 * data-brigade-scheme, with a \`brigadetheme\` event on each change. It comes in the address's
 * fragment (#theme=<JSON>) at load, then by message. Its height is the body's, margins and
 * overflow included.
 */
export const WIDGET_PAGE_BRIDGE = String.raw`(function () {${BRIDGE_COMMON}
  var setTheme = function (theme) {
    if (!theme || typeof theme !== 'object') return
    window.brigadeTheme = { scheme: theme.scheme === 'dark' ? 'dark' : 'light', vars: theme.vars || {} }
    root.setAttribute('data-brigade-scheme', window.brigadeTheme.scheme)
    dispatchEvent(new Event('brigadetheme'))
  }
  try {
    var given = /(?:^#|&)theme=([^&]*)/.exec(location.hash)
    if (given) setTheme(JSON.parse(decodeURIComponent(given[1])))
  } catch (error) {}
  var measure = function () {
    var body = document.body
    if (!body) return
    var style = getComputedStyle(body)
    var box = body.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom)
    report(Math.ceil(Math.max(box, body.scrollHeight)))
  }
  var start = function () {
    var observer = new ResizeObserver(measure)
    observer.observe(document.body)
    observer.observe(root)
    measure()
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', start)
  else start()
  addEventListener('message', function (event) {
    var data = event.data
    if (event.source !== parent || !data || data.source !== 'brigade-dashboard' || data.type !== 'theme') return
    setTheme(data)
  })
})()`

/** The dashboard's theme, as a widget gets it. */
export type WidgetTheme = { vars: Record<string, string>; scheme: string }

/** A value from the dashboard's own stylesheet, made safe to put in a <style>. */
const cssValue = (value: string) => value.replace(/[<>{};]/g, '')

/**
 * A sketch's whole document: its rules, the theme's fonts and variables, the bridge, then its
 * HTML as the body. The dashboard frames it (srcdoc); the runner's check opens the same.
 */
export function widgetSketchDocument(html: string, theme: WidgetTheme, fontHrefs: string[] = []) {
  const vars = Object.entries(theme.vars)
    .map(([name, value]) => `${name}: ${cssValue(value)};`)
    .join(' ')
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${WIDGET_SKETCH_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    fontHrefs.map((href) => `<link rel="stylesheet" href="${href}">`).join('') +
    `<style>:root { ${vars} color-scheme: ${cssValue(theme.scheme)}; }` +
    // flow-root: a first or last child's margin stays inside the body, which is what is measured.
    ' html { font-size: 16px; }' +
    ' body { display: flow-root; margin: 0; background: transparent; color: var(--foreground);' +
    ' font: 14px/1.5 var(--font-sans); -webkit-font-smoothing: antialiased; }</style>' +
    `<script>${WIDGET_SKETCH_BRIDGE}</script>` +
    `</head><body>${html}</body></html>`
  )
}

/** Whether a file looks like a web page, from its first bytes. */
export const looksLikeHtml = (head: string) =>
  /<(!doctype\s+html|html|head|body)[\s>]/i.test(head.slice(0, 4096))

/** A page as it is uploaded and checked: its bridge first in its <head>. */
export const widgetPageDocument = (html: string) =>
  addToHead(html, `<script>${WIDGET_PAGE_BRIDGE}</script>`, { first: true })

/** The bridge's size: a page's file holds it besides the page. */
export const WIDGET_PAGE_BRIDGE_SIZE =
  new TextEncoder().encode(widgetPageDocument('<head></head>')).length - '<head></head>'.length

/** The largest page file a teammate can show: the thread keeps it with its bridge. */
export const WIDGET_PAGE_INPUT_MAX = WIDGET_PAGE_MAX - WIDGET_PAGE_BRIDGE_SIZE

/** Why a page is refused for its size. */
export const widgetPageTooLarge = () =>
  `A widget page can be up to ${WIDGET_PAGE_INPUT_MAX} bytes (about ${Math.floor((WIDGET_PAGE_INPUT_MAX / 1024 / 1024) * 100) / 100} MB): ` +
  `the thread keeps it with its ${WIDGET_PAGE_BRIDGE_SIZE}-byte bridge, up to ${WIDGET_PAGE_MAX} bytes in all. Inline less (smaller images, fewer fonts)`

/**
 * The document a page is framed in on the dashboard (WidgetPageFrame): a frame of the
 * dashboard's own, whose rules let its one child frame hold the page's address and nothing
 * else. A page that sends itself elsewhere (\`location.href = …\`, early or late) is stopped
 * before any request leaves, and its frame tells the dashboard (\`navigated\`). It passes the
 * page's messages up, and the dashboard's down. \`src\` is the page's signed address.
 */
export function widgetShellDocument(src: string, title: string) {
  const url = new URL(src)
  if (!/^https?:$/.test(url.protocol)) throw new Error('A widget page is framed from http(s)')
  // A source expression: the address without its fragment, nothing CSP would read as syntax.
  const allowed = url.origin + url.pathname + url.search
  if (/[\s;,'"<>]/.test(allowed)) throw new Error('A widget page address must be a plain URL')
  const script = `(function () {
  var frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts allow-forms')
  frame.setAttribute('referrerpolicy', 'no-referrer')
  frame.title = ${JSON.stringify(title).replace(/</g, '\\u003c')}
  frame.src = ${JSON.stringify(url.href).replace(/</g, '\\u003c')}
  var loads = 0
  var away = false
  var navigated = function () {
    if (away) return
    away = true
    parent.postMessage({ source: 'brigade-widget', type: 'navigated' }, '*')
  }
  frame.addEventListener('load', function () {
    loads += 1
    if (loads > 1) navigated()
  })
  // A page that sends itself elsewhere while it loads: its navigation is stopped by these rules
  // (a violation here), and the frame may load only once.
  document.addEventListener('securitypolicyviolation', function (event) {
    if (event.effectiveDirective === 'frame-src') navigated()
  })
  addEventListener('message', function (event) {
    var data = event.data
    if (event.source === frame.contentWindow) {
      if (away || loads > 1 || !data || data.source !== 'brigade-widget') return
      if (data.type !== 'height' && data.type !== 'error' && data.type !== 'open') return
      parent.postMessage(data, '*')
    } else if (event.source === parent && frame.contentWindow) {
      frame.contentWindow.postMessage(data, '*')
    }
  })
  document.body.appendChild(frame)
})()`
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${allowed}"><style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%;background:transparent}</style></head><body><script>${script}</script></body></html>`
}

/** A message a widget's frame sends the dashboard. */
export type WidgetMessage =
  | { type: 'height'; height: number }
  | { type: 'error'; message: string }
  | { type: 'open'; url: string }
  /** A page's shell: the page tried to go elsewhere, and was stopped. */
  | { type: 'navigated' }

/** A widget frame's message, checked; null when it is not one. */
export function widgetMessage(data: unknown): WidgetMessage | null {
  const d = data as { source?: unknown; type?: unknown } & Record<string, unknown>
  if (!d || typeof d !== 'object' || d.source !== 'brigade-widget') return null
  if (d.type === 'height' && typeof d.height === 'number' && Number.isFinite(d.height))
    return { type: 'height', height: d.height }
  if (d.type === 'error' && typeof d.message === 'string')
    return { type: 'error', message: d.message }
  if (d.type === 'navigated') return { type: 'navigated' }
  if (d.type === 'open' && typeof d.url === 'string') {
    try {
      const url = new URL(d.url)
      if (url.protocol === 'https:' || url.protocol === 'http:')
        return { type: 'open', url: url.href }
    } catch {
      // Not an address.
    }
  }
  return null
}
