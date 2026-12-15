/** "iOS 27.0", not "iOS iOS 27.0": simctl's runtime names already start with the platform. */
export function deviceOsLabel(platform: string, version?: string | null) {
  const name = platform === 'ios' ? 'iOS' : 'Android'
  const v = version?.trim()
  if (!v) return name
  return v.toLowerCase().startsWith(name.toLowerCase()) ? v : `${name} ${v}`
}
