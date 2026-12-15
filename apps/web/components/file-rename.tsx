'use client'
// Rename a library file, or move it to another folder, from its own menu in the panel it is open
// in (components/document-panel.tsx). The Library's cards do the same from theirs.
import type { LibraryFile } from '@brigade/contracts'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'

const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export function FileRenameDialog({
  file,
  mode,
  onDone,
  onClose,
}: {
  file: { id: string; path: string }
  /** Its name, or the folder it is in. */
  mode: 'rename' | 'move'
  onDone: (file: LibraryFile) => void
  onClose: () => void
}) {
  const [value, setValue] = useState(mode === 'rename' ? nameOf(file.path) : parentOf(file.path))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const cleaned = value.trim().replace(/^\/+|\/+$/g, '')
  const path =
    mode === 'rename'
      ? [parentOf(file.path), cleaned].filter(Boolean).join('/')
      : [cleaned, nameOf(file.path)].filter(Boolean).join('/')
  const unchanged = path === file.path || (mode === 'rename' && !cleaned)

  async function save() {
    if (unchanged) return onClose()
    setBusy(true)
    setError(undefined)
    try {
      const moved = await api<LibraryFile>(`/library/${file.id}`, {
        method: 'PATCH',
        body: { path },
      })
      onDone(moved)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === 'rename' ? 'Rename' : `Move ${nameOf(file.path)}`}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <Label htmlFor="file-rename">{mode === 'rename' ? 'Name' : 'Folder'}</Label>
          <Input
            id="file-rename"
            autoFocus
            value={value}
            placeholder={mode === 'move' ? 'The top of the library' : undefined}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => {
              // The name without its extension, ready to type over: once the dialog's own focus
              // (which selects it all) is done.
              if (mode !== 'rename') return
              const input = e.target
              requestAnimationFrame(() => {
                const dot = input.value.lastIndexOf('.')
                input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
              })
            }}
          />
          {mode === 'move' && (
            <p className="text-xs text-muted-foreground">
              Folders are separated by “/”, e.g. Projects/Brigade. A new folder is made as it moves.
            </p>
          )}
          {error && <p className="text-sm text-destructive-text">{error}</p>}
          <DialogFooter className="mt-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || unchanged}>
              {mode === 'rename' ? 'Rename' : 'Move'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
