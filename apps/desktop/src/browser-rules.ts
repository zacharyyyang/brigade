// The browser tabs' rules (browser.ts), apart from Electron so tests read them: where a tab's
// rectangle goes in the window, which addresses load in a tab and which go to another app,
// which tab gives way when too many are live, what sites may use, and the keys a tab takes.
import type { BrowserRect } from './browser-types.js'

/** Tabs kept live at once: past that, the one shown longest ago and hidden now is let go. */
export const MAX_LIVE = 6

/** A tab's id, as the dashboard picks it ("browser:abc123"). */
export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w:.-]{1,100}$/.test(value)
}

/** A rectangle from the page: finite numbers, nothing negative in its size. */
export function validRect(value: unknown): BrowserRect | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { x, y, width, height } = value as Record<string, unknown>
  const all = [x, y, width, height]
  if (!all.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e6))
    return undefined
  if ((width as number) < 0 || (height as number) < 0) return undefined
  return { x: x as number, y: y as number, width: width as number, height: height as number }
}

/**
 * Where a rectangle of the dashboard's page (its CSS pixels) lies in the window: from the page
 * view's place in it and the page's zoom, rounded to whole pixels, kept inside the page's view.
 * Undefined when nothing of it is left to show.
 */
export function viewBounds(
  rect: BrowserRect,
  page: BrowserRect,
  zoom: number,
): BrowserRect | undefined {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const left = Math.max(page.x, page.x + rect.x * z)
  const top = Math.max(page.y, page.y + rect.y * z)
  const right = Math.min(page.x + page.width, page.x + (rect.x + rect.width) * z)
  const bottom = Math.min(page.y + page.height, page.y + (rect.y + rect.height) * z)
  const x = Math.round(left)
  const y = Math.round(top)
  const width = Math.round(right) - x
  const height = Math.round(bottom) - y
  return width > 0 && height > 0 ? { x, y, width, height } : undefined
}

/** An address the dashboard asks a tab to load: a website, or a blank page. */
export function tabUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return undefined
  if (value === 'about:blank') return value
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

/** Schemes never opened from a tab, in it or in another app: the computer's files, scripts,
 * Brigade's own links, the browser's insides, and Windows' handlers that run programs. */
const NEVER = new Set([
  'file:',
  'javascript:',
  'vbscript:',
  'brigade:',
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'chrome-search:',
  'devtools:',
  'view-source:',
  'filesystem:',
  'about:',
  'data:',
  'blob:',
  'jar:',
  'shell:',
  'search:',
  'search-ms:',
  'res:',
  'mk:',
  'its:',
  'hcp:',
  'smb:',
  'cifs:',
  'nfs:',
  'afp:',
])

/** Opened in their app at once: writing an email, calling a number. */
const DIRECT = new Set(['mailto:', 'tel:'])

/**
 * What happens to an address a tab's page goes to: `view`, it loads in the tab; `open`, in the
 * app that handles it (mailto:, tel:); `ask`, in that app once the person says yes (zoommtg:,
 * slack:); `blocked`, nowhere.
 */
export type Destination = 'view' | 'open' | 'ask' | 'blocked'

export function destination(raw: string, mainFrame: boolean): Destination {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'blocked'
  }
  const scheme = url.protocol.toLowerCase()
  if (scheme === 'http:' || scheme === 'https:') return 'view'
  if (raw === 'about:blank') return 'view'
  // A frame's own content: srcdoc, a frame of the page's data or blobs.
  if (!mainFrame && (raw === 'about:srcdoc' || scheme === 'data:' || scheme === 'blob:'))
    return 'view'
  // A blob the page made (a PDF it shows), on its own site.
  if (scheme === 'blob:' && /^blob:https?:\/\//i.test(raw)) return 'view'
  if (!mainFrame) return 'blocked'
  if (NEVER.has(scheme) || scheme.startsWith('ms-') || scheme.startsWith('vnd.ms-'))
    return 'blocked'
  if (!/^[a-z][a-z0-9+.-]*:$/.test(scheme)) return 'blocked'
  return DIRECT.has(scheme) ? 'open' : 'ask'
}

/** Chrome's user agent, without the tokens that make sites turn away an app (Electron's, the app's). */
export function chromeUserAgent(agent: string, appName: string) {
  const name = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return agent
    .replace(/ Electron\/\S+/g, '')
    .replace(new RegExp(` ${name}/\\S+`, 'g'), '')
    .replace(/ Brigade\/\S+/gi, '')
}

/**
 * What Chrome says of itself to sites in client hints (the Sec-CH-UA headers and
 * navigator.userAgentData), for Emulation.setUserAgentOverride: Chromium names only itself
 * there, and some sign-ins (Google's) turn a browser away that does not also say Google Chrome.
 * Only what Chrome itself sends: nothing about the computer beyond it.
 */
export function chromeHints(
  /** process.versions.chrome */
  version: string,
  platform: string,
  arch: string,
  /** The system's version, as Chrome gives it (macOS's, say). */
  platformVersion = '',
) {
  const major = version.split('.')[0] ?? version
  const names = ['Google Chrome', 'Chromium']
  return {
    brands: [
      ...names.map((brand) => ({ brand, version: major })),
      { brand: 'Not_A Brand', version: '24' },
    ],
    fullVersionList: [
      ...names.map((brand) => ({ brand, version })),
      { brand: 'Not_A Brand', version: '24.0.0.0' },
    ],
    fullVersion: version,
    platform: platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : 'Linux',
    platformVersion,
    architecture: arch.startsWith('arm') ? 'arm' : 'x86',
    bitness: arch === 'ia32' || arch === 'arm' ? '32' : '64',
    model: '',
    mobile: false,
    wow64: false,
  }
}

/** The live tabs to let go, the one shown longest ago first: never one in view, nor `keep`. */
export function toDiscard(
  views: { id: string; visible: boolean; shownAt: number }[],
  keep?: string,
  max = MAX_LIVE,
): string[] {
  if (views.length <= max) return []
  return views
    .filter((v) => !v.visible && v.id !== keep)
    .sort((a, b) => a.shownAt - b.shownAt)
    .slice(0, views.length - max)
    .map((v) => v.id)
}

/** What a site may use: at once, once the person says yes, or never. */
export type Rule = 'allow' | 'ask' | 'deny'

const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write'])
const ASKED = new Set(['media', 'geolocation', 'notifications', 'midi', 'display-capture'])

export function permissionRule(permission: string): Rule {
  if (ALLOWED.has(permission)) return 'allow'
  if (ASKED.has(permission)) return 'ask'
  return 'deny'
}

/** What the person is asked about, and their answer remembered for: a camera and a
 * microphone apart, so a site that has one asks again for the other. */
export type Ask = 'camera' | 'microphone' | 'location' | 'notifications' | 'midi' | 'screen'

export function asks(permission: string, mediaTypes?: readonly string[]): Ask[] {
  switch (permission) {
    case 'media': {
      const out: Ask[] = []
      const types = mediaTypes?.length ? mediaTypes : ['video', 'audio']
      if (types.includes('video')) out.push('camera')
      if (types.includes('audio')) out.push('microphone')
      return out
    }
    case 'geolocation':
      return ['location']
    case 'notifications':
      return ['notifications']
    case 'midi':
      return ['midi']
    case 'display-capture':
      return ['screen']
    default:
      return []
  }
}

/**
 * A site's request, from what the person answered before for its origin (`remembered`): allowed
 * when they allowed all it asks for, denied once they denied any of it, else asked.
 */
export function decide(
  permission: string,
  wants: Ask[],
  remembered: (ask: Ask) => boolean | undefined,
): Rule {
  const rule = permissionRule(permission)
  if (rule !== 'ask') return rule
  if (!wants.length) return 'deny'
  const answers = wants.map(remembered)
  if (answers.some((a) => a === false)) return 'deny'
  return answers.every((a) => a === true) ? 'allow' : 'ask'
}

/**
 * A site checking what it may use (navigator.permissions, a page reading Notification.permission):
 * yes only for what it may use without asking, or the person allowed. A camera or microphone
 * check that names neither answers for either.
 */
export function check(
  permission: string,
  mediaType: string | undefined,
  remembered: (ask: Ask) => boolean | undefined,
): boolean {
  const rule = permissionRule(permission)
  if (rule !== 'ask') return rule === 'allow'
  if (permission === 'media' && (mediaType === 'video' || mediaType === 'audio'))
    return remembered(mediaType === 'video' ? 'camera' : 'microphone') === true
  const wants = asks(permission)
  if (permission === 'media') return wants.some((a) => remembered(a) === true)
  return wants.length > 0 && wants.every((a) => remembered(a) === true)
}

const PHRASES: Record<Ask, string> = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  location: 'know your location',
  notifications: 'show notifications',
  midi: 'use your MIDI devices',
  screen: 'share your screen',
}

/** "www.example.com wants to use your camera and microphone". */
export function question(host: string, wants: Ask[]) {
  const what =
    wants.includes('camera') && wants.includes('microphone')
      ? [
          'use your camera and microphone',
          ...wants.filter((a) => a !== 'camera' && a !== 'microphone').map((a) => PHRASES[a]),
        ]
      : wants.map((a) => PHRASES[a])
  return `${host || 'This page'} wants to ${what.join(' and ')}`
}

/** The keys a tab takes for itself before its page sees them. */
export type TabKey =
  'address' | 'reload' | 'hard-reload' | 'back' | 'forward' | 'find' | 'find-next' | 'find-previous'

export function tabKey(
  input: {
    type: string
    key: string
    control: boolean
    meta: boolean
    alt: boolean
    shift: boolean
  },
  platform: string,
): TabKey | undefined {
  if (input.type !== 'keyDown') return undefined
  const mac = platform === 'darwin'
  const mod = mac ? input.meta : input.control
  const other = mac ? input.control : input.meta
  const key = input.key.toLowerCase()
  if (key === 'f5') return input.shift || mod ? 'hard-reload' : 'reload'
  if (key === 'f3') return input.shift ? 'find-previous' : 'find-next'
  if (input.alt && !mod && !other && !input.shift) {
    if (key === 'arrowleft') return 'back'
    if (key === 'arrowright') return 'forward'
  }
  if (!mod || other || input.alt) return undefined
  if (key === 'l' && !input.shift) return 'address'
  if (key === 'r') return input.shift ? 'hard-reload' : 'reload'
  if (key === 'f' && !input.shift) return 'find'
  if (key === 'g') return input.shift ? 'find-previous' : 'find-next'
  if (mac && !input.shift && (key === '[' || key === ']')) return key === '[' ? 'back' : 'forward'
  return undefined
}

/** Strings a picked element's description carries, as long as they may be. */
export function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > max ? value.slice(0, max - 1) + '…' : value
}
