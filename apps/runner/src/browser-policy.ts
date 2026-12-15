// CDP policy for a shared browser profile's host-side bridge:
// - denies cookie exfiltration and browser-wide destructive calls so teammates cannot extract
//   HttpOnly cookies, wipe shared sessions, or close the shared Chrome for other threads;
// - names the read-only handshake methods Playwright MCP sends on connect before any browser_*
//   tool call, which are allowed while no other thread holds an exclusive lock.
const HOST_BRIDGE_DENIED = new Set([
  'Network.getCookies',
  'Network.getAllCookies',
  'Network.clearBrowserCookies',
  'Storage.getCookies',
  'Storage.clearCookies',
  'Browser.close',
  'Browser.crash',
  'Browser.crashGpuProcess',
  'Browser.resetPermissions',
  'Browser.grantPermissions',
  'Target.exposeDevToolsProtocol',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
])

const HOST_BRIDGE_INIT = new Set([
  'Browser.getVersion',
  'Target.setAutoAttach',
  'Target.setDiscoverTargets',
  'Target.getTargets',
])

export function isHostBridgeDenied(method: string | undefined): boolean {
  return typeof method === 'string' && HOST_BRIDGE_DENIED.has(method)
}

export function isHostBridgeInitMethod(method: string | undefined): boolean {
  return typeof method === 'string' && HOST_BRIDGE_INIT.has(method)
}
