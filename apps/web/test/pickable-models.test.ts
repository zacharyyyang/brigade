import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Account } from '../lib/api'
import { endpointModels, pickableModels } from '../lib/pickable-models'

test('Pi offers each endpoint separately alongside OpenRouter, without subscription models', () => {
  const local = {
    id: 'a',
    provider: 'endpoint',
    label: 'Local',
    computer: { id: 'mac', kind: 'member_machine', name: 'Mac' },
    status: 'ready',
    endpoint: { baseUrl: 'http://localhost:8000/v1', models: ['vendor/demo'] },
  } as Account
  const accounts: Account[] = [
    local,
    {
      ...local,
      id: 'b',
      label: 'Remote',
      status: 'unverified',
      computer: { id: 'cloud', kind: 'cloud', name: 'Cloud' },
    },
    { ...local, id: 'c', status: 'signing_in' },
    { ...local, id: 'd', status: 'needs_sign_in' },
    { ...local, id: 'e', status: 'exhausted' },
  ]
  const endpoints = endpointModels(accounts)
  assert.deepEqual(
    endpointModels(accounts, 'cloud').map((m) => m.id),
    ['endpoint/b/vendor/demo'],
  )
  assert.deepEqual(
    endpointModels(accounts, 'mac').map((m) => m.id),
    ['endpoint/a/vendor/demo'],
  )
  assert.deepEqual(pickableModels('pi', endpoints, []), [])
  for (const feature of ['pi_api_keys', 'pi_harness']) {
    const models = pickableModels('pi', endpoints, [feature])
    assert.ok(models.some((m) => m.id.startsWith('openrouter/')))
    assert.deepEqual(
      models.filter((m) => !m.id.startsWith('openrouter/')),
      [
        { id: 'endpoint/a/vendor/demo', label: 'vendor/demo', description: 'On Local' },
        { id: 'endpoint/b/vendor/demo', label: 'vendor/demo', description: 'On Remote' },
      ],
    )
  }
})
