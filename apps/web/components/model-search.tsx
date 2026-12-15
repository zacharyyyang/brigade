'use client'
// The search field at the top of a list of models (a teammate's model, a thread's): it narrows the
// list by a model's name, its line and its agent. A key typed anywhere in the open list goes to it,
// so opening the list and typing searches at once, without first tapping the field (which, focused
// on open, would raise a phone's keyboard each time).
import { Search } from 'lucide-react'
import { type Dispatch, type SetStateAction, useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

/** Whether a query finds a model: each of its words, in any of the model's texts. */
export function modelMatches(query: string, ...texts: (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const text = texts.join(' ').toLowerCase()
  return words.every((word) => text.includes(word))
}

/** The list a field is in: a menu (Radix DropdownMenu) or a listbox (Radix Select). */
const LIST = '[data-radix-menu-content], [role="listbox"]'
const ITEMS = '[role="menuitem"]:not([data-disabled]), [role="option"]:not([data-disabled])'
const items = (list: Element | null) => [...(list?.querySelectorAll<HTMLElement>(ITEMS) ?? [])]

/**
 * The field, sticking to the top of its list as the list scrolls. Down goes to the first model
 * found, Enter picks it; up from the first model comes back here. The list itself would jump to a
 * model by its first letter: here, a letter typed while a model is focused goes into the field.
 */
export function ModelSearchField({
  query,
  onQuery,
  className,
}: {
  query: string
  onQuery: Dispatch<SetStateAction<string>>
  className?: string
}) {
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const field = input.current
    const list = field?.closest<HTMLElement>(LIST)
    if (!field || !list) return
    // On the list's element, so it runs before React's handlers (at the portal's root), the list's
    // typeahead among them, which a prevented key skips.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target === field || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      // Space picks the focused model; any other character is searched.
      if ((e.key.length === 1 && e.key !== ' ') || e.key === 'Backspace') {
        e.preventDefault()
        field.focus()
        onQuery((q) => (e.key === 'Backspace' ? q.slice(0, -1) : q + e.key))
      } else if (e.key === 'ArrowUp' && e.target === items(list)[0]) {
        e.preventDefault()
        field.focus()
      }
    }
    list.addEventListener('keydown', onKeyDown)
    return () => list.removeEventListener('keydown', onKeyDown)
  }, [onQuery])

  return (
    <label
      className={cn(
        'sticky -top-1 z-10 -mx-1 -mt-1 mb-1 flex items-center gap-2 border-b bg-popover px-3',
        className,
      )}
    >
      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        ref={input}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          // Escape and Tab still close the list.
          if (e.key === 'Escape' || e.key === 'Tab') return
          if (e.key === 'ArrowDown' || e.key === 'Enter') {
            e.preventDefault()
            const first = items(e.currentTarget.closest(LIST))[0]
            first?.focus()
            // A menu's model and a select's option are both picked by Enter.
            if (first && e.key === 'Enter')
              first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
          }
          // Keys typed here stay here: the list would take them to jump to a model.
          e.stopPropagation()
        }}
        placeholder="Search models"
        aria-label="Search models"
        autoComplete="off"
        spellCheck={false}
        className="h-9 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
      />
    </label>
  )
}

/** In place of the list when the query finds nothing. */
export function NoModelFound() {
  return <p className="px-2 py-6 text-center text-sm text-muted-foreground">No models found</p>
}
