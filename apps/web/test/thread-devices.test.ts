import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SequencedEvent } from '@brigade/contracts'
import {
  deviceAvd,
  deviceLaunches,
  deviceLaunchKey,
  openedDeviceGone,
  threadDevices,
} from '../lib/thread-devices'

const changed = (
  seq: number,
  deviceId: string,
  status: 'starting' | 'running' | 'failed' | 'stopped',
  platform: 'ios' | 'android' = 'android',
  name = 'Pixel_9_Pro',
) =>
  ({
    seq,
    event: {
      type: 'device.changed',
      at: new Date(0).toISOString(),
      deviceId,
      platform,
      name,
      status,
    },
  }) as unknown as SequencedEvent

test('an emulator that came up under its serial replaces the one starting under its AVD name', () => {
  const devices = threadDevices([
    changed(1, 'Pixel_9_Pro', 'starting'),
    changed(2, 'emulator-5554', 'running'),
  ])
  assert.deepEqual([...devices.keys()], ['emulator-5554'])
})

test('a boot given up on, stopped under its serial, leaves nothing starting', () => {
  const devices = threadDevices([
    changed(1, 'Pixel_9_Pro', 'starting'),
    changed(2, 'emulator-5554', 'stopped'),
  ])
  assert.deepEqual([...devices.keys()], ['emulator-5554'])
})

test('an AVD name only for an emulator named after one', () => {
  const avd = (name: string, platform: 'ios' | 'android' = 'android', physical = false) =>
    deviceAvd({ name, platform, physical })
  assert.equal(avd('Pixel_9_Pro'), 'Pixel_9_Pro')
  assert.equal(avd('emulator-5554'), undefined)
  assert.equal(avd('Pixel 9', 'android', true), undefined)
  assert.equal(avd('iPhone 17 Pro', 'ios'), undefined)
})

test('the same id starting then running, and two iOS simulators of one name, stay as they are', () => {
  const devices = threadDevices([
    changed(1, 'emulator-5554', 'starting'),
    changed(2, 'emulator-5554', 'running'),
    changed(3, 'A', 'starting', 'ios', 'iPhone 17 Pro'),
    changed(4, 'B', 'running', 'ios', 'iPhone 17 Pro'),
  ])
  assert.deepEqual([...devices.keys()], ['emulator-5554', 'A', 'B'])
  assert.equal(devices.get('A')?.status, 'starting')
})

test('another emulator coming up leaves one starting under another name', () => {
  const devices = threadDevices([
    changed(1, 'Pixel_9_Pro', 'starting'),
    changed(2, 'emulator-5556', 'running', 'android', 'Pixel_8'),
  ])
  assert.deepEqual([...devices.keys()], ['Pixel_9_Pro', 'emulator-5556'])
})

test('another emulator on the same serial is another launch, even with the serial live all along', () => {
  // One batch after a reconnect: A stopped and B up on its serial.
  const before = threadDevices([changed(1, 'emulator-5554', 'running')])
  const after = threadDevices([
    changed(1, 'emulator-5554', 'running'),
    changed(2, 'emulator-5554', 'stopped'),
    changed(3, 'Pixel_8', 'starting', 'android', 'Pixel_8'),
    changed(4, 'emulator-5554', 'running', 'android', 'Pixel_8'),
  ])
  const a = deviceLaunchKey(before.get('emulator-5554')!)
  const b = deviceLaunchKey(after.get('emulator-5554')!)
  assert.notEqual(a, b)
  assert.equal(deviceLaunchKey(after.get('emulator-5554')!), b)
  assert.deepEqual([...after.keys()], ['emulator-5554'])
})

test('a view drops the device it opened once its tab no longer shows it', () => {
  // Its tab kept for the emulator, another one now on its serial.
  assert.equal(openedDeviceGone('emulator-5554', undefined, 'emulator-5554'), true)
  // Its tab given another device.
  assert.equal(openedDeviceGone('emulator-5554', 'IPHONE', 'emulator-5554'), true)
  // Picked in an empty tab: the open answers before the tab shows it.
  assert.equal(openedDeviceGone(undefined, undefined, 'emulator-5554'), false)
  assert.equal(openedDeviceGone(undefined, 'emulator-5554', 'emulator-5554'), false)
  // Its tab moved from the AVD name to the serial the open answered.
  assert.equal(openedDeviceGone('Pixel_9_Pro', 'emulator-5554', 'emulator-5554'), false)
})

test('a launch comes in front once, also after leaving the thread and coming back', () => {
  const first = deviceLaunches([], [], ['sim'])
  assert.deepEqual(first, { show: ['sim'], seen: ['sim'] })
  // Back on the thread: its view starts with nothing live, then the running simulator.
  assert.deepEqual(deviceLaunches(first.seen, [], []), { show: [], seen: ['sim'] })
  assert.deepEqual(deviceLaunches(first.seen, [], ['sim']), { show: [], seen: ['sim'] })
})

test('a launch that stopped while watched comes in front again on its next launch', () => {
  const stopped = deviceLaunches(['sim'], ['sim'], [])
  assert.deepEqual(stopped, { show: [], seen: [] })
  assert.deepEqual(deviceLaunches(stopped.seen, [], ['sim']), { show: ['sim'], seen: ['sim'] })
})
