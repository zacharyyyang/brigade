import assert from 'node:assert/strict'
import { test } from 'node:test'

// A terminal closed before its computer took it (asleep, waking): its open, queued meanwhile,
// never goes (src/hub/workspace-hub.ts, dropQueuedTerminal), so no shell starts with no tab left
// to close it. Other commands queued for that computer stay. No database.
process.env.DATABASE_URL ??= 'postgresql://test@127.0.0.1:1/none'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.VAULT_KEY ??= Buffer.alloc(32).toString('base64')
const { WorkspaceHub } = await import('../src/hub/workspace-hub.js')
type HubHost = import('../src/hub/host.js').HubHost
type BrowserConn = import('../src/hub/host.js').BrowserConn

const open = (terminalId: string) => ({
  message: { type: 'terminal.open', terminalId, cols: 80, rows: 24 },
  at: Date.now(),
})
const other = { message: { type: 'terminal.close', terminalId: 'x' }, at: Date.now() }

function setup() {
  const saved = new Map<string, unknown>()
  const host: HubHost = {
    hibernates: true,
    schedule: () => {},
    cancel: () => {},
    load: <T>(key: string) =>
      (key === 'queued' ? [['comp-1', [open('t-1'), open('t-2'), other]]] : undefined) as T,
    save: (key, value) => void saved.set(key, value),
    persist: () => {},
  }
  const hub = new WorkspaceHub('ws-1', host)
  const browser = {
    kind: 'browser',
    id: 'b-1',
    scope: { organizationId: 'o', workspaceId: 'ws-1', memberId: 'm', userId: 'u', role: 'owner' },
    sessions: new Set<string>(),
    visibleUntil: 0,
    terminals: [
      { terminalId: 't-1', computerId: 'comp-1', sessionId: 's' },
      { terminalId: 't-2', computerId: 'comp-1', sessionId: 's' },
    ],
    deviceStreams: [],
    socket: { send: () => {}, close: () => {} },
  } as unknown as BrowserConn
  const queuedOpens = () =>
    ((saved.get('queued') as [string, { message: { type: string; terminalId: string } }[]][]) ?? [])
      .flatMap(([, list]) => list)
      .map((q) => `${q.message.type} ${q.message.terminalId}`)
  return { hub, browser, queuedOpens }
}

test('a terminal closed while its computer is away: its queued open goes, the rest stays', () => {
  const { hub, browser, queuedOpens } = setup()
  hub.removeTerminal(browser, 't-1')
  assert.deepEqual(queuedOpens(), ['terminal.open t-2', 'terminal.close x'])
})

test("a dashboard that leaves: its terminals' queued opens go", () => {
  const { hub, browser, queuedOpens } = setup()
  hub.browserClosed(browser)
  assert.deepEqual(queuedOpens(), ['terminal.close x'])
})

test('an open whose dashboard left while it was packed is neither sent nor queued', async () => {
  const { hub, queuedOpens } = setup()
  const message = { type: 'terminal.open', terminalId: 't-3', cols: 80, rows: 24 }
  const sent = await hub.dispatch({ id: 'comp-2', kind: 'cloud' }, message as never, () => false)
  assert.equal(sent, 'queued')
  assert.ok(!queuedOpens().includes('terminal.open t-3'))
  assert.ok(!(hub as unknown as { queued: Map<string, unknown[]> }).queued.get('comp-2')?.length)
})
