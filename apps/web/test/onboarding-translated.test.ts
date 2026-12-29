// The plan buttons of onboarding on a page the browser has translated, in a real Chrome. A
// translation puts each text in <font> elements of its own, so the text nodes React made are no
// longer in the page. A button that adds its spinner before such a text made React throw
// (NotFoundError on insertBefore) and take the page down, on the click that opens Stripe.
// Skipped where no Chrome is installed (CHROME_PATH, else /usr/bin/google-chrome).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { after, before, describe, test } from 'node:test'
import { build } from 'esbuild'
import { type Browser, chromium } from 'playwright-core'

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const skip = existsSync(CHROME) ? false : `no Chrome at ${CHROME}`
const APP = 'https://app.test'
const STRIPE = 'https://checkout.stripe.test/session'

const ME = {
  user: { id: 'u1', name: 'Ada', email: 'ada@example.com', image: null },
  onboardingAnswers: {},
  organizations: [{ id: 'o1', name: 'Ada', slug: 'ada', role: 'owner' }],
  activeOrganizationId: 'o1',
  role: 'owner',
  workspaces: [{ id: 'w1', name: 'Ada', logo: null }],
  activeWorkspaceId: 'w1',
  memberId: 'm1',
  aiReady: false,
}
const BILLING = {
  enabled: true,
  plan: null,
  trial: null,
  trialAvailable: true,
  aiIncludedAvailable: true,
}

/** What Chrome's translation does to the page: each text moves into <font><font>…</font></font>. */
function translate() {
  const walker = document.createTreeWalker(document.querySelector('main')!, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  while (walker.nextNode()) texts.push(walker.currentNode as Text)
  for (const text of texts) {
    if (!text.data.trim()) continue
    const outer = document.createElement('font')
    const inner = outer.appendChild(document.createElement('font'))
    inner.textContent = `[fr] ${text.data}`
    text.replaceWith(outer)
  }
}

describe('onboarding, translated by the browser', { skip }, () => {
  let browser: Browser
  let script: string

  before(async () => {
    const { outputFiles } = await build({
      stdin: {
        contents: `
          import { createRoot } from 'react-dom/client'
          import Onboarding from '@/app/onboarding/page'
          import { TooltipProvider } from '@/components/ui/tooltip'
          createRoot(document.getElementById('root')).render(
            <TooltipProvider><Onboarding /></TooltipProvider>)`,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
      },
      plugins: [
        {
          name: 'router',
          setup(b) {
            b.onResolve({ filter: /^next\/navigation$/ }, (args) => ({
              path: args.path,
              namespace: 'router',
            }))
            b.onLoad({ filter: /.*/, namespace: 'router' }, () => ({
              contents: `const router = { push() {}, replace() {}, refresh() {} }
                export const useRouter = () => router
                export const usePathname = () => '/onboarding'
                export const useSearchParams = () => new URLSearchParams()
                export const useParams = () => ({})`,
            }))
          },
        },
      ],
      define: {
        'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(APP),
        'process.env.NEXT_PUBLIC_DEMO': '""',
        'process.env.NODE_ENV': '"production"',
        'process.env': '{}',
      },
      bundle: true,
      write: false,
      jsx: 'automatic',
      logLevel: 'error',
    })
    script = outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  })
  after(() => browser?.close())

  /** The plans, translated; the click's request waits in the API until `answer(status)`. */
  async function plans(billing: object) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(String(e)))
    const asked = Promise.withResolvers<string>()
    const reply = Promise.withResolvers<number>()
    await page.routeWebSocket('**/*', () => undefined)
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (route.request().isNavigationRequest())
        return route.fulfill({
          contentType: 'text/html',
          body: url.origin === APP ? '<body><div id="root"></div></body>' : 'Stripe',
        })
      if (url.pathname === '/api/billing/trial' || url.pathname === '/api/billing/checkout') {
        asked.resolve(url.pathname + (route.request().postDataJSON()?.tier ?? ''))
        const status = await reply.promise
        return route.fulfill({
          status,
          json: status === 200 ? { url: STRIPE } : { message: 'Stripe is not answering' },
        })
      }
      const answers: Record<string, unknown> = {
        '/api/me': ME,
        '/api/accounts': [],
        '/api/computers': {
          cloudAvailable: true,
          billing: true,
          cloudEntitled: false,
          computers: [],
        },
        '/api/billing': { ...BILLING, ...billing },
      }
      const json = answers[url.pathname]
      return json ? route.fulfill({ json }) : route.fulfill({ status: 404, json: {} })
    })
    await page.goto(`${APP}/onboarding`)
    await page.addScriptTag({ content: script })
    await page.getByText('How would you like to use Brigade?').waitFor()
    await page.evaluate(translate)
    return { page, errors, asked: asked.promise, answer: reply.resolve }
  }

  const buttons = [
    { label: '[fr] Start 7-day free trial', billing: {}, asks: '/api/billing/trial' },
    {
      label: '[fr] Continue free trial',
      billing: { trial: { status: 'pending', endsAt: null, usedMinutes: 0 } },
      asks: '/api/billing/trial',
    },
    {
      label: '[fr] Subscribe',
      billing: { trialAvailable: false, aiIncludedAvailable: false },
      asks: '/api/billing/checkoutstarter',
    },
    { label: '[fr] Subscribe', billing: {}, asks: '/api/billing/checkoutincluded' },
  ]
  for (const { label, billing, asks } of buttons)
    test(`${label} (${asks}) shows its spinner and opens Stripe`, { timeout: 30_000 }, async () => {
      const { page, errors, asked, answer } = await plans(billing)
      const button = page.locator('button', { hasText: label })
      await button.click()
      assert.equal(await asked, asks)
      assert.deepEqual(errors, [])
      await button.getByRole('status', { name: 'Opening Stripe' }).waitFor({ state: 'attached' })
      answer(200)
      await page.waitForURL(STRIPE)
      assert.deepEqual(errors, [])
      await page.close()
    })

  test('a refused checkout takes the spinner away and says why', { timeout: 30_000 }, async () => {
    const { page, errors, asked, answer } = await plans({})
    const button = page.locator('button', { hasText: '[fr] Start 7-day free trial' })
    await button.click()
    await asked
    assert.deepEqual(errors, [])
    await button.getByRole('status').waitFor({ state: 'attached' })
    answer(500)
    await page.locator('main p.text-destructive-text').waitFor()
    await button.getByRole('status').waitFor({ state: 'detached' })
    assert.equal(await button.isEnabled(), true)
    assert.deepEqual(errors, [])
    await page.close()
  })
})
