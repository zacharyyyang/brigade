'use client'
// 2D mobile device simulator view inside the thread's Preview side panel (docs/devices.md).
// Streams video over WebRTC directly from the member's local computer (or via Cloudflare TURN)
// and forwards normalized touch, keyboard and hardware-button input over WorkspaceHub.
import type {
  DeviceIceServer,
  DeviceInfo,
  DeviceListResponse,
  DevicePlatform,
  DeviceScreenState,
  DeviceSummary,
  SequencedEvent,
} from '@brigade/contracts'
import {
  ArrowLeft,
  Camera,
  CircleAlert,
  Home,
  Keyboard,
  LoaderCircle,
  Power,
  RefreshCw,
  ChevronRight,
  RotateCw,
  Smartphone,
  Tablet,
  X,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTouchScreen } from '@/components/desktop-touch'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Hint } from '@/components/ui/tooltip'
import { api } from '@/lib/api'
import {
  cacheDeviceIceServers,
  createDeviceInputChannel,
  createDeviceWebRtcClient,
  downloadDeviceScreenshot,
  normalizeTouchPoint,
  prefetchDeviceIceServers,
  type DeviceInputChannel,
  type DeviceStreamStatus,
} from '@/lib/device-stream'
import { type DeviceModel, groupDevices, isTablet } from '@/lib/device-groups'
import { createInputReconnector, type InputReconnector } from '@/lib/device-input-reconnect'
import { deviceOsLabel } from '@/lib/device-label'
import { openedDeviceGone, type ThreadDevice, threadDevices } from '@/lib/thread-devices'
import { cn } from '@/lib/utils'

export type { ThreadDevice }

/** Latest device state reported by the thread's `device.changed` events. */
export function useThreadDevice(events: SequencedEvent[]): ThreadDevice | undefined {
  return useMemo(() => {
    const event = events.findLast((e) => e.event.type === 'device.changed')?.event
    if (event?.type !== 'device.changed') return undefined
    const { at: _at, type: _type, ...device } = event
    return device
  }, [events])
}

/** Each device the thread's `device.changed` events name, as the latest of them reports it. */
export function useThreadDevices(events: SequencedEvent[]): Map<string, ThreadDevice> {
  return useMemo(() => threadDevices(events), [events])
}

export const deviceLive = (device: ThreadDevice | undefined) =>
  device?.status === 'starting' || device?.status === 'running'

const SPECIAL_KEYS = new Set([
  'Backspace',
  'Enter',
  'Escape',
  'Tab',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
])

const TOUCH_FILLER = '_'.repeat(64)

/** A device the computer forgot is opened again at most this often by its view. */
const REOPEN_EVERY_MS = 30_000

export function DeviceView({
  threadId,
  device,
  computerName: rawComputerName,
  computerOnline = true,
  mayControl,
  hidden = false,
  taken,
  takeUp = true,
  shown,
  onShown,
}: {
  threadId: string
  device?: ThreadDevice
  computerName: string
  computerOnline?: boolean
  mayControl: boolean
  hidden?: boolean
  /** Devices other tabs show (one tab per device): a tab showing none yet does not take them up. */
  taken?: string[]
  /** Whether, showing none, it takes up a device the thread has open and no tab shows. */
  takeUp?: boolean
  /** The device its tab shows (its id), if any. */
  shown?: string
  /** The device this view shows now, once opened or taken up; undefined once closed. */
  onShown?: (deviceId: string | undefined) => void
}) {
  // A Mac's Bonjour name ends in ".local", which says nothing to a person.
  const computerName = rawComputerName.replace(/\.local$/i, '')
  const [catalog, setCatalog] = useState<DeviceListResponse>()
  const [loadingList, setLoadingList] = useState(false)
  const [listError, setListError] = useState<string>()
  const [openingId, setOpeningId] = useState<string>()
  const [closing, setClosing] = useState(false)
  const [takingShot, setTakingShot] = useState(false)
  const [actionError, setActionError] = useState<string>()
  // Why the input channel of the current stream closed; one replaced by a new stream says nothing.
  const [inputError, setInputError] = useState<string>()
  const [localDevice, setLocalDevice] = useState<DeviceInfo>()
  const [iceServers, setIceServers] = useState<DeviceIceServer[]>()
  const [streamStatus, setStreamStatus] = useState<DeviceStreamStatus>('connecting')
  const [streamDetail, setStreamDetail] = useState<string>()
  const [screen, setScreen] = useState<DeviceScreenState>()
  const [videoSize, setVideoSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  })
  const [keyboardOpen, setKeyboardOpen] = useState(false)

  const videoRef = useRef<HTMLVideoElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const keyboardRef = useRef<HTMLTextAreaElement>(null)
  const keyboardHeldRef = useRef(TOUCH_FILLER)
  const composingRef = useRef(false)
  const inputRef = useRef<DeviceInputChannel | undefined>(undefined)
  /** Opens the input channel again: the stream's, while a device runs (createInputReconnector). */
  const reconnectorRef = useRef<InputReconnector | undefined>(undefined)
  const computerOnlineRef = useRef(computerOnline)
  const rtcRef = useRef<ReturnType<typeof createDeviceWebRtcClient> | undefined>(undefined)
  const activePointerRef = useRef<number | null>(null)
  /** When this view last opened its device again for a computer that no longer had it open. */
  const reopenedAtRef = useRef(0)
  const isTouchScreen = useTouchScreen()

  // Prefer live event state; fall back to local open result until the event arrives.
  const activeDevice: DeviceInfo | undefined = useMemo(() => {
    if (device && (device.status === 'starting' || device.status === 'running')) return device
    if (device && (device.status === 'stopped' || device.status === 'failed')) {
      if (localDevice && localDevice.deviceId === device.deviceId) return undefined
    }
    return localDevice
  }, [device, localDevice])

  // Clear local optimistic device when thread event reports it stopped or failed.
  useEffect(() => {
    if (
      device &&
      (device.status === 'stopped' || device.status === 'failed') &&
      localDevice &&
      localDevice.deviceId === device.deviceId
    ) {
      setLocalDevice(undefined)
    }
  }, [device, localDevice])

  // Its tab no longer shows the device this view opened: that device goes from it too.
  const shownBefore = useRef(shown)
  useEffect(() => {
    const before = shownBefore.current
    shownBefore.current = shown
    if (openedDeviceGone(before, shown, localDevice?.deviceId)) setLocalDevice(undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when what its tab shows changes
  }, [shown])

  const loadList = useCallback(async () => {
    if (!computerOnline) return
    setLoadingList(true)
    setListError(undefined)
    try {
      const res = await api<DeviceListResponse>(`/threads/${threadId}/device/list`)
      setCatalog(res)
      // One the thread has open and no other tab shows: taken up here.
      const free = res.open.filter((d) => !taken?.includes(d.deviceId))
      if (takeUp && !activeDevice && free.length > 0) {
        setLocalDevice(free.at(-1))
        onShown?.(free.at(-1)!.deviceId)
      }
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoadingList(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `taken` and `onShown` as they are when it loads
  }, [threadId, computerOnline, activeDevice, takeUp])

  useEffect(() => {
    if (!hidden && !activeDevice) {
      void loadList()
    }
  }, [hidden, activeDevice, loadList])

  // Prefetch short-lived ICE servers while a simulator is starting (or the picker is open) so
  // the first WebRTC offer skips the /device/ice round-trip.
  useEffect(() => {
    if (!computerOnline || hidden) return
    if (!activeDevice || activeDevice.status === 'starting') {
      prefetchDeviceIceServers(threadId)
    }
  }, [threadId, computerOnline, hidden, activeDevice])

  const openDevice = async (item: DeviceSummary) => {
    // Another tab shows it already: that tab comes in front, its stream as it is, rather than
    // opening it again, which would restart that stream.
    if (taken?.includes(item.id) && onShown) return onShown(item.id)
    setOpeningId(item.id)
    setActionError(undefined)
    try {
      const res = await api<{ device: DeviceInfo; iceServers: DeviceIceServer[] }>(
        `/threads/${threadId}/device/open`,
        {
          method: 'POST',
          body: { deviceId: item.id, platform: item.platform, boot: !item.booted },
        },
      )
      cacheDeviceIceServers(threadId, res.iceServers)
      setIceServers(res.iceServers)
      setLocalDevice(res.device)
      onShown?.(res.device.deviceId)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setOpeningId(undefined)
    }
  }

  const closeDevice = async (shutdown: boolean) => {
    if (!activeDevice) return
    setClosing(true)
    setActionError(undefined)
    try {
      await api(`/threads/${threadId}/device/close`, {
        method: 'POST',
        body: { deviceId: activeDevice.deviceId, shutdown },
      })
      setLocalDevice(undefined)
      setScreen(undefined)
      onShown?.(undefined)
      void loadList()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setClosing(false)
    }
  }

  const takeScreenshot = async () => {
    if (!activeDevice) return
    setTakingShot(true)
    setActionError(undefined)
    try {
      await downloadDeviceScreenshot(threadId, activeDevice.deviceId, activeDevice.name)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setTakingShot(false)
    }
  }

  // Establish WebRTC video + WorkspaceHub input channel whenever a device is running. Kept while its
  // thread is hidden (components/kept-previews.tsx keeps the panel mounted), so coming back finds it
  // live rather than connecting again.
  const activeId = activeDevice?.status === 'running' ? activeDevice.deviceId : undefined
  const activePlatform: DevicePlatform | undefined =
    activeDevice?.status === 'running' ? activeDevice.platform : undefined

  const reopenInThread = useCallback(
    (deviceId: string, platform: DevicePlatform) => {
      reopenedAtRef.current = Date.now()
      setActionError(undefined)
      setStreamStatus('connecting')
      setStreamDetail(undefined)
      void api<{ device: DeviceInfo; iceServers?: DeviceIceServer[] }>(
        `/threads/${threadId}/device/open`,
        {
          method: 'POST',
          body: { deviceId, platform, boot: false },
        },
      )
        .then((res) => {
          if (res.iceServers && res.iceServers.length > 0) {
            cacheDeviceIceServers(threadId, res.iceServers)
            setIceServers(res.iceServers)
          }
          // Reconnect right away in case starting/running events were batched and activeId did not change.
          rtcRef.current?.reconnect(res.iceServers)
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          setActionError(message)
          setStreamStatus('error')
          setStreamDetail(message)
        })
    },
    [threadId],
  )

  useEffect(() => {
    if (!activeId || !activePlatform || !videoRef.current) return
    setStreamStatus('connecting')
    setStreamDetail(undefined)
    setInputError(undefined)
    let disposed = false
    // Opened once an offer is answered: the offer starts the computer's device hub with its TURN
    // credentials. Opened first, the input channel started a hub without them, which the offer
    // then restarted (seconds lost, and that channel closed with "Server stopping"). Opened again
    // on each answer, since a runner restart that the video comes back from drops the computer's
    // side of it, and again shortly after it closes on its own while the video plays.
    let input: DeviceInputChannel | undefined
    const openInput = () => {
      if (disposed) return
      // Forgotten first, so its close is not taken for one to recover from.
      const previous = input
      input = undefined
      previous?.close()
      const channel = createDeviceInputChannel({
        threadId,
        deviceId: activeId,
        platform: activePlatform,
        onScreen: (next) => {
          if (channel !== input) return
          reconnector.opened()
          setInputError(undefined)
          setScreen(next)
        },
        onClosed: (reason) => {
          if (disposed || channel !== input) return
          if (reason) setInputError(reason)
          input = undefined
          inputRef.current = undefined
          // Closed by the computer, its socket may still be open: closed here too, so no socket
          // nor keepalive is left behind by a retry.
          channel.close()
          // Again later, ever less often, and at once when the computer is back online: a runner
          // that reconnects takes longer than a few quick tries, and its video comes back alone.
          reconnector.closed()
        },
        onPeerExpired: (peerSessionId, reason) => {
          rtcRef.current?.handlePeerExpired(peerSessionId, reason)
        },
      })
      input = channel
      inputRef.current = channel
    }
    const reconnector = createInputReconnector({
      open: openInput,
      online: computerOnlineRef.current,
    })
    reconnectorRef.current = reconnector

    const rtc = createDeviceWebRtcClient({
      threadId,
      deviceId: activeId,
      platform: activePlatform,
      video: videoRef.current,
      ...(iceServers ? { initialIceServers: iceServers } : {}),
      sendHeartbeat: (peerSessionId) => input?.sendHeartbeat(peerSessionId) ?? false,
      onAnswered: () => reconnector.reconnect(),
      onStatus: (status, detail) => {
        setStreamStatus(status)
        setStreamDetail(detail)
        // The computer forgot the device (a runner that restarted before it kept them, or lost
        // its state) while it still runs: open it again rather than retry a stream it refuses.
        if (
          detail &&
          /not open in this thread/i.test(detail) &&
          mayControl &&
          Date.now() - reopenedAtRef.current > REOPEN_EVERY_MS
        ) {
          reopenInThread(activeId, activePlatform)
        }
      },
      onVideoSize: (width, height) => setVideoSize({ width, height }),
    })
    rtcRef.current = rtc

    return () => {
      disposed = true
      reconnector.dispose()
      if (reconnectorRef.current === reconnector) reconnectorRef.current = undefined
      rtc.close()
      rtcRef.current = undefined
      input?.close()
      inputRef.current = undefined
    }
    // iceServers is intentionally read when connection starts, not used to tear down an active stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, activeId, activePlatform])

  // The computer back online opens an input channel that closed meanwhile, without waiting.
  useEffect(() => {
    computerOnlineRef.current = computerOnline
    reconnectorRef.current?.setOnline(computerOnline)
  }, [computerOnline])

  const reconnectInput = () => {
    setInputError(undefined)
    reconnectorRef.current?.reconnect()
  }

  const sendPointer = (phase: 'begin' | 'move' | 'end', clientX: number, clientY: number) => {
    const video = videoRef.current
    if (!video || !inputRef.current || !mayControl) return
    const rect = video.getBoundingClientRect()
    const { x, y } = normalizeTouchPoint(
      clientX,
      clientY,
      rect,
      video.videoWidth || videoSize.width,
      video.videoHeight || videoSize.height,
    )
    inputRef.current.send({ type: 'touch', phase, x, y })
  }

  const handleRotate = () => {
    if (!inputRef.current || !mayControl) return
    inputRef.current.send({ type: 'rotate' })
  }

  const resetTouchField = (field: HTMLTextAreaElement) => {
    field.value = TOUCH_FILLER
    keyboardHeldRef.current = TOUCH_FILLER
    field.setSelectionRange(TOUCH_FILLER.length, TOUCH_FILLER.length)
  }

  const flushTouchField = (field: HTMLTextAreaElement) => {
    if (!inputRef.current || !mayControl) return
    const before = [...keyboardHeldRef.current]
    const now = [...field.value]
    let same = 0
    while (same < before.length && same < now.length && before[same] === now[same]) same++
    for (let i = same; i < before.length; i++) {
      inputRef.current.send({ type: 'key', phase: 'down', code: 'Backspace', key: 'Backspace' })
      inputRef.current.send({ type: 'key', phase: 'up', code: 'Backspace', key: 'Backspace' })
    }
    const added = now.slice(same).join('')
    if (added) {
      inputRef.current.send({ type: 'text', text: added })
    }
    keyboardHeldRef.current = field.value
    if (now.length < 16 || now.length > 512) resetTouchField(field)
  }

  const toggleTouchKeyboard = () => {
    const field = keyboardRef.current
    if (!field) return
    if (keyboardOpen) {
      field.blur()
      setKeyboardOpen(false)
    } else {
      resetTouchField(field)
      field.focus()
      setKeyboardOpen(true)
    }
  }

  // Offline local computer.
  if (!computerOnline && !activeDevice) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <Smartphone aria-hidden className="size-8 text-muted-foreground" />
        <div className="max-w-sm space-y-1.5">
          <p className="text-sm font-medium text-foreground">{computerName} is offline</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Start Brigade on {computerName} to list and stream its simulators.
          </p>
        </div>
      </div>
    )
  }

  // Active device view (starting or running).
  if (activeDevice) {
    const isRunning = activeDevice.status === 'running'
    const hasFrame = videoSize.width > 0 && videoSize.height > 0
    const isAndroid = activeDevice.platform === 'android'
    const statusDot =
      !isRunning || streamStatus === 'connecting' || streamStatus === 'reconnecting'
        ? 'bg-warning animate-pulse'
        : streamStatus === 'live'
          ? 'bg-success'
          : 'bg-destructive'
    const statusText = !isRunning
      ? 'Starting…'
      : streamStatus === 'live'
        ? 'Live'
        : streamStatus === 'reconnecting'
          ? 'Reconnecting…'
          : streamStatus === 'error'
            ? 'Disconnected'
            : 'Connecting…'

    return (
      <div className="flex min-h-0 flex-1 flex-col bg-muted/20">
        {/* Compact device toolbar */}
        <div className="flex flex-wrap items-center gap-1 border-b bg-background px-3 py-1.5">
          <Hint
            label={
              screen?.width && screen?.height
                ? `${statusText} · ${screen.width}×${screen.height}`
                : statusText
            }
          >
            <span
              role="img"
              aria-label={`Device: ${statusText}`}
              className={cn('size-2 shrink-0 rounded-full', statusDot)}
            />
          </Hint>
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {activeDevice.name}
          </span>
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">
            {deviceOsLabel(activeDevice.platform, activeDevice.version)}
          </span>
          <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={!isRunning || !mayControl}
            aria-label="Home button"
            tooltip="Home"
            onClick={() => inputRef.current?.send({ type: 'button', button: 'home' })}
          >
            <Home aria-hidden className="size-3.5" />
          </Button>
          {isAndroid && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={!isRunning || !mayControl}
              aria-label="Back button"
              tooltip="Back"
              onClick={() => inputRef.current?.send({ type: 'button', button: 'back' })}
            >
              <ArrowLeft aria-hidden className="size-3.5" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={!isRunning || !mayControl}
            aria-label="Rotate device"
            tooltip="Rotate"
            onClick={handleRotate}
          >
            <RotateCw aria-hidden className="size-3.5" />
          </Button>
          {isTouchScreen && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={!isRunning || !mayControl}
              aria-pressed={keyboardOpen}
              className="aria-pressed:bg-accent aria-pressed:text-accent-foreground"
              onPointerDown={(e) => e.preventDefault()}
              onClick={toggleTouchKeyboard}
              aria-label={keyboardOpen ? 'Hide keyboard' : 'Keyboard'}
              tooltip={keyboardOpen ? 'Hide keyboard' : 'Keyboard'}
            >
              <Keyboard aria-hidden className="size-3.5" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={!isRunning || takingShot}
            aria-label="Download screenshot"
            tooltip="Download screenshot"
            onClick={() => void takeScreenshot()}
          >
            {takingShot ? (
              <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
            ) : (
              <Camera aria-hidden className="size-3.5" />
            )}
          </Button>
          {mayControl && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={closing}
                aria-label="Close device view"
                tooltip="Close view (keep simulator running)"
                onClick={() => void closeDevice(false)}
              >
                <X aria-hidden className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={closing}
                aria-label="Shut down simulator"
                tooltip="Shut down simulator"
                onClick={() => void closeDevice(true)}
              >
                <Power aria-hidden className="size-3.5" />
              </Button>
            </>
          )}
        </div>

        {(actionError ?? inputError) && (
          <div className="flex items-center gap-2 border-b bg-destructive/10 px-3 py-1.5 text-xs text-destructive-text">
            <CircleAlert aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{actionError ?? inputError}</span>
            {!actionError && activeId && (
              <button type="button" className="shrink-0 underline" onClick={reconnectInput}>
                Reconnect
              </button>
            )}
            <button
              type="button"
              className="shrink-0 underline"
              onClick={() => {
                setActionError(undefined)
                setInputError(undefined)
              }}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 2D device viewport */}
        <div
          ref={stageRef}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3"
        >
          {/* Off-screen input for mobile/tablet touch keyboards */}
          <textarea
            ref={keyboardRef}
            aria-label="Type on the device"
            defaultValue={TOUCH_FILLER}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            data-keyboard
            className="pointer-events-none absolute top-0 left-0 size-px resize-none overflow-hidden border-0 p-0 text-base opacity-0"
            onBlur={() => setKeyboardOpen(false)}
            onCompositionStart={() => (composingRef.current = true)}
            onCompositionEnd={(e) => {
              composingRef.current = false
              flushTouchField(e.currentTarget)
            }}
            onInput={(e) => {
              if (!composingRef.current) flushTouchField(e.currentTarget)
            }}
          />

          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            tabIndex={0}
            data-keyboard
            aria-label={`${activeDevice.name} live screen`}
            className={cn(
              'max-h-full max-w-full touch-none select-none rounded-xl border bg-black object-contain shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
              'transition-opacity duration-200 motion-reduce:transition-none',
              // Until the first frame, the video has no size of its own (300×150): the phone
              // below holds the place, and the video fades in over it once live.
              streamStatus === 'live'
                ? 'opacity-100'
                : isRunning && streamStatus === 'reconnecting' && hasFrame
                  ? 'opacity-40'
                  : 'pointer-events-none absolute inset-3 opacity-0',
            )}
            onPointerDown={(e) => {
              if (!isRunning || !mayControl) return
              e.preventDefault()
              e.currentTarget.focus({ preventScroll: true })
              e.currentTarget.setPointerCapture(e.pointerId)
              activePointerRef.current = e.pointerId
              sendPointer('begin', e.clientX, e.clientY)
            }}
            onPointerMove={(e) => {
              if (activePointerRef.current !== e.pointerId) return
              e.preventDefault()
              sendPointer('move', e.clientX, e.clientY)
            }}
            onPointerUp={(e) => {
              if (activePointerRef.current !== e.pointerId) return
              e.preventDefault()
              activePointerRef.current = null
              try {
                e.currentTarget.releasePointerCapture(e.pointerId)
              } catch {
                // Pointer already released.
              }
              sendPointer('end', e.clientX, e.clientY)
            }}
            onPointerCancel={(e) => {
              if (activePointerRef.current !== e.pointerId) return
              activePointerRef.current = null
              sendPointer('end', e.clientX, e.clientY)
            }}
            onKeyDown={(e) => {
              if (!isRunning || !mayControl || !inputRef.current) return
              if (e.metaKey || e.ctrlKey || e.altKey) return
              if (SPECIAL_KEYS.has(e.key)) {
                e.preventDefault()
                inputRef.current.send({
                  type: 'key',
                  phase: 'down',
                  code: e.code || e.key,
                  key: e.key,
                })
              } else if (e.key.length === 1) {
                e.preventDefault()
                inputRef.current.send({ type: 'text', text: e.key })
              }
            }}
            onKeyUp={(e) => {
              if (!isRunning || !mayControl || !inputRef.current) return
              if (SPECIAL_KEYS.has(e.key)) {
                e.preventDefault()
                inputRef.current.send({
                  type: 'key',
                  phase: 'up',
                  code: e.code || e.key,
                  key: e.key,
                })
              }
            }}
            onPaste={(e) => {
              if (!isRunning || !mayControl || !inputRef.current) return
              const pasted = e.clipboardData.getData('text')
              if (!pasted) return
              e.preventDefault()
              inputRef.current.send({ type: 'text', text: pasted })
            }}
          />

          {/* The phone holds the place until a frame shows, reconnecting or failed included:
              the bare video before its first frame is a small black box. */}
          {(!isRunning ||
            streamStatus === 'connecting' ||
            streamStatus === 'closed' ||
            (!hasFrame && (streamStatus === 'reconnecting' || streamStatus === 'error'))) && (
            <DevicePlaceholder
              name={activeDevice.name}
              platform={activeDevice.platform}
              status={
                !isRunning
                  ? `Starting ${activeDevice.name}…`
                  : streamStatus === 'error'
                    ? ''
                    : streamStatus === 'reconnecting'
                      ? 'Reconnecting…'
                      : (streamDetail ?? `Connecting to ${activeDevice.name}…`)
              }
            />
          )}
          {isRunning && streamStatus === 'reconnecting' && hasFrame && (
            <p
              role="status"
              className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-background/80 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-sm"
            >
              {streamDetail ?? 'Reconnecting…'}
            </p>
          )}
          {isRunning && streamStatus === 'error' && (
            <div className="pointer-events-auto absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-background/60 p-4 text-center backdrop-blur-[2px]">
              <CircleAlert aria-hidden className="size-6 text-destructive-text" />
              <p className="max-w-xs text-xs text-foreground">
                {streamDetail ?? 'Could not connect to the simulator video stream.'}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  if (
                    activeId &&
                    activePlatform &&
                    mayControl &&
                    streamDetail &&
                    /not open in this thread/i.test(streamDetail)
                  ) {
                    reopenInThread(activeId, activePlatform)
                  } else {
                    rtcRef.current?.reconnect()
                  }
                }}
              >
                <RefreshCw aria-hidden className="mr-1.5 size-3.5" />
                Reconnect
              </Button>
            </div>
          )}
        </div>
      </div>
    )
  }

  // Device picker view: what runs, what was used before, then every other simulator folded.
  const groups = groupDevices(catalog?.devices ?? [])
  const unavailable = (catalog?.platforms ?? []).filter(
    (p) => !p.available && p.reason && !catalog?.devices.some((d) => d.platform === p.platform),
  )
  const rowProps = { openingId, mayControl, onOpen: openDevice }
  const pickerErrors = [
    device?.status === 'failed' ? device.reason?.trim() : undefined,
    (
      listError ??
      actionError ??
      (catalog?.detail && catalog.platforms.some((p) => p.available) ? catalog.detail : undefined)
    )?.trim(),
  ].filter((msg, i, all): msg is string => Boolean(msg) && all.indexOf(msg) === i)

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-5">
      <div className="mx-auto w-full max-w-xl">
        <div className="mb-5 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-medium text-foreground">Devices</h3>
            <p className="truncate text-xs text-muted-foreground">
              Simulators and emulators on {computerName}
            </p>
          </div>
          {/* The first load has its own spinner below: one loader at a time. A failed first
              load keeps the button, to try again. */}
          {(catalog || !loadingList) && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={loadingList}
              aria-label="Refresh devices"
              tooltip="Refresh devices"
              onClick={() => void loadList()}
            >
              <RefreshCw aria-hidden className={cn('size-4', loadingList && 'animate-spin')} />
            </Button>
          )}
        </div>

        {pickerErrors.map((message) => (
          <div
            key={message}
            className="mb-4 flex items-start gap-2 rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive-text"
          >
            <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words whitespace-pre-line">{message}</span>
          </div>
        ))}

        {loadingList && !catalog ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
            <ActivityIndicator label="Looking for simulators" />
            <span>Looking for simulators</span>
          </div>
        ) : (
          <div className="space-y-5">
            {groups.running.length > 0 && (
              <DeviceGroup title="Running">
                {groups.running.map((item) => (
                  <DeviceRow key={item.id} device={item} {...rowProps} />
                ))}
              </DeviceGroup>
            )}
            {groups.recent.length > 0 && (
              <DeviceGroup title={groups.running.length > 0 ? 'Recently used' : 'Devices'}>
                {groups.recent.map((item) => (
                  <DeviceRow key={item.id} device={item} {...rowProps} />
                ))}
              </DeviceGroup>
            )}
            {groups.more.length > 0 && (
              <MoreDevices models={groups.more} count={groups.moreCount} {...rowProps} />
            )}
            {catalog && catalog.devices.length === 0 && unavailable.length === 0 && (
              <p className="py-8 text-center text-xs text-muted-foreground">
                No simulators or emulators found on {computerName}.
              </p>
            )}
            {unavailable.map((p) => (
              <p key={p.platform} className="px-1 text-xs text-muted-foreground">
                {p.reason}
              </p>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

type RowProps = {
  openingId?: string
  mayControl: boolean
  onOpen: (device: DeviceSummary) => void
}

function DeviceGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="mb-1.5 px-1 text-xs font-medium text-muted-foreground">{title}</h4>
      <div className="rounded-xl bg-muted/40 p-1">{children}</div>
    </section>
  )
}

function DeviceIcon({ device }: { device: Pick<DeviceSummary, 'name' | 'booted'> }) {
  const Icon = isTablet(device.name) ? Tablet : Smartphone
  return (
    <span className="relative grid size-8 shrink-0 place-items-center rounded-lg bg-background">
      <Icon aria-hidden className="size-4 text-muted-foreground" />
      {device.booted && (
        <span
          aria-hidden
          className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background bg-success"
        />
      )}
    </span>
  )
}

function OpenButton({
  device,
  openingId,
  mayControl,
  onOpen,
}: RowProps & { device: DeviceSummary }) {
  const busy = openingId === device.id
  return (
    <Button
      type="button"
      size="xs"
      variant={device.booted ? 'default' : 'secondary'}
      className="min-w-14"
      disabled={!mayControl || openingId !== undefined}
      onClick={() => onOpen(device)}
    >
      {busy && <LoaderCircle aria-hidden className="animate-spin" />}
      <span>{device.booted ? 'Open' : 'Start'}</span>
    </Button>
  )
}

function DeviceRow({ device, ...props }: RowProps & { device: DeviceSummary }) {
  return (
    <div className="flex items-center gap-3 rounded-lg px-2 py-1.5">
      <DeviceIcon device={device} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-foreground">{device.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {deviceOsLabel(device.platform, device.version)}
          {device.physical ? ' · USB' : ''}
        </p>
      </div>
      <OpenButton device={device} {...props} />
    </div>
  )
}

/** Every other simulator, folded behind one grey line, one row per model with its runtimes. */
function MoreDevices({
  models,
  count,
  ...props
}: RowProps & { models: DeviceModel[]; count: number }) {
  const [open, setOpen] = useState(false)
  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1 px-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <ChevronRight
          aria-hidden
          className={cn('size-3.5 transition-transform', open && 'rotate-90')}
        />
        All simulators
        <span className="ml-auto font-normal">{count}</span>
      </button>
      {open && (
        <div className="mt-1.5 rounded-xl bg-muted/40 p-1">
          {models.map((model) => (
            <ModelRow key={model.key} model={model} {...props} />
          ))}
        </div>
      )}
    </section>
  )
}

function ModelRow({ model, ...props }: RowProps & { model: DeviceModel }) {
  const [selectedId, setSelectedId] = useState(model.versions[0]!.id)
  const device = model.versions.find((v) => v.id === selectedId) ?? model.versions[0]!
  return (
    <div className="flex items-center gap-3 rounded-lg px-2 py-1.5">
      <DeviceIcon device={device} />
      <p className="min-w-0 flex-1 truncate text-sm text-foreground">{model.name}</p>
      {model.versions.length > 1 ? (
        <Select value={device.id} onValueChange={setSelectedId}>
          <SelectTrigger
            size="sm"
            aria-label={`${model.name} version`}
            className="h-6 gap-1 border-0 bg-transparent px-1.5 text-xs text-muted-foreground shadow-none dark:bg-transparent"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {model.versions.map((v) => (
              <SelectItem key={v.id} value={v.id} className="text-xs">
                {deviceOsLabel(v.platform, v.version)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <span className="px-1.5 text-xs text-muted-foreground">
          {deviceOsLabel(device.platform, device.version)}
        </span>
      )}
      <OpenButton device={device} {...props} />
    </div>
  )
}

/**
 * A phone at the device's own proportions while the simulator starts or its video connects:
 * a thin frame with side buttons and a home bar, a band of light passing over the dark screen,
 * and the status. The live video takes its place at the same size once its first frame comes.
 */
function DevicePlaceholder({
  name,
  platform,
  status,
}: {
  name: string
  platform: 'ios' | 'android'
  status: string
}) {
  const tablet = /ipad|tablet/i.test(name)
  return (
    <div
      className={cn(
        'relative h-full max-h-[720px] max-w-full',
        tablet ? 'aspect-[3/4]' : 'aspect-[9/19.5]',
      )}
    >
      {/* Side buttons */}
      {platform === 'ios' && !tablet && (
        <>
          <span className="absolute top-[18%] -left-[3px] h-[5%] w-[3px] rounded-l-sm bg-border" />
          <span className="absolute top-[25%] -left-[3px] h-[8%] w-[3px] rounded-l-sm bg-border" />
          <span className="absolute top-[34.5%] -left-[3px] h-[8%] w-[3px] rounded-l-sm bg-border" />
          <span className="absolute top-[27%] -right-[3px] h-[12%] w-[3px] rounded-r-sm bg-border" />
        </>
      )}
      <div
        className={cn(
          'relative size-full overflow-hidden border-[3px] border-border bg-black',
          tablet ? 'rounded-[1.75rem]' : 'rounded-[2.75rem]',
        )}
      >
        <div className="device-sheen absolute inset-0" />
        <p
          role="status"
          className="absolute inset-x-4 top-1/2 -translate-y-1/2 text-center text-xs text-white/55"
        >
          {status}
        </p>
        <span className="absolute bottom-2 left-1/2 h-1 w-1/3 -translate-x-1/2 rounded-full bg-white/25" />
      </div>
    </div>
  )
}
