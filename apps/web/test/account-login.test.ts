import assert from 'node:assert/strict'
import { test } from 'node:test'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AccountCard } from '../components/account-card'
import { TooltipProvider } from '../components/ui/tooltip'
import type { Account, AccountLogin } from '../lib/api'

Object.assign(globalThis, { React })

function card(login: AccountLogin | null, over: Partial<Account> = {}) {
  const account = {
    id: 'acct',
    mine: true,
    provider: 'codex',
    source: 'brigade',
    status: login?.state === 'open_url' ? 'signing_in' : 'needs_sign_in',
    computer: { kind: 'cloud', name: 'Cloud', id: 'c' },
    ...over,
  } as Account
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(AccountCard, {
        account,
        login,
        onAct: async () => {},
      }),
    ),
  )
}

test('ChatGPT shows the prerequisite and a copyable code before leaving Brigade', () => {
  const url = 'https://auth.openai.com/codex/device'
  const html = card({ state: 'open_url', flow: 'device', url, userCode: 'TEST-12345' })
  assert.match(html, /Security/)
  assert.match(html, /device code/i)
  assert.match(html, /admin/)
  assert.match(html, /15 minutes/)
  assert.match(html, /TEST-12345/)
  assert.match(html, /Copy code/)
  assert.ok(html.indexOf('Copy code') < html.indexOf(url))
  assert.doesNotMatch(html, /Signed in with|Get a new code|href="[^"]*TEST-/)
})

test('an expired or interrupted ChatGPT sign-in offers a fresh code only to the account owner', () => {
  const failed = { state: 'failed', error: 'Sign-in timed out' } as const
  const html = card(failed)
  assert.match(html, /timed out/)
  assert.match(html, /Get a new code/)
  assert.doesNotMatch(html, /Signed in with/)
  assert.match(card(null), /Get a new code/)
  assert.doesNotMatch(card(null, { mine: false }), /Get a new code/)
  assert.doesNotMatch(card(null, { status: 'ready' }), /Get a new code/)
})

test('Claude keeps the paste flow and offers retry after a failed launch', () => {
  const claude = { provider: 'claude_code' } as const
  const html = card({ state: 'open_url', flow: 'paste', url: 'https://claude.ai/login' }, claude)
  assert.match(html, /Open Claude sign-in/)
  assert.match(html, /Paste the code here/)
  assert.doesNotMatch(html, /Copy code|ChatGPT/)
  assert.match(card({ state: 'failed', error: 'Error: spawn UNKNOWN' }, claude), /Try again/)
})
