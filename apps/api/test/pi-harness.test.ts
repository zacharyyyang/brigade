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
  PI_ENDPOINT_PROTOCOL,
} from '@brigade/contracts'

// Against a local development database.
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

test('both Pi flags allow OpenRouter and endpoints without subscriptions', () => {
  const keys = ['pi_api_keys'] as const
  assert.equal(piOpen(keys), true)
  assert.equal(piOpen([]), false)
  assert.equal(piRunsOn(keys, 'openrouter'), true)
  assert.equal(piRunsOn(keys, 'endpoint'), true)
  assert.equal(piRunsOn(['pi_harness'], 'endpoint'), true)
  assert.equal(piRunsOn([], 'endpoint'), false)
  assert.equal(piRunsOn(keys, 'claude_code'), false)
  assert.equal(piRunsOn(keys, 'codex'), false)
  assert.equal(piRunsOn(new Set(['pi_harness']), 'claude_code'), false)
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

  test('the original Pi feature cannot run saved subscription models', async () => {
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(true)
    await openKeys(false)
    for (const model of ['claude-sonnet-5-5', 'gpt-6.1-sol', null]) {
      const id = await thread(model, accounts.main)
      await assert.rejects(specFor(db, await loadThread(db, id)), /Pi runs only OpenRouter/)
    }
  })

  test('reconnecting runners never receive old Pi prompts, follow-ups or retries', async () => {
    const { WorkspaceHub } = await import('../src/hub/workspace-hub.js')
    const { keepCommand } = await import('../src/runner-commands.js')
    const { specFor, loadThread } = await import('../src/thread-spec.js')
    await open(true)
    const id = await thread('openrouter/z-ai/glm-5.3', accounts.openrouter)
    const spec = await specFor(db, await loadThread(db, id))
    const old = {
      ...spec,
      teammate: { ...spec.teammate, model: 'claude-sonnet-5-5' },
      account: { ...spec.account, id: accounts.main, provider: 'claude_code' as const },
    }
    const hub = new WorkspaceHub(workspaceId, { load: () => undefined } as never)
    const conn = { protocolVersion: 999 } as never
    hub.runners.set(cloud, conn)
    const sent: string[] = []
    hub.send = (_conn, m) => {
      if ('commandId' in m) sent.push(m.commandId as string)
    }
    const base = {
      type: 'thread.prompt' as const,
      thread: spec,
      then: [],
      text: 'hello',
      memberId,
      attachments: [],
    }
    const endpoint = {
      ...spec,
      teammate: { ...spec.teammate, model: 'endpoint/acc/demo' },
      account: { ...spec.account, id: 'acc', provider: 'endpoint' as const },
    }
    const commands = [
      { ...base, thread: { ...endpoint, account: { ...endpoint.account, id: 'other' } } },
      { ...base, thread: { ...endpoint, fallbacks: [spec.account] } },

      { ...base, thread: old },
      { ...base, then: [old] },
      { ...base, thread: { ...spec, fallbacks: [old.account] } },
      { type: 'thread.retry' as const, thread: old, memberId },
    ]
    await db.session.updateMany({ where: { id }, data: { status: 'starting' } })
    for (const command of commands) {
      const commandId = randomUUID()
      await keepCommand({ id: cloud }, { ...command, commandId } as never)
      await hub.flushQueue(cloud, conn)
      assert.deepEqual(sent, [])
      assert.equal(
        (await prisma.runnerCommand.findUniqueOrThrow({ where: { id: commandId } })).status,
        'failed',
      )
    }
    await hub.flushQueue(cloud, conn)
    assert.equal(await db.ticket.count({ where: { sessionId: id, status: 'open' } }), 1)
    assert.notEqual((await db.session.findFirstOrThrow({ where: { id } })).status, 'starting')
    const previous = { protocolVersion: 68 } as never
    const updated = { protocolVersion: PI_ENDPOINT_PROTOCOL } as never
    for (const command of [
      { ...base, thread: endpoint },
      { ...base, then: [endpoint] },
      { type: 'thread.retry', thread: endpoint, memberId },
    ]) {
      sent.length = 0
      const commandId = randomUUID()
      await keepCommand({ id: cloud }, { ...command, commandId } as never)
      hub.runners.set(cloud, previous)
      await hub.flushQueue(cloud, previous)
      assert.deepEqual(sent, [])
      const row = await prisma.runnerCommand.findUniqueOrThrow({ where: { id: commandId } })
      assert.equal(row.status, 'pending')
      assert.equal(row.sentAt, null)
      hub.runners.set(cloud, updated)
      await hub.flushQueue(cloud, updated)
      assert.deepEqual(sent, [commandId])
      await prisma.runnerCommand.delete({ where: { id: commandId } })
    }
    await prisma.runnerCommand.deleteMany({ where: { sessionId: id } })
  })

  test('a routine cannot inherit a legacy Pi login or switch back to it', async () => {
    const { createSchedule, updateSchedule } = await import('../src/schedules.js')
    await open(true)
    const id = await thread('gpt-6.1-sol', accounts.codex)
    const { teammateId } = await db.session.findFirstOrThrow({ where: { id } })
    const scope = { organizationId: org, workspaceId, memberId, role: 'owner' as const }
    const input = {
      teammateId,
      title: 'Check',
      instructions: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
    }
    await assert.rejects(createSchedule(db, scope, input, { memberId }), /Pi runs only OpenRouter/)
    const saved = await createSchedule(
      db,
      scope,
      { ...input, run: { harness: 'pi', model: 'openrouter/z-ai/glm-5.3' } },
      { memberId },
    )
    await assert.rejects(
      updateSchedule(db, scope as never, saved.id, { run: null }),
      /Pi runs only OpenRouter/,
    )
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
      await assert.rejects(specFor(db, await loadThread(db, id)), /Pi runs only OpenRouter/)
    }
  })
})
