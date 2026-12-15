import type { DeviceSummary } from '@brigade/contracts'

/** One model in "All simulators": every runtime it exists for, newest first. */
export type DeviceModel = {
  key: string
  name: string
  platform: DeviceSummary['platform']
  versions: DeviceSummary[]
}

/**
 * Splits the device picker's list: what runs now, what the member used before, and the rest
 * (the simulators Xcode makes for every model of every runtime) folded one row per model.
 * A runner too old to tell used devices apart lists everything as recent, as it used to.
 */
export function groupDevices(devices: readonly DeviceSummary[]): {
  running: DeviceSummary[]
  recent: DeviceSummary[]
  more: DeviceModel[]
  moreCount: number
} {
  const running = devices.filter((d) => d.booted)
  const recent = devices.filter((d) => !d.booted && d.recent !== false)
  const rest = devices.filter((d) => !d.booted && d.recent === false)
  const models = new Map<string, DeviceModel>()
  // The runner's order already puts iPhones before iPads and newer runtimes first.
  for (const device of rest) {
    const key = `${device.platform}:${device.name}`
    const model = models.get(key)
    if (model) model.versions.push(device)
    else models.set(key, { key, name: device.name, platform: device.platform, versions: [device] })
  }
  for (const model of models.values()) {
    model.versions.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))
  }
  return { running, recent, more: [...models.values()], moreCount: rest.length }
}

export function isTablet(name: string) {
  return /ipad|tablet/i.test(name)
}
