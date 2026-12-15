/** Where the sidebar keeps the thread filter this browser last set (sidebar-threads.tsx). */
export const SIDEBAR_FILTER_KEY = 'brigade:sidebar-filter'

/**
 * The page to open once the open thread is deleted. A teammate or project picked from its
 * sidebar row ends when the member leaves its page, so going to Home would drop the filter
 * the member had set: go back to that teammate's or project's page instead, which keeps it.
 */
export function pageAfterDeletingThread(): string {
  try {
    const saved = JSON.parse(localStorage.getItem(SIDEBAR_FILTER_KEY) ?? 'null') as {
      byRow?: unknown
      teammateId?: unknown
      projectId?: unknown
    } | null
    if (saved?.byRow === 'teammate' && typeof saved.teammateId === 'string')
      return `/app/teammates/${saved.teammateId}`
    if (saved?.byRow === 'project' && typeof saved.projectId === 'string')
      return `/app/projects/${saved.projectId}`
  } catch {
    // Nothing saved, or not readable: no filter to keep.
  }
  return '/app'
}
