import { execFile } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'

// Store only authenticated ciphertext under path/content digests. The random key is scoped
// to the member's local store. On Windows the saved wrapping is bound to their DPAPI user.
export class SnapshotError extends Error {}
const magic = Buffer.from('BGW1')
const headerBytes = magic.length + 12
const tagBytes = 16
const windows = process.platform === 'win32'

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const s = await lstat(path)
  if (!s.isDirectory() || (!windows && (s.mode & 0o077) !== 0))
    throw new SnapshotError('Unsafe snapshot directory')
}

async function present(path: string) {
  try {
    const s = await lstat(path)
    if (!s.isFile() || (!windows && (s.mode & 0o077) !== 0))
      throw new SnapshotError('Unsafe snapshot entry')
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

// No key material or user paths in command lines, script text, logs, or thrown errors.
function dpapi(op: 'Protect' | 'Unprotect', input: Buffer): Promise<Buffer> {
  const system = process.env.SystemRoot
  if (!system) throw new SnapshotError('Missing Windows system directory')
  const exe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$v=[System.Security.Cryptography.ProtectedData]::' + op + "($b,$null,'CurrentUser')",
    '[Console]::Out.Write([Convert]::ToBase64String($v))',
  ].join(';')
  return new Promise((resolve, reject) => {
    const fail = () => reject(new SnapshotError('Windows user key protection failed'))
    const child = execFile(
      exe,
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 15000, maxBuffer: 16384 },
      (err, stdout) => {
        if (err || !stdout || Buffer.from(stdout, 'base64').toString('base64') !== stdout)
          return fail()
        resolve(Buffer.from(stdout, 'base64'))
      },
    )
    child.stdin!.on('error', fail).end(input.toString('base64'))
  })
}

// An exclusive link publishes a complete file. A competing writer must verify the winner.
async function publish(target: string, write: (file: FileHandle) => Promise<void>) {
  const temp = join(dirname(target), randomUUID() + '.partial')
  const f = await open(temp, 'wx', 0o600)
  try {
    try {
      await write(f)
      await f.sync()
    } finally {
      await f.close()
    }
    try {
      await link(temp, target)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      return false
    }
  } finally {
    await unlink(temp)
  }
}

async function storeKey(store: string, create: boolean): Promise<Buffer> {
  const file = join(store, windows ? 'key.dpapi' : 'key.private')
  if (!(await present(file))) {
    if (!create) throw new SnapshotError('Missing local key')
    const prior = (await readdir(store)).some((name) => /^[a-f0-9]{64}$/.test(name))
    if (prior && !(await present(file))) throw new SnapshotError('Existing store has lost its key')
    const key = randomBytes(32)
    const bytes = windows ? await dpapi('Protect', key) : key
    if (!prior) await publish(file, (f) => f.writeFile(bytes))
    if (!(await present(file))) throw new SnapshotError('Key publication lost')
  }
  const data = await readFile(file)
  const key = windows ? await dpapi('Unprotect', data) : data
  if (key.length !== 32) throw new SnapshotError('Invalid local key')
  return key
}

async function verify(
  target: string,
  key: Buffer,
  source: string,
  version: string,
  collect?: Buffer[],
) {
  const file = await open(target, 'r')
  try {
    const size = (await file.stat()).size
    const header = Buffer.alloc(headerBytes)
    const tag = Buffer.alloc(tagBytes)
    if (
      size < headerBytes + tagBytes ||
      (await file.read(header, 0, headerBytes, 0)).bytesRead !== headerBytes ||
      !header.subarray(0, 4).equals(magic) ||
      (await file.read(tag, 0, tagBytes, size - tagBytes)).bytesRead !== tagBytes
    )
      throw new SnapshotError('Invalid encrypted snapshot')
    const cipher = createDecipheriv('aes-256-gcm', key, header.subarray(4))
    cipher.setAAD(Buffer.from(source + version, 'hex'))
    cipher.setAuthTag(tag)
    const hash = createHash('sha256')
    if (size > headerBytes + tagBytes) {
      const stream = file.createReadStream({
        start: headerBytes,
        end: size - tagBytes - 1,
        autoClose: false,
      })
      for await (const part of stream) {
        const plain = cipher.update(part)
        hash.update(plain)
        collect?.push(plain)
      }
    }
    const tail = cipher.final()
    hash.update(tail)
    collect?.push(tail)
    if (hash.digest('hex') !== version) throw new SnapshotError('Snapshot version mismatch')
  } finally {
    await file.close()
  }
}

// One key load per batch. No key is generated for reads or files covered by Git.
export function snapshotWriter(store: string) {
  let loaded: Promise<Buffer> | undefined
  return async (path: string, source: string, version: string) => {
    if (![source, version].every((v) => /^[a-f0-9]{64}$/.test(v)))
      throw new SnapshotError('Invalid snapshot identifier')
    const directory = join(store, source)
    await privateDirectory(store)
    const key = await (loaded ??= storeKey(store, true))
    await privateDirectory(directory)
    const target = join(directory, version)
    const exists = await present(target)
    if (exists) {
      await verify(target, key, source, version)
      return 'reused' as const
    }
    const made = await publish(target, async (out) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(source + version, 'hex'))
      const hash = createHash('sha256')
      await out.writeFile(Buffer.concat([magic, iv]))
      for await (const part of createReadStream(path)) {
        hash.update(part)
        await out.writeFile(cipher.update(part))
      }
      if (hash.digest('hex') !== version)
        throw new SnapshotError('Original changed during snapshot')
      await out.writeFile(Buffer.concat([cipher.final(), cipher.getAuthTag()]))
    })
    if (!(await present(target))) throw new SnapshotError('Snapshot disappeared')
    await verify(target, key, source, version)
    return made ? ('saved' as const) : ('reused' as const)
  }
}

// Local recovery only. Never expose plaintext over the agent tool's response channel.
export async function readProtectedVersion(store: string, source: string, version: string) {
  if (![source, version].every((v) => /^[a-f0-9]{64}$/.test(v)))
    throw new SnapshotError('Invalid snapshot identifier')
  const target = join(store, source, version)
  try {
    if (!(await present(target))) throw new SnapshotError('Missing snapshot')
    const data: Buffer[] = []
    await verify(target, await storeKey(store, false), source, version, data)
    return Buffer.concat(data)
  } catch {
    throw new SnapshotError('Cannot authenticate and restore this local snapshot')
  }
}
