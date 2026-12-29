import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ThreadSpec } from '@brigade/contracts'
import { agentKey } from '../src/harness/index.js'
import { instructions } from '../src/instructions.js'

const baseSpec = (overrides: Partial<ThreadSpec> = {}): ThreadSpec =>
  ({
    sessionId: 's1',
    starter: true,
    teammate: {
      id: 'neon',
      name: 'Neon',
      harness: 'claude_code',
      kind: 'teammate',
      instructions: '',
    },
    connectors: [],
    fallbacks: [],
    harnesses: ['claude_code', 'codex'],
    skills: [],
    items: [],
    designSystems: [],
    projects: [],
    library: 'read',
    libraryFolders: [],
    project: {
      id: 'p1',
      name: 'Brigade',
      brief: '',
      folder: 'Projects/Brigade',
      repositories: [],
      connections: [],
    },
    ...overrides,
  }) as unknown as ThreadSpec

const emptyMemory = { workspace: null, project: null, teammate: null, dir: '/tmp/mem' }

test('agentKey changes when library access or folder grants change', () => {
  const readOnly = agentKey(baseSpec({ library: 'read', libraryFolders: [] }))
  const readWrite = agentKey(baseSpec({ library: 'read_write', libraryFolders: [] }))
  const folderGrant = agentKey(
    baseSpec({
      library: 'read',
      libraryFolders: [{ path: 'Projects/Brigade', access: 'read_write' }],
    }),
  )
  const folderOrderA = agentKey(
    baseSpec({
      library: 'read',
      libraryFolders: [
        { path: 'Projects/B', access: 'read_write' },
        { path: 'Projects/A', access: 'read_write' },
      ],
    }),
  )
  const folderOrderB = agentKey(
    baseSpec({
      library: 'read',
      libraryFolders: [
        { path: 'Projects/A', access: 'read_write' },
        { path: 'Projects/B', access: 'read_write' },
      ],
    }),
  )
  assert.notEqual(readOnly, readWrite)
  assert.notEqual(readOnly, folderGrant)
  assert.notEqual(readWrite, folderGrant)
  assert.equal(folderOrderA, folderOrderB)
})

test('read-only instructions omit save_to_library hints and tell the teammate how to request access', () => {
  const text = instructions(
    baseSpec({ library: 'read', libraryFolders: [] }),
    emptyMemory,
    '/lib',
    {
      ready: false,
    },
  )
  assert.doesNotMatch(text, /save_to_library/)
  assert.doesNotMatch(text, /Save what you make for it there/)
  assert.match(text, /The library is read-only for you/)
  assert.match(text, /kind `library`/)
})

test('read_write instructions keep save_to_library and project saving guidance', () => {
  const text = instructions(
    baseSpec({
      library: 'read_write',
      libraryFolders: [{ path: 'Finance', access: 'read' }],
    }),
    emptyMemory,
    '/lib',
    { ready: false },
  )
  assert.match(text, /save_to_library/)
  assert.match(text, /Save what you make for it there/)
  assert.match(text, /exact returned .*document:id.*videos and audio play in chat/)
  assert.match(text, /These folders are read-only for you: Finance\//)
  assert.match(text, /kind `library`/)
})
