// The workspace's AI included this billing period (docs/included-ai.md): GET /api/included-ai,
// for Settings › Billing and the accounts page (IncludedAiStatus). Any member may read it, as the
// usage menu shows every shared account's usage.
import { Hono } from 'hono'
import { includedStatus } from '../included-ai.js'
import { requireUser, requireWorkspace, type AppEnv } from '../scope.js'

export const includedAi = new Hono<AppEnv>()
  .use(requireUser, requireWorkspace)
  .get('/', async (c) => c.json(await includedStatus(c.var.scope.workspaceId)))
