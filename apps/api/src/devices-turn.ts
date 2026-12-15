// Short-lived WebRTC ICE / TURN credentials for mobile device simulator streaming (docs/devices.md).
// Cloudflare Realtime TURN API keys stay strictly as API Worker secrets (`CLOUDFLARE_TURN_KEY_ID`,
// `CLOUDFLARE_TURN_API_TOKEN`) and are never sent to runners or browsers. When those secrets are
// unset (Phase 1 development / STUN-only mode), returns Cloudflare's public STUN server alone.
import type { DeviceIceServer, DeviceTurnConfig } from '@brigade/contracts'

export const DEFAULT_STUN_URL = 'stun:stun.cloudflare.com:3478'
/** 4 hours: long enough for a full simulator session; the runner restarts expo-device-hub on expiry. */
export const TURN_TTL_SECONDS = 14_400
/** Reuse freshly-minted TURN credentials briefly so /device/ice and /device/webrtc/offer don't make back-to-back API round-trips. */
const TURN_CACHE_MS = 15 * 60_000

type CachedTurn = { readonly creds: DeviceIceCredentials; readonly cachedAt: number }
const turnCache = new Map<string, CachedTurn>()
const turnInflight = new Map<string, Promise<DeviceIceCredentials>>()

export function clearDeviceTurnCache(): void {
  turnCache.clear()
  turnInflight.clear()
}

const CLOUDFLARE_TURN_ENDPOINT = (keyId: string) =>
  `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`

type CloudflareIceEntry = {
  urls?: string | string[]
  username?: string
  credential?: string
}

type CloudflareTurnResponse = {
  iceServers?: CloudflareIceEntry | CloudflareIceEntry[]
}

export type DeviceIceCredentials = {
  iceServers: DeviceIceServer[]
  /** Passed to the runner's expo-device-hub process when TURN credentials are active. */
  turn?: DeviceTurnConfig
}

function normalizeUrls(urls: string | string[] | undefined): string[] {
  if (!urls) return []
  return (Array.isArray(urls) ? urls : [urls]).filter(
    (u): u is string => typeof u === 'string' && u.length > 0,
  )
}

export async function generateDeviceTurnCredentials(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  options?: { useCache?: boolean; now?: () => number },
): Promise<DeviceIceCredentials> {
  const fallback: DeviceIceCredentials = {
    iceServers: [{ urls: [DEFAULT_STUN_URL] }],
  }
  const keyId = env.CLOUDFLARE_TURN_KEY_ID?.trim()
  const apiToken = env.CLOUDFLARE_TURN_API_TOKEN?.trim()
  if (!keyId || !apiToken) return fallback

  const useCache = options?.useCache ?? fetchImpl === fetch
  const now = options?.now ?? Date.now
  const cacheKey = `${keyId}:${apiToken}`

  if (useCache) {
    const cached = turnCache.get(cacheKey)
    if (
      cached &&
      now() - cached.cachedAt < TURN_CACHE_MS &&
      (cached.creds.turn?.expiresAt ?? 0) > now() + TURN_CACHE_MS
    ) {
      return cached.creds
    }
    const inflight = turnInflight.get(cacheKey)
    if (inflight) return inflight
  }

  const mint = async (): Promise<DeviceIceCredentials> => {
    try {
      const response = await fetchImpl(CLOUDFLARE_TURN_ENDPOINT(keyId), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(8_000),
      })
      if (!response.ok) {
        console.warn(
          `Cloudflare TURN credential request failed with HTTP ${response.status}; falling back to STUN`,
        )
        return fallback
      }
      const payload = (await response.json()) as CloudflareTurnResponse
      const rawEntries = payload.iceServers
        ? Array.isArray(payload.iceServers)
          ? payload.iceServers
          : [payload.iceServers]
        : []

      const iceServers: DeviceIceServer[] = []
      let turnUrls: string[] = []
      let turnUsername: string | undefined
      let turnCredential: string | undefined

      for (const entry of rawEntries) {
        const urls = normalizeUrls(entry.urls)
        if (urls.length === 0) continue
        const server: DeviceIceServer = {
          urls,
          ...(entry.username ? { username: entry.username } : {}),
          ...(entry.credential ? { credential: entry.credential } : {}),
        }
        iceServers.push(server)
        if (entry.username && entry.credential) {
          const relayUrls = urls.filter((u) => /^turns?:/i.test(u))
          if (relayUrls.length > 0) {
            turnUrls = [...turnUrls, ...relayUrls]
            turnUsername = entry.username
            turnCredential = entry.credential
          }
        }
      }

      const hasStun = iceServers.some((s) => normalizeUrls(s.urls).some((u) => /^stun:/i.test(u)))
      if (!hasStun) {
        iceServers.unshift({ urls: [DEFAULT_STUN_URL] })
      }
      const stunUrls = [
        ...new Set(
          iceServers.flatMap((s) => normalizeUrls(s.urls).filter((u) => /^stun:/i.test(u))),
        ),
      ]

      const expiresAt = now() + TURN_TTL_SECONDS * 1000
      const turn: DeviceTurnConfig | undefined =
        turnUrls.length > 0 && turnUsername && turnCredential
          ? {
              stunUrls: stunUrls.length > 0 ? stunUrls : [DEFAULT_STUN_URL],
              turnUrls: [...new Set(turnUrls)],
              turnUsername,
              turnCredential,
              expiresAt,
            }
          : undefined

      const creds: DeviceIceCredentials = { iceServers, ...(turn ? { turn } : {}) }
      if (useCache && turn) {
        turnCache.set(cacheKey, { creds, cachedAt: now() })
      }
      return creds
    } catch (error) {
      console.warn(
        `Cloudflare TURN credential request errored; falling back to STUN: ${String(error)}`,
      )
      return fallback
    }
  }

  if (!useCache) return mint()
  const task = mint().finally(() => {
    if (turnInflight.get(cacheKey) === task) turnInflight.delete(cacheKey)
  })
  turnInflight.set(cacheKey, task)
  return task
}
