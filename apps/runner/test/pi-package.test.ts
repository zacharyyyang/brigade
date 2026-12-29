// Pi's package: installed by the runner on first use, not carried in its bundle (pi-package.ts).
// The install itself (pnpm from npm) runs with PI_TEST_INSTALL_ROOT in pi-harness.test.ts.
import assert from 'node:assert/strict'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { PI_MANIFEST_DIR, installFailure, loadPi, piInstallDir } from '../src/pi-package.js'

const runner = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  files: string[]
}

test('the bundle carries Pi’s manifest, not Pi: the version the repository tests is the one runners install', async () => {
  assert.equal(runner.dependencies['@ai-sdk/harness-pi'], undefined)
  assert.ok(runner.files.includes('pi'))
  const manifest = JSON.parse(await readFile(join(PI_MANIFEST_DIR, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const version = runner.devDependencies['@ai-sdk/harness-pi']
  assert.ok(version)
  assert.deepEqual(manifest.dependencies, { '@ai-sdk/harness-pi': version })
  // `--frozen-lockfile` refuses a lockfile that doesn't match the manifest.
  const lock = await readFile(join(PI_MANIFEST_DIR, 'pnpm-lock.yaml'), 'utf8')
  assert.match(
    lock.replaceAll('\r\n', '\n'),
    new RegExp(`'@ai-sdk/harness-pi':\\n\\s+specifier: ${version.replaceAll('.', '\\.')}\\n`),
  )
})

test('in the repository, Pi is the devDependency’s', async () => {
  const pi = await loadPi()
  assert.equal(typeof pi.createPi, 'function')
})

test('a finished install is used as it is, with no new install', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-package-'))
  try {
    const root = join(dir, 'pi')
    const installed = await piInstallDir(PI_MANIFEST_DIR, root)
    const pkg = join(installed, 'node_modules', '@ai-sdk', 'harness-pi')
    await mkdir(join(pkg, 'dist'), { recursive: true })
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({ type: 'module', exports: { '.': { import: './dist/index.js' } } }),
    )
    await writeFile(join(pkg, 'dist', 'index.js'), 'export const createPi = () => "installed"\n')
    const pi = await loadPi({ fromPackage: false, root })
    assert.equal((pi.createPi as unknown as () => string)(), 'installed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a new lockfile installs in a folder of its own', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-package-'))
  try {
    await writeFile(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n')
    const other = await piInstallDir(dir, '/x')
    assert.notEqual(other, await piInstallDir(PI_MANIFEST_DIR, '/x'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// pnpm links packages with junctions on Windows, which hold absolute paths: a tree installed in one
// folder and moved to another kept pointing into the first, and Pi's package was missing there.
// A real install from npm (elsewhere, CI's Runner bundle job makes one: pi-harness.test.ts).
test(
  'on Windows, Pi loads from its install, also over a folder left broken by an older runner',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-package-'))
    try {
      const root = join(dir, 'pi')
      const installed = await piInstallDir(PI_MANIFEST_DIR, root)
      // As the older runner left it: links into the staging folder, which is gone.
      const staging = `${installed}.staging`
      const target = join(staging, 'node_modules', '.pnpm', 'pi')
      const scope = join(staging, 'node_modules', '@ai-sdk')
      await mkdir(target, { recursive: true })
      await mkdir(scope, { recursive: true })
      await symlink(target, join(scope, 'harness-pi'), 'junction')
      await rename(staging, installed)

      const pi = await loadPi({ fromPackage: false, root })
      assert.equal(typeof pi.createPi, 'function')
      // The install took the broken folder's place, and left no staging folder beside it.
      assert.deepEqual(await readdir(root), [basename(installed)])
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  },
)

test('a failed install says why: a manifest that does not match the lockfile', async () => {
  // As on a cloud computer whose restore brought back an older runner's pi/package.json.
  const dir = await mkdtemp(join(tmpdir(), 'pi-package-'))
  try {
    const manifestDir = join(dir, 'manifest')
    await mkdir(manifestDir)
    await copyFile(join(PI_MANIFEST_DIR, 'pnpm-lock.yaml'), join(manifestDir, 'pnpm-lock.yaml'))
    await writeFile(
      join(manifestDir, 'package.json'),
      JSON.stringify({
        name: 'brigade-runner-pi',
        private: true,
        dependencies: { '@ai-sdk/harness-pi': '1.0.0' },
      }),
    )
    await assert.rejects(
      loadPi({ fromPackage: false, manifestDir, root: join(dir, 'pi') }),
      /^Error: Pi could not be installed: ERR_PNPM_OUTDATED_LOCKFILE /,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failure pnpm printed nothing for still says something', () => {
  assert.equal(installFailure({ stdout: '', stderr: '', code: 1 }), 'pnpm exited with code 1')
  assert.equal(installFailure({ stdout: 'a\nb\nc\nd\n' }), 'b c d')
  assert.equal(installFailure({ killed: true }, 60_000), 'no end within 60 seconds')
})
