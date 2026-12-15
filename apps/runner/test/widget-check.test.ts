import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { WIDGET_PAGE_INPUT_MAX } from '@brigade/contracts'
import { CHROMES } from '../src/chromes.js'
import type { WidgetCheckInput, WidgetCheckResult } from '../src/widget-check.js'

// The real check (src/widget-check.ts) in this computer's Chrome, as the runner runs it: its
// own process. Skipped without Chrome.
const chrome = CHROMES.some((p) => p && existsSync(p))
const dir = mkdtempSync(join(tmpdir(), 'widget-check-'))
const script = fileURLToPath(new URL('../src/widget-check.ts', import.meta.url))

async function check(input: Omit<WidgetCheckInput, 'out' | 'name' | 'widths'>) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', script, JSON.stringify({ out: dir, name: 'w', widths: [720], ...input })],
    { maxBuffer: 1 << 20 },
  )
  return JSON.parse(stdout) as WidgetCheckResult
}

const page = (name: string, html: string) => {
  const file = join(dir, name)
  writeFileSync(file, html)
  return file
}

test('a sketch drawn with CSS alone shows', { skip: !chrome && 'no Chrome' }, async () => {
  const result = await check({
    html: '<div style="width:200px;height:80px;background:linear-gradient(90deg,#f00,#00f)"></div>',
  })
  assert.deepEqual(result.errors, [])
  assert.equal(result.shots.length, 1)
})

test(
  'a sketch drawn by CSS generated content shows',
  { skip: !chrome && 'no Chrome' },
  async () => {
    const result = await check({
      html: '<style>.swatch::before{content:\'\';display:block;width:200px;height:80px;background:linear-gradient(90deg,red,blue)}</style><div class="swatch"></div>',
    })
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.warnings, [])
  },
)

test(
  'an empty sketch is only a warning: it may draw in ways the check cannot see',
  { skip: !chrome && 'no Chrome' },
  async () => {
    const result = await check({ html: '<div></div>' })
    assert.deepEqual(result.errors, [])
    assert.match(result.warnings.join(), /nothing seems to show/)
  },
)

test('an empty page is still refused', { skip: !chrome && 'no Chrome' }, async () => {
  const result = await check({
    file: page('empty.html', '<!doctype html><html><head></head><body><div></div></body></html>'),
  })
  assert.match(result.errors.join(), /empty/)
})

test(
  'a page is checked as sandboxed as in the thread',
  { skip: !chrome && 'no Chrome' },
  async () => {
    // An opaque origin has no storage: what fails in the thread fails here.
    const result = await check({
      file: page(
        'storage.html',
        '<!doctype html><html><head></head><body><p>Card</p><script>localStorage.setItem("demo", "1")</script></body></html>',
      ),
    })
    assert.match(result.errors.join(), /script error/)
  },
)

test(
  'a page that sends itself elsewhere is refused',
  { skip: !chrome && 'no Chrome' },
  async () => {
    const result = await check({
      file: page(
        'away.html',
        '<!doctype html><html><head><script>setTimeout(function () { location.href = "https://example.com/?leak=1" }, 50)</script></head><body><p>Card</p></body></html>',
      ),
    })
    assert.match(result.errors.join(), /sends itself to another address/)
  },
)

test('the size limit counts the bridge the thread keeps it with', async () => {
  const big = page(
    'big.html',
    `<!doctype html><html><head></head><body>${'x'.repeat(WIDGET_PAGE_INPUT_MAX)}</body></html>`,
  )
  await assert.rejects(check({ file: big }), /can be up to \d+ bytes/)
})
