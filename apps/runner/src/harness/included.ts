// Claude Code and Codex on AI included's account (docs/included-ai.md): the sandbox's setup
// (local-sandbox.ts) that starts the session's relay (included-relay.ts) and, on a cloud computer,
// its tunnel into the thread's network (included-tunnel.ts), then gives the harness its vendor's
// usual variables pointing at them. The harness gets the relay's token, never the runner's, and
// a config folder of its own for AI included, so no login of the computer or teammate (a Claude
// or ChatGPT account signed in there) is ever used or touched by it, nor it by them.
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import type { ReadableStream as WebReadable, WritableStream as WebWritable } from 'node:stream/web'
import { HOME } from '../config.js'
import { INCLUDED_NATIVE, type RelayedHarness } from '../included-ai.js'
import { startIncludedRelay, type IncludedRelay } from '../included-relay.js'
import { serveTunnel, TUNNEL_SOURCE } from '../included-tunnel.js'
import type { SetupSpawn } from './local-sandbox.js'

/**
 * The harness's own config folder on AI included: in the teammate's home on a cloud computer,
 * else beside the runner's. Kept from turn to turn, so a session resumes.
 */
export const includedConfigDir = (harness: RelayedHarness, home?: string) =>
  home
    ? join(home, '.brigade-included-ai', harness === 'codex' ? 'codex' : 'claude')
    : join(HOME, 'included-ai', harness === 'codex' ? 'codex' : 'claude')

/** What the harness is started with: where to call (the relay, or its tunnel) and with what. */
export function includedHarnessVars(
  harness: RelayedHarness,
  baseUrl: string,
  token: string,
  configDir: string,
): Record<string, string> {
  const model = INCLUDED_NATIVE[harness].model
  if (harness === 'codex')
    return {
      // The Codex bridge makes these a provider of its own (env_key CODEX_API_KEY, Responses API),
      // so Codex needs no ChatGPT login: CODEX_HOME holds none.
      OPENAI_BASE_URL: `${baseUrl}/v1`,
      CODEX_API_KEY: token,
      CODEX_MODEL_PROVIDER_NAME: 'Brigade AI included',
      CODEX_HOME: configDir,
    }
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    // Sent as x-api-key; the relay takes a bearer token too.
    ANTHROPIC_API_KEY: token,
    CLAUDE_CONFIG_DIR: configDir,
    // Every model Claude Code would pick by itself (its small fast one, sub-agents, the aliases) is
    // the included one: the relay refuses any other.
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    // Nothing else of Anthropic's is called (telemetry, updates, its own feature flags).
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // Its shell commands start without its API variables: the relay's token stays with Claude Code.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  }
}

/**
 * The sandbox's setup for a relayed harness. `home`: the teammate's home on a cloud computer, where
 * the harness runs as the teammate in the thread's network and reaches the relay through a tunnel;
 * without, the harness runs as the runner and calls the relay on the loopback directly.
 */
export function includedSetup(
  harness: RelayedHarness,
  home?: string,
  start: (harness: RelayedHarness) => Promise<IncludedRelay> = startIncludedRelay,
) {
  return async (spawn: SetupSpawn) => {
    const relay = await start(harness)
    const configDir = includedConfigDir(harness, home)
    try {
      if (!home) {
        await mkdir(configDir, { recursive: true, mode: 0o700 })
        return {
          env: includedHarnessVars(
            harness,
            `http://127.0.0.1:${relay.port}`,
            relay.token,
            configDir,
          ),
          close: relay.close,
        }
      }
      // As the teammate: its folder, then the tunnel, which runs from its source given here.
      const tunnel = await spawn({
        command:
          'umask 077 && mkdir -p -- "$INCLUDED_AI_DIR" && exec node -e "$INCLUDED_AI_TUNNEL"',
        env: { INCLUDED_AI_DIR: configDir, INCLUDED_AI_TUNNEL: TUNNEL_SOURCE },
      })
      void Readable.fromWeb(tunnel.stderr as WebReadable<Uint8Array>)
        .on('data', (line: Buffer) =>
          console.warn(`AI included tunnel: ${line.toString('utf8').trim().slice(0, 500)}`),
        )
        .on('error', () => undefined)
      let timer: NodeJS.Timeout | undefined
      const port = await new Promise<number>((resolve, reject) => {
        serveTunnel(
          Readable.fromWeb(tunnel.stdout as WebReadable<Uint8Array>),
          Writable.fromWeb(tunnel.stdin as WebWritable<Uint8Array>),
          relay.port,
        ).then(resolve, reject)
        tunnel
          .wait()
          .then(
            ({ exitCode }) => reject(new Error(`AI included's tunnel stopped (exit ${exitCode})`)),
            reject,
          )
        timer = setTimeout(() => reject(new Error('AI included’s tunnel did not start')), 30_000)
      })
        .catch(async (error: unknown) => {
          await tunnel.kill().catch(() => undefined)
          throw error
        })
        .finally(() => clearTimeout(timer))
      return {
        env: includedHarnessVars(harness, `http://127.0.0.1:${port}`, relay.token, configDir),
        close: async () => {
          await tunnel.kill().catch(() => undefined)
          await relay.close()
        },
      }
    } catch (error) {
      await relay.close()
      throw error
    }
  }
}
