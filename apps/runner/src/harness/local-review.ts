import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { jsonSchema, tool } from 'ai'
import type { ThreadSpec } from '@brigade/contracts'
import { CLOUD } from '../config.js'
import { WINDOWS } from '../windows.js'
import { isReadOnlyRole } from './claude-settings.js'

type ReviewSpec = Pick<
  ThreadSpec,
  'sessionId' | 'teammate' | 'project' | 'tree' | 'private' | 'side' | 'playbook' | 'pass'
>
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

// An admin opts in one read-only engineering reviewer. Copying the instructions to a
// different teammate, or including a marker in a project, memory or ticket, grants nothing.
export function isolatedReviewer(spec: ReviewSpec) {
  const t = spec.teammate
  if (
    !WINDOWS ||
    CLOUD ||
    !t?.id ||
    t.kind !== 'teammate' ||
    t.harness !== 'codex' ||
    !spec.sessionId ||
    !spec.project?.id ||
    !spec.tree?.rootId ||
    spec.private ||
    spec.pass ||
    spec.side ||
    spec.playbook ||
    !isReadOnlyRole(t.instructions)
  )
    return false
  const marker = '[role:isolated-tests:' + digest(t.id) + ']'
  return t.instructions?.split(/\r?\n/).some((line) => line.trim() === marker) === true
}

export const backgroundReview =
  '网页验收用主 Edge 桥接的受管后台页。禁止主动激活页面、切换用户标签或抢占系统窗口。' +
  '分开记录文档焦点 document.hasFocus()、页面可见性、各窗口选中标签和系统前台窗口。后台可信输入也可能让文档获焦。' +
  '仅内部获焦不能认定抢前台，不据此要求用户激活页面或自行追加全程失焦条件。用户明确限定的独立验收条件照常执行。' +
  '前台有变动或证据不足时按实记录，不能推断原因或虚报通过。'

export const reviewRule =
  '[role:read-only] 工程复验规则 1.1。只读保护仓库、候选、原测试、业务资料、历史证据和设置。禁止新增需求、改变验收标准、代写实现或提交。' +
  '在原任务允许的独立验收中，使用 local_review_workspace 获取全新 C 盘目录，仅在其中编写独立测试、合成夹具、生成测试临时文件及保存脱敏证据，可用本机命令，无需另请示。' +
  '测试只读原件，所有输出均隔离。调用 python -B -m pytest -p no:cacheprovider、独占且不存在的 --basetemp 子目录，并把进程 TEMP、TMP、TMPDIR 指向本次目录。' +
  '不得写 E 盘、接触生产、绕过权限或扩大范围。当前明确禁令优先，别的项目限制不继承。工具不可用、越界或执行失败立即如实报告。报告真实版本、通过、失败、跳过和未选数量，禁止筛掉用例冒充全量。' +
  backgroundReview

export function reviewTurnNote(spec: ReviewSpec) {
  if (isolatedReviewer(spec)) return reviewRule
  if (
    WINDOWS &&
    !CLOUD &&
    spec.teammate?.kind === 'chief' &&
    !spec.private &&
    !spec.pass &&
    !spec.side &&
    !spec.playbook &&
    spec.project &&
    spec.tree
  )
    return '工程独立验收交原 Reviewer。已配置 local_review_workspace 的工程 Reviewer 可在专用 C 盘目录编写测试、生成测试临时文件、保存证据，无需另开权限单。不得增需求、改标准、改原件、写 E 盘或动生产。遵守当前任务明确限制。' + backgroundReview
}

function verifyDirectory(path: string) {
  const entry = lstatSync(path)
  if (
    !entry.isDirectory() ||
    entry.isSymbolicLink() ||
    realpathSync.native(path).toLowerCase() !== path.toLowerCase()
  )
    throw new Error('Review directory must be a real local directory')
}

// Only creates a fresh directory. Never takes a command, a path, or a shared pytest base.
// This tool grants no Git operations, general file writes or changes to the shell sandbox.
export function reviewWorkspaceTool(spec: ReviewSpec) {
  return tool({
    description:
      'Get a fresh C-drive test directory for independent review. No arguments. Write only tests, synthetic fixtures, temporary output and sanitized evidence there. Leave the original project read-only.',
    inputSchema: jsonSchema<Record<string, never>>({
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    }),
    execute: async (input) => {
      if (
        !isolatedReviewer(spec) ||
        !input ||
        Array.isArray(input) ||
        typeof input !== 'object' ||
        Object.keys(input).length !== 0
      )
        throw new Error('Invalid isolated review request')
      const base = resolve(homedir(), 'AppData', 'Local', 'Temp')
      if (!/^C:\\/i.test(base)) throw new Error('Review requires a local C-drive profile')
      for (let dir = base; ; dir = dirname(dir)) {
        verifyDirectory(dir)
        if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }))
          throw new Error('Review directory must be outside version control')
        if (dir === dirname(dir)) break
      }
      const label = digest(JSON.stringify([spec.teammate.id, spec.sessionId])).slice(0, 16)
      const directory = mkdtempSync(join(base, 'Brigade-review-' + label + '-'))
      verifyDirectory(directory)
      return { directory, pytestBase: join(directory, 'pytest'), rule: reviewRule }
    },
  })
}
