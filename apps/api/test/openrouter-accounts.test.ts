import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import {
  AddAccount,
  PI_ENDPOINT_PROTOCOL,
  endpointModel,
  isHarnessModel,
  loginName,
  loginOf,
  modelLabel,
  parseEndpointModel,
  teammateHarness,
  threadRun,
} from '@brigade/contracts'

// OpenRouter accounts (docs/harnesses.md), behind the pi_harness feature: an API key only Pi runs
// on, for OpenRouter's models (Account.provider openrouter). A Pi teammate on an OpenRouter model
// runs on the member's OpenRouter accounts and never on a Claude or ChatGPT login, nor one on a
// Claude model on an OpenRouter key. Against the API's development database (apps/api/.env), in an
// organization of its own removed at the end; skipped when no database answers.
const envFile = new URL('../.env', import.meta.url)
if (!process.env.DATABASE_URL && existsSync(envFile))
  process.env.DATABASE_URL = parseEnv(readFileSync(envFile, 'utf8')).DATABASE_URL
process.env.DATABASE_URL ??= 'postgresql://localhost:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')

const { prisma, scoped } = await import('../src/db.js')
const database = await Promise.race([
  prisma.$queryRaw`select 1`.then(() => true),
  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
]).catch(() => false)

const KIMI = 'openrouter/moonshotai/kimi-k3.1-pro'

test('a Pi teammate on an OpenRouter model runs on an OpenRouter key, on the others on their vendor’s login', () => {
  assert.equal(loginOf('pi', KIMI), 'openrouter')
  assert.equal(loginOf('pi', 'claude-opus-5-5'), 'claude_code')
  assert.equal(loginOf('pi', 'gpt-6.2-sol'), 'codex')
  assert.equal(loginName('openrouter'), 'OpenRouter')
  assert.ok(isHarnessModel('pi', KIMI))
  // Only Pi runs OpenRouter's models.
  assert.ok(!isHarnessModel('claude_code', KIMI))
})

test("an endpoint's model names its account, and only Pi runs it", () => {
  const model = endpointModel('acc_1', 'meta-llama/Llama-4-Maverick')
  assert.equal(model, 'endpoint/acc_1/meta-llama/Llama-4-Maverick')
  assert.deepEqual(parseEndpointModel(model), {
    accountId: 'acc_1',
    model: 'meta-llama/Llama-4-Maverick',
  })
  assert.equal(parseEndpointModel('openrouter/z-ai/glm-5.3'), undefined)
  assert.equal(loginOf('pi', model), 'endpoint')
  assert.ok(isHarnessModel('pi', model))
  assert.ok(!isHarnessModel('codex', model))
  assert.equal(modelLabel('pi', model), 'meta-llama/Llama-4-Maverick')
  // A thread's pick of one stands, as HARNESS_MODELS' do.
  assert.deepEqual(threadRun({ harness: 'pi', model: null }, { harness: 'pi', model }), {
    harness: 'pi',
    model,
  })
})

test("an endpoint's address: https, or http for localhost; never a login, query or fragment", () => {
  const add = (baseUrl: string) =>
    AddAccount.safeParse({ computerId: 'c', provider: 'endpoint', baseUrl }).success
  assert.ok(add('https://api.together.xyz/v1'))
  assert.ok(add('http://localhost:11434/v1'))
  assert.ok(!add('http://api.together.xyz/v1'))
  assert.ok(!add('https://user:pass@api.together.xyz/v1'))
  assert.ok(!add('https://api.together.xyz/v1?key=x'))
  // Not even empty: `/models` goes after the path.
  assert.ok(!add('https://api.together.xyz/v1?'))
  assert.ok(!add('https://api.together.xyz/v1#'))
  assert.ok(!add('ftp://api.together.xyz/v1'))
})

test('a stored harness no teammate can have reads as Claude Code', () => {
  assert.equal(teammateHarness('openrouter'), 'claude_code')
  assert.equal(teammateHarness('pi'), 'pi')
  assert.deepEqual(
    threadRun({ harness: 'openrouter', model: null }, { harness: null, model: null }),
    {
      harness: 'claude_code',
      model: null,
    },
  )
})

describe(
  'a thread with a Pi teammate on an OpenRouter model',
  { skip: !database && 'no database answers' },
  () => {
    const suffix = randomUUID().slice(0, 8)
    const org = `org-or-${suffix}`
    const userId = `user-or-${suffix}`
    const memberId = `member-or-${suffix}`
    let workspaceId = ''
    let db: ReturnType<typeof scoped>
    let cloud = ''
    const accounts = {} as Record<'claude' | 'key' | 'second' | 'together' | 'groq', string>
    let flagBefore: Awaited<ReturnType<typeof prisma.featureFlag.findUnique>> = null

    const open = (on: boolean) =>
      prisma.featureFlag.upsert({
        where: { key: 'pi_harness' },
        create: { key: 'pi_harness', workspaceIds: on ? [workspaceId] : [] },
        update: { everyone: false, emails: [], workspaceIds: on ? [workspaceId] : [] },
      })

    before(async () => {
      await prisma.organization.create({ data: { id: org, name: 'OpenRouter', slug: org } })
      await prisma.user.create({ data: { id: userId, name: 'Ada', email: `${userId}@test.local` } })
      await prisma.member.create({
        data: { id: memberId, organizationId: org, userId, role: 'owner' },
      })
      workspaceId = (
        await prisma.workspace.create({ data: { organizationId: org, name: 'OpenRouter' } })
      ).id
      db = scoped({ organizationId: org, workspaceId })
      flagBefore = await prisma.featureFlag.findUnique({ where: { key: 'pi_harness' } })
      cloud = (
        await db.computer.create({
          data: { kind: 'cloud', name: 'Cloud computer', status: 'running' },
        } as never)
      ).id
      const account = async (provider: string, label: string, isDefault: boolean) =>
        (
          await db.account.create({
            data: {
              memberId,
              computerId: cloud,
              provider,
              label,
              status: 'ready',
              isDefault,
              source: 'brigade',
            },
          } as never)
        ).id
      accounts.claude = await account('claude_code', 'Claude', true)
      accounts.key = await account('openrouter', 'OpenRouter', true)
      accounts.second = await account('openrouter', 'Second key', false)
      accounts.together = await account('endpoint', 'Together', true)
      accounts.groq = await account('endpoint', 'Groq', false)
    })

    after(async () => {
      if (flagBefore) {
        const { key: _key, updatedAt: _at, ...rest } = flagBefore
        await prisma.featureFlag.update({ where: { key: 'pi_harness' }, data: rest })
      } else await prisma.featureFlag.deleteMany({ where: { key: 'pi_harness' } })
      if (workspaceId) await prisma.workspace.deleteMany({ where: { id: workspaceId } })
      await prisma.member.deleteMany({ where: { organizationId: org } })
      await prisma.organization.deleteMany({ where: { id: org } })
      await prisma.user.deleteMany({ where: { id: userId } })
    })

    async function thread(harness: string, model: string | null, accountId: string | null) {
      const teammate = await db.teammate.create({
        data: { name: `Pi ${randomUUID().slice(0, 4)}`, harness, model },
      } as never)
      const session = await db.session.create({
        data: {
          teammateId: teammate.id,
          startedByMemberId: memberId,
          computerId: cloud,
          accountId,
          title: 'OpenRouter',
          status: 'idle',
        } as never,
      })
      await db.threadTeammate.create({
        data: { sessionId: session.id, teammateId: teammate.id } as never,
      })
      return session.id
    }

    test('runs on an OpenRouter key, with the member’s other keys to fall back on', async () => {
      const { specFor, loadThread } = await import('../src/thread-spec.js')
      await open(true)
      // Its thread last ran on the Claude account: an OpenRouter model never takes it.
      const id = await thread('pi', KIMI, accounts.claude)
      const spec = await specFor(db, await loadThread(db, id))
      assert.equal(spec.teammate.harness, 'pi')
      assert.equal(spec.teammate.model, KIMI)
      assert.deepEqual(spec.account, {
        id: accounts.key,
        provider: 'openrouter',
        source: 'brigade',
      })
      assert.deepEqual(
        spec.fallbacks.map((a) => a.id),
        [accounts.second],
      )
    })

    test('Pi on a Claude model never runs on an OpenRouter key', async () => {
      const { specFor, loadThread } = await import('../src/thread-spec.js')
      await open(true)
      const id = await thread('pi', 'claude-opus-5-5', accounts.key)
      await assert.rejects(specFor(db, await loadThread(db, id)), /Pi runs only OpenRouter/)
    })

    test('a project brief is never written with an OpenRouter key', async () => {
      const { briefAccount } = await import('../src/project-sites.js')
      await db.account.updateMany({
        where: { id: accounts.claude },
        data: { status: 'needs_sign_in' },
      })
      try {
        const scope = { memberId, workspaceId, organizationId: org } as never
        const picked = await briefAccount(db, scope)
        assert.ok(!('account' in picked))
      } finally {
        await db.account.updateMany({ where: { id: accounts.claude }, data: { status: 'ready' } })
      }
    })

    test("an endpoint's model runs on its own endpoint only, never another one", async () => {
      const { specFor, loadThread } = await import('../src/thread-spec.js')
      await open(true)
      // The default endpoint is Together, and the thread last ran there: Groq's model runs on Groq.
      const id = await thread('pi', endpointModel(accounts.groq, 'llama-4'), accounts.together)
      const spec = await specFor(db, await loadThread(db, id))
      assert.deepEqual(spec.account, { id: accounts.groq, provider: 'endpoint', source: 'brigade' })
      assert.deepEqual(spec.fallbacks, [])
    })

    test('a protocol-68 runner can still use OpenRouter but needs an update for endpoints', async () => {
      const { hubs } = await import('../src/hub.js')
      const { specFor, loadThread } = await import('../src/thread-spec.js')
      await open(true)
      const id = await thread('pi', endpointModel(accounts.groq, 'llama-4'), null)
      const router = await thread('pi', KIMI, accounts.key)
      const get = hubs.get
      let protocol = 68
      hubs.get = (workspace) =>
        new Proxy(get(workspace), {
          get: (target, key) =>
            key === 'runnerProtocol' ? async () => protocol : Reflect.get(target, key),
        })
      try {
        await assert.rejects(
          specFor(db, await loadThread(db, id)),
          /too old to run an OpenAI-compatible/,
        )
        assert.equal(
          (await specFor(db, await loadThread(db, router))).account.provider,
          'openrouter',
        )
        protocol = PI_ENDPOINT_PROTOCOL
        assert.equal((await specFor(db, await loadThread(db, id))).account.id, accounts.groq)
      } finally {
        hubs.get = get
      }
    })

    test("an endpoint's model whose account is gone does not run", async () => {
      const { specFor, loadThread } = await import('../src/thread-spec.js')
      await open(true)
      const id = await thread('pi', endpointModel('gone_account', 'llama-4'), null)
      await assert.rejects(
        specFor(db, await loadThread(db, id)),
        /No OpenAI-compatible endpoint account/,
      )
    })

    test('without the feature, it does not run', async () => {
      const { specFor, loadThread } = await import('../src/thread-spec.js')
      await open(false)
      const id = await thread('pi', KIMI, accounts.key)
      await assert.rejects(specFor(db, await loadThread(db, id)), /not open to this workspace/)
    })
  },
)
