'use client'
// Brigade.app's update at the foot of the sidebar: once the app downloaded a newer version
// (apps/desktop/src/updates.ts), a card says so, with Restart to use it. Only in the app: a
// new build of the dashboard itself is UpdatePill's. Its ✕ puts it away for that version; the
// app still installs it on its next quit, and its menu keeps Restart to update. Folded to
// icons, a round button.
import { ArrowUpCircle, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/ui/tooltip'
import { desktopBridge } from '@/lib/desktop-bridge'

const LATER_KEY = 'brigade.desktopUpdate.later'

/** The version Brigade.app downloaded and waits to restart for, while it is not put away. */
function useDesktopUpdate() {
  const [version, setVersion] = useState<string | null>(null)
  const [later, setLater] = useState<string | null>(null)

  useEffect(() => {
    const update = desktopBridge()?.update
    if (!update) return
    try {
      setLater(localStorage.getItem(LATER_KEY))
    } catch {}
    let live = true
    void update
      .ready()
      .then((v) => live && setVersion(v))
      .catch(() => {})
    const off = update.onChange(setVersion)
    return () => {
      live = false
      off()
    }
  }, [])

  const putAway = () => {
    if (!version) return
    setLater(version)
    try {
      localStorage.setItem(LATER_KEY, version)
    } catch {}
  }

  return { version: version && version !== later ? version : null, putAway }
}

export function DesktopUpdateCard() {
  const { version, putAway } = useDesktopUpdate()
  const [restarting, setRestarting] = useState(false)
  if (!version) return null

  // The app may not quit after all (it asks first while teammates work): the card stays.
  async function restart() {
    setRestarting(true)
    try {
      await desktopBridge()?.update?.restart()
    } finally {
      setRestarting(false)
    }
  }

  return (
    <div className="relative mx-2 group-data-[collapsible=icon]:mx-0">
      <div className="bg-card flex flex-col gap-2 rounded-lg border p-3 text-sm group-data-[collapsible=icon]:hidden">
        <p className="flex items-center gap-2 pr-6 font-semibold">
          <ArrowUpCircle className="text-primary size-4 shrink-0" aria-hidden />
          Update ready
        </p>
        <p className="text-muted-foreground text-[0.8125rem] leading-snug">
          Brigade {version} has downloaded. Restart to install it.
        </p>
        <Button
          size="sm"
          className="mt-0.5 w-full rounded-full"
          disabled={restarting}
          onClick={() => void restart()}
        >
          {restarting && <ActivityIndicator label="Restarting" />}
          <span>Restart</span>
        </Button>
      </div>
      <Hint label="Later">
        <button
          type="button"
          aria-label="Later"
          onClick={putAway}
          className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-sidebar-ring absolute top-2 right-2 flex size-6 items-center justify-center rounded-md outline-none focus-visible:ring-2 group-data-[collapsible=icon]:hidden"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </Hint>
      <Hint side="right" label={`Restart to update to Brigade ${version}`}>
        <button
          type="button"
          onClick={() => void restart()}
          disabled={restarting}
          aria-label={`Restart to update to Brigade ${version}`}
          className="bg-primary text-primary-foreground hidden size-8 items-center justify-center rounded-full group-data-[collapsible=icon]:flex"
        >
          {restarting ? <ActivityIndicator /> : <ArrowUpCircle className="size-4" aria-hidden />}
        </button>
      </Hint>
    </div>
  )
}
