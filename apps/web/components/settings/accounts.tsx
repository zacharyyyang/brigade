'use client'
import { piOpen } from '@brigade/contracts'
import { useEffect, useState } from 'react'
import { Cloud, Laptop, RotateCcw, ShieldCheck } from 'lucide-react'
import { AccountRow, machineName } from '@/components/account-card'
import { isAdmin, useDashboard } from '@/components/dashboard'
import { HarnessLogo } from '@/components/harness-logo'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  api,
  harnessLabel,
  resumeSummary,
  resumeUsagePaused,
  useApi,
  usableComputers,
  type Account,
  type AccountLogin,
  type ComputersResponse,
} from '@/lib/api'
import { heardLogins } from '@/lib/thread-sign-in'
import { useLive } from '@/lib/use-live'

export default function Accounts() {
  const { me } = useDashboard()
  const accounts = useApi<Account[]>('/accounts')
  const computers = useApi<ComputersResponse>('/computers')
  const [logins, setLogins] = useState<Record<string, AccountLogin>>({})
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [resumingProvider, setResumingProvider] = useState<Account['provider']>()

  // A machine's own login can show up any time its runner reads them again (machine.logins):
  // the list catches up by itself, as onboarding's does.
  const reloadAccounts = accounts.reload
  useEffect(() => {
    const timer = setInterval(() => void reloadAccounts(), 15_000)
    return () => clearInterval(timer)
  }, [reloadAccounts])

  useLive(
    (message) => {
      if (message.type !== 'account.login') return
      setLogins((current) => heardLogins(current, message))
      if (message.state === 'done' || message.state === 'failed') void accounts.reload()
    },
    () => {
      // What the socket said while it was down is lost: a sign-in heard installing may have its
      // link by now. The list says where each stands, so nothing heard before outranks it.
      setLogins((current) => heardLogins(current, 'reconnected'))
      void accounts.reload()
    },
  )

  async function resumeProvider(provider: Account['provider']) {
    setError(undefined)
    setNotice(undefined)
    setResumingProvider(provider)
    try {
      const result = await resumeUsagePaused({ provider })
      setNotice(`${harnessLabel(provider)}: ${resumeSummary(result)}`)
      await accounts.reload()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setResumingProvider(undefined)
    }
  }
  /** Whether it went through; else its error shows. */
  async function act(promise: Promise<unknown>) {
    setError(undefined)
    setNotice(undefined)
    try {
      const result = await promise
      if (
        result &&
        typeof result === 'object' &&
        'total' in result &&
        'offline' in result &&
        'clearedAccounts' in result
      ) {
        setNotice(resumeSummary(result as Parameters<typeof resumeSummary>[0]))
      }
      await accounts.reload()
      return true
    } catch (e) {
      setError((e as Error).message)
      return false
    }
  }

  const add = (
    provider: Account['provider'],
    computerId: string,
    endpoint?: { baseUrl: string; label: string },
  ) =>
    act(
      api('/accounts', {
        body: {
          computerId,
          provider,
          ...(endpoint
            ? { baseUrl: endpoint.baseUrl, ...(endpoint.label ? { label: endpoint.label } : {}) }
            : {}),
        },
      }),
    )
  // An OpenAI-compatible endpoint is added by its address first, on the computer picked: its key
  // comes next, in its row (AccountLoginSteps).
  const [adding, setAdding] = useState<{ computerId: string } | null>(null)
  const [baseUrl, setBaseUrl] = useState('')
  const [endpointLabel, setEndpointLabel] = useState('')
  const begin = (provider: Account['provider'], computerId: string) =>
    provider === 'endpoint' ? setAdding({ computerId }) : void add(provider, computerId)

  const online = usableComputers(computers.data)
  const addingOnCloud =
    adding !== null && online.find((c) => c.id === adding.computerId)?.kind === 'cloud'
  // Google accounts for Antigravity only with the antigravity_harness feature, OpenRouter keys and
  // endpoints (which only Pi runs on) where Pi is open (piOpen), or once one is here.
  const shown = (provider: Account['provider'], open: boolean) =>
    open || (accounts.data ?? []).some((a) => a.provider === provider)
  const providers: Account['provider'][] = [
    'claude_code',
    'codex',
    ...(shown('antigravity', !!me.features?.includes('antigravity_harness'))
      ? (['antigravity'] as const)
      : []),
    ...(shown('openrouter', piOpen(me.features)) ? (['openrouter'] as const) : []),
    ...(shown('endpoint', piOpen(me.features)) ? (['endpoint'] as const) : []),
  ]
  const byProvider = (provider: Account['provider']) =>
    (accounts.data ?? []).filter((a) => a.provider === provider)

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <h1 className="text-2xl font-extrabold tracking-tight">Accounts</h1>
        <p className="max-w-prose text-muted-foreground">
          The Claude, Codex and other AI subscriptions your teammates run on. Add several of each:
          when one runs out of usage, threads continue on the next. Those on the cloud computer are
          the workspace&apos;s: every member&apos;s threads there use them. Those on your own
          computer are yours alone.
        </p>
        <div className="flex gap-3 rounded-lg bg-accent p-4 text-sm text-accent-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>
            Brigade never sees your password or tokens: you sign in on the vendor&apos;s own page,
            and the login stays on the computer.
          </p>
        </div>
        {error && <p className="text-sm text-destructive-text">{error}</p>}
        {notice && (
          <p role="status" className="text-sm text-success">
            {notice}
          </p>
        )}
      </header>

      {providers.map((provider) => {
        const list = byProvider(provider)
        const pausedCount = Math.max(0, ...list.map((a) => a.pausedThreads ?? 0))
        return (
          <section
            key={provider}
            aria-labelledby={`accounts-${provider}`}
            className="flex flex-col gap-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id={`accounts-${provider}`}
                className="flex items-center gap-2 text-lg font-bold tracking-tight"
              >
                <HarnessLogo harness={provider} className="size-5" />
                {harnessLabel(provider)}
                <span className="font-semibold text-muted-foreground">{list.length}</span>
              </h2>
              {pausedCount > 0 && (
                <Button
                  size="xs"
                  variant="outline"
                  className="ml-auto"
                  disabled={resumingProvider === provider}
                  onClick={() => void resumeProvider(provider)}
                >
                  <RotateCcw className="size-3" aria-hidden />
                  {resumingProvider === provider
                    ? 'Resuming…'
                    : `Resume ${pausedCount} paused ${pausedCount === 1 ? 'thread' : 'threads'}`}
                </Button>
              )}
            </div>
            {list.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No {harnessLabel(provider)} accounts yet.
              </p>
            ) : (
              <Card className="gap-0 divide-y overflow-hidden py-0">
                {list.map((a) => (
                  <AccountRow
                    key={a.id}
                    account={a}
                    login={logins[a.id] ?? a.login}
                    onAct={async (p) => void (await act(p))}
                    admin={isAdmin(me)}
                  />
                ))}
              </Card>
            )}
          </section>
        )
      })}

      <section aria-labelledby="accounts-add" className="flex flex-col gap-3">
        <h2 id="accounts-add" className="sr-only">
          Add an account
        </h2>
        {online.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No computer is online, so no account can be added right now.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {providers.map((provider) => {
              const label = (
                <>
                  <HarnessLogo harness={provider} />
                  {provider === 'endpoint'
                    ? 'Add OpenAI-compatible endpoint'
                    : `Add ${harnessLabel(provider)} account`}
                </>
              )
              const where = online
              // With one computer there is nothing to pick: sign in there at once.
              const [only] = where
              if (only && where.length === 1)
                return (
                  <Button key={provider} variant="outline" onClick={() => begin(provider, only.id)}>
                    {label}
                  </Button>
                )
              return (
                <DropdownMenu key={provider}>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline">{label}</Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-60">
                    <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                      {provider === 'openrouter'
                        ? 'Add an OpenRouter key on'
                        : provider === 'endpoint'
                          ? 'Add an endpoint on'
                          : `Sign in with ${
                              provider === 'codex'
                                ? 'ChatGPT'
                                : provider === 'antigravity'
                                  ? 'Google'
                                  : 'Claude'
                            } on`}
                    </DropdownMenuLabel>
                    {where.map((c) => (
                      <DropdownMenuItem key={c.id} onSelect={() => begin(provider, c.id)}>
                        {c.kind === 'cloud' ? <Cloud aria-hidden /> : <Laptop aria-hidden />}
                        <span className="truncate">{machineName(c)}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            })}
          </div>
        )}
        {adding && (
          <Card className="gap-3 p-4">
            <form
              className="flex flex-col gap-3 text-sm"
              onSubmit={(e) => {
                e.preventDefault()
                void add('endpoint', adding.computerId, {
                  baseUrl: baseUrl.trim(),
                  label: endpointLabel.trim(),
                }).then((ok) => {
                  if (!ok) return
                  setAdding(null)
                  setBaseUrl('')
                  setEndpointLabel('')
                })
              }}
            >
              <p className="text-muted-foreground">
                Any API that speaks OpenAI&apos;s chat completions: Together, Groq, DeepInfra, your
                own vLLM… Pi runs its models on{' '}
                {addingOnCloud ? 'the cloud computer' : 'this computer of yours'}. Brigade lists
                them with your key next.
              </p>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="endpoint-url">Address</Label>
                <Input
                  id="endpoint-url"
                  type="url"
                  required
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.together.xyz/v1"
                  autoComplete="off"
                />
                <p className="text-xs text-muted-foreground">
                  Where its /models and /chat/completions are, usually ending in /v1.{' '}
                  {addingOnCloud
                    ? 'From the cloud computer, only a public https address: one on your own computer or network is not reachable from there.'
                    : 'http only for localhost, on your own computer.'}
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="endpoint-label">
                  Name <span className="font-normal text-muted-foreground">(optional)</span>
                </Label>
                <Input
                  id="endpoint-label"
                  value={endpointLabel}
                  onChange={(e) => setEndpointLabel(e.target.value)}
                  placeholder="Together"
                  maxLength={80}
                  autoComplete="off"
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => setAdding(null)}>
                  Cancel
                </Button>
                <Button disabled={!baseUrl.trim()}>Continue</Button>
              </div>
            </form>
          </Card>
        )}
      </section>
    </div>
  )
}
