import { libraryContentVersion } from '@brigade/contracts'
import { API_URL } from '@/lib/config'

/**
 * A library file's bytes; `download` asks the browser to save it. `updatedAt`, when known, names
 * the version shown, so the browser may keep a video's redirect until the file is saved again
 * (apps/api/src/routes/library.ts, fileResponse); without it, the API is asked each time.
 */
export const contentUrl = (id: string, download = false, updatedAt?: string) => {
  const query = [
    ...(updatedAt ? [`v=${libraryContentVersion(updatedAt)}`] : []),
    ...(download ? ['download'] : []),
  ]
  return `${API_URL}/api/library/${id}/content${query.length ? `?${query.join('&')}` : ''}`
}
