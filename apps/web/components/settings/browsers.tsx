'use client'
import type { BrowserProfileAccess, BrowserProfileSummary } from '@brigade/contracts'
import {
  EllipsisVertical,
  ExternalLink,
  Globe,
  Lock,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { isAdmin, useDashboard } from '@/components/dashboard'
import { DesktopScreen } from '@/components/desktop-preview'
import { ActivityIndicator } from '@/components/ui/activity-indicator'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { api, useApi } from '@/lib/api'

export default function BrowsersPage() {
  const { me, teammates } = useDashboard()
  const admin = isAdmin(me)
  const profiles = useApi<BrowserProfileSummary[]>('/browser-profiles')
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<string>()
  const [opening, setOpening] = useState<BrowserProfileSummary>()
  const [error, setError] = useState<string>()

  const nameOf = (id: string) => teammates.find((t) => t.id === id)?.name

  function whoUses(p: BrowserProfileSummary) {
    if (p.access === 'all') return 'All teammates'
    if (p.teammateIds.length === 0) return 'No teammate'
    if (p.teammateIds.length === 1) return nameOf(p.teammateIds[0]!) ?? '1 teammate'
    return `${p.teammateIds.length} teammates`
  }

  async function remove(p: BrowserProfileSummary) {
    if (
      !confirm(
        `Delete shared browser profile "${p.name}"? Its signed-in sessions and backup will be removed for good.`,
      )
    )
      return
    setError(undefined)
    try {
      await api(`/browser-profiles/${p.id}`, { method: 'DELETE' })
      await profiles.reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  async function openSignIn(p: BrowserProfileSummary) {
    setError(undefined)
    setOpening(p)
    try {
      await api(`/browser-profiles/${p.id}/open`, { method: 'POST', body: {} })
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <h1 className="text-2xl font-extrabold tracking-tight">Browsers</h1>
            <p className="max-w-prose text-muted-foreground">
              Shared Chrome profiles on your cloud computer. Sign in once, then pick which teammates
              can use each profile per thread or by default.
            </p>
          </div>
          {admin && !adding && (
            <Button onClick={() => setAdding(true)} className="shrink-0 whitespace-nowrap">
              <Plus />
              <span className="truncate">New profile</span>
            </Button>
          )}
        </div>
        <div className="flex gap-3 rounded-lg bg-accent p-4 text-sm">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent-foreground" aria-hidden />
          <p>
            <span className="font-semibold text-accent-foreground">
              Each shared profile runs in its own isolated Chrome.
            </span>{' '}
            Teammates keep their own private browser by default, cannot read the profile&apos;s
            files on disk, and only see their own thread&apos;s tabs. Turn on{' '}
            <span className="font-medium text-accent-foreground">One thread at a time</span> for
            anti-bot sensitive accounts like Reddit or LinkedIn.
          </p>
        </div>
        {error && <p className="text-sm text-destructive-text">{error}</p>}
      </header>

      {adding && (
        <ProfileForm
          teammates={teammates}
          onCancel={() => setAdding(false)}
          onSaved={async () => {
            setAdding(false)
            await profiles.reload()
          }}
        />
      )}

      {profiles.data?.length === 0 && !adding ? (
        <Card className="items-center gap-3 border-dashed px-6 py-12 text-center shadow-none">
          <span
            aria-hidden
            className="flex size-11 items-center justify-center rounded-md bg-primary/15 text-primary"
          >
            <Globe className="size-5" />
          </span>
          <p className="font-semibold">No shared browser profiles yet.</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            Create a profile for sites like Reddit, X, or internal dashboards so multiple teammates
            can reuse one signed-in session safely.
          </p>
          {admin && (
            <Button onClick={() => setAdding(true)} className="whitespace-nowrap">
              <Plus />
              <span className="truncate">New profile</span>
            </Button>
          )}
        </Card>
      ) : (profiles.data ?? []).length > 0 ? (
        <Card className="gap-0 divide-y py-0">
          {(profiles.data ?? []).map((p) => (
            <div key={p.id} className="flex flex-col">
              <div className="flex items-center gap-3 py-3 pr-3 pl-4">
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                >
                  <Globe className="size-4" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium" title={p.name}>
                      {p.name}
                    </span>
                    {p.oneThreadAtATime && (
                      <Badge variant="secondary" className="shrink-0 gap-1 text-[0.6875rem]">
                        <Lock className="size-3" aria-hidden />
                        One thread at a time
                      </Badge>
                    )}
                  </div>
                  <span className="truncate text-xs text-muted-foreground">
                    {whoUses(p)}
                    {p.notes ? ` · ${p.notes}` : ''}
                  </span>
                </div>
                {admin && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      className="max-w-36 whitespace-nowrap"
                      title={`Open ${p.name} browser to sign in`}
                      onClick={() => void openSignIn(p)}
                    >
                      <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                      <span className="truncate">Open &amp; sign in</span>
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${p.name}`}>
                          <EllipsisVertical className="size-4" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onSelect={() => setEditing(editing === p.id ? undefined : p.id)}
                        >
                          Edit profile
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-destructive-text focus:text-destructive-text"
                          onSelect={() => void remove(p)}
                        >
                          <Trash2 className="size-4" aria-hidden />
                          Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                )}
              </div>
              {editing === p.id && (
                <div className="border-t bg-muted/30 p-4">
                  <ProfileForm
                    initial={p}
                    teammates={teammates}
                    onCancel={() => setEditing(undefined)}
                    onSaved={async () => {
                      setEditing(undefined)
                      await profiles.reload()
                    }}
                  />
                </div>
              )}
            </div>
          ))}
        </Card>
      ) : null}

      {opening && <SignInDialog profile={opening} onClose={() => setOpening(undefined)} />}
    </div>
  )
}

function ProfileForm({
  initial,
  teammates,
  onCancel,
  onSaved,
}: {
  initial?: BrowserProfileSummary
  teammates: { id: string; name: string }[]
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [notes, setNotes] = useState(initial?.notes ?? '')
  const [access, setAccess] = useState<BrowserProfileAccess>(initial?.access ?? 'selected')
  const [selected, setSelected] = useState<string[]>(initial?.teammateIds ?? [])
  const [oneThreadAtATime, setOneThreadAtATime] = useState(initial?.oneThreadAtATime ?? false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const toggleTeammate = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const body = {
        name: name.trim(),
        notes: notes.trim() || (initial ? null : undefined),
        access,
        teammateIds: access === 'selected' ? selected : [],
        oneThreadAtATime,
      }
      if (initial) await api(`/browser-profiles/${initial.id}`, { method: 'PATCH', body })
      else await api('/browser-profiles', { method: 'POST', body })
      await onSaved()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="p-5">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Label htmlFor="bp-name">Profile name</Label>
          <Input
            id="bp-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Social (Reddit, X)"
            maxLength={80}
            required
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="bp-notes">Notes for teammates (optional)</Label>
          <Textarea
            id="bp-notes"
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. Signed in as @founder. Reading is fine; ask before posting."
            maxLength={2000}
          />
        </div>
        <div className="flex flex-col gap-2.5">
          <Label>Who can use this profile</Label>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant={access === 'selected' ? 'default' : 'outline'}
              className="whitespace-nowrap"
              onClick={() => setAccess('selected')}
            >
              <span className="truncate">Selected teammates</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant={access === 'all' ? 'default' : 'outline'}
              className="whitespace-nowrap"
              onClick={() => setAccess('all')}
            >
              <span className="truncate">All teammates</span>
            </Button>
          </div>
          {access === 'selected' && (
            <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {teammates.map((t) => (
                <label
                  key={t.id}
                  className="flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-2 text-sm hover:bg-muted/40"
                >
                  <Checkbox
                    checked={selected.includes(t.id)}
                    onCheckedChange={() => toggleTeammate(t.id)}
                  />
                  <span className="truncate" title={t.name}>
                    {t.name}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
        <label className="flex cursor-pointer items-start gap-2.5 text-sm">
          <Checkbox
            checked={oneThreadAtATime}
            onCheckedChange={(v) => setOneThreadAtATime(v === true)}
            className="mt-0.5"
          />
          <span className="flex flex-col gap-0.5">
            <span className="font-medium">One thread at a time</span>
            <span className="text-xs text-muted-foreground">
              Prevents two threads from driving this profile simultaneously. Recommended for Reddit,
              LinkedIn, or other accounts sensitive to concurrent activity.
            </span>
          </span>
        </label>
        {error && <p className="text-sm text-destructive-text">{error}</p>}
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel} className="whitespace-nowrap">
            <span className="truncate">Cancel</span>
          </Button>
          <Button type="submit" disabled={busy || !name.trim()} className="whitespace-nowrap">
            {busy && <ActivityIndicator label="Saving" />}
            <span className="truncate">{initial ? 'Save changes' : 'Create profile'}</span>
          </Button>
        </div>
      </form>
    </Card>
  )
}

function SignInDialog({
  profile,
  onClose,
}: {
  profile: BrowserProfileSummary
  onClose: () => void
}) {
  const [url, setUrl] = useState('')
  const [openingUrl, setOpeningUrl] = useState(false)
  const [error, setError] = useState<string>()

  async function go(e: FormEvent) {
    e.preventDefault()
    const raw = url.trim()
    if (!raw || openingUrl) return
    const target = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    setOpeningUrl(true)
    setError(undefined)
    try {
      await api(`/browser-profiles/${profile.id}/open`, { method: 'POST', body: { url: target } })
      setUrl('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setOpeningUrl(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[min(88dvh,54rem)] max-w-[min(94vw,76rem)] flex-col gap-3 p-4 sm:max-w-[min(94vw,76rem)]">
        <DialogHeader className="flex-row items-center justify-between gap-3 pr-8">
          <DialogTitle className="truncate">Sign in — {profile.name}</DialogTitle>
          <form
            onSubmit={(e) => void go(e)}
            className="flex min-w-0 flex-1 max-w-md items-center gap-2"
          >
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="Open URL (e.g. reddit.com/login)"
              className="h-8 text-xs"
            />
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={openingUrl || !url.trim()}
              className="shrink-0 whitespace-nowrap"
            >
              <span className="truncate">Open</span>
            </Button>
          </form>
        </DialogHeader>
        {error && <p className="text-xs text-destructive-text">{error}</p>}
        <div className="min-h-0 flex-1 overflow-hidden rounded-lg border">
          <DesktopScreen
            source={{ browserProfile: profile.id }}
            teammateName={profile.name}
            control
            mode="open"
            onCollapse={onClose}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}
