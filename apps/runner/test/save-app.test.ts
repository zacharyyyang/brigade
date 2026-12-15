import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'brigade-save-app-'))
process.env.BRIGADE_HOME = home
after(() => rm(home, { recursive: true, force: true }))
const { libraryTools } = await import('../src/harness/tools.js')
const { builtinSkills } = await import('../src/instructions.js')

type Operation = { name: string; path: string }

/** The library tools of a teammate whose thread's starter has apps (`tools` in its spec), or not. */
function toolsOf(options: {
  tools?: boolean
  manifest?: string
  files?: string[]
  html?: string
  fetch?: (url: string) => Promise<Response>
  /** What the library on this computer has in the app's _pinned/ folder. */
  pinnedBefore?: string[]
}) {
  const asked: Operation[] = []
  const bytes: Record<string, string> = {}
  const read: string[] = []
  const tools = libraryTools({
    access: 'read_write',
    libraryDir: '/library',
    readFile: async (file) => {
      read.push(file)
      return Buffer.from(
        /(app|tool)\.json$/.test(file)
          ? (options.manifest ?? '{"title":"Review"}')
          : /\.html$/.test(file)
            ? (options.html ?? '<p>Hi</p>')
            : '<p>Hi</p>',
      )
    },
    stageFile: async () => {
      throw new Error('not here')
    },
    listFiles: async (folder) =>
      folder.startsWith('/library/')
        ? folder.endsWith('/_pinned')
          ? (options.pinnedBefore ?? [])
          : []
        : (options.files ?? ['index.html', 'app.json', 'app.js']),
    renderDesign: async () => ({ screenshots: [], errors: [] }),
    call: async ({ operation }) => {
      const op = operation as Operation & { bytes?: Buffer }
      asked.push({ name: op.name, path: op.path })
      if (op.bytes) bytes[op.path] = op.bytes.toString('utf8')
      return op.name === 'save'
        ? { mention: `@[${op.path}](document:id-${op.path.split('/').pop()})` }
        : { shared: {} }
    },
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
    fetch: options.fetch ?? (async () => assert.fail('nothing to download')),
  })
  const run = (name: string, input: object) =>
    tools[name]!.execute!(input, { toolCallId: 'c1', messages: [] } as never)
  return { tools, asked, read, run, bytes }
}

test('only teammates of a thread whose starter has apps get them', () => {
  assert.equal(toolsOf({}).tools.save_app, undefined)
  assert.equal(toolsOf({ tools: false }).tools.read_app_state, undefined)
  assert.ok(toolsOf({ tools: true }).tools.save_app)
  assert.equal(toolsOf({ tools: true }).tools.save_tool, undefined)
})

test('saving an app saves its folder and names it by its page', async () => {
  const { asked, run } = toolsOf({
    tools: true,
    manifest: '{"title":"Review","apps":[{"kind":"github"}]}',
  })
  const result = (await run('save_app', {
    folder: '/work/review',
    path: 'film/review.webapp/',
  })) as {
    path: string
    files: number
    mention: string
    accounts: string
  }
  assert.deepEqual(
    asked.map((o) => o.path),
    ['film/review.webapp/index.html', 'film/review.webapp/app.json', 'film/review.webapp/app.js'],
  )
  assert.equal(result.path, 'film/review.webapp')
  assert.equal(result.files, 3)
  assert.equal(result.mention, '@[film/review.webapp](document:id-index.html)')
  assert.match(result.accounts, /github/)
})

test("an app's CDN scripts are pinned in it; the folder on this computer is left as it was", async () => {
  const url = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'
  const fetched: string[] = []
  const { asked, run, read, bytes } = toolsOf({
    tools: true,
    html: `<script src="${url}"></script><script src="https://unpkg.com/gone@1/gone.js"></script>`,
    fetch: async (u) => (
      fetched.push(u),
      u === url ? new Response('window.Chart = 1') : new Response('', { status: 404 })
    ),
  })
  const result = (await run('save_app', { folder: '/w', path: 'a.webapp' })) as {
    files: number
    pinned: string
    notPinned: string
  }
  assert.deepEqual(fetched, [url, 'https://unpkg.com/gone@1/gone.js'])
  const pinned = asked.map((o) => o.path).find((p) => p.startsWith('a.webapp/_pinned/'))!
  // Saved before the pages that point to it.
  assert.equal(asked[0]!.path, pinned)
  assert.match(pinned, /^a\.webapp\/_pinned\/[0-9a-f]{16}-chart\.umd\.min\.js$/)
  assert.equal(bytes[pinned], 'window.Chart = 1')
  const file = pinned.slice('a.webapp/'.length)
  assert.equal(
    bytes['a.webapp/index.html'],
    `<script src="${file}" data-pinned-from="${url}"></script><script src="https://unpkg.com/gone@1/gone.js"></script>`,
  )
  assert.equal(result.files, 4)
  assert.match(result.pinned, /chart\.umd\.min\.js/)
  assert.match(result.notPinned, /gone\.js \(its address answered 404\)/)
  // Read, never written: what it saved is built from the folder's files.
  assert.ok(read.includes('/w/index.html'))
})

test('pins an earlier save made and this one no longer has are named, never removed', async () => {
  const url = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'
  const { asked, run } = toolsOf({
    tools: true,
    files: ['index.html', 'app.json', '_pinned/0000000000000000-mine.js'],
    html: `<script src="${url}"></script>`,
    fetch: async () => new Response('window.Chart = 1'),
    pinnedBefore: ['1111111111111111-old.js', '0000000000000000-mine.js'],
  })
  const result = (await run('save_app', { folder: '/w', path: 'a.webapp' })) as {
    pinnedBefore: string
  }
  // A page saved before, and not this time, may still load it: nothing is removed.
  assert.deepEqual(
    asked.filter((o) => o.name !== 'save'),
    [],
  )
  assert.match(result.pinnedBefore, /_pinned\/1111111111111111-old\.js\./)
  assert.doesNotMatch(result.pinnedBefore, /mine/)
})

test("a pin's bytes never change: a script the CDN changed is a new pin", async () => {
  const url = 'https://unpkg.com/dayjs@1'
  let version = 0
  const paths = async () => {
    const { asked, run } = toolsOf({
      tools: true,
      html: `<script src="${url}"></script>`,
      fetch: async () => new Response(`window.dayjs = ${++version}`),
    })
    await run('save_app', { folder: '/w', path: 'a.webapp' })
    return asked.map((o) => o.path).filter((p) => p.includes('/_pinned/'))
  }
  const first = await paths()
  assert.notDeepEqual(await paths(), first)
})

test('a copy with too many earlier pins is refused, naming those no other file mentions', async () => {
  const pins = Array.from(
    { length: 250 },
    (_, i) => `_pinned/${i.toString(16).padStart(16, '0')}-lib.js`,
  )
  const { asked, run } = toolsOf({
    tools: true,
    files: ['index.html', 'app.json', ...pins],
    // An inline module loads one of them: it is never named as unused.
    html: `<script type="module">import "./${pins[7]}"</script>`,
  })
  await assert.rejects(run('save_app', { folder: '/w', path: 'a.webapp' }), (error: Error) => {
    assert.match(error.message, /up to 200 files; this folder has 252/)
    assert.match(error.message, /249 of its pinned scripts are named by none/)
    assert.ok(!error.message.includes(pins[7]!))
    return true
  })
  assert.equal(asked.length, 0)
})

test('every pin of the folder is saved, whether or not a page names it', async () => {
  const pins = ['_pinned/0000000000000001-a.js', '_pinned/0000000000000002-b.js']
  const { asked, run } = toolsOf({ tools: true, files: ['index.html', 'app.json', ...pins] })
  await run('save_app', { folder: '/w', path: 'a.webapp' })
  for (const pin of pins)
    assert.ok(
      asked.some((o) => o.path === `a.webapp/${pin}`),
      pin,
    )
})

test("a pinned script's library path stays within the library's 500 characters", async () => {
  const url = `https://cdn.jsdelivr.net/npm/x@1/${'long-name-'.repeat(8)}.js`
  const path = `${'deep/'.repeat(88)}x.webapp`
  const { asked, run } = toolsOf({
    tools: true,
    html: `<script src="${url}"></script>`,
    fetch: async () => new Response('window.x = 1'),
  })
  await run('save_app', { folder: '/w', path })
  const pinned = asked.find((o) => o.path.includes('/_pinned/'))!.path
  assert.ok(path.length > 440 && pinned.length <= 500, `${pinned.length}`)
})

test('every file is saved as it is, a tool.json too', async () => {
  const { asked, run } = toolsOf({ tools: true, files: ['index.html', 'app.json', 'tool.json'] })
  await run('save_app', { folder: '/w', path: 'a.webapp' })
  assert.deepEqual(
    asked.map((o) => o.path),
    ['a.webapp/index.html', 'a.webapp/app.json', 'a.webapp/tool.json'],
  )
})

test('an app needs its path, page and a valid app.json; nothing is saved otherwise', async () => {
  for (const [options, input, error] of [
    [{}, { folder: '/w', path: 'film/review' }, /must end in "<name>\.webapp"/],
    [{}, { folder: '/w', path: 'film/review.tool' }, /must end in/],
    [{ files: ['index.html', 'tool.json'] }, { folder: '/w', path: 'a.webapp' }, /no app\.json/],
    [{}, { folder: '/w', path: 'film/.webapp' }, /must end in/],
    [{}, { folder: '/w', path: 'a.webapp/b.webapp' }, /must end in/],
    [{ files: ['index.html'] }, { folder: '/w', path: 'a.webapp' }, /no app\.json/],
    [{ files: ['app.json'] }, { folder: '/w', path: 'a.webapp' }, /no index\.html/],
    [{ manifest: '{"title": 5}' }, { folder: '/w', path: 'a.webapp' }, /app\.json is not valid/],
    [{ manifest: 'not json' }, { folder: '/w', path: 'a.webapp' }, /not valid/],
  ] as const) {
    const { asked, run } = toolsOf({ tools: true, ...options })
    await assert.rejects(run('save_app', input), error)
    assert.equal(asked.length, 0)
  }
})

test('reading an app’s state asks the API for that app', async () => {
  const { asked, run } = toolsOf({ tools: true })
  await run('read_app_state', { path: 'film/review.webapp/' })
  assert.deepEqual(asked, [{ name: 'tool_state', path: 'film/review.webapp' }])
})

test('the apps skill and section come with the feature only', () => {
  const spec = (tools: boolean) =>
    ({ tools, library: 'read_write', libraryFolders: [], designSystems: [] }) as never
  assert.ok(builtinSkills(spec(true), '/library').some((s) => s.name === 'brigade-apps'))
  assert.ok(!builtinSkills(spec(false), '/library').some((s) => s.name === 'brigade-apps'))
})
