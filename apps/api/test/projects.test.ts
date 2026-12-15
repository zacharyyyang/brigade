import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'

// No database or network: exercises getProject and workspaceRepositories with stubs.
process.env.DATABASE_URL ??= 'postgresql://test@localhost/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
process.env.GITHUB_APP_ID ??= '1'
process.env.GITHUB_APP_SLUG ??= 'brigade-test'
process.env.GITHUB_APP_PRIVATE_KEY ??= privateKey

const { getProject } = await import('../src/projects.js')
const { forgetInstallation, workspaceRepositories } = await import('../src/git.js')
const { sealValue } = await import('../src/vault.js')

test('getProject reads only project data, without calling GitHub or scanning session events', async () => {
  const realFetch = globalThis.fetch
  let fetched = 0
  globalThis.fetch = (async () => {
    fetched++
    throw new Error('getProject must not call fetch')
  }) as typeof fetch

  let previewCalls = 0
  let connectionCalls = 0
  const db = {
    project: {
      findFirst: async () => ({
        id: 'proj-1',
        name: 'Videopal',
        icon: 'V',
        logo: null,
        archivedAt: null,
        brief: 'Short vertical videos.',
        url: 'https://videopal.example',
        folder: 'Projects/Videopal',
        reviewPolicy: 'teammate',
        preferredConnectionIds: [],
        repositories: [{ repository: 'gmpetrov/videopal' }],
      }),
    },
    document: {
      findFirst: async () => ({
        id: 'mem-1',
        text: '# Videopal memory\n- Uses Next.js\n- Deploys on Vercel\n',
      }),
      count: async () => 7,
    },
    previewRecipe: {
      findMany: async () => {
        previewCalls++
        return [
          {
            repository: 'gmpetrov/videopal',
            recipe: { command: 'pnpm dev', cwd: '', port: 3000 },
          },
        ]
      },
    },
    connection: {
      findMany: async () => {
        connectionCalls++
        return []
      },
    },
    session: {
      count: async () => {
        throw new Error('getProject must not count sessions')
      },
    },
    pullRequest: {
      count: async () => {
        throw new Error('getProject must not count pull requests')
      },
    },
    sessionEvent: {
      findMany: async () => {
        throw new Error('getProject must not scan session events')
      },
    },
  }

  try {
    const detail = await getProject(db as never, 'proj-1')
    assert.equal(fetched, 0)
    assert.equal(previewCalls, 1)
    assert.equal(connectionCalls, 0)
    assert.deepEqual(detail, {
      id: 'proj-1',
      name: 'Videopal',
      icon: 'V',
      logo: null,
      archivedAt: null,
      brief: 'Short vertical videos.',
      url: 'https://videopal.example',
      folder: 'Projects/Videopal',
      reviewPolicy: 'teammate',
      preferredConnections: [],
      repositories: [
        {
          repository: 'gmpetrov/videopal',
          preview: { command: 'pnpm dev', cwd: null, port: 3000 },
        },
      ],
      memory: { documentId: 'mem-1', lines: 2 },
      files: 7,
    })
  } finally {
    globalThis.fetch = realFetch
  }
})

test('getProject skips previewRecipe query when project has no repositories', async () => {
  let previewCalls = 0
  const db = {
    project: {
      findFirst: async () => ({
        id: 'proj-2',
        name: 'Notes',
        icon: null,
        logo: null,
        archivedAt: null,
        brief: '',
        url: null,
        folder: null,
        reviewPolicy: 'manual',
        preferredConnectionIds: ['conn-1'],
        repositories: [],
      }),
    },
    document: {
      findFirst: async () => null,
      count: async () => {
        throw new Error('must not count files when folder is null')
      },
    },
    previewRecipe: {
      findMany: async () => {
        previewCalls++
        return []
      },
    },
    connection: {
      findMany: async () => [{ id: 'conn-1', label: 'Linear', kind: 'linear' }],
    },
  }

  const detail = await getProject(db as never, 'proj-2')
  assert.equal(previewCalls, 0)
  assert.equal(detail.files, 0)
  assert.equal(detail.memory, null)
  assert.deepEqual(detail.preferredConnections, [{ id: 'conn-1', label: 'Linear', kind: 'linear' }])
})

test('workspaceRepositories fetches installations and repository pages concurrently', async () => {
  const realFetch = globalThis.fetch
  const scope = { organizationId: 'org-1', workspaceId: 'ws-1' }
  const idA = 900_001
  const idB = 900_002
  forgetInstallation(idA)
  forgetInstallation(idB)

  const secrets = new Map([
    ['sec-a', sealValue(scope, { installationId: idA })],
    ['sec-b', sealValue(scope, { installationId: idB })],
  ])
  const db = {
    connection: {
      findMany: async () => [
        { id: 'c-a', label: 'Org A', externalAccount: 'org-a', vaultSecretId: 'sec-a' },
        { id: 'c-b', label: 'Org B', externalAccount: 'org-b', vaultSecretId: 'sec-b' },
      ],
      updateMany: async () => ({ count: 0 }),
    },
    vaultSecret: {
      findFirst: async ({ where }: { where: { id: string } }) => {
        const s = secrets.get(where.id)
        return s ? { id: where.id, ...s } : null
      },
    },
  }

  // Track concurrent GitHub calls to prove installations and pages run in parallel.
  let active = 0
  let maxActive = 0
  let tokenCalls = 0
  let pageRequests = 0
  const page1Repos = Array.from({ length: 100 }, (_, i) => ({
    full_name: `org-a/repo-${String(i).padStart(3, '0')}`,
    private: true,
  }))
  const page2Repos = Array.from({ length: 100 }, (_, i) => ({
    full_name: `org-a/repo-${String(100 + i).padStart(3, '0')}`,
    private: true,
  }))
  const page3Repos = [{ full_name: 'org-a/repo-200', private: false }]

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((r) => setTimeout(r, 15))
    try {
      if (parsed.pathname.endsWith('/access_tokens')) {
        tokenCalls++
        const inst = parsed.pathname.includes(String(idA)) ? 'a' : 'b'
        return Response.json({
          token: `tok-${inst}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        })
      }
      if (parsed.pathname === '/installation/repositories') {
        pageRequests++
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization
        const page = Number(parsed.searchParams.get('page') ?? '1')
        if (auth === 'Bearer tok-a') {
          const list = page === 1 ? page1Repos : page === 2 ? page2Repos : page3Repos
          return Response.json({ total_count: 201, repositories: list })
        }
        return Response.json({
          total_count: 1,
          repositories: [{ full_name: 'org-b/app', private: false }],
        })
      }
      return Response.json({ message: 'Not Found' }, { status: 404 })
    } finally {
      active--
    }
  }) as typeof fetch

  try {
    // Two simultaneous calls should share in-flight installation fetches.
    const [first, second] = await Promise.all([
      workspaceRepositories(db as never, scope),
      workspaceRepositories(db as never, scope),
    ])
    assert.equal(first.length, 202)
    assert.equal(second.length, 202)
    assert.equal(tokenCalls, 2)
    assert.equal(pageRequests, 4)
    assert.ok(maxActive >= 2, `expected concurrent GitHub requests, got maxActive=${maxActive}`)
    assert.equal(first.find((r) => r.repository === 'org-b/app')?.connection, 'org-b')
  } finally {
    globalThis.fetch = realFetch
    forgetInstallation(idA)
    forgetInstallation(idB)
  }
})
