// Saves of a thread's Markdown file (components/thread-file-view.tsx) that race: an editor closed
// while its save is on its way, and a save that fails while a later one waits. The editor and the
// API are stand-ins; the debounce, the queue and the draft store are the real ones.
// Skipped where no Chrome is installed (CHROME_PATH, else /usr/bin/google-chrome).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

// What the page under test puts on window for the test to drive it.
declare global {
  interface Window {
    editor?: { document: string }
    disk: string
    mode?: string
    releaseFirst?: () => void
    rejectFirst?: () => void
    releaseSecond?: () => void
  }
  function getDraft(): { text: string } | undefined
  function releaseFirst(): void
  function rejectFirst(): void
  function releaseSecond(): void
}

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const skip = existsSync(CHROME) ? false : `no Chrome at ${CHROME}`
const WEB = fileURLToPath(new URL('..', import.meta.url))
const stubs: Record<string, string> = {
  '@brigade/editor':
    'export const markdownToBlocks = async (_, text) => text; export const blocksToMarkdown = async (_, text) => text',
  '@blocknote/react': `import { useState } from 'react'; export const useCreateBlockNote = () => useState(() => ({
    document: '', transact: (cb) => cb({setMeta(){}}), replaceBlocks(_, text) { this.document = text; window.editor = this; }
  }))[0]`,
  '@/components/document-block-drop':
    'export const blockDropCursor = () => null, blockDropExtension = () => null',
  '@/components/document-block-select': 'export const blockSelectExtension = () => null',
  '@/components/document-checkbox': 'export const checkboxTapExtension = () => null',
  '@/components/document-checklist': 'export const checklistLookExtension = () => null',
  '@/components/document-loading': 'export const DocumentLoading = () => null, documentFadeIn = ""',
  '@/components/file-links': 'export const relativeFile = () => undefined',
  '@/components/thread-file-discussion': 'export const useThreadAccess = () => ({mayPrompt: true})',
  '@/lib/utils': 'export const cn = (...args) => args.join(" ")',
  '@/components/document-blocks': `export const editorSchema = {}; export function DocumentBlockNoteView({editor,onChange}) {
      return <textarea aria-label="Markdown" onChange={(e) => {editor.document=e.target.value; onChange()}} />;
    }`,
  '@/lib/api': `export class ApiError extends Error { constructor(message, status) { super(message); this.status=status } }
    export const documentFileUrl = () => '', threadImageUrl = () => '';
    export async function api(url, opts) {
      if (opts?.method === 'PUT') {
        const {base,text} = opts.body;
        if (base !== window.disk) throw new ApiError('The file changed since you opened it',409);
        if (window.mode === 'queue' && text === 'B') {
          await new Promise(resolve => { window.rejectFirst = resolve });
          throw new Error('Temporary failure');
        }
        window.disk = text;
        if (window.mode === 'queue' && text === 'C')
          await new Promise(resolve => { window.releaseSecond = resolve });
        if (text === 'B') await new Promise(resolve => { window.releaseFirst = resolve });
        return {hash: text};
      }
      if (url.endsWith('hashes')) return {hashes:{'draft.md':window.disk}};
      return {source:'thread', teammateId:'tm', path:'draft.md', text:window.disk, hash:window.disk};
    }`,
}
const code = `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ThreadFileView } from '@/components/thread-file-view'
import { getDraft, draftKey } from '@/lib/code-drafts'
window.getDraft = () => getDraft(draftKey('th','tm','draft.md'))
window.disk = 'A'
const initial = {kind:'thread_file',threadId:'th',teammateId:'tm',path:'draft.md'}
// The same file named another way, as a message may name it.
const alias = {...initial,path:'./draft.md'}
function App() {
  const [shown, setShown] = useState(initial)
  return <><button onClick={() => setShown(null)}>Close</button><button onClick={() => setShown(alias)}>Open as ./draft.md</button>{shown && <ThreadFileView key={shown.path} target={shown} label="draft.md" />}</>
}
createRoot(document.getElementById('root')).render(<App/>)
`
test('thread file saves that race end with the computer holding what shows', { skip }, async () => {
  const result = await build({
    stdin: { contents: code, resolveDir: WEB, loader: 'tsx' },
    bundle: true,
    write: false,
    jsx: 'automatic',
    plugins: [
      {
        name: 'review-stubs',
        setup(b) {
          b.onResolve({ filter: /^(?:@\/|@brigade\/editor$|@blocknote\/react$)/ }, ({ path }) =>
            Object.hasOwn(stubs, path) ? { path, namespace: 'stub' } : undefined,
          )
          b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({
            contents: stubs[path],
            loader: 'tsx',
            resolveDir: WEB,
          }))
        },
      },
    ],
  })
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: result.outputFiles[0]!.text })
    await page.waitForFunction(() => window.editor?.document === 'A')
    await page.getByLabel('Markdown').fill('B')
    await page.waitForFunction(() => window.disk === 'B' && window.releaseFirst)
    // Closed while B's save is on its way, and opened again under another name.
    await page.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: 'Open as ./draft.md' }).click()
    await page.waitForTimeout(500)
    assert.equal(
      await page.getByLabel('Markdown').count(),
      0,
      'reopened before the old save was done',
    )
    await page.evaluate(() => releaseFirst())
    await page.getByLabel('Markdown').waitFor()
    await page.waitForFunction(() => window.editor?.document === 'B')
    await page.getByLabel('Markdown').fill('C')
    await page.waitForFunction(() => window.disk === 'C')
    await page.waitForTimeout(300)
    assert.equal(await page.getByRole('button', { name: 'Keep mine' }).count(), 0)
    assert.equal(await page.evaluate(() => getDraft()), undefined)
    const queuePage = await browser.newPage()
    await queuePage.setContent('<div id="root"></div>')
    await queuePage.addScriptTag({ content: result.outputFiles[0]!.text })
    await queuePage.waitForFunction(() => window.editor?.document === 'A')
    await queuePage.evaluate(() => {
      window.mode = 'queue'
    })
    await queuePage.getByLabel('Markdown').fill('B')
    await queuePage.waitForFunction(() => window.rejectFirst)
    await queuePage.getByLabel('Markdown').fill('C')
    await queuePage.waitForTimeout(1000)
    await queuePage.evaluate(() => rejectFirst())
    await queuePage.waitForFunction(() => window.releaseSecond)
    await queuePage.getByLabel('Markdown').fill('A')
    await queuePage.evaluate(() => releaseSecond())
    await queuePage.waitForTimeout(1000)
    await queuePage.waitForTimeout(500)
    assert.deepEqual(await queuePage.evaluate(() => [window.editor?.document, window.disk]), [
      'A',
      'A',
    ])
  } finally {
    await browser.close()
  }
})
