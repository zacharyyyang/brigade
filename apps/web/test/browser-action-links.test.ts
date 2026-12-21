import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FileLinksProvider } from '../components/file-links'
import { TooltipProvider } from '../components/ui/tooltip'

// The component's JSX compiles to React.createElement here, and transitive CSS imports are no-ops.
Object.assign(globalThis, { React })
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {}' }
    return nextLoad(url, context)
  },
})

const { CopyableCode, ExternalLinks, Markdown } = await import('../components/markdown')
type ExternalLinkOverride = import('../components/markdown').ExternalLinkOverride
const { TicketCard } = await import('../components/thread-view')
type TicketTakeover = import('../components/thread-view').TicketTakeover

function renderMarkdown(text: string, external?: ExternalLinkOverride) {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(FileLinksProvider, {
        value: { open: () => {}, threadId: 't1' },
        children: createElement(ExternalLinks, {
          value: external,
          children: createElement(CopyableCode, {
            children: createElement(Markdown, { text }),
          }),
        }),
      }),
    ),
  )
}

test('without an external-link override, markdown links and backticked URLs render as external anchors', () => {
  const html = renderMarkdown(
    'Open [App Store Connect](https://appstoreconnect.apple.com) or `https://idmsa.apple.com/signin`.',
  )
  assert.match(html, /<a href="https:\/\/appstoreconnect\.apple\.com" target="_blank"/)
  assert.match(html, /<a href="https:\/\/idmsa\.apple\.com\/signin" target="_blank"/)
})

test('with a browser-takeover override, external links render as buttons instead of anchors', () => {
  const html = renderMarkdown(
    'Open [App Store Connect](https://appstoreconnect.apple.com), https://developer.apple.com, or `https://idmsa.apple.com/signin`.',
    { label: "Open in Riley's browser", open: () => {} },
  )
  assert.doesNotMatch(html, /<a\b/)
  assert.match(html, /<button[^>]*>App Store Connect<svg[^>]*lucide-monitor/)
  assert.match(html, /<button[^>]*>https:\/\/developer\.apple\.com<svg[^>]*lucide-monitor/)
  assert.match(html, /<button[^>]*>https:\/\/idmsa\.apple\.com\/signin<svg[^>]*lucide-monitor/)
  // Backticked URLs keep their copy button beside the browser-takeover trigger.
  assert.match(html, /aria-label="Copy https:\/\/idmsa\.apple\.com\/signin"/)
})

test('with takeover unavailable, external links render as non-clickable text and copyable code', () => {
  const html = renderMarkdown(
    'Open [App Store Connect](https://appstoreconnect.apple.com) or `https://idmsa.apple.com/signin`.',
    {},
  )
  assert.doesNotMatch(html, /<a\b/)
  assert.doesNotMatch(html, /lucide-monitor/)
  assert.match(html, /<span[^>]*>App Store Connect<\/span>/)
  assert.match(html, /<code[^>]*>https:\/\/idmsa\.apple\.com\/signin<\/code>/)
  assert.match(html, /aria-label="Copy https:\/\/idmsa\.apple\.com\/signin"/)
})

test('non-http links and relative file links are unaffected by external-link overrides', () => {
  const html = renderMarkdown(
    'See [notes.md](notes.md) or [support](mailto:support@example.com).',
    { label: "Open in Riley's browser", open: () => {} },
  )
  assert.match(html, /<button[^>]*>notes\.md<\/button>/)
  assert.match(html, /<a href="mailto:support@example\.com"/)
})

function renderTicket({
  browser,
  takeover,
  canAnswer = true,
  answered = false,
}: {
  browser?: boolean
  takeover?: TicketTakeover
  canAnswer?: boolean
  answered?: boolean
}) {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(TicketCard, {
        item: {
          kind: 'ticket',
          key: 'k1',
          requestId: 'req-1',
          title: 'Check launch crash report',
          asks: [
            {
              id: 'a1',
              type: 'action',
              title: 'Sign in to [App Store Connect](https://appstoreconnect.apple.com)',
              steps: ['Complete 2FA at `https://idmsa.apple.com/signin`'],
              ...(browser ? { browser: true } : {}),
            },
          ],
          ...(answered
            ? { answer: { action: 'answered', replies: { a1: { type: 'action', done: true } } } }
            : {}),
        },
        canAnswer,
        takeover,
        teammates: [{ id: 't1', name: 'Riley' }],
        askerId: 't1',
        askerName: 'Riley',
        onAnswer: async () => {},
      }),
    ),
  )
}

test('TicketCard routes links in browser-action asks to takeover buttons instead of anchors', () => {
  const html = renderTicket({
    browser: true,
    takeover: { mine: false, open: async () => {} },
  })
  assert.doesNotMatch(html, /<a\b/)
  assert.match(html, /<button[^>]*>App Store Connect<svg[^>]*lucide-monitor/)
  assert.match(html, /<button[^>]*>https:\/\/idmsa\.apple\.com\/signin<svg[^>]*lucide-monitor/)
  assert.match(html, /Take over Riley&#x27;s browser/)
})

test('TicketCard disables external anchors in browser-action asks when takeover is unavailable or answered', () => {
  const noTakeover = renderTicket({ browser: true, takeover: undefined })
  assert.doesNotMatch(noTakeover, /<a\b/)
  assert.doesNotMatch(noTakeover, /lucide-monitor/)
  assert.match(noTakeover, /aria-label="Copy https:\/\/idmsa\.apple\.com\/signin"/)

  const answered = renderTicket({
    browser: true,
    takeover: { mine: false, open: async () => {} },
    answered: true,
  })
  assert.doesNotMatch(answered, /<a\b/)
  assert.match(answered, /App Store Connect/)
})

test('TicketCard keeps normal external anchors on non-browser action asks', () => {
  const html = renderTicket({
    browser: false,
    takeover: { mine: false, open: async () => {} },
  })
  assert.match(html, /<a href="https:\/\/appstoreconnect\.apple\.com" target="_blank"/)
  assert.match(html, /<a href="https:\/\/idmsa\.apple\.com\/signin" target="_blank"/)
})
