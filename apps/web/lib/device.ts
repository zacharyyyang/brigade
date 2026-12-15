/**
 * Where this page is open: Brigade.app runs teammates on a Mac or a Windows PC (from the release
 * that does there: windows-app.ts), the runner alone on Linux. A Chromebook says X11 like Linux,
 * but its own terminal (crosh) runs no command: the runner goes in its Linux development
 * environment, which it shows how to turn on.
 */
export type Device = 'mac' | 'linux' | 'chromeos' | 'windows' | 'phone' | 'other'

export function detectDevice(ua: string, touchPoints = 0): Device {
  // A phone or tablet runs no teammates: onboarding offers to finish on a computer. An iPad in
  // Safari's desktop mode says it is a Mac: no Mac has a touch screen (navigator.maxTouchPoints).
  if (/iPhone|iPad|Android/.test(ua)) return 'phone'
  if (/Macintosh/.test(ua) && touchPoints > 1) return 'phone'
  if (/Mac/.test(ua)) return 'mac'
  if (/Windows/.test(ua)) return 'windows'
  if (/CrOS/.test(ua)) return 'chromeos'
  if (/Linux|X11/.test(ua)) return 'linux'
  return 'other'
}
