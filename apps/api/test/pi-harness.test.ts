import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import {
  harnessClosed,
  harnessOpen,
  loginOf,
  piOpen,
  piRunsOn,
  PI_KEYS_ONLY,
} from '@brigade/contracts'

// Teammates on Pi (docs/harnesses.md), behind the pi_harness feature: a thread's spec says Pi, and
// runs on the login of its model's vendor, on the member's accounts as any teammate does (any
// name, with fallbacks); without the feature it does not run. With pi_api_keys alone, it runs only
// on API keys (OpenRouter, endpoints), never on a Claude or ChatGPT login. Against the API's
// development database (apps/api/.env), in an organization of its own removed at the end; skipped
// when no database answers.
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

test('a Pi teammate runs on its model’s login', () => {
  assert.equal(loginOf('pi', 'claude-sonnet-5-5'), 'claude_code')
  assert.equal(loginOf('pi', 'gpt-6.1-sol'), 'codex')
  // Default: Opus, on Claude.
  assert.equal(loginOf('pi', null), 'claude_code')
  assert.equal(loginOf('codex', null), 'codex')
})

test('pi_api_keys opens Pi on API keys only, pi_harness on every login', () => {
  const keys = ['pi_api_keys'] as const
  assert.equal(piOpen(keys), true)
  assert.equal(piOpen([]), false)
  assert.equal(piRunsOn(keys, 'openrouter'), true)
  assert.equal(piRunsOn(keys, 'endpoint'), true)
  assert.equal(piRunsOn(keys, 'claude_code'), false)
  assert.equal(piRunsOn(keys, 'codex'), false)
  assert.equal(piRunsOn(new Set(['pi_harness']), 'claude_code'), true)
  assert.equal(harnessOpen(keys, { harness: 'pi', model: 'openrouter/z-ai/glm-5.3' }), true)
  assert.equal(harnessOpen(keys, { harness: 'pi', model: 'endpoint/acc_1/llama' }), true)
  // Pi's Default is a Claude model.
  assert.equal(harnessOpen(keys, { harness: 'pi', model: null }), false)
  assert.equal(harnessOpen(keys, { harness: 'pi', model: 'gpt-6.1-sol' }), false)
  assert.equal(harnessOpen([], { harness: 'antigravity', model: null }), false)
  assert.equal(harnessOpen(['antigravity_harness'], { harness: 'antigravity', model: null }), true)
  assert.equal(harnessOpen([], { harness: 'codex', model: null }), true)
  // Refused on Pi with pi_api_keys: it says which models it runs.
  assert.equal(harnessClosed({ harness: 'pi', model: null }, keys), PI_KEYS_ONLY)
  assert.equal(
    harnessClosed({ harness: 'pi', model: null }, []),
    'This harness is not open to this workspace',
  )
})

describe('a thread with a teammate on Pi', { skip: !database && 'no database answers' }, () => {
  const suffix = randomUUID().slice(0, 8)
  const org = `org-pi-${suffix}`
  const userId = `user-pi-${suffix}`
  const memberId = `member-pi-${suffix}`
  let workspaceId = ''
  let db: ReturnType<typeof scoped>
  let cloud = ''
  const accounts = {} as Record<'main' | 'second' | 'codex' | 'openrouter', string>
  let flagBefore: Awaited<ReturnType<typeof prisma.featureFlag.findUnique>> = null
  let keysBefore: Awaited<ReturnType<typeof prisma.featureFlag.findUnique>> = null

  const open = (on: boolean) =>
    prisma.featureFlag.upsert({
      where: { key: 'pi_harness' },
      create: { key: 'pi_harness', workspaceIds: on ? [workspaceId] : [] },
      update: { everyone: false, emails: [], workspaceIds: on ? [workspaceId] : [] },
    })
  const openKeys = (on: boolean) =>
    prisma.featureFlag.upsert({
      where: { key: 'pi_api_keys' },
      create: { key: 'pi_api_keys', workspaceIds: on ? [workspaceId] : [] },
      update: { everyone: false, emails: [], workspaceIds: on ? [workspaceId] : [] },
    })

  before(async () => {
    await prisma.organization.create({ data: { id: org, name: 'Pi', slug: org } })
    await prisma.user.create({ data: { id: userId, name: 'Ada', email: `${userId}@test.local` } })
    await prisma.member.create({
      data: { id: memberId, organizationId: org, userId, role: 'owner' },
    })
    workspaceId = (await prisma.workspace.create({ data: { organizationId: org, name: 'Pi' } })).id
    db = scoped({ organizationId: org, workspaceId })
    flagBefore = await prisma.featureFlag.findUnique({ where: { key: 'pi_harness' } })
    keysBefore = await prisma.featureFlag.findUnique({ where: { key: 'pi_api_keys' } })
    cloud = (
      await db.computer.create({
        data: { kind: 'cloud', name: 'Cloud computer', status: 'running' },
      } as never)
    ).id
    const account = async (provider: string, label: string, isDefault: boolean) =>
      (
        await db.account.create({
          data: { memberId, computerId: cloud, provider, label, status: 'ready', isDefault },
        } as never)
      ).id
    accounts.main = await account('claude_code', 'Claude', true)
    accounts.second = await account('claude_code', 'Second Claude', false)
    accounts.codex = await account('codex', 'ChatGPT', false)
    accounts.openrouter = await account('openrouter', 'OpenRouter', false)
  })

  after(async () => {
    if (flagBefore) {
      const { key: _key, updatedAt: _at, ...rest } = flagBefore
      await prisma.featureFlag.update({ where: { key: 'pi_harness' }, data: rest })
    } else await prisma.featureFlag.deleteMany({ where: { key: 'pi_harness' } })
    if (keysBefore) {
      const { key: _key, updatedAt: _at, ...rest } = keysBefore
      await prisma.featureFlag.update({ where: { key: 'pi_api_keys' }, data: rest })
    } else await prisma.featureFlag.deleteMany({ where: { key: 'pi_api_keys' } })
    if (workspaceId) await prisma.workspace.deleteMany({ where: { id: workspaceId } })
    await prisma.member.deleteMany({ where: { organizationId: org } })
    await prisma.organization.deleteMany({ where: { id: org } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  async function thread(model: string | null, accountId: string) {
    const teammate = await db.teammate.create({
      data: { name: `Pia ${randomUUID().slice(0, 4)}`, harness: 'pi', model },
    } as never)
    const session = await db.session.create({
      data: {
        teammateId: teammate.id,
        startedByMemberId: memberId,
        computerId: cloud,
        accountId,
        title: 'Benchmark',
        status: 'idle',
      } as never,
    })
    await db.threadTeammate.create({
      data: { sessionId: session.id, teammateId: teammate.id } as never,
    })
    return session.id
  }

  test('runs on the thread’s account, any name, with the others to fall back on', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(true)
    const id = await thread('claude-sonnet-5-5', accounts.main)
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.teammate.harness, 'pi')
    assert.equal(spec.teammate.model, 'claude-sonnet-5-5')
    assert.deepEqual(spec.account, {
      id: accounts.main,
      provider: 'claude_code',
      source: 'machine',
    })
    assert.deepEqual(
      spec.fallbacks.map((a) => a.id),
      [accounts.second],
    )
  })

  test('a GPT model runs on a ChatGPT account', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(true)
    const id = await thread('gpt-6.1-sol', accounts.main)
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.account.id, accounts.codex)
    assert.equal(spec.account.provider, 'codex')
  })

  test('without the feature, it does not run', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(false)
    await openKeys(false)
    const id = await thread('claude-sonnet-5-5', accounts.main)
    await assert.rejects(specFor(db, await loadThread(db, id)), /not open to this workspace/)
  })

  test('with pi_api_keys alone, an OpenRouter model runs on its key', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(false)
    await openKeys(true)
    const id = await thread('openrouter/z-ai/glm-5.3', accounts.openrouter)
    const spec = await specFor(db, await loadThread(db, id))
    assert.equal(spec.teammate.harness, 'pi')
    assert.equal(spec.account.id, accounts.openrouter)
    assert.equal(spec.account.provider, 'openrouter')
  })

  test('with pi_api_keys alone, a Claude or ChatGPT model does not run', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(false)
    await openKeys(true)
    for (const model of ['claude-sonnet-5-5', 'gpt-6.1-sol', null]) {
      const id = await thread(model, accounts.main)
      await assert.rejects(
        specFor(db, await loadThread(db, id)),
        /Pi runs only OpenRouter and OpenAI-compatible endpoint models/,
      )
    }
  })
})
