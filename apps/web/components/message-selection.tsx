'use client'
import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'

export function MessageSelection({
  view,
  add,
  ask,
}: {
  view: RefObject<HTMLDivElement | null>
  add: (text: string) => void
  ask?: (text: string) => Promise<boolean>
}) {
  const [picked, setPicked] = useState<{ text: string; rect: DOMRect }>()
  useEffect(() => {
    const clear = () => setPicked(undefined)
    const update = () => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return clear()
      const range = selection.getRangeAt(0)
      const node = range.commonAncestorContainer
      const element = node instanceof Element ? node : node.parentElement
      const message = element?.closest(
        '[data-look="teammate-message"], [data-look="person-message"]',
      )
      if (
        !message ||
        !view.current?.contains(message) ||
        element?.closest('input,textarea,[contenteditable=true]')
      )
        return clear()
      const text = selection.toString().trim()
      if (!text) return clear()
      setPicked({ text, rect: range.getBoundingClientRect() })
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') clear()
    }
    document.addEventListener('selectionchange', update)
    document.addEventListener('keydown', escape)
    window.addEventListener('scroll', clear, true)
    window.addEventListener('resize', clear)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('scroll', clear, true)
      window.removeEventListener('resize', clear)
    }
  }, [view])
  if (!picked) return null
  const { rect, text } = picked
  const choose = (action: (text: string) => void) => {
    window.getSelection()?.removeAllRanges()
    setPicked(undefined)
    action(text)
  }
  return createPortal(
    <div
      className="fixed z-50 flex max-w-[calc(100vw-1rem)] -translate-x-1/2 select-none rounded-lg border bg-popover p-0.5 text-popover-foreground shadow-md"
      style={{
        left: `clamp(8rem, ${rect.left + rect.width / 2}px, 100vw - 8rem)`,
        top: rect.top >= 48 ? rect.top - 44 : Math.min(rect.bottom + 6, window.innerHeight - 44),
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <Button type="button" size="sm" variant="ghost" onClick={() => choose(add)}>
        Add to chat
      </Button>
      {ask && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={async () => {
            const selection = window.getSelection()
            const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
            if (await ask(text)) {
              if (
                selection?.rangeCount &&
                selection.getRangeAt(0) === range &&
                selection.toString().trim() === text
              )
                selection.removeAllRanges()
              setPicked((current) => (current === picked ? undefined : current))
            }
          }}
        >
          Ask in side chat
        </Button>
      )}
    </div>,
    document.body,
  )
}
