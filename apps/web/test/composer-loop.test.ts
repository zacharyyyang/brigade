// The message box (components/composer) in a real Chrome, under a page that keeps its text in
// state as the dashboard does: what the box reports sets the page's state, and that state must
// not come back into the editor. Otherwise an editor update sets state that updates the editor
// again, which once broke the page with React's "Maximum update depth exceeded" (#185).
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

// What the box reads from the dashboard and the API, as plain values: no server here.
const STUBS: Record<string, string> = {
  '@/components/dashboard': `const D = { teammates: [{ id: 't1', name: 'Ada' }], projects: [] }
    export const useDashboard = () => D
    export const useMaybeDashboard = () => D`,
  '@/components/document-panel': `export const useOptionalDocumentPanel = () => undefined
    export const libraryDocument = (d) => d`,
  '@/components/mention': `import { createElement } from 'react'
    export const MentionChip = ({ mention }) => createElement('span', null, '@' + mention.label)
    export const MentionIcon = () => null
    export const connectionMentionLabel = (c) => c.name
    export const credentialHint = () => ''`,
  '@/components/side-panel': `export const OPEN_LAYER = '[data-open-layer]'
    export const editable = (el) => el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'`,
  '@/lib/api': `export const useApi = () => ({ data: undefined })
    export const isList = Array.isArray
    export const computerName = (c) => c.name
    export const api = async () => ({ threads: [] })`,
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

// The page: its text in state, set by the box, cleared on send; `window.page` drives it.
const PAGE = `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Composer } from '@/components/composer'
const page = (window.page = { changes: [] })
function App() {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [showSide, setShowSide] = useState(false)
  const [, setRenders] = useState(0)
  Object.assign(page, { setText, setBusy, setShowSide, render: () => setRenders((n) => n + 1) })
  const onChange = (next) => {
    page.changes.push(next)
    setText(next)
  }
  return <>
    <Composer typeToFocus value={text} onChange={onChange} onSubmit={() => setText('')} disabled={busy} placeholder="Chat" />
    {showSide && <Composer typeToFocus value="" onChange={() => {}} placeholder="Side chat" />}
  </>
}
createRoot(document.getElementById('root')).render(<App />)
`

let browser: Browser
let page: Page

/** Calls into the editor (its options, its view's props and state, its transactions) from now. */
const watchEditor = () =>
  page.evaluate(() => {
    const editor = (document.querySelector('.ProseMirror') as HTMLElement & { editor: any }).editor
    const calls: string[] = ((window as any).editorCalls = [])
    for (const [owner, name] of [
      [editor, 'setOptions'],
      [editor.view, 'setProps'],
      [editor.view, 'updateState'],
      [editor.view, 'dispatch'],
    ] as const) {
      const call = owner[name].bind(owner)
      owner[name] = (...args: unknown[]) => {
        calls.push(name)
        return call(...args)
      }
    }
  })
const editorCalls = () => page.evaluate(() => (window as any).editorCalls as string[])
const changes = () =>
  page.evaluate(() => {
    const p = (window as any).page
    const seen = p.changes as string[]
    p.changes = []
    return seen
  })
const settle = () => page.waitForTimeout(100)

describe('composer', { skip }, () => {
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
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.waitForSelector('.ProseMirror')
    await settle()
  })
  after(async () => {
    await browser?.close()
  })

  test('the page rendering again leaves the editor alone', async () => {
    await page.locator('.ProseMirror').click()
    await page.keyboard.type('hello @Ad')
    await page.keyboard.press('Enter')
    await settle()
    assert.deepEqual((await changes()).at(-1), 'hello @[Ada](teammate:t1) ')
    await watchEditor()
    // What each reported change does to the page: it renders again, with the same text.
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => (window as any).page.render())
      await settle()
    }
    assert.deepEqual(await editorCalls(), [])
    assert.deepEqual(await changes(), [])
  })

  test('a typed change is reported once, and nothing comes back into the editor', async () => {
    // Its own starting text, set as a draft would be: the case runs alone too.
    await page.evaluate(() => (window as any).page.setText('hello @[Ada](teammate:t1) '))
    await settle()
    await changes()
    await page.locator('.ProseMirror').click()
    await page.keyboard.press('Control+End')
    await watchEditor()
    await page.keyboard.type('x')
    await settle()
    assert.deepEqual(await changes(), ['hello @[Ada](teammate:t1) x'])
    // The keystroke's own transaction, and nothing after the page took the text.
    assert.deepEqual(await editorCalls(), ['dispatch', 'updateState'])
  })

  test('turning the box off and on again is no update, and reports no change', async () => {
    await page.evaluate(() => {
      const editor = (document.querySelector('.ProseMirror') as HTMLElement & { editor: any })
        .editor
      ;(window as any).updates = 0
      editor.on('update', () => (window as any).updates++)
    })
    await page.evaluate(() => (window as any).page.setBusy(true))
    await settle()
    await page.evaluate(() => (window as any).page.setBusy(false))
    await settle()
    assert.equal(await page.evaluate(() => (window as any).updates), 0)
    assert.deepEqual(await changes(), [])
  })

  test('an update that leaves the text as it was reports nothing', async () => {
    // TipTap's own setEditable tells of an update without any change to the text.
    await page.evaluate(() => {
      const editor = (document.querySelector('.ProseMirror') as HTMLElement & { editor: any })
        .editor
      editor.setEditable(true)
    })
    await settle()
    assert.deepEqual(await changes(), [])
  })

  test('a value set from outside goes in once, without being reported back', async () => {
    await watchEditor()
    await page.evaluate(() => (window as any).page.setText('from a draft'))
    await settle()
    assert.equal(
      await page.locator('.ProseMirror').evaluate((el) => (el as HTMLElement).innerText.trim()),
      'from a draft',
    )
    assert.deepEqual(await changes(), [])
    assert.deepEqual(await editorCalls(), ['dispatch', 'updateState'])
  })

  test('a late side chat leaves focus and the caret with the active editor', async () => {
    const editor = page.locator('.ProseMirror').first()
    await editor.focus()
    await page.keyboard.press('Home')
    const caret = () =>
      editor.evaluate((el) => ({
        active: document.activeElement === el,
        offset: document.getSelection()?.anchorOffset,
      }))
    const before = await caret()
    assert.equal(before.active, true)
    await page.evaluate(() => (window as any).page.setShowSide(true))
    await page.locator('.ProseMirror').nth(1).waitFor()
    await settle()
    assert.deepEqual(await caret(), before)
    await page.evaluate(() => (window as any).page.setShowSide(false))
    await settle()
  })
})
