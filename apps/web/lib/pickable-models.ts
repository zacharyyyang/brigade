// The models of the person's OpenAI-compatible endpoints (Account.endpoint): Pi runs them, as
// `endpoint/<account>/<model>`, beside HARNESS_MODELS.pi. Each endpoint lists its own, at its
// sign-in, so they come from the accounts rather than the contracts' list.
import {
  endpointModel,
  HARNESS_MODELS,
  type HarnessModel,
  loginOf,
  piRunsOn,
  type TeammateHarness,
} from '@brigade/contracts'
import { useApi, type Account } from '@/lib/api'

/** An endpoint's models, as picker entries: the endpoint's own id, and which endpoint it is. */
export function endpointModels(
  accounts: Account[] | undefined,
  computerId?: string,
): HarnessModel[] {
  return (accounts ?? [])
    .filter(
      (a) =>
        a.provider === 'endpoint' &&
        a.endpoint &&
        (a.status === 'ready' || a.status === 'unverified') &&
        (computerId === undefined || a.computer.id === computerId),
    )
    .flatMap((a) =>
      a.endpoint!.models.map((model) => ({
        id: endpointModel(a.id, model),
        label: model,
        description: `On ${a.label}`,
      })),
    )
}

/** The person's endpoints' models (the accounts they may use). */
export function useEndpointModels(computerId?: string): HarnessModel[] {
  const accounts = useApi<Account[]>('/accounts')
  return endpointModels(accounts.data, computerId)
}

/**
 * A harness's models to pick from: Pi's with the endpoints' after them, those on a login open to
 * the person (piRunsOn: with either Pi flag, OpenRouter's and the endpoints').
 */
export const pickableModels = (
  harness: TeammateHarness,
  endpoints: readonly HarnessModel[],
  features: readonly string[] | undefined,
): readonly HarnessModel[] =>
  harness === 'pi'
    ? [...HARNESS_MODELS.pi, ...endpoints].filter((m) => piRunsOn(features, loginOf('pi', m.id)))
    : HARNESS_MODELS[harness]
