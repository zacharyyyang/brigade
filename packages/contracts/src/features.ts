import { loginOf, type HarnessRun } from './models.js'

// Features hidden until they are ready (docs/feature-flags.md): each is declared here, with
// whether people have it when the database says nothing of it, and opened to some people with a
// FeatureFlag row (everyone, addresses, email domains or workspaces).

export const FEATURES = {
  guest_mode: {
    description:
      'Brigade.app starts without a sign-in (docs/guests.md): its sign-in page offers Start ' +
      'without an account, which makes a guest account for this computer, saved later with an ' +
      'email. Open it to everyone or nobody: a guest has no address yet.',
    default: false,
  },
  gmail: {
    description:
      'Connect Gmail accounts. Google blocks its restricted scopes for anyone not listed as a test ' +
      'user of the Google app until the app passes its CASA audit.',
    default: false,
  },
  google_drive: {
    description:
      'Connect Google Drive accounts (the full drive scope, restricted like Gmail’s until CASA).',
    default: false,
  },
  preview_machines: {
    description:
      'A machine of their own for threads (docs/previews.md): a member who has it can turn it on ' +
      'in Preferences, and each thread they start gets a cloud machine of its own, where its ' +
      'preview runs, with its code kept in sync as it changes, and where its teammates run heavy ' +
      'commands (renders, builds, test suites). Being tried by the team first.',
    default: false,
  },
  google_workspace_mcp: {
    description:
      'Connect Google Drive, Docs and Sheets through Google’s own MCP servers, ' +
      'beside the Apps on Google’s REST APIs. The servers are in Google’s Workspace Developer ' +
      'Preview Program, whose terms keep them to the team until Google makes them generally ' +
      'available.',
    default: false,
  },
  chief_acts: {
    description:
      "Chief acts on a person's rules (docs/chief-answers.md): their daily pass answers in their " +
      'name the questions their rules settle and tries failed threads again, and their teammates ' +
      'decide what the rules settle instead of asking. Without it, while rules are calibrated, ' +
      'the pass only recommends, and teammates still ask.',
    default: false,
  },
  apps: {
    description:
      'Apps (docs/apps.md): small web apps teammates make and save in the library, which people ' +
      'open beside a page or a thread. An app lists library folders, keeps state, calls App ' +
      'accounts (connected apps) attached to it and sends messages to its thread. Being tried by ' +
      'the team first.',
    default: false,
  },
  google_ads: {
    description:
      'Connect Google Ads accounts. Until Brigade’s Google Cloud project has Basic access and the ' +
      'adwords scope passes Google’s verification, Google Ads accepts few calls a day and ' +
      'Google warns at sign-in that the app is unverified.',
    default: false,
  },
  google_play: {
    description:
      'Connect Google Play accounts (Play Console: releases, listings, reviews, vitals). Until ' +
      'the androidpublisher and playdeveloperreporting scopes pass Google’s verification, Google ' +
      'warns at sign-in that the app is unverified and caps how many people can sign in.',
    default: false,
  },
  meta_ads: {
    description:
      'Connect Meta Ads accounts (Facebook and Instagram ads). Until Brigade’s Meta app passes ' +
      'Meta’s business verification and App Review for ads_read and ads_management, only people ' +
      'with a role on the Meta app can sign in.',
    default: false,
  },
  missions: {
    description:
      'Missions (docs/missions.md): ongoing work a member delegates to a teammate, with its threads, ' +
      'routines, planned actions and what went out, on a Missions page with its week. An experiment, ' +
      'tried by the team first.',
    default: false,
  },
  antigravity_harness: {
    description:
      'Teammates on Antigravity (docs/harnesses.md), beside Claude Code and Codex: Google’s own ' +
      '`agy acp`, on a Google account with a Google AI Pro or Ultra plan, signed in through Brigade ' +
      'like a Claude or ChatGPT account. Google’s forum guidance allows third-party ACP clients only ' +
      'for a person driving the session, which Brigade’s routines and background work go past, so ' +
      'Google may suspend the account. Opened to Brigade’s own workspace only, to try Gemini models.',
    default: false,
  },
  pi_harness: {
    description:
      'Teammates on Pi (docs/harnesses.md), beside Claude Code and Codex: Pi runs inside the runner ' +
      'on the Claude or ChatGPT login already on the computer, for its model. It calls the ' +
      'providers as Claude Code and Codex do, which their terms do not allow a third-party client ' +
      'to, so a provider may suspend the login it runs on. With it, OpenRouter accounts too (an API ' +
      'key the member pays OpenRouter for), which Pi runs OpenRouter’s models on. Opened to ' +
      'Brigade’s own workspace only, to benchmark Pi against Claude Code and Codex. Includes ' +
      'everything pi_api_keys opens.',
    default: false,
  },
  pi_api_keys: {
    description:
      'Teammates on Pi (docs/harnesses.md) on API keys a member pays for: OpenRouter accounts and ' +
      'OpenAI-compatible endpoints, which only Pi runs on. No Claude or ChatGPT login is used, so ' +
      'no provider’s terms stand in the way: only their models are offered on Pi, and Pi on a ' +
      'Claude or ChatGPT login stays behind pi_harness.',
    default: false,
  },
  themes: {
    description:
      'Themes (docs/themes.md): a person asks a teammate to restyle their own dashboard (colours, ' +
      'fonts, a stylesheet, images), which applies live in their windows only. Tried by the team first.',
    default: false,
  },
  devices: {
    description:
      'Device simulators (docs/devices.md): stream and interact with live iOS Simulators and ' +
      'Android Emulators on a member’s computer over WebRTC, and let teammates drive them with ' +
      'device_* tools and agent-device. Tried by the team first.',
    default: false,
  },
  shared_browsers: {
    description:
      'Shared browser profiles on a workspace cloud computer: named Chrome profiles that ' +
      'teammates can share (opt-in, selected per thread or as a teammate default) without ' +
      'sharing their private browsers. Tried by the team first.',
    default: false,
  },
} as const satisfies Record<string, { description: string; default: boolean }>

export type Feature = keyof typeof FEATURES

export const isFeature = (key: string): key is Feature => Object.hasOwn(FEATURES, key)

/** The features a person has: the API's set, or the dashboard's list (Me.features). */
type Features = ReadonlySet<string> | readonly string[] | undefined

const holds = (features: Features, feature: Feature) =>
  !!features && [...features].includes(feature)

/**
 * The logins Pi runs on with pi_api_keys alone: API keys a member pays for (OpenRouter, an
 * OpenAI-compatible endpoint), never a Claude or ChatGPT login.
 */
export const PI_KEY_LOGINS: readonly string[] = ['openrouter', 'endpoint']

/** Pi as a harness: on API keys (pi_api_keys), or on every login too (pi_harness). */
export const piOpen = (features: Features) =>
  holds(features, 'pi_harness') || holds(features, 'pi_api_keys')

/**
 * Whether Pi may run on a login (loginOf): API keys with either feature, a Claude or ChatGPT
 * login only with pi_harness, whose providers' terms do not allow a third-party client.
 */
export const piRunsOn = (features: Features, login: string) =>
  holds(features, 'pi_harness') || (holds(features, 'pi_api_keys') && PI_KEY_LOGINS.includes(login))

/** What the API says to a person with pi_api_keys alone who picks Pi on a Claude or GPT model. */
export const PI_KEYS_ONLY =
  'Pi runs only OpenRouter and OpenAI-compatible endpoint models in this workspace. Pick one of those, or switch the teammate to Claude Code or Codex.'

/** Why a run harnessOpen refuses may not start: on Pi with pi_api_keys, its model's login. */
export const harnessClosed = (run: HarnessRun, features: Features) =>
  run.harness === 'pi' && piOpen(features)
    ? PI_KEYS_ONLY
    : 'This harness is not open to this workspace'

/**
 * Whether a harness and model may run for the person: Pi on a login open to them (piRunsOn),
 * Antigravity with antigravity_harness, Claude Code and Codex always.
 */
export const harnessOpen = (features: Features, run: HarnessRun) =>
  run.harness === 'pi'
    ? piRunsOn(features, loginOf('pi', run.model))
    : run.harness !== 'antigravity' || holds(features, 'antigravity_harness')

/** The App kinds behind a feature: hidden, and not connectable, for people without it. */
export const APP_FEATURES: Partial<Record<string, Feature>> = {
  gmail: 'gmail',
  google_drive: 'google_drive',
  google_ads: 'google_ads',
  google_play: 'google_play',
  meta_ads: 'meta_ads',
  google_drive_mcp: 'google_workspace_mcp',
  google_docs_mcp: 'google_workspace_mcp',
  google_sheets_mcp: 'google_workspace_mcp',
}
