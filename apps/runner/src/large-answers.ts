// A connected App's answer too large for the socket (ANSWERS_PROTOCOL): the API put it in the
// thread's bucket folder in parts, and the call's result names it. Fetched here, put together,
// read as the API reads a small one, then removed.
import { outputOfStored, type StoredAnswer } from '@brigade/contracts'
import type { Api } from './uploads.js'

/** A part that did not come is asked for again after these waits. */
const RETRIES_MS = [500, 2000, 8000]
/** Longest one try at a part may take, its body included. */
const ATTEMPT_MS = 60_000

/** The API will not give it however often it is asked. */
class Refused extends Error {}

async function part(api: Api, path: string, retriesMs: number[]) {
  for (let attempt = 0; ; attempt++) {
    try {
      // The bucket's signed URL comes as a redirect, which leaves the token behind.
      const response = await fetch(new URL(path, api.apiUrl), {
        headers: { authorization: `Bearer ${api.token}` },
        signal: AbortSignal.timeout(ATTEMPT_MS),
      })
      if (response.ok) return Buffer.from(await response.arrayBuffer())
      await response.body?.cancel().catch(() => undefined)
      if (response.status < 500 && ![408, 429].includes(response.status))
        throw new Refused(`status ${response.status}`)
      throw new Error(`status ${response.status}`)
    } catch (error) {
      const wait = error instanceof Refused ? undefined : retriesMs[attempt]
      if (wait === undefined) throw error
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

/**
 * The output of a call whose answer waits in storage; throws the App's own error when it is one.
 * `keep`: others may read it too (the same call, approved once for several), so it stays until its
 * thread goes.
 */
export async function readStoredAnswer(
  api: Api,
  sessionId: string,
  stored: StoredAnswer,
  { keep = false, retriesMs = RETRIES_MS }: { keep?: boolean; retriesMs?: number[] } = {},
): Promise<unknown> {
  const path = `/runner/answers/${encodeURIComponent(sessionId)}/${stored.id}`
  const parts: Buffer[] = []
  try {
    for (let i = 0; i < stored.parts; i++) parts.push(await part(api, `${path}/${i}`, retriesMs))
  } catch (error) {
    throw new Error(
      `The call was made and the App answered, but its large answer could not be fetched: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!keep)
    void fetch(new URL(`${path}?parts=${stored.parts}`, api.apiUrl), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${api.token}` },
    }).then(
      (response) => response.body?.cancel(),
      (error: unknown) => console.warn(`answer ${stored.id} not removed: ${String(error)}`),
    )
  return outputOfStored(Buffer.concat(parts).toString('utf8'), stored.kind)
}
