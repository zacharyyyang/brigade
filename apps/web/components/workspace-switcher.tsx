'use client'
import { workspaceLogoPath } from '@brigade/contracts'
import { Building2, Check, ChevronDown, LogOut, Plus, UserRoundCheck } from 'lucide-react'
import { useState } from 'react'
import { SaveAccountDialog } from '@/components/save-account'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { api, type Me } from '@/lib/api'
import { API_URL } from '@/lib/config'
import { DEMO, signUp } from '@/lib/demo/flag'
import { useDesktopFrame } from '@/lib/desktop-frame'
import { endSession } from '@/lib/sign-out'
import { userImageSrc } from '@/lib/user-image'
import { cn } from '@/lib/utils'

const initial = (name: string) => name.trim().charAt(0).toUpperCase() || '?'

/** A workspace's logo, or its first letter on a square of colour. */
export function WorkspaceMark({
  workspace,
  className,
}: {
  workspace: { id: string; name: string; logo?: string | null } | undefined
  className?: string
}) {
  const logo = workspace?.logo
    ? workspaceLogoPath({ id: workspace.id, logo: workspace.logo })
    : null
  const [failed, setFailed] = useState<string | null>(null)
  const shown = logo && failed !== logo
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden rounded-sm font-bold',
        className,
        shown && 'bg-transparent',
      )}
    >
      {shown ? (
        // eslint-disable-next-line @next/next/no-img-element -- a stored logo, through the API
        <img
          src={`${API_URL}/api${logo}`}
          alt=""
          className="size-full object-cover"
          onError={() => setFailed(logo)}
        />
      ) : (
        initial(workspace?.name ?? '')
      )}
    </span>
  )
}

async function switchWorkspace(workspaceId: string) {
  await api('/workspaces/switch', { body: { workspaceId } })
  window.location.href = '/app'
}

/** To another organization the member belongs to (one they were invited to, say). */
async function switchOrganization(organizationId: string) {
  await api('/organizations/switch', { body: { organizationId } })
  window.location.href = '/app'
}

const otherOrganizations = (me: Me) =>
  me.organizations.filter((o) => o.id !== me.activeOrganizationId)

/**
 * The workspaces of the member's organization, then their other organizations: the menu of
 * the workspace name in the sidebar, and part of setup's account menu. With `onNewWorkspace`,
 * it offers one; with `current`, the workspace the member is in is ticked.
 */
function WorkspaceMenuItems({
  me,
  onNewWorkspace,
  current,
}: {
  me: Me
  onNewWorkspace?: () => void
  current?: boolean
}) {
  const organization = me.organizations.find((o) => o.id === me.activeOrganizationId)
  const others = otherOrganizations(me)
  return (
    <>
      <DropdownMenuLabel className="text-muted-foreground text-xs">
        {organization?.name ?? 'Workspaces'}
      </DropdownMenuLabel>
      {me.workspaces.map((w) => (
        <DropdownMenuItem key={w.id} onSelect={() => void switchWorkspace(w.id)}>
          <WorkspaceMark workspace={w} className="bg-secondary size-6 text-xs" />
          <span className="min-w-0 flex-1 truncate">{w.name}</span>
          {current && w.id === me.activeWorkspaceId && <Check className="ml-auto" />}
        </DropdownMenuItem>
      ))}
      {onNewWorkspace && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onNewWorkspace}>
            <Plus /> New workspace
          </DropdownMenuItem>
        </>
      )}
      {others.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-muted-foreground text-xs">
            Other organizations
          </DropdownMenuLabel>
          {others.map((o) => (
            <DropdownMenuItem key={o.id} onSelect={() => void switchOrganization(o.id)}>
              <Building2 /> {o.name}
            </DropdownMenuItem>
          ))}
        </>
      )}
    </>
  )
}

export function WorkspaceMenuContent({
  me,
  onNewWorkspace,
}: {
  me: Me
  onNewWorkspace?: () => void
}) {
  return (
    <DropdownMenuContent align="start" className="min-w-56">
      <WorkspaceMenuItems me={me} onNewWorkspace={onNewWorkspace} />
    </DropdownMenuContent>
  )
}

/**
 * Top left of every onboarding step: who is signed in, their other workspaces when they have
 * some, and the way out (sign out, or for a guest, save the account first: docs/guests.md).
 * In Brigade.app's window on macOS without a title bar, it sits past the traffic lights.
 */
export function SetupAccountMenu({ me, onSaved }: { me: Me; onSaved: () => void }) {
  const frame = useDesktopFrame()
  const [saving, setSaving] = useState<'save' | 'leave'>()
  const [failed, setFailed] = useState(false)
  const switching =
    !!me.activeOrganizationId && me.workspaces.length + otherOrganizations(me).length >= 2

  async function signOut(confirmed = false) {
    if (DEMO) return signUp()
    if (me.guest && !confirmed) return setSaving('leave')
    setFailed(false)
    try {
      await endSession()
    } catch {
      // Still signed in, nothing cleared: said under the menu, which signs out again (a guest's
      // dialog closes so they see it).
      setSaving(undefined)
      setFailed(true)
      return
    }
    location.replace('/sign-in')
  }

  return (
    <div className={cn('fixed top-3 z-10', frame === 'mac' ? 'left-21' : 'left-3')}>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`${me.user.name}: workspaces and sign out`}
          className="flex h-10 max-w-64 min-w-0 items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent"
        >
          <Avatar className="size-7">
            {me.user.image && (
              <AvatarImage
                src={userImageSrc(me.user.image) ?? undefined}
                alt=""
                referrerPolicy="no-referrer"
              />
            )}
            <AvatarFallback className="bg-primary text-xs font-bold text-primary-foreground">
              {initial(me.user.name)}
            </AvatarFallback>
          </Avatar>
          <span className="truncate text-muted-foreground">
            {me.guest ? 'Not signed in' : me.user.email}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          <DropdownMenuLabel className="grid min-w-0 leading-tight">
            <span className="truncate font-semibold">{me.user.name}</span>
            <span className="truncate text-xs font-normal text-muted-foreground">
              {me.guest ? 'Not signed in' : me.user.email}
            </span>
          </DropdownMenuLabel>
          {switching && (
            <>
              <DropdownMenuSeparator />
              <WorkspaceMenuItems me={me} current />
            </>
          )}
          <DropdownMenuSeparator />
          {me.guest && (
            <DropdownMenuItem onSelect={() => setSaving('save')}>
              <UserRoundCheck /> Save your account
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => void signOut()}>
            <LogOut /> {me.guest ? 'Sign in to another account' : 'Sign out'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {failed && (
        <p role="alert" className="mt-1 px-2 text-xs text-destructive-text">
          Could not sign out. Check your connection and try again.
        </p>
      )}
      {me.guest && (
        <SaveAccountDialog
          open={!!saving}
          onOpenChange={(open) => !open && setSaving(undefined)}
          onSaved={onSaved}
          leaving={saving === 'leave'}
          onLeave={() => void signOut(true)}
        />
      )}
    </div>
  )
}
