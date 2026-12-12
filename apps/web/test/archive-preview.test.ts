import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TOOL_SUFFIX } from '@brigade/contracts'
import { archiveBytes, archiveEntries } from '../lib/archive-preview'
import { documentLink } from '../lib/document-link'
import { zipFiles } from '../lib/zip'
test('a descriptive caption still opens the document by id', () => {
  const opened: unknown[] = []
  const links = {
    openDocument: (file: unknown) => {
      opened.push(file)
    },
  }
  documentLink({ id: 'f1', label: 'Watch the launch video' }, links).open?.()
  assert.deepEqual(opened, [{ id: 'f1', path: 'Watch the launch video' }])
  assert.equal(documentLink({ id: '../bad', label: 'old' }, links).open, undefined)
  for (const ext of ['zip', 'mp4'])
    assert.equal(
      documentLink({ id: 'f2', label: 'Projects/launch.' + ext }, links).extension,
      ext.toUpperCase(),
    )
})
test('archive lists names without extracting files and bounds output', async () => {
  const zip = await zipFiles(
    Array.from({ length: 101 }, (_, i) => ({ path: 'd/é' + i + '.txt', data: 'hello' })),
  )
  const bytes = await archiveBytes(new Response(zip))
  const result = archiveEntries(bytes)
  assert.equal(result.count, 101)
  assert.equal(result.entries.length, 100)
  assert.equal(result.entries[0], 'd/é0.txt')
  assert.throws(() => archiveEntries(bytes.slice(0, -1)))
  await assert.rejects(archiveBytes(new Response(new Uint8Array(8388609))))
})

// An app's folder ends in TOOL_SUFFIX: `.tool` on this branch, `.webapp` once Tools became Apps.
test('app and design mentions keep the file panel route even with an entry ID', () => {
  for (const label of [
    `Film/review${TOOL_SUFFIX}`,
    `Film/review${TOOL_SUFFIX}/index.html`,
    'Film/demo.design/index.html',
  ]) {
    assert.equal(
      documentLink({ id: 'f1', label }, { openDocument: () => assert.fail() }).open,
      undefined,
    )
  }
})
test('unflagged names use CP437', async () => {
  const bytes = await archiveBytes(new Response(await zipFiles([{ path: 'cafe.txt', data: '' }])))
  const view = new DataView(bytes.buffer)
  const directory = view.getUint32(bytes.length - 6, true)
  view.setUint16(6, 0, true)
  view.setUint16(directory + 8, 0, true)
  bytes[33] = bytes[directory + 49] = 0x82
  assert.deepEqual(archiveEntries(bytes).entries, ['café.txt'])
})
