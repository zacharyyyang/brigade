// Local maintenance is explicit, durable across API restarts and reversible.
// The marker exists only on the Windows member installation, never on Workers.
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HTTPException } from 'hono/http-exception'

const parkedJobs = new Set([
  'schedules', 'wakeups', 'goals', 'missions', 'project-checks', 'chief-pass', 'subscriptions',
  'merges', 'held-calls', 'gmail-outbound', 'mail', 'inbound', 'mail-outbound',
])

export function maintenanceActive(
  file = join(process.env.BRIGADE_HOME ?? join(homedir(), '.brigade'), 'local-maintenance.lock'),
) {
  if (process.platform !== 'win32') return false
  return statSync(file, { throwIfNoEntry: false }) !== undefined
}

// Skip discovery before any due row can be claimed. When maintenance ends
// the normal scheduler is responsible for overdue work.
export function parkJob(job: string) {
  return parkedJobs.has(job) && maintenanceActive()
}

export function requireDispatchOpen(type: string) {
  if ((type === 'thread.prompt' || type === 'thread.retry') && maintenanceActive()) {
    throw new HTTPException(503, { message: 'Brigade 正在维护，暂不启动或重试任务。' })
  }
}
