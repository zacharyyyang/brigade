// Bare repository cache self-healing: an incomplete disk restore (e.g. a dropped .pack
// file whose .idx stayed behind) or a corrupted object must rebuild the cache instead of
// failing every checkout and prefetch forever, while transport/auth errors leave it intact.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import type { ThreadSpec } from '@brigade/contracts'

const home = await mkdtemp(join(tmpdir(), 'brigade-repo-cache-'))
process.env.BRIGADE_HOME = home
const { checkout, isCorruptGitError, prefetch, repairCaches, rescueObjects, sweep } =
  await import('../src/repos.js')

test.after(() => rm(home, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Riley',
      GIT_AUTHOR_EMAIL: 'riley@example.com',
      GIT_COMMITTER_NAME: 'Riley',
      GIT_COMMITTER_EMAIL: 'riley@example.com',
    },
  })
    .toString()
    .trim()

const emptyBundles = {
  put: async () => undefined,
  get: async () => null,
}

async function makeRemote(name: string) {
  const remotes = join(home, 'remotes')
  const seed = join(home, `seed-${name}`)
  const origin = join(remotes, 'acme', `${name}.git`)
  await mkdir(seed, { recursive: true })
  await mkdir(join(remotes, 'acme'), { recursive: true })
  git(seed, 'init', '-q', '-b', 'main')
  await writeFile(join(seed, 'README.md'), `# ${name}\n${'hello world\n'.repeat(200)}`)
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'initial')
  execFileSync('git', ['clone', '-q', '--bare', seed, origin])
  git(origin, 'gc', '-q')
  git(seed, 'remote', 'add', 'origin', origin)
  const url = `${pathToFileURL(remotes).href}/`
  const access = { url, token: 'test', author: { name: 'Riley', email: 'riley@example.com' } }
  const spec = (sessionId: string) =>
    ({
      sessionId,
      teammate: { id: 'tm-1', name: 'Riley' },
      git: access,
    }) as unknown as ThreadSpec
  const cache = join(home, 'repos', 'acme', `${name}.git`)
  return { remotes, seed, origin, url, access, spec, cache }
}

async function pushCommit(seed: string, file: string, content: string, msg: string) {
  await writeFile(join(seed, file), content)
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', msg)
  git(seed, 'push', '-q', 'origin', 'main')
}

test('isCorruptGitError distinguishes local cache corruption from transport/auth/branch errors', () => {
  for (const msg of [
    'error: Could not read 2174e0d4d6112fa001d7100e5deaab0b2a427812\n' +
      'error: Could not read 983d62f948a2561ae11e44273ba620bd84cb3004\n' +
      'fatal: pack has 30 unresolved deltas\n' +
      'fatal: fetch-pack: invalid index-pack output',
    'fatal: packed object 1234567890abcdef1234567890abcdef12345678 (stored in .git/objects/pack/pack-abc.pack) is corrupt',
    'error: inflate: data stream error (incorrect data check)',
    'error: object file .git/objects/ab/cd is empty\nfatal: loose object abcd is corrupt',
    'fatal: bad object refs/heads/main',
    "fatal: 'origin' does not appear to be a git repository",
  ])
    assert.equal(isCorruptGitError(new Error(msg)), true, `expected corrupt: ${msg}`)

  for (const msg of [
    'fatal: early EOF\nfatal: fetch-pack: invalid index-pack output',
    'error: RPC failed; curl 56 Recv failure: Connection reset by peer',
    "fatal: unable to access 'https://api.brigade.lol/git/acme/web.git/': The requested URL returned error: 500",
    "remote: Repository not found.\nfatal: repository 'https://api.brigade.lol/git/acme/web.git/' not found",
    'fatal: Remote branch nope not found in upstream origin',
    "fatal: destination path 'web' already exists and is not an empty directory.",
  ])
    assert.equal(isCorruptGitError(new Error(msg)), false, `expected non-corrupt: ${msg}`)
})

test('checkout rebuilds a bare cache whose .pack file went missing (with or without upstream changes)', async () => {
  const { seed, spec, cache } = await makeRemote('missing-pack')
  const work1 = join(home, 'thread-1')
  await mkdir(work1, { recursive: true })
  await checkout({
    spec: spec('sess00000001'),
    workDir: work1,
    request: { repository: 'acme/missing-pack' },
    bundles: emptyBundles,
  })
  assert.equal(git(cache, 'config', 'gc.pruneExpire'), 'never')
  assert.equal(git(cache, 'config', 'gc.auto'), '0')

  // Simulate Boat dropping the .pack while leaving its .idx and a leaked tmp_pack_*.
  const packDir = join(cache, 'objects', 'pack')
  const packs = (await readdir(packDir)).filter((f) => f.endsWith('.pack'))
  assert.ok(packs.length > 0)
  for (const p of packs) await rm(join(packDir, p))
  await writeFile(join(packDir, 'tmp_pack_leaked1'), 'partial')

  // Case A: no upstream commits (fetch would otherwise be a no-op).
  const work2 = join(home, 'thread-2')
  await mkdir(work2, { recursive: true })
  const out2 = await checkout({
    spec: spec('sess00000002'),
    workDir: work2,
    request: { repository: 'acme/missing-pack' },
    bundles: emptyBundles,
  })
  assert.equal(git(out2.directory, 'log', '-1', '--format=%s'), 'initial')
  const afterA = await readdir(packDir)
  assert.ok(
    afterA.some((f) => f.endsWith('.pack')),
    'fresh .pack restored',
  )
  assert.equal(
    afterA.some((f) => f.startsWith('tmp_pack_')),
    false,
    'leaked tmp_pack gone',
  )

  // Case B: missing .pack + new upstream commit + concurrent checkouts.
  await pushCommit(seed, 'README.md', '# missing-pack\nupdated\n', 'second')
  for (const p of (await readdir(packDir)).filter((f) => f.endsWith('.pack')))
    await rm(join(packDir, p))

  const work3 = join(home, 'thread-3')
  const work4 = join(home, 'thread-4')
  await mkdir(work3, { recursive: true })
  await mkdir(work4, { recursive: true })
  const [out3, out4] = await Promise.all([
    checkout({
      spec: spec('sess00000003'),
      workDir: work3,
      request: { repository: 'acme/missing-pack' },
      bundles: emptyBundles,
    }),
    checkout({
      spec: spec('sess00000004'),
      workDir: work4,
      request: { repository: 'acme/missing-pack' },
      bundles: emptyBundles,
    }),
  ])
  assert.equal(git(out3.directory, 'log', '-1', '--format=%s'), 'second')
  assert.equal(git(out4.directory, 'log', '-1', '--format=%s'), 'second')
  // The original checkout borrowing through alternates still works against the rebuilt cache.
  assert.equal(git(join(work1, 'missing-pack'), 'log', '-1', '--format=%s'), 'initial')
  const siblings = await readdir(join(home, 'repos', 'acme'))
  assert.equal(
    siblings.some((s) => s.startsWith('.brigade-cache-')),
    false,
    'no staging folders left behind',
  )
})

test('checkout recovers when a non-empty .pack is corrupted in place', async () => {
  const { spec, cache } = await makeRemote('bitrot')
  const work1 = join(home, 'bitrot-1')
  await mkdir(work1, { recursive: true })
  await checkout({
    spec: spec('bitrot000001'),
    workDir: work1,
    request: { repository: 'acme/bitrot' },
    bundles: emptyBundles,
  })

  // Corrupt the pack payload bytes while keeping the file non-empty (so packsIntact passes
  // and fetch is a no-op; corruption only surfaces when git clone --reference reads it).
  const packDir = join(cache, 'objects', 'pack')
  const packName = (await readdir(packDir)).find((f) => f.endsWith('.pack'))!
  const packFile = join(packDir, packName)
  const buf = Buffer.from(await readFile(packFile))
  for (let i = 12; i < buf.length - 20; i++) buf[i] ^= 0xff
  await chmod(packFile, 0o644)
  await writeFile(packFile, buf)

  const work2 = join(home, 'bitrot-2')
  await mkdir(work2, { recursive: true })
  const out2 = await checkout({
    spec: spec('bitrot000002'),
    workDir: work2,
    request: { repository: 'acme/bitrot' },
    bundles: emptyBundles,
  })
  assert.equal(git(out2.directory, 'log', '-1', '--format=%s'), 'initial')
})

test('non-corruption fetch failure keeps the cache intact and cleans leftover tmp_pack_*', async () => {
  const { spec, cache, access } = await makeRemote('keep-on-net-err')
  const work1 = join(home, 'neterr-1')
  await mkdir(work1, { recursive: true })
  await checkout({
    spec: spec('neterr000001'),
    workDir: work1,
    request: { repository: 'acme/keep-on-net-err' },
    bundles: emptyBundles,
  })

  const packDir = join(cache, 'objects', 'pack')
  const originalPacks = (await readdir(packDir)).filter((f) => f.endsWith('.pack'))
  await writeFile(join(packDir, 'tmp_pack_failed99'), 'partial')
  // Point origin at a missing path (simulating remote/transport error, not cache corruption).
  const brokenUrl = `file://${join(home, 'does-not-exist')}/acme/keep-on-net-err.git`
  git(cache, 'remote', 'set-url', 'origin', brokenUrl)

  await prefetch('acme/keep-on-net-err', [
    { teammateId: 'tm-1', url: access.url, token: access.token },
  ])
  const after = await readdir(packDir)
  assert.deepEqual(
    after.filter((f) => f.endsWith('.pack')),
    originalPacks,
    'existing packfile preserved on remote error',
  )
  assert.equal(
    after.some((f) => f.startsWith('tmp_pack_')),
    false,
    'tmp_pack_* cleaned on failed fetch',
  )
})

test('repairCaches rebuilds a cache directory whose .pack went missing', async () => {
  const { spec, access, cache } = await makeRemote('repair-pack')
  const workDir = join(home, 'repair-thread')
  await mkdir(workDir, { recursive: true })
  const out = await checkout({
    spec: spec('repair000001'),
    workDir,
    request: { repository: 'acme/repair-pack' },
    bundles: emptyBundles,
  })

  const packDir = join(cache, 'objects', 'pack')
  for (const p of (await readdir(packDir)).filter((f) => f.endsWith('.pack')))
    await rm(join(packDir, p))
  assert.throws(() => git(out.directory, 'cat-file', '-p', 'HEAD'), 'broken without cache .pack')

  await repairCaches(workDir, access)
  assert.ok(
    (await readdir(packDir)).some((name) => name.endsWith('.pack')),
    'repair must restore the missing pack in the original cache',
  )
  assert.equal(git(out.directory, 'log', '-1', '--format=%s'), 'initial')
})

test('checkout replaces a half-created non-git folder at the cache path', async () => {
  const { spec, cache } = await makeRemote('half-init')
  await mkdir(cache, { recursive: true })
  await writeFile(join(cache, 'HEAD'), '')

  const workDir = join(home, 'half-init-thread')
  await mkdir(workDir, { recursive: true })
  const out = await checkout({
    spec: spec('halfinit0001'),
    workDir,
    request: { repository: 'acme/half-init' },
    bundles: emptyBundles,
  })
  assert.equal(git(out.directory, 'log', '-1', '--format=%s'), 'initial')
  assert.equal(git(cache, 'config', 'gc.auto'), '0')
})

test('rebuilding a cache preserves surviving objects of branches deleted upstream', async () => {
  const { seed, origin, spec, cache } = await makeRemote('deleted-branch')
  // Create a branch on origin, check it out via the cache, then delete the branch on origin.
  git(seed, 'checkout', '-q', '-b', 'ephemeral')
  await writeFile(join(seed, 'ephemeral.txt'), 'only on deleted branch\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'ephemeral commit')
  git(seed, 'push', '-q', 'origin', 'ephemeral')

  const work1 = join(home, 'deleted-branch-1')
  await mkdir(work1, { recursive: true })
  const out1 = await checkout({
    spec: spec('delbr0000001'),
    workDir: work1,
    request: { repository: 'acme/deleted-branch', base: 'ephemeral' },
    bundles: emptyBundles,
  })
  assert.equal(git(out1.directory, 'log', '-1', '--format=%s'), 'ephemeral commit')

  // Delete the branch on origin and prune it there so a fresh clone from origin lacks it.
  git(origin, 'branch', '-D', 'ephemeral')
  git(origin, 'gc', '-q', '--prune=now')

  // Case 1: deleted branch's objects live in a surviving pack while another pack went missing.
  const packDir = join(cache, 'objects', 'pack')
  // Create a synthetic orphan .idx (missing .pack) to trigger a rebuild while real packs stay intact.
  const realIdx = (await readdir(packDir)).find((f) => f.endsWith('.idx'))!
  await writeFile(
    join(packDir, 'pack-0000000000000000000000000000000000000000.idx'),
    await readFile(join(packDir, realIdx)),
  )
  // Also plant a truncated 10-byte .idx + .pack pair (git show-index exits 128): rescue must skip
  // it as corrupt rather than aborting the rebuild.
  await writeFile(
    join(packDir, 'pack-1111111111111111111111111111111111111111.idx'),
    Buffer.alloc(10),
  )
  await writeFile(
    join(packDir, 'pack-1111111111111111111111111111111111111111.pack'),
    Buffer.alloc(32),
  )
  // Also plant a corrupt loose object not in staging to prove rescue skips damaged loose objects.
  const badSha = 'deadbeef'.repeat(5)
  await mkdir(join(cache, 'objects', badSha.slice(0, 2)), { recursive: true })
  await writeFile(join(cache, 'objects', badSha.slice(0, 2), badSha.slice(2)), 'not-zlib')

  const work2 = join(home, 'deleted-branch-2')
  await mkdir(work2, { recursive: true })
  await checkout({
    spec: spec('delbr0000002'),
    workDir: work2,
    request: { repository: 'acme/deleted-branch' },
    bundles: emptyBundles,
  })
  // Existing checkout borrowing from the rebuilt cache still reads its deleted-branch commit.
  assert.equal(git(out1.directory, 'log', '-1', '--format=%s'), 'ephemeral commit')
  assert.equal(git(out1.directory, 'show', 'HEAD:ephemeral.txt'), 'only on deleted branch')
  // Corrupt loose object was not copied into the rebuilt cache.
  assert.equal(
    await stat(join(cache, 'objects', badSha.slice(0, 2), badSha.slice(2))).then(
      () => true,
      () => false,
    ),
    false,
  )

  // Case 2: deleted branch's objects live as loose objects in the cache.
  git(seed, 'checkout', '-q', 'main')
  git(seed, 'checkout', '-q', '-b', 'ephemeral-loose')
  await writeFile(join(seed, 'loose.txt'), 'from loose cache object\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'ephemeral loose commit')
  git(seed, 'push', '-q', 'origin', 'ephemeral-loose')

  const work3 = join(home, 'deleted-branch-3')
  await mkdir(work3, { recursive: true })
  const out3 = await checkout({
    spec: spec('delbr0000003'),
    workDir: work3,
    request: { repository: 'acme/deleted-branch', base: 'ephemeral-loose' },
    bundles: emptyBundles,
  })
  git(origin, 'branch', '-D', 'ephemeral-loose')
  git(origin, 'gc', '-q', '--prune=now')

  // Drop the main pack so only loose objects from ephemeral-loose survive in the cache.
  for (const p of (await readdir(packDir)).filter((f) => f.endsWith('.pack')))
    await rm(join(packDir, p))

  const work4 = join(home, 'deleted-branch-4')
  await mkdir(work4, { recursive: true })
  await checkout({
    spec: spec('delbr0000004'),
    workDir: work4,
    request: { repository: 'acme/deleted-branch' },
    bundles: emptyBundles,
  })
  assert.equal(git(out3.directory, 'log', '-1', '--format=%s'), 'ephemeral loose commit')
  assert.equal(git(out3.directory, 'show', 'HEAD:loose.txt'), 'from loose cache object')
})

test('sweep removes stale .brigade-cache-*.tmp staging folders without touching dot-prefixed repos', async () => {
  const { spec, cache } = await makeRemote('.broken-demo')
  const threadDir = join(home, 'teammates', 'tm-1', 'threads', 'sess-dot')
  await mkdir(threadDir, { recursive: true })
  await checkout({
    spec: spec('sessdot00001'),
    workDir: threadDir,
    request: { repository: 'acme/.broken-demo', directory: 'broken-demo' },
    bundles: emptyBundles,
  })

  const staleStaging = join(home, 'repos', 'acme', '.brigade-cache-cloning-demo.git-1234.tmp')
  await mkdir(staleStaging, { recursive: true })
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000)
  await utimes(cache, twoDaysAgo, twoDaysAgo)
  await utimes(staleStaging, twoDaysAgo, twoDaysAgo)

  const removed = await sweep(() => false)
  assert.ok(removed.map(normalize).includes(staleStaging), 'stale staging dir removed')
  assert.equal(
    await stat(cache).then(
      () => true,
      () => false,
    ),
    true,
    'legitimate acme/.broken-demo.git cache preserved',
  )
})

test('rescueObjects propagates operational write failures for both packs and loose objects', async () => {
  const { seed, origin, spec, cache } = await makeRemote('rescue-fail')
  // Create a packed object on an ephemeral branch, check out via cache, then delete upstream.
  git(seed, 'checkout', '-q', '-b', 'ephemeral-pack')
  await writeFile(join(seed, 'packed.txt'), 'packed branch data\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'ephemeral packed')
  git(seed, 'push', '-q', 'origin', 'ephemeral-pack')
  const work1 = join(home, 'rescue-fail-1')
  await mkdir(work1, { recursive: true })
  await checkout({
    spec: spec('resfail00001'),
    workDir: work1,
    request: { repository: 'acme/rescue-fail', base: 'ephemeral-pack' },
    bundles: emptyBundles,
  })
  git(origin, 'branch', '-D', 'ephemeral-pack')
  git(origin, 'gc', '-q', '--prune=now')

  // Fresh staging clone lacking ephemeral-pack: block the rescued pack's destination .idx with a
  // directory so linking/copying fails operationally on every OS (including Windows and root),
  // and verify the partially copied .pack is cleaned up.
  const stagingPackBlocked = join(home, 'staging-pack-blocked.git')
  execFileSync('git', ['clone', '-q', '--bare', origin, stagingPackBlocked])
  const cacheIdx = (await readdir(join(cache, 'objects', 'pack'))).find((f) => f.endsWith('.idx'))!
  const blockedIdx = join(stagingPackBlocked, 'objects', 'pack', cacheIdx)
  const partialPack = join(stagingPackBlocked, 'objects', 'pack', `${cacheIdx.slice(0, -4)}.pack`)
  await mkdir(blockedIdx, { recursive: true })
  await assert.rejects(rescueObjects(cache, stagingPackBlocked), /EEXIST|EISDIR|EPERM|EACCES/)
  assert.equal(
    await stat(partialPack).then(
      () => true,
      () => false,
    ),
    false,
    'partial .pack cleaned up when .idx write fails',
  )

  // Same for loose objects: block the loose object's fanout directory with a regular file.
  git(seed, 'checkout', '-q', 'main')
  git(seed, 'checkout', '-q', '-b', 'ephemeral-loose-ro')
  await writeFile(join(seed, 'loose-ro.txt'), 'loose branch data\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'ephemeral loose ro')
  git(seed, 'push', '-q', 'origin', 'ephemeral-loose-ro')
  const looseCommit = git(seed, 'rev-parse', 'HEAD')
  const work2 = join(home, 'rescue-fail-2')
  await mkdir(work2, { recursive: true })
  await checkout({
    spec: spec('resfail00002'),
    workDir: work2,
    request: { repository: 'acme/rescue-fail', base: 'ephemeral-loose-ro' },
    bundles: emptyBundles,
  })
  git(origin, 'branch', '-D', 'ephemeral-loose-ro')
  git(origin, 'gc', '-q', '--prune=now')
  // Remove packs from cache so only loose objects remain to rescue.
  for (const f of await readdir(join(cache, 'objects', 'pack')))
    await rm(join(cache, 'objects', 'pack', f))

  const stagingLooseBlocked = join(home, 'staging-loose-blocked.git')
  execFileSync('git', ['clone', '-q', '--bare', origin, stagingLooseBlocked])
  const fanoutBlocked = join(stagingLooseBlocked, 'objects', looseCommit.slice(0, 2))
  await rm(fanoutBlocked, { recursive: true, force: true })
  await writeFile(fanoutBlocked, 'not-a-dir')
  await assert.rejects(rescueObjects(cache, stagingLooseBlocked), /EEXIST|ENOTDIR|EPERM|EACCES/)
})
