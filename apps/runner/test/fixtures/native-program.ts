import { mkdir, readFile, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * This computer's native package of a harness's CLI, as pnpm puts it beside the package that lists
 * it as optional, with a program of a real one's size (no bytes on disk). The install check
 * (findNativePrograms, in Brigade's patch of @ai-sdk/harness) looks for it.
 */
export async function fakeNativeProgram(dir: string, name: string): Promise<string> {
  const here = `${name}-${process.platform}-${process.arch}`
  const file = join(dir, 'node_modules', name, 'package.json')
  const manifest = JSON.parse(await readFile(file, 'utf8')) as object
  await writeFile(file, JSON.stringify({ ...manifest, optionalDependencies: { [here]: '1.0.0' } }))
  const bin = join(dir, 'node_modules', here, 'vendor', 'bin')
  await mkdir(bin, { recursive: true })
  const program = join(bin, name === '@openai/codex' ? 'codex' : 'claude')
  await writeFile(program, '')
  await truncate(program, 2_000_000)
  return program
}
