import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WIDGET_PAGE_BRIDGE, widgetPageRef } from '@brigade/contracts'
import { widgetTools, type WidgetToolOptions } from '../src/harness/widget-tools.js'
import type { WidgetCheckResult } from '../src/widget-check.js'

const options = { toolCallId: 'call-1', messages: [] } as never
const PAGE = '<!doctype html><html><head></head><body>Card</body></html>'

/** The tools, with a check that answers `result` and uploads kept by name. */
function setup(result: WidgetCheckResult | Error) {
  const checks: Parameters<WidgetToolOptions['check']>[0][] = []
  const uploads = new Map<string, string>()
  const tools = widgetTools({
    check: async (input) => {
      checks.push(input)
      if (result instanceof Error) throw result
      return result
    },
    readFile: async (path) => Buffer.from(path.endsWith('.jpg') ? 'jpeg' : PAGE),
    upload: async (name, bytes) => {
      uploads.set(name, bytes.toString())
      return `id-${uploads.size}`
    },
  })
  const show = (input: Record<string, unknown>) =>
    tools.show_widget!.execute!(input, options) as Promise<Record<string, unknown>>
  return { tools, checks, uploads, show }
}

const ok = (height = 420, dark = false): WidgetCheckResult => ({
  errors: [],
  warnings: [],
  shots: [
    {
      width: 1280,
      height,
      file: '/w/.widget-shots/x-1280.jpg',
      ...(dark ? { dark: '/w/.widget-shots/x-1280-dark.jpg' } : {}),
    },
  ],
})

test('a page is checked, then sent with its bridge and screenshot, named in the result', async () => {
  const { checks, uploads, show } = setup(ok())
  const output = await show({ title: 'Billing card', path: 'story/out.html', width: 1280 })
  assert.deepEqual(checks, [
    { file: 'story/out.html', widths: [1280], format: 'jpeg', darkShot: true },
  ])
  assert.equal(
    uploads.get('billing-card.html'),
    PAGE.replace('<head>', `<head><script>${WIDGET_PAGE_BRIDGE}</script>`),
  )
  assert.equal(uploads.get('billing-card.jpg'), 'jpeg')
  // What the dashboard reads back from the thread's event.
  assert.deepEqual(widgetPageRef(JSON.stringify(output)), {
    page: 'id-1',
    shot: 'id-2',
    width: 1280,
    height: 420,
  })
})

test('a page that looks different in dark mode is sent with a dark screenshot too', async () => {
  const { uploads, show } = setup(ok(420, true))
  const output = await show({ title: 'Billing card', path: 'story/out.html' })
  assert.equal(uploads.get('billing-card-dark.jpg'), 'jpeg')
  assert.deepEqual(widgetPageRef(JSON.stringify(output)), {
    page: 'id-1',
    shot: 'id-2',
    shotDark: 'id-3',
    height: 420,
  })
})

test('a page that fails its check is not shown, with what to fix', async () => {
  const { uploads, show } = setup({
    errors: ['script error: x is not defined'],
    warnings: [],
    shots: [],
  })
  await assert.rejects(
    show({ title: 'Card', path: 'out.html' }),
    /Not shown: script error: x is not defined/,
  )
  assert.equal(uploads.size, 0)
})

test('without Chrome a page shows unchecked; other failures stop it', async () => {
  const bare = setup(
    new Error('Could not check the widget: No Chrome on this computer to check the widget'),
  )
  const output = await bare.show({ title: 'Card', path: 'out.html' })
  assert.equal(output.widgetPage, 'id-1')
  assert.equal(output.widgetShot, undefined)
  assert.match(String(output.unchecked), /No Chrome/)
  const broken = setup(new Error('Could not check the widget: out.html is not an HTML page'))
  await assert.rejects(broken.show({ title: 'Card', path: 'out.html' }), /not an HTML page/)
})

test('a sketch is checked when it can be, and stays in the event', async () => {
  const { checks, uploads, show } = setup(ok())
  const output = await show({ title: 'Options', html: '<b>1</b>' })
  assert.equal(output.shown, true)
  assert.equal(checks[0]!.html, '<b>1</b>')
  assert.equal(uploads.size, 0)
  await assert.rejects(
    setup({ errors: ['blocked in the thread: img'], warnings: [], shots: [] }).show({
      title: 'O',
      html: '<img src="https://x">',
    }),
    /Not shown/,
  )
  // A computer without Chrome shows it as before.
  assert.equal(
    (await setup(new Error('No Chrome on this computer')).show({ title: 'O', html: '<b>1</b>' }))
      .shown,
    true,
  )
})

test('html or path, never both', async () => {
  await assert.rejects(
    setup(ok()).show({ title: 'A', html: '<b>1</b>', path: 'x.html' }),
    /not both/,
  )
})

test('preview_widget shows nothing and returns the screenshots', async () => {
  const { tools, checks, uploads } = setup(ok())
  const output = (await tools.preview_widget!.execute!(
    { title: 'Card', path: 'out.html' },
    options,
  )) as Record<string, any>
  assert.deepEqual(checks[0]!.widths, [720, 390])
  assert.equal(output.ok, true)
  assert.equal(output.screenshots[0].path, '/w/.widget-shots/x-1280.jpg')
  assert.equal(uploads.size, 0)
})
