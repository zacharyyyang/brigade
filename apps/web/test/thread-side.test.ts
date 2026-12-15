import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deviceCleared,
  deviceShown,
  EMPTY_SIDE,
  newTerminal,
  parseSide,
  sideChatsKept,
  sideClose,
  sideKeep,
  sideMove,
  sideOpen,
  sideOpenDevice,
  sideRetarget,
  sideSelect,
  sideUpdate,
  tabKey,
  terminalClosePane,
  terminalPanes,
  terminalSplit,
  type ThreadSide,
} from '../lib/thread-side'

const keys = (side: ThreadSide) => side.tabs.map(tabKey)

test('a tab opens after the one in front, and the same one only comes in front', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'preview' })
  side = sideOpen(side, { kind: 'changes' })
  side = sideSelect(side, 'preview')
  side = sideOpen(side, { kind: 'browser', id: 'a' })
  assert.deepEqual(keys(side), ['preview', 'browser:a', 'changes'])
  assert.equal(side.active, 'browser:a')
  assert.equal(side.open, true)
  const again = sideOpen(side, { kind: 'changes' })
  assert.deepEqual(keys(again), keys(side))
  assert.equal(again.active, 'changes')
})

test('closing the tab in front brings the one before it, or after it for the first', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'preview' })
  side = sideOpen(side, { kind: 'changes' })
  side = sideOpen(side, { kind: 'details' })
  side = sideClose(side, 'details')
  assert.equal(side.active, 'changes')
  side = sideSelect(side, 'preview')
  side = sideClose(side, 'preview')
  assert.equal(side.active, 'changes')
  side = sideClose(side, 'changes')
  assert.deepEqual(side.tabs, [])
  assert.equal(side.active, undefined)
  // The panel stays open, on its list of surfaces.
  assert.equal(side.open, true)
})

test('closing another tab leaves the one in front', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'preview' })
  side = sideOpen(side, { kind: 'changes' })
  side = sideClose(side, 'preview')
  assert.equal(side.active, 'changes')
})

test('terminals are numbered after those open', () => {
  let side = sideOpen(EMPTY_SIDE, newTerminal(EMPTY_SIDE, 'x'))
  side = sideOpen(side, newTerminal(side, 'y'))
  assert.deepEqual(
    side.tabs.map((t) => (t.kind === 'terminal' ? t.n : 0)),
    [1, 2],
  )
  side = sideClose(side, 'terminal:x')
  assert.equal((newTerminal(side, 'z') as { n: number }).n, 3)
})

test('a page tab takes its address and title, and stays the same tab', () => {
  const side = sideOpen(EMPTY_SIDE, { kind: 'browser', id: 'a' })
  const moved = sideUpdate(side, 'browser:a', { url: 'https://example.com/', title: 'Example' })
  assert.deepEqual(moved.tabs[0], {
    kind: 'browser',
    id: 'a',
    url: 'https://example.com/',
    title: 'Example',
  })
  assert.equal(sideUpdate(moved, 'browser:a', { title: 'Example' }), moved)
})

test('tabs that can no longer show go', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'preview' })
  side = sideOpen(side, { kind: 'device', id: 'd' })
  side = sideKeep(side, (t) => t.kind !== 'device')
  assert.deepEqual(keys(side), ['preview'])
  assert.equal(side.active, 'preview')
})

test('what is read back is checked: unknown kinds, duplicates and a missing tab in front go', () => {
  const side = parseSide({
    open: true,
    tabs: [
      { kind: 'preview' },
      { kind: 'preview' },
      { kind: 'nope' },
      { kind: 'browser', id: 'a', url: 'https://example.com', favicon: 'data:image/png;base64,AA' },
      { kind: 'file', path: 'Projects/x.design' },
      { kind: 'terminal', id: 't' },
    ],
    active: 'missing',
  })
  assert.deepEqual(side, {
    open: true,
    tabs: [
      { kind: 'preview' },
      { kind: 'browser', id: 'a', url: 'https://example.com' },
      { kind: 'file', path: 'Projects/x.design' },
    ],
  })
  assert.equal(parseSide({ open: true, tabs: [] })?.open, false)
  assert.equal(parseSide('nope'), undefined)
})

test('a dragged tab goes before the one it is dropped on, or last, the one in front kept', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'preview' })
  side = sideOpen(side, { kind: 'changes' })
  side = sideOpen(side, { kind: 'files' })
  side = sideMove(side, 'files', 'preview')
  assert.deepEqual(keys(side), ['files', 'preview', 'changes'])
  assert.equal(side.active, 'files')
  side = sideMove(side, 'files')
  assert.deepEqual(keys(side), ['preview', 'changes', 'files'])
  assert.equal(sideMove(side, 'files'), side)
  assert.equal(sideMove(side, 'nope', 'preview'), side)
})

test('a terminal splits into shells, within the caps, and its last shell closes the tab', () => {
  let side = sideOpen(EMPTY_SIDE, newTerminal(EMPTY_SIDE, 't'))
  side = terminalSplit(side, 'terminal:t', 't', 'u', 'row')
  side = terminalSplit(side, 'terminal:t', 't', 'v', 'column')
  const panes = () => {
    const tab = side.tabs[0]
    return tab?.kind === 'terminal' ? [terminalPanes(tab), tab.split] : []
  }
  // After the one it is split from; the whole tab takes the latest layout.
  assert.deepEqual(panes(), [['t', 'v', 'u'], 'column'])
  side = terminalSplit(side, 'terminal:t', 'u', 'w', 'column')
  assert.equal(terminalSplit(side, 'terminal:t', 'u', 'x', 'row'), side)
  // Its first shell gone, the tab keeps its key.
  side = terminalClosePane(side, 'terminal:t', 't')
  assert.deepEqual(keys(side), ['terminal:t'])
  assert.deepEqual(panes(), [['v', 'u', 'w'], 'column'])
  side = terminalClosePane(side, 'terminal:t', 'v')
  side = terminalClosePane(side, 'terminal:t', 'u')
  assert.deepEqual(side.tabs[0], { kind: 'terminal', id: 't', n: 1, panes: ['w'] })
  assert.deepEqual(parseSide(side)?.tabs, side.tabs)
  side = terminalClosePane(side, 'terminal:t', 'w')
  assert.deepEqual(keys(side), [])

  // No more than eight shells beside a thread.
  side = EMPTY_SIDE
  for (const id of ['a', 'b']) {
    side = sideOpen(side, newTerminal(side, id))
    for (const pane of ['1', '2', '3'])
      side = terminalSplit(side, `terminal:${id}`, id, id + pane, 'row')
  }
  side = sideOpen(side, newTerminal(side, 'c'))
  assert.equal(terminalSplit(side, 'terminal:c', 'c', 'c1', 'row'), side)
})

test('one tab per device: a launch goes to its own tab, else one showing none, else a new one', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'device', id: 'a' })
  side = sideOpenDevice(side, 'iphone', 'x')
  assert.deepEqual(side.tabs, [{ kind: 'device', id: 'a', deviceId: 'iphone' }])
  side = sideOpen(side, { kind: 'preview' })
  side = sideOpenDevice(side, 'pixel', 'b')
  assert.deepEqual(keys(side), ['device:a', 'preview', 'device:b'])
  assert.equal(side.active, 'device:b')
  side = sideOpenDevice(side, 'iphone', 'c')
  assert.deepEqual(keys(side), ['device:a', 'preview', 'device:b'])
  assert.equal(side.active, 'device:a')
})

test('an emulator running under its serial takes the tab it started in under its AVD name', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'preview' })
  side = sideOpenDevice(side, 'Pixel_9_Pro', 'a', 'Pixel_9_Pro')
  side = sideOpen(side, { kind: 'preview' })
  side = sideOpenDevice(side, 'emulator-5554', 'b', 'Pixel_9_Pro')
  assert.deepEqual(keys(side), ['preview', 'device:a'])
  assert.deepEqual(side.tabs[1], {
    kind: 'device',
    id: 'a',
    deviceId: 'emulator-5554',
    avd: 'Pixel_9_Pro',
  })
  assert.equal(side.active, 'device:a')
})

test('a boot given up on and tried again: the emulator still takes its AVD tab, with no history', () => {
  // Tab left on the AVD name (its boot stopped under the serial, which no tab showed), then a
  // dashboard that knows nothing of either id.
  let side = sideOpen(EMPTY_SIDE, { kind: 'device', id: 'a', deviceId: 'Pixel_9_Pro' })
  side = sideOpen(side, { kind: 'preview' })
  side = sideOpenDevice(side, 'emulator-5554', 'b', 'Pixel_9_Pro', () => undefined)
  assert.deepEqual(keys(side), ['device:a', 'preview'])
  assert.equal(side.tabs[0]?.kind === 'device' && side.tabs[0].deviceId, 'emulator-5554')
})

test('an emulator back under another serial: its tabs, by AVD name or old serial, become one', () => {
  let side = sideOpen(EMPTY_SIDE, {
    kind: 'device',
    id: 'a',
    deviceId: 'emulator-5554',
    avd: 'Pixel_9_Pro',
  })
  // Saved before tabs kept the AVD name: known by the thread's events.
  side = sideOpen(side, { kind: 'device', id: 'c', deviceId: 'emulator-5558' })
  side = sideOpen(side, { kind: 'device', id: 'd', deviceId: 'Pixel_9_Pro' })
  // Another emulator, on the serial this one had before: its tab stays.
  side = sideOpen(side, { kind: 'device', id: 'e', deviceId: 'emulator-5560', avd: 'Pixel_8' })
  const avdOf = (id: string) => (id === 'emulator-5558' ? 'Pixel_9_Pro' : undefined)
  side = sideOpenDevice(side, 'emulator-5556', 'f', 'Pixel_9_Pro', avdOf)
  assert.deepEqual(keys(side), ['device:a', 'device:e'])
  assert.equal(side.tabs[0]?.kind === 'device' && side.tabs[0].deviceId, 'emulator-5556')
  assert.equal(side.active, 'device:a')
  // Its own serial again (a repeated running event): nothing changes.
  assert.equal(sideOpenDevice(side, 'emulator-5556', 'g', 'Pixel_9_Pro', avdOf).tabs, side.tabs)
})

test('another emulator on a serial one had: its tab stays its own, the first keeps its AVD', () => {
  // A ran on 5554 (shut down since); B opened from the picker in another tab, under its AVD name.
  let side = sideOpen(EMPTY_SIDE, {
    kind: 'device',
    id: 'a',
    deviceId: 'emulator-5554',
    avd: 'Pixel_9_Pro',
  })
  side = sideOpen(side, { kind: 'device', id: 'b', deviceId: 'Pixel_8', avd: 'Pixel_8' })
  side = sideOpenDevice(side, 'emulator-5554', 'x', 'Pixel_8')
  assert.deepEqual(side.tabs, [
    { kind: 'device', id: 'a', avd: 'Pixel_9_Pro' },
    { kind: 'device', id: 'b', deviceId: 'emulator-5554', avd: 'Pixel_8' },
  ])
  assert.equal(side.active, 'device:b')
  // A back on 5556: its own tab again, B's untouched.
  side = sideOpenDevice(side, 'emulator-5556', 'y', 'Pixel_9_Pro')
  assert.deepEqual(side.tabs, [
    { kind: 'device', id: 'a', deviceId: 'emulator-5556', avd: 'Pixel_9_Pro' },
    { kind: 'device', id: 'b', deviceId: 'emulator-5554', avd: 'Pixel_8' },
  ])
  assert.equal(side.active, 'device:a')
})

test("a tab closed from its view, then showing a simulator, is no longer the emulator's", () => {
  let side = sideOpen(EMPTY_SIDE, {
    kind: 'device',
    id: 'a',
    deviceId: 'emulator-5554',
    avd: 'Pixel_9_Pro',
  })
  side = deviceCleared(side, 'device:a')
  assert.deepEqual(side.tabs, [{ kind: 'device', id: 'a' }])
  side = deviceShown(side, 'device:a', 'IPHONE-UDID')
  side = sideOpenDevice(side, 'emulator-5554', 'b', 'Pixel_9_Pro')
  assert.deepEqual(side.tabs, [
    { kind: 'device', id: 'a', deviceId: 'IPHONE-UDID' },
    { kind: 'device', id: 'b', deviceId: 'emulator-5554', avd: 'Pixel_9_Pro' },
  ])
})

test('the view showing the device its tab has keeps the tab as it is', () => {
  const side = sideOpen(EMPTY_SIDE, {
    kind: 'device',
    id: 'a',
    deviceId: 'emulator-5554',
    avd: 'Pixel_9_Pro',
  })
  assert.equal(deviceShown(side, 'device:a', 'emulator-5554'), side)
})

test('a device tab keeps its AVD name when read back, with or without its device', () => {
  const side = parseSide({
    open: true,
    tabs: [
      { kind: 'device', id: 'a', deviceId: 'emulator-5554', avd: 'Pixel_9_Pro' },
      { kind: 'device', id: 'b', avd: 'Pixel_8' },
    ],
  })
  assert.deepEqual(side?.tabs, [
    { kind: 'device', id: 'a', deviceId: 'emulator-5554', avd: 'Pixel_9_Pro' },
    { kind: 'device', id: 'b', avd: 'Pixel_8' },
  ])
})

test('a device picked in a new tab that another tab shows: that one comes in front', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'device', id: 'a', deviceId: 'iphone' })
  side = sideOpen(side, { kind: 'device', id: 'b' })
  const shown = deviceShown(side, 'device:b', 'iphone')
  assert.deepEqual(keys(shown), ['device:a'])
  assert.equal(shown.active, 'device:a')
  const picked = deviceShown(side, 'device:b', 'pixel')
  assert.deepEqual(picked.tabs[1], { kind: 'device', id: 'b', deviceId: 'pixel' })
})

test('the one Device tab left before tabs per device reads back', () => {
  const side = parseSide({ open: true, tabs: [{ kind: 'device' }], active: 'device' })
  assert.deepEqual(side?.tabs, [{ kind: 'device', id: 'device' }])
  assert.equal(side?.active, 'device:device')
})

test('side chats are tabs of their own, one per side chat, read back by their id', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'details' })
  side = sideOpen(side, { kind: 'side-chat', id: 'a' })
  side = sideOpen(side, { kind: 'side-chat', id: 'b' })
  // The same one again only comes in front.
  side = sideOpen(side, { kind: 'side-chat', id: 'a' })
  assert.deepEqual(keys(side), ['details', 'side-chat:a', 'side-chat:b'])
  assert.equal(side.active, 'side-chat:a')
  const read = parseSide({
    ...side,
    tabs: [...side.tabs, { kind: 'side-chat' }, { kind: 'side-chat', id: 'a' }],
  })
  assert.deepEqual(read, side)
})

test('a side chat deleted elsewhere loses its tab, once the side chats are known', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'side-chat', id: 'a' })
  side = sideOpen(side, { kind: 'side-chat', id: 'b' })
  // Not known yet: kept as left.
  assert.equal(sideChatsKept(side, undefined), side)
  const kept = sideChatsKept(side, ['a'])
  assert.deepEqual(keys(kept), ['side-chat:a'])
  assert.equal(kept.active, 'side-chat:a')
  assert.equal(sideChatsKept(side, ['a', 'b']), side)
})

test('a file tab renamed from its menu follows its file, in its place', () => {
  let side = sideOpen(EMPTY_SIDE, { kind: 'file', path: 'Projects/a.md' })
  side = sideOpen(side, { kind: 'preview' })
  side = sideSelect(side, 'file::Projects/a.md')
  const moved = sideRetarget(side, 'file::Projects/a.md', { kind: 'file', path: 'Projects/b.md' })
  assert.deepEqual(keys(moved), ['file::Projects/b.md', 'preview'])
  assert.equal(moved.active, 'file::Projects/b.md')
  // Its old path opens anew, as any other file.
  const again = sideOpen(moved, { kind: 'file', path: 'Projects/a.md' })
  assert.deepEqual(keys(again), ['file::Projects/b.md', 'file::Projects/a.md', 'preview'])
  // Onto a path a tab shows already: that tab takes over.
  const both = sideOpen(moved, { kind: 'file', path: 'Projects/c.md' })
  const merged = sideRetarget(sideSelect(both, 'file::Projects/b.md'), 'file::Projects/b.md', {
    kind: 'file',
    path: 'Projects/c.md',
  })
  assert.deepEqual(keys(merged), ['file::Projects/c.md', 'preview'])
  assert.equal(merged.active, 'file::Projects/c.md')
})
