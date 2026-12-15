import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  matchesIntegrity,
  PAGE_SCAN_MAX,
  PAGES_REWRITTEN_MAX,
  pinScripts,
  PINNED_SCRIPT_MAX,
} from '../src/pin-scripts.js'

const CHART = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'
const chartJs = Buffer.from('window.Chart = function () {}')
const sri = (bytes: Buffer, algorithm = 'sha384') =>
  `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`

/** A CDN that answers what `files` has, and counts what was asked. */
function cdn(
  files: Record<
    string,
    { body?: string | Buffer; type?: string; status?: number; location?: string }
  >,
) {
  const asked: string[] = []
  const fetcher = async (url: string, init: { redirect: string }) => {
    assert.equal(init.redirect, 'manual')
    asked.push(url)
    const file = files[url]
    if (!file) return new Response('missing', { status: 404 })
    return new Response(file.body === undefined ? null : new Uint8Array(Buffer.from(file.body)), {
      status: file.status ?? 200,
      headers: {
        'content-type': file.type ?? 'application/javascript',
        ...(file.location ? { location: file.location } : {}),
      },
    })
  }
  return { asked, fetcher }
}

test('a CDN script is downloaded once, saved in _pinned/ and its tags point there', async () => {
  const { asked, fetcher } = cdn({ [CHART]: { body: chartJs } })
  const result = await pinScripts(
    [
      {
        file: 'index.html',
        html: `<head><script defer src="${CHART}" integrity="${sri(chartJs)}" crossorigin="anonymous"></script></head>`,
      },
      {
        file: 'pages/stats.html',
        html: `<script src='${CHART}'></script><script src="app.js"></script>`,
      },
    ],
    { fetch: fetcher },
  )
  assert.equal(asked.length, 1)
  assert.equal(result.files.size, 1)
  const [file] = [...result.files.keys()]
  assert.match(file!, /^_pinned\/[0-9a-f]{16}-chart\.umd\.min\.js$/)
  assert.deepEqual(result.files.get(file!), chartJs)
  // Checked here, then taken off: the copy is one of the app's own files.
  assert.equal(
    result.pages.get('index.html'),
    `<head><script src="${file}" data-pinned-from="${CHART}" defer></script></head>`,
  )
  // From a page in a subfolder, the path goes up to the app's top; its own scripts are untouched.
  assert.equal(
    result.pages.get('pages/stats.html'),
    `<script src="../${file}" data-pinned-from="${CHART}"></script><script src="app.js"></script>`,
  )
  assert.deepEqual(result.unpinned, [])
})

test('a page without CDN scripts is left as it is, and nothing is downloaded', async () => {
  const { asked, fetcher } = cdn({})
  const html =
    '<script src="app.js"></script><script>const s = 1</script><!-- <script src="https://x.example/a.js"></script> -->' +
    '<script type="application/json" src="https://x.example/data.json"></script>'
  const result = await pinScripts([{ file: 'index.html', html }], { fetch: fetcher })
  assert.equal(asked.length, 0)
  assert.equal(result.pages.size, 0)
  assert.equal(result.files.size, 0)
})

test('a script whose bytes do not match its integrity is never pinned', async () => {
  const { fetcher } = cdn({ [CHART]: { body: 'stealAccountData()' } })
  const html = `<script src="${CHART}" integrity="${sri(chartJs)}"></script>`
  const result = await pinScripts([{ file: 'index.html', html }], { fetch: fetcher })
  assert.equal(result.files.size, 0)
  assert.equal(result.pages.size, 0)
  assert.match(result.unpinned[0]!.why, /does not match its integrity/)
})

test('what cannot be pinned is left as it was, with why', async () => {
  const esm = 'https://cdn.jsdelivr.net/npm/d3@7/+esm'
  const big = 'https://unpkg.com/big@1/big.js'
  const { fetcher } = cdn({
    [esm]: { body: 'import{a as b}from"/npm/d3-array@3/+esm";export{b}' },
    'https://unpkg.com/page@1/page.js': { body: '<html>', type: 'text/html; charset=utf-8' },
    [big]: { body: Buffer.alloc(PINNED_SCRIPT_MAX + 1) },
    'https://unpkg.com/broken@1/broken.js': { body: 'x', status: 500 },
  })
  const html = [
    `<script type="module" src="${esm}"></script>`,
    '<script src="https://unpkg.com/page@1/page.js"></script>',
    `<script src="${big}"></script>`,
    '<script src="https://unpkg.com/broken@1/broken.js"></script>',
    '<script src="https://unpkg.com/missing@1/missing.js"></script>',
    '<script src="http://unpkg.com/plain@1/plain.js"></script>',
    `<script src="${CHART}" integrity="md5-abc"></script>`,
  ].join('')
  const result = await pinScripts([{ file: 'index.html', html }], { fetch: fetcher })
  assert.equal(result.files.size, 0)
  assert.equal(result.pages.size, 0)
  assert.deepEqual(
    result.unpinned.map((u) => u.why.split(':')[0]!.split(' (')[0]),
    [
      'it is a module that imports other files, which would not load',
      'its address answered a web page, not a script',
      'it is larger than 5 MB',
      'its address answered 500',
      'its address answered 404',
      'it is not served over https',
      'its integrity attribute names no sha256, sha384 or sha512 hash',
    ],
  )
})

test('only the public CDNs are ever asked, redirects included', async () => {
  const moved = 'https://unpkg.com/lib@1'
  const final = 'https://unpkg.com/lib@1.2.3/dist/lib.js'
  const { asked, fetcher } = cdn({
    [moved]: { status: 302, location: '/lib@1.2.3/dist/lib.js' },
    [final]: { body: 'window.lib = 1' },
    'https://unpkg.com/inside@1': {
      status: 301,
      location: 'https://169.254.169.254/latest/meta-data',
    },
    'https://unpkg.com/loop@1': { status: 302, location: 'https://unpkg.com/loop@1' },
  })
  const html = [
    `<script src="${moved}"></script>`,
    '<script src="https://unpkg.com/inside@1"></script>',
    '<script src="https://10.0.0.2/x.js"></script>',
    '<script src="https://evil.example/x.js"></script>',
    '<script src="https://unpkg.com:8443/x.js"></script>',
    '<script src="https://unpkg.com/loop@1"></script>',
  ].join('')
  const result = await pinScripts([{ file: 'index.html', html }], { fetch: fetcher })
  // Redirects followed within the CDN; never to another address, nor to any of the others.
  assert.deepEqual(
    asked.filter((u) => !u.includes('loop')),
    [moved, final, 'https://unpkg.com/inside@1'],
  )
  assert.equal(asked.filter((u) => u.includes('loop')).length, 6)
  assert.equal(result.pinned.length, 1)
  assert.match(result.pinned[0]!.file, /-lib-1\.js$/)
  assert.deepEqual(
    result.unpinned.map((u) => u.why.split(',')[0]),
    [
      'its address sent it on to https://169.254.169.254',
      'scripts are pinned only from cdn.jsdelivr.net',
      'scripts are pinned only from cdn.jsdelivr.net',
      'scripts are pinned only from cdn.jsdelivr.net',
      'its address sent it on too many times',
    ],
  )
})

test('a module in one file is pinned as a module', async () => {
  const url = 'https://esm.sh/tiny@1/es2022/tiny.bundle'
  const { fetcher } = cdn({ [url]: { body: 'export const tiny = 1' } })
  const result = await pinScripts(
    [
      {
        file: 'index.html',
        html: `<script type="module" src="//esm.sh/tiny@1/es2022/tiny.bundle"></script>`,
      },
    ],
    { fetch: fetcher },
  )
  const [file] = [...result.files.keys()]
  assert.match(file!, /^_pinned\/[0-9a-f]{16}-tiny\.bundle\.mjs$/)
  assert.equal(
    result.pages.get('index.html'),
    `<script src="${file}" data-pinned-from="${url}" type="module"></script>`,
  )
})

test('integrity is checked as a browser does: by its strongest algorithm', () => {
  const bytes = Buffer.from('a')
  assert.equal(matchesIntegrity(bytes, sri(bytes, 'sha256')), true)
  assert.equal(matchesIntegrity(bytes, `${sri(bytes, 'sha256')} sha512-AAAA`), false)
  assert.equal(matchesIntegrity(bytes, `sha256-AAAA ${sri(bytes, 'sha512')}`), true)
  assert.equal(matchesIntegrity(bytes, 'md5-AAAA'), undefined)
})

test('only real script tags are rewritten: not a custom element, nor text that shows one', async () => {
  const { asked, fetcher } = cdn({ [CHART]: { body: chartJs } })
  const example = `<script src="${CHART}"></script>`
  const html = [
    `<script-example src="${CHART}"></script-example>`,
    `<textarea>${example}</textarea>`,
    `<title>${example}</title>`,
    `<style>/* ${example} */</style>`,
    `<script>const s = '${example.replace('</script>', '<\\/script>')}'</script>`,
    `<noscript>${example}</noscript>`,
    `<!-- ${example} -->`,
    `<svg><text><![CDATA[ ${example} ]]></text></svg>`,
    `<SCRIPT SRC="${CHART}" DEFER></SCRIPT>`,
  ].join('\n')
  const result = await pinScripts([{ file: 'index.html', html }], { fetch: fetcher })
  assert.equal(asked.length, 1)
  const [file] = [...result.files.keys()]
  const out = result.pages.get('index.html')!
  // Everything but the last tag is as it was.
  assert.equal(
    out,
    html.replace(
      `<SCRIPT SRC="${CHART}" DEFER>`,
      `<script src="${file}" data-pinned-from="${CHART}" DEFER>`,
    ),
  )
})

test("a pinned script's path fits the library's, or it is not pinned", async () => {
  const long = `https://cdn.jsdelivr.net/npm/x@1/${'a'.repeat(200)}.js`
  const { fetcher } = cdn({ [long]: { body: 'window.x = 1' } })
  const page = [{ file: 'index.html', html: `<script src="${long}"></script>` }]
  const fits = await pinScripts(page, { fetch: fetcher, pathMax: 40 })
  const [file] = [...fits.files.keys()]
  assert.ok(file!.length <= 40, file)
  assert.match(file!, /^_pinned\/[0-9a-f]{16}-a+\.js$/)
  const none = await pinScripts(page, { fetch: fetcher, pathMax: 28 })
  assert.equal(none.files.size, 0)
  assert.equal(none.pages.size, 0)
  assert.match(none.unpinned[0]!.why, /library path is too long/)
})

test('a module importing through a comment is still one that imports', async () => {
  const url = 'https://esm.sh/a@1/a.mjs'
  const { fetcher } = cdn({
    [url]: { body: 'import /* the base */ "./base.js"; export const a = 1' },
  })
  const result = await pinScripts(
    [{ file: 'index.html', html: `<script type="module" src="${url}"></script>` }],
    { fetch: fetcher },
  )
  assert.equal(result.files.size, 0)
  assert.match(result.unpinned[0]!.why, /imports other files/)
})

test('pages are read one at a time, and a very large one is not looked at', async () => {
  const { asked, fetcher } = cdn({ [CHART]: { body: chartJs } })
  const reads: string[] = []
  const page = (file: string, html: string) => ({
    file,
    read: async () => (reads.push(file), Buffer.from(html)),
  })
  const big = `<script src="${CHART}"></script>` + ' '.repeat(PAGE_SCAN_MAX)
  const result = await pinScripts(
    [
      page('big.html', big),
      page('plain.html', '<p>Hi</p>'),
      page('index.html', `<script src="${CHART}"></script>`),
    ],
    { fetch: fetcher },
  )
  assert.deepEqual(reads, ['big.html', 'plain.html', 'index.html'])
  assert.equal(asked.length, 1)
  assert.deepEqual([...result.pages.keys()], ['index.html'])
  assert.match(result.unscanned[0]!.why, /larger than 2 MB/)
  assert.equal(result.unscanned[0]!.file, 'big.html')
})

test('a pin only a page left as it was would load is not kept', async () => {
  const { fetcher } = cdn({ [CHART]: { body: chartJs } })
  const big = `<script src="${CHART}"></script>` + ' '.repeat(PAGES_REWRITTEN_MAX)
  const result = await pinScripts([{ file: 'index.html', html: big }], { fetch: fetcher })
  assert.equal(result.pages.size, 0)
  assert.equal(result.files.size, 0)
  assert.deepEqual(result.pinned, [])
  assert.match(result.unscanned[0]!.why, /left as it was/)
})
