// A thread moving between computers: its folder handed over through the
// bucket, and its events numbered on after the API's on the computer it reaches.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { test } from 'node:test'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'

const home = await mkdtemp(join(tmpdir(), 'brigade-moves-'))
process.env.BRIGADE_HOME = home
const { Folders, unpack } = await import('../src/folders.js')
const { Outbox } = await import('../src/outbox.js')
const { threadFolder } = await import('../src/threads.js')
const { repairCaches } = await import('../src/repos.js')

test.after(() => rm(home, { recursive: true, force: true }))

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** The bucket, as files by thread and teammate. */
function bucket() {
  const archives = new Map<string, string>()
  const key = (f: { sessionId: string; teammateId: string }) => `${f.sessionId}/${f.teammateId}`
  return {
    archives,
    put: async (f: { sessionId: string; teammateId: string }, file: string) => {
      const kept = join(home, `${f.sessionId}-${f.teammateId}.tar.gz`)
      await copyFile(file, kept)
      archives.set(key(f), kept)
    },
    get: async (f: { sessionId: string; teammateId: string }, file: string) => {
      const kept = archives.get(key(f))
      if (!kept) return false
      await copyFile(kept, file)
      return true
    },
    delete: async (f: { sessionId: string; teammateId: string }) => {
      archives.delete(key(f))
    },
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  })

test('a folder handed over comes back whole on arrival, in place of what was there', async () => {
  const store = bucket()
  const folders = new Folders({
    archives: store,
    inUse: () => false,
    stateFile: join(home, 'state', 'folders.json'),
    tempDir: join(home, 'state', 'folder-archives'),
  })
  const name = { sessionId: 'thread1', teammateId: 'teammate1' }
  const { workDir } = threadFolder(name.teammateId, name.sessionId)
  const repo = join(workDir, 'web')
  await mkdir(join(repo, 'node_modules', 'left-pad'), { recursive: true })
  git(repo, 'init', '-q')
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n')
  await writeFile(join(repo, 'committed.txt'), 'pushed or not\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'first')
  await writeFile(join(repo, 'untracked.txt'), 'work in progress\n')
  await writeFile(join(workDir, 'notes.md'), 'what I was doing\n')

  await folders.release(name)
  assert.ok(store.archives.has('thread1/teammate1'), 'archived to the bucket')
  // A member's machine keeps its copy; it is out of date from now on.
  assert.ok(await exists(workDir))
  await writeFile(join(workDir, 'stale.txt'), 'from before\n')
  await rm(join(workDir, 'notes.md'))

  // The turn is told its folder is fetched: the thread shows it getting its files ready.
  let fetching = 0
  await folders.arrive(
    name,
    { at: '2026-10-16T10:00:00.000Z', from: 'the cloud computer' },
    () => fetching++,
  )
  assert.equal(fetching, 1)
  assert.equal(await readFile(join(workDir, 'notes.md'), 'utf8'), 'what I was doing\n')
  assert.equal(await readFile(join(repo, 'untracked.txt'), 'utf8'), 'work in progress\n')
  assert.equal(git(repo, 'log', '--format=%s').toString().trim(), 'first')
  assert.equal(await exists(join(workDir, 'stale.txt')), false, 'what was here is replaced')
  assert.equal(await exists(join(repo, 'node_modules')), false, 'dependencies are installed again')
  assert.equal(store.archives.size, 0, 'the archive goes once it is back on disk')

  const note = await folders.takeNote(name, undefined)
  assert.match(note ?? '', /moved to this computer from the cloud computer, and your folder came/)
  assert.equal(await folders.takeNote(name, undefined), undefined, 'told once')

  // The same arrival again (a second message, a restart) changes nothing.
  await writeFile(join(workDir, 'later.txt'), 'written here since\n')
  await folders.arrive(
    name,
    { at: '2026-10-16T10:00:00.000Z', from: 'the cloud computer' },
    () => fetching++,
  )
  assert.ok(await exists(join(workDir, 'later.txt')))
  assert.equal(fetching, 1, 'nothing to fetch: not told again')

  // Back from a computer that was offline: nothing handed over, what is here stays.
  await folders.arrive(name, { at: '2026-10-16T11:00:00.000Z', from: 'MacBook' })
  assert.ok(await exists(join(workDir, 'later.txt')))
  assert.match(
    (await folders.takeNote(name, undefined)) ?? '',
    /from MacBook, which could not hand your folder over/,
  )

  // Nothing here either: it starts empty, and says how to get the checkouts back.
  const other = { sessionId: 'thread2', teammateId: 'teammate1' }
  await folders.arrive(other, { at: '2026-10-16T12:00:00.000Z', from: 'MacBook' })
  assert.match((await folders.takeNote(other, undefined)) ?? '', /so it starts empty here/)
})

test('events go on after the last one the API has, once per arrival', async () => {
  const outbox = new Outbox(join(home, 'outbox'))
  const event = { at: new Date().toISOString(), type: 'raw', source: 'runner', value: 'x' } as const
  // Left from before the thread moved away, never acknowledged.
  outbox.push('thread1', event)
  outbox.push('thread1', event)
  assert.equal(outbox.arrive('thread1', 'arrival-1', 40), true)
  assert.equal(outbox.settled('thread1'), true, 'what was left from before is dropped')
  assert.equal(outbox.push('thread1', event).seq, 41)
  // Told again with the next message: nothing is renumbered.
  assert.equal(outbox.arrive('thread1', 'arrival-1', 40), false)
  assert.equal(outbox.push('thread1', event).seq, 42)
  // Kept across restarts.
  const again = new Outbox(join(home, 'outbox'))
  assert.equal(again.arrive('thread1', 'arrival-1', 40), false)
  assert.equal(again.push('thread1', event).seq, 43)
  assert.equal(again.arrive('thread1', 'arrival-2', 90), true)
  assert.equal(again.push('thread1', event).seq, 91)
})

test("a checkout brought from another computer borrows from this one's cache", async () => {
  // GitHub, through the proxy: a repository at <url>acme/web.git.
  const remotes = join(home, 'remotes')
  const work = join(home, 'work')
  await mkdir(work, { recursive: true })
  git(work, 'init', '-q')
  await writeFile(join(work, 'readme.md'), 'hello\n')
  git(work, 'add', '.')
  git(work, 'commit', '-qm', 'pushed')
  const origin = join(remotes, 'acme', 'web.git')
  execFileSync('git', ['clone', '-q', '--bare', work, origin])
  const url = `file://${remotes}/`
  // The other computer's cache, gone with it, and a checkout that borrowed from it.
  const theirs = join(home, 'elsewhere', 'acme', 'web.git')
  execFileSync('git', ['clone', '-q', '--bare', origin, theirs])
  const workDir = join(home, 'arrived')
  const checkout = join(workDir, 'web')
  execFileSync('git', ['clone', '-q', '--reference', theirs, `${url}acme/web.git`, checkout])
  await rm(join(home, 'elsewhere'), { recursive: true })
  assert.throws(() => git(checkout, 'log', '--oneline'), 'broken without its cache')

  const access = { url, token: 'test', author: { name: 't', email: 't@example.com' } }
  await repairCaches(workDir, access, undefined, true)
  assert.equal(git(checkout, 'log', '--format=%s').toString().trim(), 'pushed')
  assert.equal(
    // Windows: git takes C:\…/objects as it is written.
    normalize(
      (await readFile(join(checkout, '.git', 'objects', 'info', 'alternates'), 'utf8')).trim(),
    ),
    join(home, 'repos', 'acme', 'web.git', 'objects'),
  )
})

test('a folder cut off while unpacking is removed, and the next try puts it back whole', async () => {
  // A full disk or a truncated download stops tar midway: left there, the turn's next try would
  // find the folder and work in half its files.
  const store = bucket()
  const folders = new Folders({
    archives: store,
    inUse: () => false,
    stateFile: join(home, 'state', 'folders-cut.json'),
    tempDir: join(home, 'state', 'folder-archives-cut'),
  })
  const name = { sessionId: 'thread-cut', teammateId: 'teammate1' }
  const { workDir } = threadFolder(name.teammateId, name.sessionId)
  await mkdir(workDir, { recursive: true })
  // Files that do not compress, so that half the archive holds some of them, not all; some in a
  // read-only folder, which rm cannot empty once tar has left it half filled.
  await mkdir(join(workDir, 'locked'), { recursive: true })
  for (let i = 0; i < 8; i++) {
    await writeFile(join(workDir, `part-${i}.bin`), randomBytes(64 * 1024))
    await writeFile(join(workDir, 'locked', `part-${i}.bin`), randomBytes(64 * 1024))
  }
  await chmod(join(workDir, 'locked'), 0o555)
  await folders.release(name)
  // What was here goes on arrival: writable again, for it to go.
  await chmod(join(workDir, 'locked'), 0o755)
  const whole = store.archives.get('thread-cut/teammate1')!
  const bytes = await readFile(whole)
  const cut = join(home, 'thread-cut-half.tar.gz')
  await writeFile(cut, bytes.subarray(0, Math.floor(bytes.length / 2)))
  store.archives.set('thread-cut/teammate1', cut)

  const moved = { at: '2026-12-03T05:01:33.000Z', from: 'computer-a' }
  await assert.rejects(folders.arrive(name, moved))
  assert.equal(await exists(workDir), false, 'no half folder left behind')

  store.archives.set('thread-cut/teammate1', whole)
  await folders.arrive(name, moved)
  for (let i = 0; i < 8; i++) {
    assert.ok(await exists(join(workDir, `part-${i}.bin`)))
    assert.ok(await exists(join(workDir, 'locked', `part-${i}.bin`)))
  }
  const left = (await readdir(dirname(workDir))).filter((entry) => entry.startsWith('.unpacking-'))
  await Promise.all(left.map((entry) => chmodTree(join(dirname(workDir), entry))))
  await chmod(join(workDir, 'locked'), 0o755)
})

/** Writable again, for the test's folder to be removed. */
async function chmodTree(dir: string) {
  await chmod(dir, 0o755)
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (entry.isDirectory()) await chmodTree(join(dir, entry.name))
}

const minute = 60_000
test('a slow restore can finish past 15 minutes while tar keeps reading', async (t) => {
  const source = await mkdtemp(join(home, 'source-'))
  const target = join(home, 'slow')
  await writeFile(join(source, 'note'), 'intact')
  const archive = execFileSync('tar', ['-czf', '-', 'note'], { cwd: source })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const input = new PassThrough()
  const restored = unpack(input, target)
  await once(input, 'resume')
  t.mock.timers.tick(10 * minute)
  input.write(archive.subarray(0, 10))
  t.mock.timers.tick(10 * minute)
  input.end(archive.subarray(10))
  await restored
  assert.equal(await readFile(join(target, 'note'), 'utf8'), 'intact')
})

test('a stalled restore times out 15 minutes after its last progress', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const input = new PassThrough()
  const restored = unpack(input, join(home, 'stalled'))
  await once(input, 'resume')
  t.mock.timers.tick(10 * minute)
  input.write(Buffer.from([31, 139]))
  t.mock.timers.tick(15 * minute)
  await assert.rejects(restored, /tar timed out after 900000ms without input progress/)
  assert.ok(input.destroyed)
})

test('a restore making continuous progress still stops at one hour', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const input = new PassThrough()
  const restored = unpack(input, join(home, 'trickle'))
  await once(input, 'resume')
  for (const byte of [31, 139, 8, 0, 0]) {
    t.mock.timers.tick(10 * minute)
    input.write(Buffer.from([byte]))
  }
  t.mock.timers.tick(10 * minute)
  await assert.rejects(restored, /tar timed out after 3600000ms/)
  assert.ok(input.destroyed)
})
