'use client'
import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * A composer's one row (+, the message, then its controls and send) once the message wraps: the
 * message goes on a line of its own, the whole width, with the controls on a line below, as
 * ChatGPT's box does. It stays so until the box is emptied, so that it does not jump back and
 * forth as the wider message fits on one line again. `ref` goes on the message's box: a callback,
 * since the box may come after the first render (a thread still loading).
 */
export function useStackedRow(hasText: boolean) {
  const [stacked, setStacked] = useState(false)
  const observer = useRef<ResizeObserver>(undefined)
  // The box's height on one line: the lowest it has been.
  const line = useRef<number>(undefined)
  const element = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!hasText) setStacked(false)
  }, [hasText])
  const ref = useCallback((box: HTMLDivElement | null) => {
    element.current = box
    observer.current?.disconnect()
    observer.current = undefined
    if (!box || typeof ResizeObserver === 'undefined') return
    observer.current = new ResizeObserver(() => {
      const height = box.offsetHeight
      if (!height) return
      line.current = Math.min(line.current ?? height, height)
      // A second line of text: the box's padding makes it less than twice as high.
      if (height - line.current > 8) setStacked(true)
    })
    observer.current.observe(box)
  }, [])
  return { ref, box: element, stacked: stacked && hasText }
}
