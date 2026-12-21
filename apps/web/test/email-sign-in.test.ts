import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const chrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const skip = existsSync(chrome) ? false : 'Chrome unavailable'

test(
  'email sign-in accepts a correction but submits only once through navigation',
  { skip, timeout: 30_000 },
  async () => {
    const { outputFiles } = await build({
      stdin: {
        contents: `
        import {createRoot} from 'react-dom/client'
        import {EmailSignIn} from '@/components/email-sign-in'
        createRoot(document.body).render(<EmailSignIn submitLabel="Sign in"
          onSignedIn={() => document.title += 'signed in'} />)
      `,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
      },
      define: {
        'process.env.NEXT_PUBLIC_API_URL': '"https://app.test"',
        'process.env.NEXT_PUBLIC_DEMO': '"0"',
        'process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY': 'undefined',
        'process.env.NODE_ENV': '"production"',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
    })
    const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox'] })
    try {
      const page = await browser.newPage()
      page.setDefaultTimeout(5000)
      const pending = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      const sending = Promise.withResolvers<void>()
      const releaseSend = Promise.withResolvers<void>()
      const recipients: string[] = []
      let requests = 0
      await page.route('**/*', async (route) => {
        const path = new URL(route.request().url()).pathname
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' })
        if (path === '/api/auth/email-otp/send-verification-otp') {
          recipients.push(route.request().postDataJSON().email)
          sending.resolve()
          await releaseSend.promise
        }
        if (path === '/api/auth/sign-in/email-otp') {
          requests++
          if (requests === 1) return route.fulfill({ status: 400, json: { code: 'INVALID_OTP' } })
          started.resolve()
          await pending.promise
        }
        await route.fulfill({ json: { success: true } })
      })
      await page.goto('https://app.test/')
      await page.addScriptTag({ content: outputFiles[0]!.text })
      const email = page.getByLabel('Email', { exact: true })
      await email.fill('member@example.com')
      await email.press('Enter')
      await sending.promise
      // Keep typing and submit again while the first address is still being sent.
      await page.keyboard.press('Home')
      await page.keyboard.type('other')
      await page.keyboard.press('Enter')
      releaseSend.resolve()
      const code = page.locator('#code')
      await code.waitFor()
      assert.deepEqual(recipients, ['member@example.com'])
      assert.equal(await page.locator('form p span').textContent(), recipients[0])
      await code.fill('111111')
      await code.press('Enter')
      await page.getByText(/That code is not right/).waitFor()
      await code.fill('222222')
      await page.evaluate(() => {
        const form = document.querySelector('form')!
        for (let i = 0; i < 40; i++) form.requestSubmit()
      })
      await started.promise
      assert.equal(requests, 2)
      assert.equal(await code.isDisabled(), true)
      assert.equal(await page.getByText('Send a new code').isDisabled(), true)
      pending.resolve()
      await page.waitForFunction(() => document.title.length > 0)
      assert.equal(requests, 2)
      assert.equal(await page.title(), 'signed in')
      // Navigation is still pending. The consumed code cannot be sent again.
      await page.evaluate(() => document.querySelector('form')!.requestSubmit())
      assert.equal(
        await page.getByRole('button', { name: 'Sign in', exact: true }).isDisabled(),
        true,
      )
      assert.equal(requests, 2)
    } finally {
      await browser.close()
    }
  },
)
