import { z } from 'zod'
import type { ConnectorDefinition, ConnectorKind, TriggerDefinition } from './types.js'
import { cloudflare } from './cloudflare.js'
import { email } from './email.js'
import { gmail } from './gmail.js'
import { github } from './github.js'
import { googleCalendar } from './google-calendar.js'
import { googleAds } from './google-ads.js'
import { googlePlay } from './google-play.js'
import { metaAds } from './meta-ads.js'
import { googleAnalytics } from './google-analytics.js'
import { googleCloud } from './google-cloud.js'
import { googleDocs, googleDrive, googleSheets } from './google-drive.js'
import { googleDocsMcp, googleDriveMcp, googleSheetsMcp } from './google-workspace-mcp.js'
import { neon } from './neon.js'
import { atlassian } from './atlassian.js'
import { notion } from './notion.js'
import { linear } from './linear.js'
import { mixpanel } from './mixpanel.js'
import { resend } from './resend.js'
import { replicate } from './replicate.js'
import { openrouter } from './openrouter.js'
import { posthog } from './posthog.js'
import { dataforseo } from './dataforseo.js'
import { ahrefs } from './ahrefs.js'
import { revenuecat } from './revenuecat.js'
import { expo } from './expo.js'
import { vercel } from './vercel.js'
import { googleSearchConsole } from './google-search-console.js'
import { stripe } from './stripe.js'
import { supabase } from './supabase.js'

export const connectors: Partial<Record<ConnectorDefinition['kind'], ConnectorDefinition>> = {
  gmail,
  google_calendar: googleCalendar,
  google_drive: googleDrive,
  google_docs: googleDocs,
  google_sheets: googleSheets,
  google_search_console: googleSearchConsole,
  google_analytics: googleAnalytics,
  google_ads: googleAds,
  google_play: googlePlay,
  meta_ads: metaAds,
  stripe,
  github,
  cloudflare,
  google_cloud: googleCloud,
  google_drive_mcp: googleDriveMcp,
  google_docs_mcp: googleDocsMcp,
  google_sheets_mcp: googleSheetsMcp,
  neon,
  supabase,
  atlassian,
  notion,
  linear,
  mixpanel,
  resend,
  replicate,
  openrouter,
  posthog,
  dataforseo,
  ahrefs,
  revenuecat,
  expo,
  vercel,
  email,
}

/**
 * A custom app's one trigger: any event posted to the trigger's own URL. The
 * app is not a connector (nothing to call), so it is defined here.
 */
const customApp: Record<string, TriggerDefinition> = {
  received: {
    label: 'Event received',
    description: 'The app posts an event to the URL.',
    events: ['received'],
    describe: ({ type, payload }) => ({
      title:
        typeof payload === 'object' && payload && 'type' in payload ? String(payload.type) : type,
      summary: '',
    }),
  },
}

/** The events that can start threads on a kind of connection. */
export const triggersOf = (kind: ConnectorKind): Record<string, TriggerDefinition> =>
  kind === 'webhook' ? customApp : (connectors[kind]?.triggers ?? {})

/** The catalog as the dashboard shows it. */
export const triggerCatalog = () =>
  Object.fromEntries(
    (
      [
        'gmail',
        'google_calendar',
        'google_drive',
        'google_docs',
        'google_sheets',
        'google_search_console',
        'google_analytics',
        'google_ads',
        'google_play',
        'meta_ads',
        'stripe',
        'github',
        'cloudflare',
        'google_cloud',
        'google_drive_mcp',
        'google_docs_mcp',
        'google_sheets_mcp',
        'neon',
        'supabase',
        'atlassian',
        'notion',
        'linear',
        'mixpanel',
        'resend',
        'replicate',
        'openrouter',
        'posthog',
        'dataforseo',
        'ahrefs',
        'revenuecat',
        'expo',
        'vercel',
        'email',
        'mcp',
        'webhook',
      ] as const
    ).map((kind) => [
      kind,
      Object.entries(triggersOf(kind)).map(([event, t]) => ({
        event,
        label: t.label,
        description: t.description,
        options: t.options ?? [],
      })),
    ]),
  )

/**
 * The built-in Apps, as the dashboard shows them. One App asks for one consent:
 * Gmail, Google Calendar, Drive, Docs, Sheets, Search Console, Analytics, Ads and Play are Apps of their
 * own, each with its own Google sign-in.
 * personal: an account someone connects is theirs by default (reach mine).
 */
export const appCatalog: Record<
  ConnectorKind,
  {
    name: string
    description: string
    developer: string | null
    category: string
    personal: boolean
    /** A GitHub repository of skills that comes with the App, imported with its first account. */
    skills?: string
  }
> = {
  gmail: {
    name: 'Gmail',
    description: 'Search, read, draft and send email.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_calendar: {
    name: 'Google Calendar',
    description: 'Search events and schedule meetings.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_drive: {
    name: 'Google Drive',
    description: 'Search, read, upload, organize and share files in Drive.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_docs: {
    name: 'Google Docs',
    description: 'Read, write and edit documents.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_sheets: {
    name: 'Google Sheets',
    description: 'Read and update spreadsheets, add rows and create new ones.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_search_console: {
    name: 'Google Search Console',
    description:
      'Search clicks, impressions and positions by query and page, index status of URLs, and sitemaps.',
    developer: 'Google',
    category: 'Marketing',
    personal: true,
  },
  google_analytics: {
    name: 'Google Analytics',
    description: 'GA4 reports on traffic, sources, pages and conversions, and realtime activity.',
    developer: 'Google',
    category: 'Marketing',
    personal: true,
  },
  // Behind the google_ads feature until Brigade's Google Cloud project has Basic access and the
  // adwords scope is verified.
  google_ads: {
    name: 'Google Ads',
    description:
      'Campaign, ad group, keyword, search term and ad reports, and changes to budgets, statuses, keywords, negative keywords and ads.',
    developer: 'Google',
    category: 'Marketing',
    personal: true,
  },
  // Behind the google_play feature until the androidpublisher and playdeveloperreporting scopes
  // pass Google's verification.
  google_play: {
    name: 'Google Play',
    description:
      'Android releases and staged rollouts, store listings and screenshots, reviews and replies, in-app products and subscriptions, and crash and ANR rates, in Play Console.',
    developer: 'Google',
    category: 'Developer tools',
    personal: true,
  },
  // Behind the meta_ads feature until Brigade's Meta app passes business verification and App
  // Review for ads_read and ads_management.
  meta_ads: {
    name: 'Meta Ads',
    description:
      'Facebook and Instagram ad reports by campaign, ad set and ad, Insights breakdowns, and changes to statuses and budgets.',
    developer: 'Meta',
    category: 'Marketing',
    personal: true,
  },
  stripe: {
    name: 'Stripe',
    description:
      'Customers, payments, invoices, subscriptions, products and prices, refunds and reports, with Stripe’s MCP server.',
    developer: 'Stripe',
    category: 'Finance',
    personal: false,
  },
  github: {
    name: 'GitHub',
    description: 'Repositories, issues and pull requests. Teammates also push code to them.',
    developer: 'GitHub',
    category: 'Developer tools',
    personal: false,
  },
  cloudflare: {
    name: 'Cloudflare',
    description:
      'Build, test and deploy on Cloudflare, with the Cloudflare MCP server and its platform skills.',
    developer: 'Cloudflare',
    category: 'Developer tools',
    personal: false,
    skills: 'https://github.com/cloudflare/skills',
  },
  google_cloud: {
    name: 'Google Cloud',
    description:
      'Run gcloud and bq commands on your Google Cloud projects, with Google’s Cloud CLI MCP server.',
    developer: 'Google',
    category: 'Developer tools',
    // A Google sign-in is someone's own account, as for Gmail.
    personal: true,
  },
  // Behind the google_workspace_mcp feature until Google's servers are generally available.
  google_drive_mcp: {
    name: 'Google Drive (MCP)',
    description: 'Search, read, create and copy files in Drive, with Google’s Drive MCP server.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_docs_mcp: {
    name: 'Google Docs (MCP)',
    description: 'Read and edit documents, with Google’s Docs MCP server.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  google_sheets_mcp: {
    name: 'Google Sheets (MCP)',
    description: 'Read and edit spreadsheets, with Google’s Sheets MCP server.',
    developer: 'Google',
    category: 'Productivity',
    personal: true,
  },
  neon: {
    name: 'Neon',
    description:
      'Manage Neon Postgres projects and branches, and query their databases, with Neon’s MCP server.',
    developer: 'Neon',
    category: 'Developer tools',
    // A Neon sign-in reaches every database of the account: kept to its member's threads.
    personal: true,
  },
  supabase: {
    name: 'Supabase',
    description:
      'Manage Supabase projects, query their databases and deploy Edge Functions, with Supabase’s MCP server.',
    developer: 'Supabase',
    category: 'Developer tools',
    personal: true,
  },
  atlassian: {
    name: 'Atlassian',
    description:
      'Search, create and update Jira issues and Confluence pages, with Atlassian’s Rovo MCP server.',
    developer: 'Atlassian',
    category: 'Productivity',
    // An Atlassian sign-in is someone's own account, with their own access to each site.
    personal: true,
    skills: 'https://github.com/atlassian/atlassian-mcp-server',
  },
  notion: {
    name: 'Notion',
    description: 'Search, read and write your team’s docs and wikis, with Notion’s own MCP server.',
    developer: 'Notion',
    category: 'Productivity',
    // A Notion sign-in reaches what its member can see, private pages included.
    personal: true,
  },
  linear: {
    name: 'Linear',
    description:
      'Find, create and update issues, projects and comments, with Linear’s MCP server. With GitHub, teammates take a ticket and open its pull request.',
    developer: 'Linear',
    category: 'Productivity',
    // A Linear sign-in is someone's own account, kept to their threads until they share it.
    personal: true,
  },
  mixpanel: {
    name: 'Mixpanel',
    description:
      'Query events, funnels, retention and session replays, and manage dashboards, Lexicon, cohorts, experiments and feature flags, with Mixpanel’s MCP server.',
    developer: 'Mixpanel',
    category: 'Analytics',
    // A Mixpanel sign-in reaches its person's projects: kept to their threads until they share it.
    personal: true,
  },
  resend: {
    name: 'Resend',
    description:
      'Send emails and broadcasts, read received mail, and manage templates, contacts, domains and webhooks, with Resend’s MCP server.',
    developer: 'Resend',
    category: 'Developer tools',
    // A Resend sign-in reaches a team that sends from its domains: kept to its member's threads until they share it.
    personal: true,
  },
  replicate: {
    name: 'Replicate',
    description:
      'Find and compare AI models, run them to make images, video, audio and text, and manage deployments and fine-tunes, with Replicate’s MCP server.',
    developer: 'Replicate',
    category: 'Developer tools',
    // A Replicate sign-in runs models on its account's billing: kept to its member's threads until they share it.
    personal: true,
  },
  openrouter: {
    name: 'OpenRouter',
    description:
      'Compare models by price, speed and benchmarks, check credits and what a generation cost, and test a prompt on any model, with OpenRouter’s MCP server.',
    developer: 'OpenRouter',
    category: 'Developer tools',
    // An OpenRouter sign-in mints a key that spends its account's credits: kept to its member's threads until they share it.
    personal: true,
  },
  posthog: {
    name: 'PostHog',
    description:
      'Query events with SQL, trends and funnels, manage dashboards, feature flags and experiments, and debug with error tracking, logs and session replays, with PostHog’s MCP server.',
    developer: 'PostHog',
    category: 'Analytics',
    // A PostHog sign-in reaches its person's organizations and projects: kept to their threads until they share it.
    personal: true,
  },
  dataforseo: {
    name: 'DataForSEO',
    description:
      'Research keywords, search results, backlinks, competitors and AI search visibility, and audit pages, with DataForSEO’s MCP server.',
    developer: 'DataForSEO',
    category: 'Marketing',
    // A DataForSEO sign-in spends its account's balance on every request: kept to its member's threads until they share it.
    personal: true,
  },
  ahrefs: {
    name: 'Ahrefs',
    description:
      'Research keywords, backlinks, competitors, rankings, site audits and AI search visibility in Ahrefs, with Ahrefs’ MCP server.',
    developer: 'Ahrefs',
    category: 'Marketing',
    // An Ahrefs sign-in spends its workspace's monthly API units on most calls: kept to its member's threads until they share it.
    personal: true,
  },
  revenuecat: {
    name: 'RevenueCat',
    description:
      'Products, entitlements, offerings, paywalls, customers and subscriptions, revenue charts and experiments of an app, with RevenueCat’s MCP server.',
    developer: 'RevenueCat',
    category: 'Finance',
    // A project's key, as a Stripe account is the business's: the workspace's to share.
    personal: false,
  },
  expo: {
    name: 'Expo',
    description:
      'Build, submit and update Expo apps with EAS, read their build logs and crashes, and search Expo’s docs, with Expo’s MCP server and its skills.',
    developer: 'Expo',
    category: 'Developer tools',
    // An Expo sign-in reaches its person's accounts and projects: kept to their threads until they share it.
    personal: true,
    skills: 'https://github.com/expo/skills/tree/main/plugins/expo',
  },
  vercel: {
    name: 'Vercel',
    description:
      'Check Vercel projects and deployments, read their build and runtime logs, and search Vercel’s docs, with Vercel’s MCP server.',
    developer: 'Vercel',
    category: 'Developer tools',
    // A Vercel sign-in reaches its person's teams and projects: kept to their threads until they share it.
    personal: true,
  },
  mcp: {
    name: 'MCP server',
    description:
      'Any MCP server, by its URL. Sign in with the provider or paste a key; teammates get its tools.',
    developer: null,
    category: 'Custom',
    // A sign-in is someone's own account: kept to their threads until they open it to every thread.
    personal: true,
  },
  email: {
    name: 'Email',
    description:
      'Addresses of your own for your agents, on Brigade’s mail domain: to sign up to services, receive codes, ' +
      'and answer customers from a project’s inbox.',
    developer: 'Brigade',
    category: 'Productivity',
    personal: false,
  },
  webhook: {
    name: 'Custom app',
    description: 'Any app or service that can send a webhook. Each event starts a thread.',
    developer: null,
    category: 'Custom',
    personal: false,
  },
}

/**
 * An MCP server's tool as teammates call it: the App's kind first (or, for a server
 * added by its URL, its prefix), so `search` on Cloudflare is cloudflare_search and
 * cannot clash with another App's. A tool already named for its server (Notion's
 * notion-search) keeps one prefix: notion_search, not notion_notion-search.
 */
export const mcpToolName = (prefix: string, tool: string) =>
  `${prefix}_${tool.replace(new RegExp(`^${prefix}[-_]`), '')}`.slice(0, 64)

/** Every tool of a kind, for the App's tool switches. An MCP server's are the ones Brigade knows. */
export const toolCatalog = (kind: ConnectorKind) => {
  const mcp = connectors[kind]?.mcp
  if (mcp)
    return Object.entries(mcp.tools).map(([name, t]) => ({
      name: mcpToolName(kind, name),
      description: t.description,
      write: t.write,
    }))
  return Object.entries(connectors[kind]?.operations ?? {}).map(([name, o]) => ({
    name,
    description: o.description,
    write: o.write,
  }))
}

/**
 * The operations a teammate may see for a grant: reads always, writes only with
 * read_write, and none the App turned off.
 */
export function operationSpecs(
  kind: ConnectorDefinition['kind'],
  scope: 'read' | 'read_write',
  disabled: readonly string[] = [],
) {
  const connector = connectors[kind]
  if (!connector) return []
  return Object.entries(connector.operations)
    .filter(([name, o]) => (scope === 'read_write' || !o.write) && !disabled.includes(name))
    .map(([name, o]) => ({
      name,
      description: o.description,
      write: o.write,
      inputSchema: z.toJSONSchema(o.input, { io: 'input' }) as Record<string, unknown>,
      ...(o.files ? { filesField: o.files } : {}),
    }))
}

export type { ConnectorDefinition }
