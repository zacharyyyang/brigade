import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FileLinksProvider } from '../components/file-links'
import { TooltipProvider } from '../components/ui/tooltip'
import { chatCopyActions } from '../lib/chat-copy'

Object.assign(globalThis, { React })
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {}' }
    return nextLoad(url, context)
  },
})

const { Markdown, MessageWithCode, ExternalLinks } = await import('../components/markdown')

function markdown(text: string, restricted = false) {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(FileLinksProvider, {
        value: { open: () => {}, threadId: 't1', base: 'notes/daily' },
        children: createElement(ExternalLinks, {
          value: restricted ? { label: 'Unavailable' } : undefined,
          children: createElement(Markdown, { text }),
        }),
      }),
    ),
  )
}

test('preserves an exact selection independently of the URL and its label', () => {
  const href = 'https://example.test/a?src=x%20y#section'
  assert.deepEqual(chatCopyActions({ href, label: 'Report', selection: '  part\n' }), [
    { kind: 'selection', value: '  part\n' },
    { kind: 'open', value: href },
    { kind: 'link', value: href },
    { kind: 'text', value: 'Report' },
  ])
  assert.deepEqual(chatCopyActions({ href: 'mailto:team@example.test' }), [
    { kind: 'link', value: 'mailto:team@example.test' },
  ])
})

test('offers to open a web link in the browser, beside copying it', () => {
  assert.deepEqual(chatCopyActions({ href: 'http://localhost:3002/app', label: 'Preview' }), [
    { kind: 'open', value: 'http://localhost:3002/app' },
    { kind: 'link', value: 'http://localhost:3002/app' },
    { kind: 'text', value: 'Preview' },
  ])
  assert.deepEqual(chatCopyActions({ href: 'mailto:team@example.test', label: 'Mail' }), [
    { kind: 'link', value: 'mailto:team@example.test' },
    { kind: 'text', value: 'Mail' },
  ])
})

test('only links to another site offer the default browser; a link back to the dashboard does not', () => {
  const origin = 'https://brigade.example'
  assert.deepEqual(chatCopyActions({ href: 'https://gen-optima.test/preview', label: 'Preview' }, origin), [
    { kind: 'open', value: 'https://gen-optima.test/preview' },
    { kind: 'link', value: 'https://gen-optima.test/preview' },
    { kind: 'text', value: 'Preview' },
  ])
  assert.deepEqual(chatCopyActions({ href: `${origin}/app/threads/t1`, label: 'Thread' }, origin), [
    { kind: 'link', value: `${origin}/app/threads/t1` },
    { kind: 'text', value: 'Thread' },
  ])
})

test('excludes non-web schemes, inline credentials, broken links and ordinary text', () => {
  for (const href of [
    'javascript:void(0)',
    'file:///note.txt',
    'data:text/plain,example',
    'https://user@example.test',
    'blob:https://example.test/id',
    'https://',
    '',
  ]) {
    assert.deepEqual(chatCopyActions({ href, label: 'Example' }), [])
  }
  assert.deepEqual(chatCopyActions({}), [])
})

test('an attachment offers the file and its pixels without a download address', () => {
  const image = 'https://example.test/api/attachments/id/content'
  const path = 'reports/final.png'
  assert.deepEqual(chatCopyActions({ href: image, path, image, label: 'Chart' }), [
    { kind: 'image', value: image },
    { kind: 'path', value: path },
    { kind: 'text', value: 'Chart' },
  ])
})

test('markdown copies resolved paths from the same buttons that open files', () => {
  const html = markdown('[Report](../report%20one.md#details) and ![Chart](fig.png)')
  assert.match(html, /data-chat-path="notes\/report one.md"/)
  assert.match(html, /data-chat-path="notes\/daily\/fig.png"/)
  assert.match(html, /<img [^>]*data-chat-image/)
})

test('normal markdown links keep href and restricted ones do not become copy targets', () => {
  const text = '[**Example**](https://example.test/a)'
  assert.match(markdown(text), /<a [^>]*href="https:\/\/example.test\/a"/)
  assert.doesNotMatch(markdown(text, true), /href=|data-chat-|example\.test/)
})

test('a plain user URL keeps its surrounding text without turning into a clickable link', () => {
  const text = '(https://example.test/abc), https://example.test/b\u3002'
  const html = renderToStaticMarkup(createElement(MessageWithCode, { text }))
  assert.doesNotMatch(html, /<a\b/)
  assert.equal(html.replace(/<[^>]*>/g, ''), text)
  assert.match(html, /data-chat-url[^>]*>https:\/\/example.test\/abc<\/span>\),/)
  assert.match(html, /data-chat-url[^>]*>https:\/\/example.test\/b<\/span>\u3002/)
})
