'use client'

import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Copy, ExternalLink, FileText, ImageIcon, Link2, TextSelect } from 'lucide-react'
import { inDesktopApp } from '@/lib/brigade-app'
import { chatCopyActions, chatCopyTarget, copyLabels, type CopyAction } from '@/lib/chat-copy'
import { copyImage } from '@/components/image-actions'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const icons = {
  open: ExternalLink,
  link: Link2,
  text: Copy,
  path: FileText,
  image: ImageIcon,
  selection: TextSelect,
}

type Menu = { x: number; y: number; actions: CopyAction[]; trigger: Element | null }

/** Only the message scroller. Keep the composer, sidebars and native browser menus independent. */
export function ChatCopyMenu({ view }: { view: RefObject<HTMLDivElement | null> }) {
  const [menu, setMenu] = useState<Menu>()
  const [notice, setNotice] = useState<{ text: string; error: boolean }>()

  useEffect(() => {
    const root = view.current
    if (!root) return
    function open(event: MouseEvent) {
      const target = event.target
      if (event.defaultPrevented || !(target instanceof Element) || !root?.contains(target)) return
      if (
        target.closest('input, textarea, select, [contenteditable], [role="menu"], [data-keyboard]')
      )
        return
      const info = chatCopyTarget(target, root)
      if (!inDesktopApp() && (!info.path || info.image || info.selection)) return
      const actions = chatCopyActions(info, window.location.origin)
      if (!actions.length) return
      event.preventDefault()
      const keyboard = event.clientX === 0 && event.clientY === 0
      const rect = keyboard ? target.getBoundingClientRect() : undefined
      setMenu({
        x: rect ? rect.left : event.clientX,
        y: rect ? rect.bottom : event.clientY,
        actions,
        trigger: keyboard ? document.activeElement : null,
      })
    }
    root.addEventListener('contextmenu', open)
    return () => root.removeEventListener('contextmenu', open)
  }, [view])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(undefined)
    const root = view.current
    root?.addEventListener('scroll', close)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      root?.removeEventListener('scroll', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [view, menu])

  useEffect(() => {
    if (!notice) return
    const timeout = setTimeout(() => setNotice(undefined), notice.error ? 5000 : 1600)
    return () => clearTimeout(timeout)
  }, [notice])

  async function copy({ kind, value }: CopyAction) {
    try {
      if (kind === 'image') await copyImage(value)
      else await navigator.clipboard.writeText(value)
      setNotice({ text: 'Copied', error: false })
    } catch (error) {
      setNotice({
        text: 'Copy failed. ' + (error instanceof Error ? error.message : String(error)),
        error: true,
      })
    }
  }

  function select({ kind, value }: CopyAction) {
    // In Brigade.app the dashboard routes a new window's web address to the default browser
    // (apps/desktop/src/windows.ts: setWindowOpenHandler → route → shell.openExternal).
    if (kind === 'open') window.open(value, '_blank', 'noopener,noreferrer')
    else void copy({ kind, value })
  }

  if (!menu && !notice) return null
  return createPortal(
    <>
      {menu && (
        <DropdownMenu
          open
          modal={false}
          onOpenChange={(open) => {
            if (!open) setMenu(undefined)
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Copy options"
              tabIndex={-1}
              style={{ left: menu.x, top: menu.y }}
              className="pointer-events-none fixed size-0 opacity-0"
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={1}
            collisionPadding={8}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onEscapeKeyDown={() => {
              if (menu.trigger instanceof HTMLElement && menu.trigger.isConnected)
                menu.trigger.focus({ preventScroll: true })
            }}
          >
            {menu.actions.map((action) => {
              const Icon = icons[action.kind]
              return (
                <DropdownMenuItem key={action.kind} onSelect={() => select(action)}>
                  <Icon aria-hidden />
                  {copyLabels[action.kind]}
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {notice && (
        <div
          role={notice.error ? 'alert' : 'status'}
          className="pointer-events-none fixed bottom-6 left-1/2 z-[100] max-w-sm -translate-x-1/2 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-md"
        >
          {notice.text}
        </div>
      )}
    </>,
    document.body,
  )
}
