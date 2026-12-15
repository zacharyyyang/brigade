import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PICK_SCRIPT } from '../src/browser-pick.js'
import {
  type Ask,
  asks,
  check,
  chromeHints,
  chromeUserAgent,
  clip,
  decide,
  destination,
  permissionRule,
  question,
  tabKey,
  tabUrl,
  toDiscard,
  validId,
  validRect,
  viewBounds,
} from '../src/browser-rules.js'

const page = { x: 0, y: 32, width: 1280, height: 828 }

test("places a tab over its rectangle, in the window's pixels", () => {
  assert.deepEqual(viewBounds({ x: 600, y: 80, width: 680, height: 700 }, page, 1), {
    x: 600,
    y: 112,
    width: 680,
    height: 700,
  })
  // The page zoomed in: its CSS pixels are larger.
  assert.deepEqual(viewBounds({ x: 100, y: 10, width: 200, height: 100 }, page, 1.5), {
    x: 150,
    y: 47,
    width: 300,
    height: 150,
  })
  // Fractions round to whole pixels, edges first, so two tabs side by side never overlap.
  assert.deepEqual(viewBounds({ x: 10.4, y: 0.6, width: 99.8, height: 50.2 }, page, 1), {
    x: 10,
    y: 33,
    width: 100,
    height: 50,
  })
})

test("keeps a tab inside the page's view", () => {
  assert.deepEqual(viewBounds({ x: -50, y: -10, width: 200, height: 100 }, page, 1), {
    x: 0,
    y: 32,
    width: 150,
    height: 90,
  })
  assert.deepEqual(viewBounds({ x: 1200, y: 800, width: 400, height: 400 }, page, 1), {
    x: 1200,
    y: 832,
    width: 80,
    height: 28,
  })
  // Nothing of it left, or nothing to show: hidden.
  assert.equal(viewBounds({ x: 1300, y: 0, width: 100, height: 100 }, page, 1), undefined)
  assert.equal(viewBounds({ x: 10, y: 10, width: 0, height: 100 }, page, 1), undefined)
  assert.equal(viewBounds({ x: 10, y: 10, width: 100, height: 0.2 }, page, 1), undefined)
  // A zoom the page can't have counts as none.
  assert.deepEqual(viewBounds({ x: 0, y: 0, width: 10, height: 10 }, page, 0), {
    x: 0,
    y: 32,
    width: 10,
    height: 10,
  })
})

test('takes only rectangles and ids it can use', () => {
  assert.deepEqual(validRect({ x: 1, y: 2, width: 3, height: 4 }), {
    x: 1,
    y: 2,
    width: 3,
    height: 4,
  })
  assert.equal(validRect({ x: 1, y: 2, width: -3, height: 4 }), undefined)
  assert.equal(validRect({ x: Number.NaN, y: 2, width: 3, height: 4 }), undefined)
  assert.equal(validRect({ x: Infinity, y: 2, width: 3, height: 4 }), undefined)
  assert.equal(validRect({ x: '1', y: 2, width: 3, height: 4 }), undefined)
  assert.equal(validRect(null), undefined)
  assert.ok(validId('browser:abc123'))
  assert.ok(!validId(''))
  assert.ok(!validId('a'.repeat(101)))
  assert.ok(!validId('browser abc'))
  assert.ok(!validId(42))
})

test('loads only websites and blank pages the dashboard asks for', () => {
  assert.equal(tabUrl('https://example.com'), 'https://example.com/')
  assert.equal(tabUrl('http://localhost:3000/a?b#c'), 'http://localhost:3000/a?b#c')
  assert.equal(tabUrl('about:blank'), 'about:blank')
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'brigade://link?code=a',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'data:text/html,hi',
    'about:config',
    'mailto:a@b.c',
    'not a url',
    42,
    undefined,
    `https://example.com/${'a'.repeat(9000)}`,
  ])
    assert.equal(tabUrl(url), undefined, String(url).slice(0, 40))
})

test("sends a page's addresses where they belong", () => {
  assert.equal(destination('https://example.com/a', true), 'view')
  assert.equal(destination('http://example.com/a', false), 'view')
  assert.equal(destination('about:blank', true), 'view')
  assert.equal(destination('blob:https://example.com/0f1e', true), 'view')
  // A frame's own content, never a whole tab's.
  assert.equal(destination('about:srcdoc', false), 'view')
  assert.equal(destination('data:text/html,hi', false), 'view')
  assert.equal(destination('data:text/html,hi', true), 'blocked')
  // Other apps: an email or a call at once, anything else once the person says yes.
  assert.equal(destination('mailto:a@example.com', true), 'open')
  assert.equal(destination('tel:+33100000000', true), 'open')
  assert.equal(destination('zoommtg://zoom.us/join?confno=1', true), 'ask')
  assert.equal(destination('slack://open', true), 'ask')
  // Only from the tab's own page, not from a frame in it.
  assert.equal(destination('zoommtg://zoom.us/join', false), 'blocked')
  assert.equal(destination('mailto:a@example.com', false), 'blocked')
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'vbscript:msgbox',
    'brigade://link?code=a',
    'chrome://settings',
    'devtools://devtools',
    'view-source:https://example.com',
    'about:config',
    'ms-msdt:/id',
    'search-ms:query=x',
    'ms-officecmd:x',
    'smb://server/share',
    'not a url',
  ])
    assert.equal(destination(url, true), 'blocked', url)
})

test("passes for Chrome: no app's tokens in the user agent", () => {
  const agent =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Brigade/1.4.2 Chrome/140.0.7339.41 Electron/38.1.0 Safari/537.36'
  assert.equal(
    chromeUserAgent(agent, 'Brigade'),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36',
  )
  assert.equal(
    chromeUserAgent('A (x) brigade-desktop/0.0.0 Chrome/1 Electron/2 Safari/3', 'brigade-desktop'),
    'A (x) Chrome/1 Safari/3',
  )
})

test('lets go of the tab shown longest ago, never one in view', () => {
  const views = (n: number, visible: string[] = []) =>
    Array.from({ length: n }, (_, i) => ({
      id: `t${i}`,
      visible: visible.includes(`t${i}`),
      shownAt: i,
    }))
  assert.deepEqual(toDiscard(views(6)), [])
  assert.deepEqual(toDiscard(views(7), 't6'), ['t0'])
  // t0 shows: the next one shown longest ago goes.
  assert.deepEqual(toDiscard(views(7, ['t0', 't6']), 't6'), ['t1'])
  // Shown again lately: the order follows when, not which came first.
  const reshown = views(7).map((v) => (v.id === 't0' ? { ...v, shownAt: 10 } : v))
  assert.deepEqual(toDiscard(reshown, 't6'), ['t1'])
  assert.deepEqual(toDiscard(views(9), 't8'), ['t0', 't1', 't2'])
  // All in view: none goes.
  assert.deepEqual(toDiscard(views(7, ['t0', 't1', 't2', 't3', 't4', 't5', 't6']), 't6'), [])
  // The tab just shown never goes, even hidden.
  assert.deepEqual(
    toDiscard(
      views(7).map((v) => ({ ...v, shownAt: 0 })),
      't0',
    ),
    ['t1'],
  )
})

test('decides what a site may use', () => {
  assert.equal(permissionRule('fullscreen'), 'allow')
  assert.equal(permissionRule('clipboard-sanitized-write'), 'allow')
  for (const p of ['media', 'geolocation', 'notifications', 'midi', 'display-capture'])
    assert.equal(permissionRule(p), 'ask', p)
  for (const p of ['clipboard-read', 'midiSysex', 'usb', 'hid', 'serial', 'pointerLock', 'unknown'])
    assert.equal(permissionRule(p), 'deny', p)

  assert.deepEqual(asks('media', ['video', 'audio']), ['camera', 'microphone'])
  assert.deepEqual(asks('media', ['audio']), ['microphone'])
  assert.deepEqual(asks('media'), ['camera', 'microphone'])
  assert.deepEqual(asks('geolocation'), ['location'])
  assert.deepEqual(asks('display-capture', ['video']), ['screen'])

  const memory = (known: Partial<Record<Ask, boolean>>) => (ask: Ask) => known[ask]
  const none = memory({})
  assert.equal(decide('fullscreen', [], none), 'allow')
  assert.equal(decide('usb', [], none), 'deny')
  assert.equal(decide('media', ['camera', 'microphone'], none), 'ask')
  assert.equal(decide('media', ['microphone'], memory({ microphone: true })), 'allow')
  // The camera allowed, not the microphone yet: asked again.
  assert.equal(decide('media', ['camera', 'microphone'], memory({ camera: true })), 'ask')
  // Any of it denied: denied, without asking again.
  assert.equal(
    decide('media', ['camera', 'microphone'], memory({ camera: true, microphone: false })),
    'deny',
  )
  assert.equal(decide('notifications', ['notifications'], memory({ notifications: false })), 'deny')

  // Checks answer yes only for what may be used without asking now.
  assert.equal(check('fullscreen', undefined, none), true)
  assert.equal(check('clipboard-read', undefined, none), false)
  assert.equal(check('notifications', undefined, none), false)
  assert.equal(check('notifications', undefined, memory({ notifications: true })), true)
  assert.equal(check('media', 'video', memory({ microphone: true })), false)
  assert.equal(check('media', 'audio', memory({ microphone: true })), true)
  assert.equal(check('media', 'unknown', memory({ microphone: true })), true)
  assert.equal(check('media', undefined, none), false)
  assert.equal(check('geolocation', undefined, memory({ location: true })), true)
})

test('asks in plain words', () => {
  assert.equal(
    question('meet.google.com', ['camera', 'microphone']),
    'meet.google.com wants to use your camera and microphone',
  )
  assert.equal(question('www.example.com', ['camera']), 'www.example.com wants to use your camera')
  assert.equal(question('maps.example', ['location']), 'maps.example wants to know your location')
  assert.equal(question('', ['notifications']), 'This page wants to show notifications')
})

test('takes the browser keys from a tab', () => {
  const key = (
    k: string,
    mods: Partial<Record<'control' | 'meta' | 'alt' | 'shift', boolean>> = {},
  ) => ({
    type: 'keyDown',
    key: k,
    control: false,
    meta: false,
    alt: false,
    shift: false,
    ...mods,
  })
  assert.equal(tabKey(key('l', { meta: true }), 'darwin'), 'address')
  assert.equal(tabKey(key('L', { control: true }), 'linux'), 'address')
  assert.equal(tabKey(key('l', { control: true }), 'darwin'), undefined)
  assert.equal(tabKey(key('r', { meta: true }), 'darwin'), 'reload')
  assert.equal(tabKey(key('r', { meta: true, shift: true }), 'darwin'), 'hard-reload')
  assert.equal(tabKey(key('F5'), 'win32'), 'reload')
  assert.equal(tabKey(key('F5', { control: true }), 'win32'), 'hard-reload')
  assert.equal(tabKey(key('['), 'darwin'), undefined)
  assert.equal(tabKey(key('[', { meta: true }), 'darwin'), 'back')
  assert.equal(tabKey(key(']', { meta: true }), 'darwin'), 'forward')
  assert.equal(tabKey(key('[', { control: true }), 'linux'), undefined)
  assert.equal(tabKey(key('ArrowLeft', { alt: true }), 'linux'), 'back')
  assert.equal(tabKey(key('ArrowRight', { alt: true }), 'darwin'), 'forward')
  // ⌥⇧← selects a word in a field: the page's.
  assert.equal(tabKey(key('ArrowLeft', { alt: true, shift: true }), 'darwin'), undefined)
  assert.equal(tabKey(key('f', { meta: true }), 'darwin'), 'find')
  assert.equal(tabKey(key('g', { control: true }), 'win32'), 'find-next')
  assert.equal(tabKey(key('g', { meta: true, shift: true }), 'darwin'), 'find-previous')
  assert.equal(tabKey(key('F3', { shift: true }), 'linux'), 'find-previous')
  // Only as the key goes down, and plain typing stays the page's.
  assert.equal(tabKey({ ...key('l', { meta: true }), type: 'keyUp' }, 'darwin'), undefined)
  assert.equal(tabKey(key('l'), 'darwin'), undefined)
  assert.equal(tabKey(key('c', { meta: true }), 'darwin'), undefined)
})

test('clips what a picked element carries', () => {
  assert.equal(clip('abc', 5), 'abc')
  assert.equal(clip('abcdef', 5), 'abcd…')
  assert.equal(clip(42, 5), undefined)
})

test('the picker is a script a page can run', () => {
  // It parses as one expression: what executeJavaScriptInIsolatedWorld evaluates.
  assert.doesNotThrow(() => new Function(`return ${PICK_SCRIPT}`))
})

test('client hints name Google Chrome as Chrome does, with its version and platform', () => {
  const hints = chromeHints('142.0.7444.59', 'darwin', 'arm64', '26.1.0')
  assert.deepEqual(hints.brands, [
    { brand: 'Google Chrome', version: '142' },
    { brand: 'Chromium', version: '142' },
    { brand: 'Not_A Brand', version: '24' },
  ])
  assert.equal(hints.fullVersionList[0]?.version, '142.0.7444.59')
  assert.equal(hints.platform, 'macOS')
  assert.equal(hints.platformVersion, '26.1.0')
  assert.equal(hints.architecture, 'arm')
  assert.equal(hints.bitness, '64')
  assert.equal(hints.mobile, false)
  assert.equal(chromeHints('142.0.1.2', 'win32', 'x64').platform, 'Windows')
  assert.equal(chromeHints('142.0.1.2', 'linux', 'x64').architecture, 'x86')
})
