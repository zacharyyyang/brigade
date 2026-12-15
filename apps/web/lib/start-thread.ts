'use client'
// Starting a thread with a teammate without the new-thread box: on the computer and account the
// box would pick by default (components/new-thread.tsx), for a message written elsewhere, such
// as comments on a design. Why it cannot start, when it cannot, so the box can be offered instead.
import { accountRuns, loginName, loginOf, runningAccounts } from '@brigade/contracts'
import { pickAccount, pickComputer } from '@/lib/account-pick'
import {
  api,
  computerName,
  usableComputers,
  useApi,
  type Account,
  type ComputersResponse,
  type Teammate,
} from '@/lib/api'

export function useStartThread(teammate: Teammate | undefined) {
  const computers = useApi<ComputersResponse>(teammate ? '/computers' : null)
  const accounts = useApi<Account[]>(teammate ? '/accounts' : null)
  if (!teammate) return { why: 'No teammate made this design.' as const }
  if (!computers.data || !accounts.data) return { why: 'Still loading your computers.' as const }
  const login = loginOf(teammate.harness, teammate.model)
  const runs = (a: Account) =>
    accountRuns(a, teammate.harness, teammate.model) &&
    (a.status === 'ready' || a.status === 'unverified') &&
    !(a.exhaustedUntil && new Date(a.exhaustedUntil) > new Date())
  const computer = pickComputer(usableComputers(computers.data), accounts.data, runs)
  if (!computer) return { why: 'No computer is online.' }
  // As the API keeps them (runningAccounts): AI included's only where no account of the login is.
  const account = pickAccount(
    runningAccounts(
      accounts.data.filter(
        (a) => a.computer.id === computer.id && (a.status === 'ready' || a.status === 'unverified'),
      ),
      teammate.harness,
      teammate.model,
    ).filter(runs),
  )
  if (!account) return { why: `No ${loginName(login)} account on ${computerName(computer)} yet.` }
  return {
    start: (text: string, projectId?: string) =>
      api<{ id: string }>('/threads', {
        body: {
          teammateId: teammate.id,
          computerId: computer.id,
          accountId: account.id,
          text,
          attachmentIds: [],
          ...(projectId && { projectId }),
        },
      }),
  }
}
