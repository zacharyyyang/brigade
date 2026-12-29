import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SCORE, SearchHit, searchHitId, searchText, titleScore } from '../dist/index.js'

test('searchText: lower case, no accents, punctuation as spaces', () => {
  assert.equal(searchText('Launch-Checklist.md'), 'launch checklist md')
  assert.equal(searchText('  Créer  la   doc '), 'creer la doc')
})

test("a file's name is its last part without its extension", () => {
  const path = 'Projects/Brigade/launch-checklist.md'
  assert.equal(titleScore('launch checklist', path, 'file'), SCORE.exact)
  assert.equal(titleScore('launch-checklist', path, 'file'), SCORE.exact)
  assert.equal(titleScore('launch check', path, 'file'), SCORE.prefix)
  assert.equal(titleScore('brigade launch', path, 'file'), SCORE.words)
  // Not a file: its whole title.
  assert.equal(titleScore('launch checklist', path), SCORE.words)
})

test('tiers, from the name as typed to a typo', () => {
  assert.equal(titleScore('Pricing', 'pricing'), SCORE.exact)
  assert.equal(titleScore('docs pub', 'Docs publiques du lancement'), SCORE.prefix)
  assert.equal(titleScore('lancement docs', 'Docs publiques du lancement'), SCORE.words)
  assert.equal(titleScore('ancement', 'Docs publiques du lancement'), SCORE.inside)
  assert.equal(titleScore('cecklist', 'Launch checklist'), SCORE.near)
  assert.equal(titleScore('creer', 'Créer la documentation'), SCORE.prefix)
  assert.equal(titleScore('  ', 'anything'), 0)
})

test('search hits keep their source document and identify each archived line', () => {
  const source = {
    path: 'workspace.md',
    documentId: 'memory',
    sessionId: null,
    title: 'Same',
    snippet: 'Same',
  }
  const archive = { ...source, kind: 'archived_memory' }
  const current = SearchHit.parse({ ...source, kind: 'workspace_memory' })
  const a = SearchHit.parse({ ...archive, lineId: 'a' })
  const b = SearchHit.parse({ ...archive, lineId: 'b' })
  assert.equal(a.documentId, current.documentId)
  assert.equal(b.documentId, current.documentId)
  assert.deepEqual([current, a, b].map(searchHitId), ['memory', 'archived:a', 'archived:b'])
  assert.equal(searchHitId({ ...a, snippet: 'Different match' }), searchHitId(a))
  assert.equal(SearchHit.safeParse(archive).success, false)
  assert.equal(SearchHit.safeParse({ ...archive, lineId: '' }).success, false)
})
