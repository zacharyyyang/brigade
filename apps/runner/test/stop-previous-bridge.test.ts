import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

// harness-claude-code 1.0.197 calls stopPreviousBridge when attaching to a recorded bridge fails:
// it signals the pid in bridge-meta.json and its descendants, after checking that pid in commands
// of their own. A pid reused between the check and the kill gets another process signalled, with
// its children. Brigade's patch takes the call out: the runner stops a bridge it cannot attach to
// itself, by the process group it started it in (stopGroup in harness/index.ts), as before.

const require = createRequire(import.meta.url)

test("Claude Code's adapter never signals a recorded pid after a failed attach", async () => {
  const dir = dirname(require.resolve('@ai-sdk/harness-claude-code/package.json'))
  const code = await readFile(join(dir, 'dist', 'index.js'), 'utf8')
  assert.equal(code.includes('stopPreviousBridge('), false)
})
