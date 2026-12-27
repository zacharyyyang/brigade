import assert from 'node:assert/strict'
import { test } from 'node:test'
import { followDesktopMotion } from '../lib/desktop-motion'

test('the main desktop dashboard follows native focus and visibility, and detaches on unmount', (t) => {
  const dataset: { desktopMotion?: string } = {}
  const doc = Object.assign(new EventTarget(), {
    documentElement: { dataset },
    visibilityState: 'visible',
    hasFocus: () => false,
  })
  let focused: boolean | undefined
  const subscribers = new Set<() => void>()
  const focus = {
    focused: () => focused,
    onChange(fn: () => void) {
      subscribers.add(fn)
      return () => subscribers.delete(fn)
    },
  }
  const setFocus = (value: boolean) => {
    focused = value
    for (const fn of subscribers) fn()
  }
  const show = (visible: boolean) => {
    doc.visibilityState = visible ? 'visible' : 'hidden'
    doc.dispatchEvent(new Event('visibilitychange'))
  }
  const info = { window: 'main' }
  const host = { brigadeDesktop: { info, focus } }
  const saved = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, { window: host, document: doc })
  t.after(() => {
    for (const key of ['window', 'document'] as const) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const stop = followDesktopMotion()
  assert.equal(dataset.desktopMotion, 'background')
  setFocus(true)
  assert.equal(dataset.desktopMotion, 'foreground')
  show(false)
  setFocus(false)
  setFocus(true)
  assert.equal(dataset.desktopMotion, 'background')
  show(true)
  assert.equal(dataset.desktopMotion, 'foreground')
  setFocus(false)
  assert.equal(dataset.desktopMotion, 'background')
  stop!()
  assert.equal(subscribers.size, 0)
  show(true)
  setFocus(true)
  assert.equal(dataset.desktopMotion, undefined)

  // A remount reads the current native state without waiting for another focus event.
  const again = followDesktopMotion()
  assert.equal(dataset.desktopMotion, 'foreground')
  again!()
  for (const kind of ['capture', 'app']) {
    info.window = kind
    assert.equal(followDesktopMotion(), undefined)
  }
  Reflect.deleteProperty(host, 'brigadeDesktop')
  assert.equal(followDesktopMotion(), undefined)
  assert.equal(dataset.desktopMotion, undefined)
  assert.equal(subscribers.size, 0)
})
