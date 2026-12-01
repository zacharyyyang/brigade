// A bare file name, as a teammate often writes one in its reply ("cover.jpg", "10-bold.md"):
// a link the dashboard turns into a click, resolved against the workspace library when exactly one
// library file has that name, wherever its folder is. Never a path: no separator, no drive, no dot
// segment, nothing a name could climb out of a folder with.
const BARE = /^[^/\\:*?"<>|\u0000-\u001f]{1,255}$/

export const isBareFileName = (path: string) => {
  const name = path.trim()
  if (!name || name !== path) return false
  if (name === '.' || name === '..') return false
  return BARE.test(name)
}
