'use client'
// Download and Copy on an image: in the thread, over its top right corner while the pointer is
// on it (or it has focus), and always on a touch screen, which has no hover; in the panel an
// image is open in, in its header.
import { Check, Copy, Download, LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Hint } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** The image's bytes, with this person's session (its address is on the API). */
async function fetchImage(src: string) {
  const response = await fetch(src, { credentials: 'include' })
  if (!response.ok) throw new Error(`Image failed (${response.status})`)
  return response.blob()
}

/** The image as PNG, the one type every browser's clipboard takes (an SVG drawn at its size). */
async function asPng(blob: Blob) {
  if (blob.type === 'image/png') return blob
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    canvas.getContext('2d')!.drawImage(image, 0, 0)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('No PNG'))), 'image/png'),
    )
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function copyImage(src: string) {
  // Keep the clipboard operation within the user's gesture while the image loads.
  if (!canCopy()) throw new Error('Image clipboard access is unavailable.')
  const png = fetchImage(src).then(asPng)
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}

export async function downloadImage(src: string, name: string) {
  const url = URL.createObjectURL(await fetchImage(src))
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

const canCopy = () =>
  typeof ClipboardItem !== 'undefined' &&
  typeof navigator !== 'undefined' &&
  !!navigator.clipboard?.write

type State = 'busy' | 'done' | 'failed' | undefined

function Action({
  label,
  doneLabel,
  icon: Icon,
  run,
  header,
}: {
  label: string
  doneLabel: string
  icon: typeof Download
  run: () => Promise<void>
  /** In a panel's header: a ghost button like its others, rather than one over the image. */
  header?: boolean
}) {
  const [state, setState] = useState<State>()
  const click = async () => {
    if (state === 'busy') return
    setState('busy')
    try {
      await run()
      setState('done')
    } catch {
      setState('failed')
    }
    setTimeout(() => setState(undefined), 2000)
  }
  const shown = state === 'done' ? doneLabel : state === 'failed' ? 'Couldn’t do it' : label
  const icon =
    state === 'busy' ? (
      <LoaderCircle aria-hidden className="animate-spin" />
    ) : state === 'done' ? (
      <Check aria-hidden />
    ) : (
      <Icon aria-hidden />
    )
  if (header)
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={shown}
        tooltip={shown}
        onClick={click}
      >
        {icon}
      </Button>
    )
  return (
    <Hint label={shown}>
      <button
        type="button"
        aria-label={shown}
        onClick={click}
        className="grid size-7 place-items-center rounded-md bg-black/60 text-white backdrop-blur-sm transition-colors hover:bg-black/80 focus-visible:outline-2 focus-visible:outline-white [&_svg]:size-3.5"
      >
        {icon}
      </button>
    </Hint>
  )
}

/** Download, then Copy where the browser can put an image on the clipboard. */
function Actions({ src, name, header }: { src: string; name: string; header?: boolean }) {
  return (
    <>
      <Action
        label="Download"
        doneLabel="Downloaded"
        icon={Download}
        header={header}
        run={() => downloadImage(src, name)}
      />
      {canCopy() && (
        <Action
          label="Copy image"
          doneLabel="Copied"
          icon={Copy}
          header={header}
          run={() => copyImage(src)}
        />
      )}
    </>
  )
}

/**
 * The buttons, for a `group/image relative` box around the image: they show on its hover or
 * focus, and always where there is no hover.
 */
export function ImageActions({
  src,
  name,
  className,
}: {
  src: string
  name: string
  className?: string
}) {
  return (
    <span
      className={cn(
        'absolute top-2 right-2 flex gap-1 opacity-0 transition-opacity group-focus-within/image:opacity-100 group-hover/image:opacity-100 [@media(hover:none)]:opacity-100',
        className,
      )}
    >
      <Actions src={src} name={name} />
    </span>
  )
}

/** The same two, in the header of the panel an image is open in. */
export function ImageHeaderActions({ src, name }: { src: string; name: string }) {
  return <Actions src={src} name={name} header />
}
