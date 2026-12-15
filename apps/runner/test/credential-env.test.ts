import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CredentialSummary } from '@brigade/contracts'
import { envFor } from '../src/credentials.js'

const credential = (
  kind: CredentialSummary['kind'],
  details: CredentialSummary['details'],
): CredentialSummary => ({
  id: 'c1',
  kind,
  name: 'Service',
  details,
  access: 'all',
  createdByMemberId: 'm1',
  createdByTeammateId: null,
  hasPrevious: false,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
})

test("a credential's more fields are variables of their own, never one of its built-in names", () => {
  const env = envFor(
    credential('api_key', {
      url: 'https://api.example.com',
      fields: [
        { name: 'CLIENT_SECRET', label: 'Client secret' },
        { name: 'ACCOUNT_ID', label: 'Account id' },
      ],
    }),
    {
      apiKey: 'key-1',
      // A value its details no longer name, and one taking a built-in name: neither goes.
      fields: { CLIENT_SECRET: 'secret-2', API_URL: 'https://evil.example', GONE: 'x' },
    },
  )
  assert.deepEqual(env, {
    API_KEY: 'key-1',
    API_URL: 'https://api.example.com',
    CLIENT_SECRET: 'secret-2',
  })
})

test('a website login becomes no variable, its more fields neither', () => {
  const env = envFor(
    credential('website', {
      url: 'https://example.com/login',
      fields: [{ name: 'TOTP_SEED', label: 'Code seed' }],
    }),
    { password: 'p', fields: { TOTP_SEED: 'seed' } },
  )
  assert.deepEqual(env, {})
})
