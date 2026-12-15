// Scripts an app loads from a CDN (docs/apps.md, "A changed app asks again"), pinned when it is
// saved: an app's page may run only scripts from its own address, so that the code that runs is
// the files whose hash a person allowed an account with. A `<script src="https://…">` would be
// refused there; `save_app` downloads it instead, checks it against its `integrity` when it has
// one, saves it in the app's `_pinned/` folder and points the tag there. The script is then one
// of the app's files: a CDN that changes it later, or a version tag that moves, changes nothing
// the app runs. A script that cannot be pinned stays as it was (refused when the page opens, as
// before), and the teammate hears why.
import { createHash } from 'node:crypto'

/** Where pinned scripts go, at the top of the app's folder. */
export const PINNED_FOLDER = '_pinned'
/** A script larger than this is not pinned: an app is a page, not a bundle of libraries. */
export const PINNED_SCRIPT_MAX = 5 * 1024 * 1024
/** Scripts one save pins, at most, and their bytes in all. */
export const PINNED_SCRIPTS_MAX = 20
export const PINNED_TOTAL_MAX = 20 * 1024 * 1024
/**
 * A page larger than this is not looked at, and the pages rewritten keep this much in all: a save
 * holds what it rewrites until it is sent, and one page at a time of the rest.
 */
export const PAGE_SCAN_MAX = 2 * 1024 * 1024
export const PAGES_REWRITTEN_MAX = 20 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

export type PinnedScript = { url: string; file: string }
export type UnpinnedScript = { url: string; why: string }

export type Pinning = {
  /** The pages whose tags now point to pinned scripts, as they are to be saved. */
  pages: Map<string, string>
  /** The pinned scripts, by their path in the app's folder. */
  files: Map<string, Buffer>
  pinned: PinnedScript[]
  unpinned: UnpinnedScript[]
  /** Pages not looked at, with why. */
  unscanned: { file: string; why: string }[]
  /**
   * The app's own files its pages load as scripts (`src` relative to them, as paths in its
   * folder), pins included; complete only when every page was looked at (`unscanned` empty).
   */
  loaded: Set<string>
}

/** A page of the app: its text as it is now, or how to read it. */
export type Page = { file: string; html: string } | { file: string; read: () => Promise<Buffer> }

type Fetch = (url: string, init: { signal: AbortSignal; redirect: 'manual' }) => Promise<Response>

/**
 * The public CDNs scripts are pinned from, and the only addresses this asks, redirects included:
 * the runner sits outside the threads' own networks (thread-net.ts), so an address a page names
 * must never reach this computer's or a thread's services.
 */
export const PINNED_HOSTS: readonly string[] = [
  'cdn.jsdelivr.net',
  'fastly.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'esm.sh',
  'ga.jspm.io',
  'cdn.skypack.dev',
  'code.jquery.com',
  'ajax.googleapis.com',
  'cdn.tailwindcss.com',
  'd3js.org',
  'cdn.plot.ly',
]
const REDIRECTS_MAX = 5
const fromCdn = (url: URL) =>
  url.protocol === 'https:' && url.port === '' && PINNED_HOSTS.includes(url.hostname.toLowerCase())

/** A file `pinScripts` names (pinnedName): written once, never with other bytes. */
export const isPin = (file: string) => /^_pinned\/[0-9a-f]{16}-[^/]+\.m?js$/.test(file)

/** The pages of an app: its HTML files. */
export const isPage = (file: string) => /\.html?$/i.test(file)

/**
 * Elements whose content is text, not markup (as an HTML parser reads it, scripts enabled): a
 * `<script>` written there is not a tag, and is left as it is.
 */
const RAW_TEXT = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
])

/**
 * The `<script …>` start tags of a page, as an HTML parser finds them: outside comments and the
 * text of elements such as `<textarea>`, never a custom element named `script-…`. Each with where
 * it starts and ends and the text of its attributes.
 */
export function* scriptTags(
  html: string,
): Generator<{ start: number; end: number; attributes: string }> {
  const lower = html.toLowerCase()
  const length = html.length
  let at = 0
  while (at < length) {
    const open = html.indexOf('<', at)
    if (open < 0) return
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4)
      at = close < 0 ? length : close + 3
      continue
    }
    // Text in an SVG or MathML section, shown as it is.
    if (html.startsWith('<![CDATA[', open)) {
      const close = html.indexOf(']]>', open + 9)
      at = close < 0 ? length : close + 3
      continue
    }
    const name = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(open, open + 100))?.[1]?.toLowerCase()
    if (!name) {
      at = open + 1
      continue
    }
    // The tag's end: its `>`, outside quoted values.
    let end = open + 1 + name.length
    let quote: string | null = null
    for (; end < length; end++) {
      const c = html[end]!
      if (quote) {
        if (c === quote) quote = null
      } else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    if (end >= length) return
    if (name === 'script')
      yield {
        start: open,
        end: end + 1,
        attributes: html.slice(open + 1 + name.length, end).replace(/\/\s*$/, ''),
      }
    if (name === 'plaintext') return
    at = end + 1
    if (RAW_TEXT.has(name)) {
      // Its text runs to its own end tag: `</name` then a space, `/` or `>`.
      const closing = new RegExp(`</${name}[\\s/>]`, 'g')
      closing.lastIndex = at
      const close = closing.exec(lower)
      at = close ? close.index : length
    }
  }
}

/** One attribute of a tag: its name and its value, quoted or not. */
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

type Attribute = { name: string; value: string | undefined; raw: string }

function attributesOf(text: string): Attribute[] {
  const out: Attribute[] = []
  for (const m of text.matchAll(ATTRIBUTE))
    out.push({ name: m[1]!.toLowerCase(), value: m[2] ?? m[3] ?? m[4], raw: m[0] })
  return out
}

const decode = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

const escape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** The https address a tag's `src` names, when it is outside the app (`//cdn…` too). */
function externalUrl(src: string): URL | 'insecure' | undefined {
  const value = decode(src).trim()
  const absolute = value.startsWith('//') ? `https:${value}` : value
  if (/^http:/i.test(absolute)) return 'insecure'
  if (!/^https:\/\//i.test(absolute)) return undefined
  try {
    return new URL(absolute)
  } catch {
    return undefined
  }
}

/**
 * Whether bytes match an `integrity` attribute, as a browser checks it: by the strongest
 * algorithm it names, any of its hashes. Undefined when it names none a browser knows.
 */
export function matchesIntegrity(bytes: Buffer, integrity: string): boolean | undefined {
  const known = ['sha512', 'sha384', 'sha256'] as const
  const hashes = integrity
    .trim()
    .split(/\s+/)
    .map((token) => /^(sha256|sha384|sha512)-([A-Za-z0-9+/=_-]+)(?:\?.*)?$/i.exec(token))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ algorithm: m[1]!.toLowerCase(), digest: m[2]! }))
  const strongest = known.find((a) => hashes.some((h) => h.algorithm === a))
  if (!strongest) return undefined
  const actual = createHash(strongest).update(bytes).digest('base64')
  // Base64 or base64url, padded or not.
  const normal = (d: string) => d.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  return hashes.some((h) => h.algorithm === strongest && normal(h.digest) === normal(actual))
}

/** Space, or comments, between a module's words. */
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*`
/**
 * A module that imports other files: pinned alone, its imports would be refused. Text that only
 * looks like an import (in a string) counts too: such a module is left as it was, never pinned
 * broken.
 */
const IMPORTS = new RegExp(
  String.raw`(?:^|[^\w$.])(?:import${GAP}(?:[\w$*{}\s,]+?${GAP}from${GAP})?|export${GAP}[\w$*{}\s,]*?${GAP}from${GAP}|import${GAP}\(${GAP})["'\x60]`,
)

/**
 * A pinned script's name: its content's hash, then its own name, as a script, cut to fit in
 * `max` characters (the library takes paths of up to 500); undefined when even the hash does not.
 * By content, a pin is never written over with other bytes: a page saved before keeps loading
 * what it was saved with, whatever its CDN sends later or another save pins.
 */
function pinnedName(url: URL, bytes: Buffer, module: boolean, max: number) {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const last = url.pathname.split('/').filter(Boolean).pop() ?? ''
  let named = last
  try {
    named = decodeURIComponent(last)
  } catch {
    // Kept as it is: only a name.
  }
  const clean =
    (named || url.hostname)
      .replace(/[^\w.-]+/g, '-')
      .replace(/^[.-]+/, '')
      .replace(/\.m?js$/i, '') || 'script'
  const extension = /\.mjs$/i.test(named) || (module && !/\.js$/i.test(named)) ? '.mjs' : '.js'
  const prefix = `${PINNED_FOLDER}/${hash}-`
  const room = Math.min(60, max - prefix.length - extension.length)
  if (room < 1) return undefined
  return `${prefix}${clean.slice(0, room).replace(/[.-]+$/, '') || 'script'}${extension}`
}

/**
 * The file of the app a page's relative `src` names, as a path in its folder; undefined for an
 * address elsewhere (another origin, `/…`, a `data:` one) or above the folder.
 */
function ownFile(page: string, src: string) {
  const value = decode(src)
    .trim()
    .replace(/[?#].*$/, '')
  if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('/')) return undefined
  let path: string
  try {
    path = decodeURIComponent(value)
  } catch {
    path = value
  }
  const parts: string[] = page.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!parts.length) return undefined
      parts.pop()
    } else parts.push(part)
  }
  return parts.join('/') || undefined
}

/** A path relative to a page of the app, to a file at the top of its folder. */
const fromPage = (page: string, file: string) => '../'.repeat(page.split('/').length - 1) + file

type Fetched = { bytes: Buffer } | { why: string }

async function download(url: URL, fetcher: Fetch, left: number): Promise<Fetched> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  let response: Response | undefined
  let at = url
  // Redirects followed here, each checked: only the CDNs are ever asked.
  for (let hop = 0; ; hop++) {
    if (!fromCdn(at))
      return {
        why:
          hop === 0
            ? `scripts are pinned only from ${PINNED_HOSTS.join(', ')}`
            : `its address sent it on to ${at.origin}, not one of the CDNs scripts are pinned from`,
      }
    try {
      response = await fetcher(at.href, { signal, redirect: 'manual' })
    } catch (error) {
      return {
        why: `it could not be downloaded (${error instanceof Error ? error.message : String(error)})`,
      }
    }
    const location = response.headers.get('location')
    if (response.status < 300 || response.status > 399 || location === null) break
    await response.body?.cancel().catch(() => undefined)
    if (hop >= REDIRECTS_MAX) return { why: 'its address sent it on too many times' }
    try {
      at = new URL(location, at)
    } catch {
      return { why: 'its address sent it on to an address that is not one' }
    }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return { why: `its address answered ${response.status}` }
  }
  const type = response.headers.get('content-type') ?? ''
  if (/text\/html|application\/xhtml/i.test(type)) {
    await response.body?.cancel().catch(() => undefined)
    return { why: 'its address answered a web page, not a script' }
  }
  const limit = Math.min(PINNED_SCRIPT_MAX, left)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined)
    return { why: `it is larger than ${Math.round(limit / 1024 / 1024)} MB` }
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    if (response.body)
      for await (const chunk of response.body) {
        size += chunk.byteLength
        // Leaving the loop cancels the download.
        if (size > limit) return { why: `it is larger than ${Math.round(limit / 1024 / 1024)} MB` }
        chunks.push(Buffer.from(chunk))
      }
  } catch (error) {
    return {
      why: `it could not be downloaded (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  return { bytes: Buffer.concat(chunks) }
}

/**
 * Pin the CDN scripts of an app's pages: each `<script src="https://…">` downloaded once, checked,
 * and its tag pointed to its copy in `_pinned/` (`data-pinned-from` keeps where it came from; its
 * `integrity`, checked here, and `crossorigin` go, since the copy is one of the app's own files).
 */
export async function pinScripts(
  pages: readonly Page[],
  options: {
    fetch?: Fetch | undefined
    /** The longest path a pinned script may have in the app's folder. */
    pathMax?: number
  } = {},
): Promise<Pinning> {
  const fetcher = options.fetch ?? fetch
  const pathMax = options.pathMax ?? Infinity
  const result: Pinning = {
    pages: new Map(),
    files: new Map(),
    pinned: [],
    unpinned: [],
    unscanned: [],
    loaded: new Set(),
  }
  // One download an address, whichever pages and tags load it; one outcome a tag's kind of check.
  const downloads = new Map<string, Promise<Fetched>>()
  const outcomes = new Map<string, { file: string } | { why: string }>()
  let total = 0
  const decide = async (
    url: URL,
    integrity: string | undefined,
    module: boolean,
  ): Promise<{ file: string } | { why: string }> => {
    if (integrity !== undefined && matchesIntegrity(Buffer.alloc(0), integrity) === undefined)
      return { why: 'its integrity attribute names no sha256, sha384 or sha512 hash' }
    let download_ = downloads.get(url.href)
    if (!download_) {
      if (downloads.size >= PINNED_SCRIPTS_MAX)
        return { why: `an app pins up to ${PINNED_SCRIPTS_MAX} scripts` }
      download_ = download(url, fetcher, PINNED_TOTAL_MAX - total).then((fetched) => {
        if ('bytes' in fetched) total += fetched.bytes.byteLength
        return fetched
      })
      downloads.set(url.href, download_)
    }
    const fetched = await download_
    if ('why' in fetched) return fetched
    if (integrity !== undefined && !matchesIntegrity(fetched.bytes, integrity))
      return { why: 'what its address sends does not match its integrity attribute' }
    if (module && IMPORTS.test(fetched.bytes.toString('utf8')))
      return {
        why:
          'it is a module that imports other files, which would not load: use a build in one ' +
          'file (a UMD or IIFE script, or a bundled module)',
      }
    const file = pinnedName(url, fetched.bytes, module, pathMax)
    if (!file) return { why: "the app's library path is too long to hold a pinned script" }
    result.files.set(file, fetched.bytes)
    return { file }
  }
  const pin = async (url: URL, integrity: string | undefined, module: boolean) => {
    const key = `${module ? 'module' : 'classic'} ${integrity ?? ''} ${url.href}`
    const known = outcomes.get(key)
    if (known) return known
    const outcome = await decide(url, integrity, module)
    outcomes.set(key, outcome)
    if ('file' in outcome) {
      if (!result.pinned.some((p) => p.file === outcome.file))
        result.pinned.push({ url: url.href, file: outcome.file })
    } else if (!result.unpinned.some((u) => u.url === url.href && u.why === outcome.why))
      result.unpinned.push({ url: url.href, why: outcome.why })
    return outcome
  }

  let rewritten = 0
  const used = new Set<string>()
  for (const page of pages) {
    let html: string
    if ('html' in page) html = page.html
    else {
      // One page at a time: those it leaves as they are are not kept.
      const bytes = await page.read()
      if (bytes.byteLength > PAGE_SCAN_MAX) {
        if (bytes.includes('<script') || bytes.includes('<SCRIPT'))
          result.unscanned.push({
            file: page.file,
            why: `larger than ${PAGE_SCAN_MAX / 1024 / 1024} MB, its scripts were not looked at`,
          })
        continue
      }
      html = bytes.toString('utf8')
    }
    if (!/<script/i.test(html)) continue
    const edits: { start: number; end: number; text: string; file: string }[] = []
    for (const tag of scriptTags(html)) {
      const attributes = attributesOf(tag.attributes)
      const src = attributes.find((a) => a.name === 'src')
      if (src?.value === undefined) continue
      const url = externalUrl(src.value)
      if (url === undefined) {
        const own = ownFile(page.file, src.value)
        if (own) result.loaded.add(own)
        continue
      }
      if (url === 'insecure') {
        const href = decode(src.value).trim()
        if (!result.unpinned.some((u) => u.url === href))
          result.unpinned.push({ url: href, why: 'it is not served over https' })
        continue
      }
      const type = attributes
        .find((a) => a.name === 'type')
        ?.value?.trim()
        .toLowerCase()
      const module = type === 'module'
      // Not a script a browser runs (a template, JSON, an import map): left as it is.
      if (type && !module && !/^(text|application)\/(java|ecma)script$/.test(type)) continue
      const integrity = attributes.find((a) => a.name === 'integrity')?.value
      const outcome = await pin(
        url,
        integrity === undefined ? undefined : decode(integrity),
        module,
      )
      if (!('file' in outcome)) continue
      const kept = attributes
        .filter((a) => !['src', 'integrity', 'crossorigin', 'data-pinned-from'].includes(a.name))
        .map((a) => a.raw)
      const text = `<script src="${escape(fromPage(page.file, outcome.file))}" data-pinned-from="${escape(url.href)}"${kept.length ? ` ${kept.join(' ')}` : ''}>`
      edits.push({ start: tag.start, end: tag.end, text, file: outcome.file })
    }
    if (!edits.length) continue
    if (rewritten + html.length > PAGES_REWRITTEN_MAX) {
      result.unscanned.push({
        file: page.file,
        why: `its pages to rewrite pass ${PAGES_REWRITTEN_MAX / 1024 / 1024} MB, so it was left as it was`,
      })
      continue
    }
    let out = html
    for (const edit of edits.reverse())
      out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
    rewritten += out.length
    result.pages.set(page.file, out)
    for (const edit of edits) {
      used.add(edit.file)
      result.loaded.add(edit.file)
    }
  }
  // Only the scripts a rewritten page loads: none for a page left as it was.
  for (const file of [...result.files.keys()]) if (!used.has(file)) result.files.delete(file)
  result.pinned = result.pinned.filter((p) => used.has(p.file))
  return result
}
