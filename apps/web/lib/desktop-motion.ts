import { desktopBridge } from './desktop-bridge'

/** One marker for the main desktop window. The window can have focus while an embedded
 * tab has the keyboard. A hidden window stays quiet even when focus arrives first. */
export function followDesktopMotion() {
  const app = desktopBridge()
  if (app?.info.window !== 'main' || !app.focus) return
  const focus = app.focus
  const root = document.documentElement
  const update = () => {
    const active = document.visibilityState === 'visible' && focus.focused()
    root.dataset.desktopMotion = active ? 'foreground' : 'background'
  }
  const unsubscribe = focus.onChange(update)
  document.addEventListener('visibilitychange', update)
  update()
  return () => {
    unsubscribe()
    document.removeEventListener('visibilitychange', update)
    delete root.dataset.desktopMotion
  }
}
