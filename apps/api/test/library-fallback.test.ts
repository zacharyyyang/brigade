import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isBareFileName } from '../src/library-fallback.js'

test('a bare file name is one folder-less name, never a path', () => {
  for (const name of ['cover.jpg', '10-bold.md', 'a.b.c.json', '报告-2026.pdf'])
    assert.equal(isBareFileName(name), true, name)
  for (const path of [
    '',
    ' ',
    ' cover.jpg',
    'a/b.md',
    'Projects/a/b.md',
    '/etc/passwd',
    'C:\\Users\\a.txt',
    '..',
    '.',
    'a\0b',
  ])
    assert.equal(isBareFileName(path), false, JSON.stringify(path))
})
