import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ShowWidget,
  WIDGET_PAGE_BRIDGE,
  looksLikeHtml,
  widgetMessage,
  widgetPageDocument,
  widgetPageRef,
} from '../dist/widgets.js'

test('show_widget takes a sketch or a page, never both', () => {
  assert.ok(ShowWidget.safeParse({ title: 'A', html: '<b>x</b>' }).success)
  assert.ok(ShowWidget.safeParse({ title: 'A', path: 'story.html', width: 1280 }).success)
  assert.ok(!ShowWidget.safeParse({ title: 'A', html: '<b>x</b>', path: 'story.html' }).success)
  assert.ok(!ShowWidget.safeParse({ title: 'A', html: '<b>x</b>', width: 1280 }).success)
  assert.ok(!ShowWidget.safeParse({ title: 'A', path: 'story.html', width: 100 }).success)
})

test("a page's ids and sizes, from the call's result as the thread keeps it", () => {
  const output = JSON.stringify({
    shown: true,
    widgetPage: 'cmpage1',
    widgetShot: 'cmshot1',
    widgetWidth: 1280,
    widgetHeight: 812,
    next: '…',
  })
  assert.deepEqual(widgetPageRef(output), {
    page: 'cmpage1',
    shot: 'cmshot1',
    width: 1280,
    height: 812,
  })
  assert.deepEqual(widgetPageRef(JSON.stringify({ widgetPage: 'p' }, null, 2)), { page: 'p' })
  assert.equal(widgetPageRef('{"shown":true}'), null)
  // An id that is not one: nothing to open.
  assert.equal(widgetPageRef('{"widgetPage":"../x"}'), null)
})

test("a frame's messages, checked", () => {
  const from = (data) => widgetMessage({ source: 'brigade-widget', ...data })
  assert.deepEqual(from({ type: 'height', height: 300 }), { type: 'height', height: 300 })
  assert.deepEqual(from({ type: 'open', url: 'https://example.com/a' }), {
    type: 'open',
    url: 'https://example.com/a',
  })
  assert.equal(from({ type: 'open', url: 'javascript:alert(1)' }), null)
  assert.equal(from({ type: 'open', url: 'data:text/html,x' }), null)
  assert.equal(from({ type: 'height', height: Infinity }), null)
  assert.equal(widgetMessage({ type: 'height', height: 3 }), null)
})

test('a page gets its bridge first in its head', () => {
  const page = widgetPageDocument(
    '<!doctype html><html><head><title>x</title></head><body>y</body></html>',
  )
  assert.ok(
    page.startsWith(`<!doctype html><html><head><script>${WIDGET_PAGE_BRIDGE}</script><title>`),
  )
  assert.ok(looksLikeHtml('<!doctype html><p>'))
  assert.ok(looksLikeHtml('\n<html lang="en">'))
  assert.ok(!looksLikeHtml('{"a":1}'))
})

test("a page's shell lets its frame hold that page only", async () => {
  const { widgetShellDocument, widgetMessage } = await import('../dist/widgets.js')
  const doc = widgetShellDocument('https://sandbox.test/w/abc.def#theme=%7B%7D', 'A </script> card')
  // Its rules: that address (without its fragment), no other frame.
  assert.match(doc, /frame-src https:\/\/sandbox\.test\/w\/abc\.def">/)
  assert.match(doc, /frame\.src = "https:\/\/sandbox\.test\/w\/abc\.def#theme=%7B%7D"/)
  assert.equal(doc.match(/<\/script>/g).length, 1)
  assert.throws(() => widgetShellDocument('javascript:alert(1)', 'x'))
  assert.throws(() => widgetShellDocument("https://sandbox.test/w/a';b", 'x'))
  assert.deepEqual(widgetMessage({ source: 'brigade-widget', type: 'navigated' }), {
    type: 'navigated',
  })
})
