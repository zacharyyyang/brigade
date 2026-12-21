'use client'
import { useState } from 'react'
import { EndpointUrl } from '@brigade/contracts'
import { Check, Cloud, Copy, EllipsisVertical, ExternalLink, Laptop } from 'lucide-react'
import { HarnessLogo } from '@/components/harness-logo'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { Hint } from '@/components/ui/tooltip'
import { api, harnessLabel, resumeUsagePaused, type Account, type AccountLogin } from '@/lib/api'
import { currentUsage } from '@/lib/usage-subscriptions'

export const resetLabel = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
    : ''

/** A machine as people call it: "Georges-MacBook-Pro.local" reads "Georges MacBook Pro". */
export const machineName = (computer: Pick<Account['computer'], 'kind' | 'name'>) =>
  computer.kind === 'cloud'
    ? 'Cloud computer'
    : computer.name.replace(/\.local$/, '').replace(/[-_]+/g, ' ')

/** Usage windows, short: five_hour is 5h, seven_day 7d, seven_day_opus 7d Opus. */
const WINDOWS: Record<string, [short: string, long: string]> = {
  five_hour: ['5h', '5-hour'],
  seven_day: ['7d', 'Weekly'],
  seven_day_opus: ['7d Opus', 'Weekly Opus'],
  seven_day_sonnet: ['7d Sonnet', 'Weekly Sonnet'],
  // An OpenRouter key's own spending limit (the runner's keyLimits).
  key_limit: ['Key', 'Key spending'],
}
const windowLabel = (w: string) => WINDOWS[w] ?? [w.replace(/_/g, ' '), w.replace(/_/g, ' ')]

/** Small meters for each usage window, amber once a window is nearly used up. */
export function UsageMeters({
  usage,
  className,
}: {
  usage: NonNullable<Account['lastUsage']>
  className?: string
}) {
  return (
    <div className={cn('flex w-full flex-col gap-1.5 sm:w-28', className)}>
      {currentUsage(usage).map((l) => {
        const percent = Math.min(100, Math.max(0, Math.round(l.utilization * 100)))
        const [short, long] = windowLabel(l.window)
        const title = `${long} limit: ${percent}% used${l.resetsAt ? `, resets ${resetLabel(l.resetsAt)}` : ''}`
        return (
          <Hint key={l.window} label={title}>
            <div className="flex items-center gap-2 text-xs">
              <span className="min-w-6 shrink-0 truncate text-muted-foreground">{short}</span>
              <div
                role="meter"
                aria-label={title}
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/10"
              >
                <div
                  className={cn('h-full rounded-full', percent >= 80 ? 'bg-warning' : 'bg-primary')}
                  style={{ width: `${percent}%` }}
                />
              </div>
              <span
                className={cn(
                  'w-7 shrink-0 text-right tabular-nums',
                  percent >= 80 ? 'text-warning' : 'text-muted-foreground',
                )}
              >
                {percent}%
              </span>
            </div>
          </Hint>
        )
      })}
    </div>
  )
}

/**
 * One AI account as a list row: where it runs, whose it is, its usage and a
 * status dot, with its actions in a ⋮ menu; its sign-in opens below while it runs.
 */
export function AccountRow({
  account: a,
  login,
  onAct,
  admin = false,
}: {
  account: Account
  login: AccountLogin | null
  onAct: (p: Promise<unknown>) => Promise<void>
  /** An owner or admin: may remove a shared account another member added. */
  admin?: boolean
}) {
  const exhausted = a.exhaustedUntil && new Date(a.exhaustedUntil) > new Date()
  // Change address: an endpoint that never worked (never ready, no models listed), typed at a
  // wrong address. It is removed and added again at the new one, a fresh account with a fresh
  // sign-in: nothing is moved under a running sign-in, and nothing pinned it yet. A working
  // endpoint is pointed elsewhere by removing and adding it by hand.
  const [address, setAddress] = useState<string | null>(null)
  const editAddress =
    a.mine &&
    a.provider === 'endpoint' &&
    a.source === 'brigade' &&
    a.status !== 'ready' &&
    !a.endpoint?.models.length
  const validAddress = address !== null && EndpointUrl.safeParse(address.trim()).success
  async function moveAddress(baseUrl: string) {
    // Only while it still never worked: the API reads it again, and keeps one that signed in since.
    await api(`/accounts/${a.id}?unused=1`, { method: 'DELETE' })
    // The label stays, unless it was the old address's host (the default): the new one names it.
    const oldHost = a.endpoint?.baseUrl ? new URL(a.endpoint.baseUrl).host : undefined
    await api('/accounts', {
      body: {
        computerId: a.computer.id,
        provider: 'endpoint',
        baseUrl,
        ...(a.label && a.label !== oldHost ? { label: a.label } : {}),
      },
    })
  }
  const [retrying, setRetrying] = useState(false)
  const signingIn =
    a.status === 'signing_in' && login && login.state !== 'done' && login.state !== 'failed'
  // A member's machine's own Claude login signs in again from here too (MACHINE_SIGN_IN_PROTOCOL).
  const canSignInAgain =
    (a.source === 'brigade' || (a.provider === 'claude_code' && a.computer.kind !== 'cloud')) &&
    (a.status === 'needs_sign_in' || (a.status === 'signing_in' && !signingIn))
  const retryHere =
    a.mine &&
    a.source === 'brigade' &&
    a.status === 'needs_sign_in' &&
    (a.provider === 'codex' || a.provider === 'claude_code') &&
    (!login || login.state === 'failed')
  async function retry() {
    setRetrying(true)
    try {
      await onAct(api(`/accounts/${a.id}/sign-in?retry=1`, { method: 'POST' }))
    } finally {
      setRetrying(false)
    }
  }
  const name = machineName(a.computer)
  // Who it is and its plan; a machine's own login without either says so.
  const details = [
    [
      a.email,
      a.plan && a.plan.charAt(0).toUpperCase() + a.plan.slice(1),
      // An endpoint: how many models it listed.
      a.endpoint?.models.length &&
        `${a.endpoint.models.length} model${a.endpoint.models.length === 1 ? '' : 's'}`,
    ]
      .filter(Boolean)
      .join(' · ') ||
      (a.source === 'machine'
        ? "Uses this machine's own login"
        : a.status === 'needs_sign_in' || a.status === 'signing_in'
          ? harnessLabel(a.provider)
          : `Signed in with ${harnessLabel(a.provider)}`),
    // Another member's, shared with the workspace: whose it is.
    !a.mine && `added by ${a.addedBy}`,
  ]
    .filter(Boolean)
    .join(' · ')
  // Only whoever added it changes it; a shared one an owner or admin can remove or resume too.
  const removable = a.mine || (a.shared && admin)
  const pausedCount = a.pausedThreads ?? 0
  const canResume = (a.mine || (a.shared && admin)) && (Boolean(exhausted) || pausedCount > 0)
  const status = exhausted
    ? {
        tone: 'bg-warning',
        text: `Out of usage until ${resetLabel(a.exhaustedUntil)}`,
        word: 'text-warning',
      }
    : a.status === 'needs_sign_in'
      ? { tone: 'bg-destructive-text', text: 'Sign-in needed', word: 'text-destructive-text' }
      : a.status === 'signing_in'
        ? { tone: 'bg-warning', text: 'Signing in', word: 'text-warning' }
        : { tone: 'bg-success', text: 'Ready', word: null }
  const Where = a.computer.kind === 'cloud' ? Cloud : Laptop

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-3 px-4 py-3">
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground"
        >
          <Where className="size-4" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-medium" title={a.computer.name}>
                {name}
              </span>
              {a.isDefault && (
                <span className="shrink-0 rounded-md bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-primary">
                  Default
                </span>
              )}
            </span>
            <span className="truncate text-sm text-muted-foreground" title={details}>
              {details}
            </span>
            {status.word && (
              <span className={cn('text-xs font-medium', status.word)}>{status.text}</span>
            )}
          </div>
          {a.lastUsage && a.lastUsage.length > 0 && <UsageMeters usage={a.lastUsage} />}
        </div>
        <Hint label={status.text}>
          <span
            role="img"
            aria-label={status.text}
            className={cn('size-2 shrink-0 rounded-full', status.tone)}
          />
        </Hint>
        {(a.mine || removable || canResume) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`${harnessLabel(a.provider)} on ${name} options`}
              >
                <EllipsisVertical aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {a.mine && !a.isDefault && a.status === 'ready' && (
                <DropdownMenuItem
                  onSelect={() =>
                    void onAct(
                      api(`/accounts/${a.id}`, { method: 'PATCH', body: { isDefault: true } }),
                    )
                  }
                >
                  Make default
                </DropdownMenuItem>
              )}
              {canResume && (
                <DropdownMenuItem
                  onSelect={() => void onAct(resumeUsagePaused({ accountId: a.id }))}
                >
                  {pausedCount > 0
                    ? exhausted
                      ? `Usage is back · Resume ${pausedCount} ${pausedCount === 1 ? 'thread' : 'threads'}`
                      : `Resume ${pausedCount} paused ${pausedCount === 1 ? 'thread' : 'threads'}`
                    : 'Usage is back'}
                </DropdownMenuItem>
              )}
              {a.mine && canSignInAgain && !retryHere && (
                <DropdownMenuItem
                  onSelect={() => void onAct(api(`/accounts/${a.id}/sign-in`, { method: 'POST' }))}
                >
                  {a.provider === 'openrouter' || a.provider === 'endpoint'
                    ? 'Paste a new key'
                    : 'Sign in again'}
                </DropdownMenuItem>
              )}
              {editAddress && (
                <DropdownMenuItem onSelect={() => setAddress(a.endpoint?.baseUrl ?? '')}>
                  Change address
                </DropdownMenuItem>
              )}
              {(a.mine || canResume) &&
                ((a.mine && !a.isDefault && a.status === 'ready') ||
                  canResume ||
                  (a.mine && canSignInAgain && !retryHere) ||
                  editAddress) && <DropdownMenuSeparator />}
              {removable && (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => {
                    if (
                      confirm(
                        `Remove ${harnessLabel(a.provider)} on ${name}? ${a.source === 'machine' ? 'The login stays on your machine.' : a.provider === 'openrouter' ? 'Its key is deleted from the computer (it stays valid on OpenRouter until you delete it there).' : a.provider === 'endpoint' ? 'Its key is deleted from the computer, and teammates on its models stop running.' : 'Its login is deleted from the computer.'}`,
                      )
                    ) {
                      void onAct(api(`/accounts/${a.id}`, { method: 'DELETE' }))
                    }
                  }}
                >
                  Remove
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {address !== null && editAddress && (
        <Card className="mx-4 mb-4 gap-3 p-4">
          <form
            className="flex flex-col gap-3 text-sm"
            onSubmit={(e) => {
              e.preventDefault()
              if (!validAddress || !editAddress) return
              const baseUrl = address.trim()
              setAddress(null)
              void onAct(moveAddress(baseUrl))
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`address-${a.id}`}>Address</Label>
              <Input
                id={`address-${a.id}`}
                type="url"
                required
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="https://api.together.xyz/v1"
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                Where its /models and /chat/completions are, usually ending in /v1. This endpoint is
                added again at this address, and you paste its key again.
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setAddress(null)}>
                Cancel
              </Button>
              <Button disabled={!validAddress}>Continue</Button>
            </div>
          </form>
        </Card>
      )}
      {signingIn && (
        <AccountLoginSteps account={a} login={login} onAct={onAct} className="mx-4 mb-4" />
      )}
      {login?.state === 'failed' && a.status !== 'ready' && (
        <p className="px-4 pb-3 text-sm wrap-anywhere text-destructive-text" role="alert">
          {signInError(a.provider, login.error)}
        </p>
      )}
      {retryHere && (
        <Button
          type="button"
          className="mx-4 mb-4 self-start"
          variant="outline"
          size="sm"
          disabled={retrying}
          onClick={() => void retry()}
        >
          {a.provider === 'codex' ? 'Get a new code' : 'Try again'}
        </Button>
      )}
    </div>
  )
}

/** Older runners report the CLI's literal error. Keep recovery the same in a thread and Settings. */
export function signInError(provider: Account['provider'], error?: string) {
  if (provider === 'codex') {
    if (/sign-in timed out|device auth timed out/i.test(error ?? ''))
      return 'ChatGPT sign-in timed out. Check that device code login is enabled in ChatGPT Settings → Security, then request a new code.'
    if (error?.includes('error sending request for url'))
      return 'Codex lost its connection to OpenAI. Check the connection and sign in again.'
  }
  if (provider === 'claude_code' && error?.includes('spawn UNKNOWN'))
    return 'Brigade couldn’t start Claude Code on this computer. Check your connection and try again.'
  return error ? `Sign-in failed: ${error}` : 'Sign-in failed. Try again.'
}

function DeviceSignIn({ code, url }: { code: string; url: string }) {
  const [copy, setCopy] = useState<'copied' | 'manual'>()
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code)
      setCopy('copied')
    } catch {
      setCopy('manual')
    }
  }
  return (
    <>
      <p>
        1. In{' '}
        <a
          href="https://chatgpt.com/#settings/Security"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-primary underline-offset-4 hover:underline"
        >
          ChatGPT Settings → Security
        </a>
        , enable device code login. For a managed workspace, you may need your admin’s help.
      </p>
      <p>2. Copy your one-time code. It expires in 15 minutes.</p>
      <div className="flex flex-wrap items-center gap-3">
        <code className="font-mono text-lg font-semibold select-all">{code}</code>
        <Button type="button" size="sm" variant="outline" onClick={() => void copyCode()}>
          {copy === 'copied' ? <Check aria-hidden /> : <Copy aria-hidden />}
          <span aria-live="polite">{copy === 'copied' ? 'Copied' : 'Copy code'}</span>
        </Button>
      </div>
      {copy === 'manual' && <p role="status">Select the code above and copy it manually.</p>}
      <p>3. Enter it on OpenAI’s page. Only approve a Codex sign-in you started.</p>
      <Button asChild size="sm" className="self-start">
        <a href={url} target="_blank" rel="noreferrer">
          Open ChatGPT sign-in <ExternalLink aria-hidden />
        </a>
      </Button>
      <p className="text-muted-foreground">Brigade updates automatically after you sign in.</p>
    </>
  )
}

/**
 * The steps of an account's sign-in under way, as its computer says them: open the vendor's page,
 * then paste its code (Claude) or enter a code there (Codex). In its row on the Accounts page, and
 * in a thread whose turn failed signed out.
 */
export function AccountLoginSteps({
  account: a,
  login,
  onAct,
  className,
}: {
  account: Account
  login: AccountLogin
  onAct: (p: Promise<unknown>) => Promise<void>
  className?: string
}) {
  const [code, setCode] = useState('')
  const [email, setEmail] = useState(a.email ?? '')
  // On the cloud computer a Claude account is a token, which cannot tell whose it is.
  const asksEmail = a.provider === 'claude_code' && a.computer.kind === 'cloud'
  // A Google sign-in for Antigravity; else Claude's.
  const google = a.provider === 'antigravity'
  // An OpenRouter account: no sign-in, its API key pasted instead.
  const key = a.provider === 'openrouter'
  // An OpenAI-compatible endpoint: its key for the address it was added with.
  const endpoint = a.provider === 'endpoint'
  return (
    <div className={cn('flex flex-col gap-2 rounded-lg bg-muted p-4 text-sm', className)}>
      {login.state === 'starting' && (
        <p className="text-muted-foreground">
          Starting {harnessLabel(a.provider)} sign-in on the computer…
        </p>
      )}
      {login.state === 'installing' && (
        <p className="text-muted-foreground">
          Installing {a.provider === 'claude_code' ? 'Claude Code' : harnessLabel(a.provider)} on{' '}
          {machineName(a.computer)}… This takes about a minute, the first time only. The sign-in
          link shows here once it is done.
        </p>
      )}
      {login.state === 'open_url' && login.flow === 'device' && login.userCode && login.url && (
        <DeviceSignIn key={login.userCode} code={login.userCode} url={login.url} />
      )}
      {login.state === 'open_url' && login.flow === 'paste' && key && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void onAct(api(`/accounts/${a.id}/code`, { body: { code } }))
          }}
        >
          <p className="flex items-center gap-2">
            1.{' '}
            <Button asChild size="sm">
              <a href={login.url} target="_blank" rel="noreferrer">
                Open OpenRouter keys
              </a>
            </Button>
          </p>
          <p>
            2. Create a key and copy it. A credit limit on the key caps what your teammates can
            spend.
          </p>
          <p className="text-muted-foreground">
            {a.computer.kind === 'cloud'
              ? 'The key is kept on the cloud computer, where only Brigade reads it: your teammates’ commands and files never see it.'
              : 'The key is kept on this computer, in your user’s Brigade folder: Brigade never puts it in a teammate’s environment, but commands here run as you and could read it.'}
          </p>
          <div className="flex items-center gap-2">
            <Label htmlFor={`code-${a.id}`} className="sr-only">
              OpenRouter API key
            </Label>
            <Input
              id={`code-${a.id}`}
              type="password"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="3. Paste the key here"
              autoComplete="off"
              className="flex-1 bg-card"
            />
            <Button disabled={!code.trim()}>Add key</Button>
          </div>
        </form>
      )}
      {login.state === 'open_url' && login.flow === 'paste' && endpoint && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void onAct(api(`/accounts/${a.id}/code`, { body: { code } }))
          }}
        >
          <p>
            Paste the API key for{' '}
            <span className="font-medium break-all">{a.endpoint?.baseUrl ?? login.url}</span>.
            Brigade lists its models with it.
          </p>
          <p className="text-muted-foreground">
            {a.computer.kind === 'cloud'
              ? 'The key is kept on the cloud computer, where only Brigade reads it: your teammates’ commands and files never see it.'
              : 'The key is kept on this computer, in your user’s Brigade folder: Brigade never puts it in a teammate’s environment, but commands here run as you and could read it.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={`code-${a.id}`} className="sr-only">
              API key
            </Label>
            <Input
              id={`code-${a.id}`}
              type="password"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="API key"
              autoComplete="off"
              className="min-w-48 flex-1 bg-card"
            />
            <Button disabled={!code.trim()}>Add key</Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => void onAct(api(`/accounts/${a.id}/code`, { body: { code: 'none' } }))}
            >
              No key needed
            </Button>
          </div>
        </form>
      )}
      {login.state === 'open_url' && login.flow === 'paste' && !key && !endpoint && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            const given = asksEmail ? email.trim() : ''
            void onAct(
              api(`/accounts/${a.id}/code`, {
                body: { code, ...(given ? { email: given } : {}) },
              }),
            )
          }}
        >
          <p className="flex items-center gap-2">
            1.{' '}
            <Button asChild size="sm">
              <a href={login.url} target="_blank" rel="noreferrer">
                {google ? 'Open Google sign-in' : 'Open Claude sign-in'}
              </a>
            </Button>
          </p>
          <p>
            {google
              ? '2. Sign in to the Google account with your Google AI plan. Antigravity then shows a code.'
              : '2. Sign in to the Claude account you want to add. Claude then shows a code.'}
          </p>
          {asksEmail && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`email-${a.id}`}>
                Account email <span className="font-normal text-muted-foreground">(optional)</span>
              </Label>
              <p className="text-muted-foreground">
                Claude doesn&apos;t tell Brigade which account this is. Add its email to tell your
                accounts apart.
              </p>
              <Input
                id={`email-${a.id}`}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                autoComplete="off"
                className="bg-card"
              />
            </div>
          )}
          <div className="flex items-center gap-2">
            <Label htmlFor={`code-${a.id}`} className="sr-only">
              Sign-in code
            </Label>
            <Input
              id={`code-${a.id}`}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="3. Paste the code here"
              autoComplete="off"
              className="flex-1 bg-card"
            />
            <Button disabled={!code.trim()}>Finish</Button>
          </div>
        </form>
      )}
      {login.state === 'verifying' && (
        <p className="text-muted-foreground">
          {key
            ? 'Checking the key with OpenRouter…'
            : endpoint
              ? 'Listing the endpoint’s models…'
              : 'Finishing sign-in…'}
        </p>
      )}
    </div>
  )
}

/** One account on its own, in a card, where there is no list around it. */
export function AccountCard(props: Parameters<typeof AccountRow>[0]) {
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <AccountRow {...props} />
    </Card>
  )
}
