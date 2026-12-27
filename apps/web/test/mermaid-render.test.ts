import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drawMermaid } from '../lib/mermaid-render'

const flow = [
  'flowchart TD',
  '  A[国家与语言] --> B[搜索资源]',
  '  C[已有资源] --> B',
  '  B --> D[询价]',
  '  B --> E[核验]',
  '  D --> E',
  '  E --> F[效果追踪]',
  '  F --> D',
].join('\n')

test('Mermaid draws Chinese branches and cycles as a standalone SVG for both themes', async () => {
  const render = (dark: boolean) => drawMermaid({ id: 4, source: flow, dark })
  const [light, dark] = await Promise.all([render(false), render(true)])
  for (const result of [light, dark]) {
    assert.ok('svg' in result, 'error' in result ? result.error : '')
    assert.equal(result.id, 4)
    assert.match(result.svg, /^<svg /)
    assert.ok(result.width > 0 && result.height > 0)
    assert.match(result.svg, /国家与语言/)
    assert.match(result.svg, /效果追踪/)
    assert.doesNotMatch(result.svg, /<script|<foreignObject/)
    assert.deepEqual(result.warnings, [])
  }
  assert.notDeepEqual(light, dark)
})

test('sequence and Gantt diagrams draw independently of flowcharts', async () => {
  for (const source of [
    'sequenceDiagram\nAlice->>Bob: Hello',
    'gantt\nsection Tasks\nBuild: 2026-01-01, 2d',
  ]) {
    const result = await drawMermaid({ id: 5, source, dark: false })
    assert.ok('svg' in result, 'error' in result ? result.error : '')
    assert.match(result.svg, /<svg /)
  }
})

test('an invalid diagram produces an explicit error without a replacement image', async () => {
  const result = await drawMermaid({ id: 6, source: 'flowchart TD\n??? [', dark: false })
  assert.ok('error' in result)
  assert.ok(result.error.length > 0)
  assert.equal('svg' in result, false)
})
