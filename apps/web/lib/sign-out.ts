'use client'
import { authClient } from './auth-client'
import { clearBrowserData, markSignedOut } from './signed-in'

/**
 * Ends the session and leaves nothing of the account in this browser. The caller then forgets
 * what it keeps in memory for this person and leaves with a full load (`location`, not the
 * router): the dashboard's menu and onboarding's (components/workspace-switcher.tsx).
 *
 * Throws when the API did not end the session (an error answer, or no answer): then nothing
 * here is cleared, since the account is still signed in, and the caller says so to try again.
 */
export async function endSession() {
  const { error } = await authClient.signOut()
  if (error) throw new Error(error.message || 'Could not sign out')
  markSignedOut()
  await clearBrowserData()
}
