'use client'
import { useEffect, useState } from 'react'

/** Brigade.app for Windows (apps/desktop's installer), from the latest GitHub release
 * (.github/workflows/desktop-release.yml uploads it as Brigade-Setup.exe). */
export const WINDOWS_APP_URL =
  'https://github.com/gmpetrov/brigade/releases/latest/download/Brigade-Setup.exe'

/** The first Brigade.app that runs teammates on Windows: those before only show the dashboard. */
export const WINDOWS_RUNNER_SINCE = '0.4.6'

/** Whether a version (1.2.3, or a desktop-v1.2.3 tag) is at least `min`. */
export function versionAtLeast(version: string, min: string) {
  const parts = (v: string) =>
    v
      .replace(/^desktop-v|^v/, '')
      .split('.')
      .map(Number)
  const [a, b] = [parts(version), parts(min)]
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (Number.isNaN(d)) return false
    if (d !== 0) return d > 0
  }
  return true
}

/** A release's tag says whether it runs teammates on Windows; none known: it does (see below). */
export const windowsReadyFrom = (tag: string | undefined) =>
  !tag || !tag.startsWith('desktop-v') || versionAtLeast(tag, WINDOWS_RUNNER_SINCE)

/**
 * Whether the Brigade.app a Windows download gets now runs teammates there: the latest release,
 * from GitHub's API (which the browser may call). Undefined until known. When GitHub does not say
 * (its API allows 60 calls an hour per address, which an office or a VPN shares), it is ready:
 * every release since WINDOWS_RUNNER_SINCE runs them, and a Windows person once met "Teammates
 * don't run on Windows yet" only because the call was refused.
 */
export function useWindowsAppReady() {
  const [ready, setReady] = useState<boolean>()
  useEffect(() => {
    let live = true
    fetch('https://api.github.com/repos/gmpetrov/brigade/releases/latest', {
      headers: { accept: 'application/vnd.github+json' },
    })
      .then((r) => (r.ok ? (r.json() as Promise<{ tag_name?: string }>) : {}))
      .then((release: { tag_name?: string }) => {
        if (live) setReady(windowsReadyFrom(release.tag_name))
      })
      .catch(() => live && setReady(true))
    return () => {
      live = false
    }
  }, [])
  return ready
}
