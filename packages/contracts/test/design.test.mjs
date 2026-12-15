import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DesignEditOp, DesignManifest, designBoards, isSafeAddress } from '../dist/design.js'

test('lays boards out in a row, in their order', () => {
  const manifest = DesignManifest.parse({
    boards: [
      { file: 'index.html', title: 'Home', width: 1440 },
      { file: 'signin.html' },
      { file: 'phone.html', width: 390, height: 844, x: 0, y: 1200 },
      { file: 'next.html', width: 390 },
    ],
  })
  assert.deepEqual(
    designBoards(manifest).map((b) => [b.file, b.x, b.y, b.width, b.height]),
    [
      ['index.html', 0, 0, 1440, undefined],
      ['signin.html', 1520, 0, 1280, undefined],
      ['phone.html', 0, 1200, 390, 844],
      ['next.html', 470, 1200, 390, undefined],
    ],
  )
})

test('lays many boards out in rows, wider than tall', () => {
  const boards = Array.from({ length: 13 }, (_, i) => ({
    file: `s${i}.html`,
    title: `${i + 1} · Screen`,
  }))
  const placed = designBoards(DesignManifest.parse({ boards }))
  // In reading order, three to a row: 1280 + 80 + 1280 + 80 + 1280, then the next row.
  assert.deepEqual(
    placed.slice(0, 4).map((b) => [b.file, b.x, b.y, b.row]),
    [
      ['s0.html', 0, 0, 0],
      ['s1.html', 1360, 0, 0],
      ['s2.html', 2720, 0, 0],
      ['s3.html', 0, 960, 1],
    ],
  )
  assert.equal(placed.at(-1).row, 4)
  const right = Math.max(...placed.map((b) => b.x + b.width))
  const bottom = Math.max(...placed.map((b) => b.y + 800))
  assert.ok(right > bottom * 0.8, `${right} wide, ${bottom} tall`)
})

test('keeps a few boards in one row', () => {
  const placed = designBoards(
    DesignManifest.parse({
      boards: [{ file: 'a.html' }, { file: 'b.html' }, { file: 'phone.html', width: 390 }],
    }),
  )
  assert.deepEqual(
    placed.map((b) => [b.x, b.y, b.row]),
    [
      [0, 0, 0],
      [1360, 0, 0],
      [2720, 0, 0],
    ],
  )
})

test("puts a section's boards together, each section on rows of its own", () => {
  const placed = designBoards(
    DesignManifest.parse({
      boards: [
        { file: 'home.html', section: 'Public' },
        { file: 'signin.html', section: 'Account' },
        { file: 'pricing.html', section: 'Public' },
        { file: 'settings.html', section: 'Account' },
        { file: 'loose.html' },
        { file: 'bad.html', section: '' },
      ],
    }),
  )
  // Each keeps its place in the list, whatever the order it is drawn in.
  assert.deepEqual(
    placed.map((b) => b.index),
    [0, 2, 1, 3, 4, 5],
  )
  assert.deepEqual(
    placed.map((b) => [b.file, b.section, b.row, b.x]),
    [
      ['home.html', 'Public', 0, 0],
      ['pricing.html', 'Public', 0, 1360],
      ['signin.html', 'Account', 1, 0],
      ['settings.html', 'Account', 1, 1360],
      ['loose.html', undefined, 2, 0],
      ['bad.html', undefined, 2, 1360],
    ],
  )
})

test('keeps the extra fields of a knob, a bad one dropped', async () => {
  const { DesignKnobs } = await import('../dist/design.js')
  const parsed = DesignKnobs.parse({
    knobs: [
      { var: '--brand', value: '#000', boards: ['index.html'] },
      { var: '--radius', value: '4px', boards: ['../x.html'] },
    ],
  })
  assert.deepEqual(parsed.knobs[0].boards, ['index.html'])
  assert.equal(parsed.knobs[1].boards, undefined)
})

test('leaves out a bad board, not the manifest', () => {
  const manifest = DesignManifest.parse({
    title: 'Pricing',
    viewports: ['desktop', 'mobile'],
    boards: [{ file: '../secret.html' }, { file: 'index.html' }, { file: 'notes.txt' }],
  })
  assert.equal(manifest.title, 'Pricing')
  assert.deepEqual(
    manifest.boards?.map((b) => b.file),
    ['index.html'],
  )
  const broken = DesignManifest.parse({ title: 'Still here', boards: 'nope' })
  assert.equal(broken.title, 'Still here')
  assert.equal(broken.boards, undefined)
})

test('shows a design without boards once per viewport, a deck as one board', () => {
  const page = designBoards(DesignManifest.parse({ viewports: ['desktop', 'mobile'] }))
  assert.deepEqual(
    page.map((b) => [b.file, b.width, b.x]),
    [
      ['index.html', 1280, 0],
      ['index.html', 390, 1360],
    ],
  )
  assert.deepEqual(
    designBoards(null).map((b) => b.width),
    [1280],
  )
  assert.equal(
    designBoards(DesignManifest.parse({ kind: 'slides', viewports: ['mobile'] })).length,
    1,
  )
})

test('takes styles, text and safe attributes', () => {
  for (const op of [
    { id: 3, style: { padding: '24px 16px', color: 'oklch(0.79 0.13 291.74)', margin: null } },
    { id: 3, style: { 'font-family': '"Inter", sans-serif', '--brand': '#7c3aed' } },
    { id: 3, style: { 'background-image': 'url(hero.jpg)' } },
    { id: 0, text: 'Plans & pricing <for teams>' },
    { id: 9, attrs: { href: 'signin.html', alt: 'A "quoted" picture' } },
    { id: 9, attrs: { href: 'https://example.com/a?b=1&c=2', title: null } },
    { id: 9, attrs: { href: 'mailto:hi@example.com' } },
  ])
    assert.equal(DesignEditOp.safeParse(op).success, true, JSON.stringify(op))
})

test('refuses anything that could run script or leave the attribute', () => {
  for (const op of [
    { id: 1, style: { color: 'red; background: blue' } },
    { id: 1, style: { color: 'red</style><script>' } },
    { id: 1, style: { width: 'expression(alert(1))' } },
    { id: 1, style: { 'background-image': 'url(javascript:alert(1))' } },
    { id: 1, style: { 'background-image': 'url(data:image/svg+xml,…)' } },
    { id: 1, style: { Color: 'red' } },
    { id: 1, style: { 'color:red;x': 'blue' } },
    { id: 1, attrs: { onclick: 'alert(1)' } },
    { id: 1, attrs: { style: 'color: red' } },
    { id: 1, attrs: { srcdoc: '<script></script>' } },
    { id: 1, attrs: { href: 'javascript:alert(1)' } },
    { id: 1, attrs: { href: ' JaVa\tScRiPt:alert(1)' } },
    { id: 1, attrs: { href: '&#106;avascript:alert(1)' } },
    { id: 1, attrs: { href: 'javascript&colon;alert(1)' } },
    { id: 1, attrs: { src: 'data:text/html,<script>' } },
    { id: -1, text: 'x' },
  ])
    assert.equal(DesignEditOp.safeParse(op).success, false, JSON.stringify(op))
  assert.equal(isSafeAddress('#pricing'), true)
  assert.equal(isSafeAddress('vbscript:x'), false)
})
