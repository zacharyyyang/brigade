'use client'
import { useId, useState, type ReactNode } from 'react'
import { Plug, Webhook } from 'lucide-react'
import type { Connection } from '@/lib/api'
import { cn } from '@/lib/utils'

export type ProviderKind = Connection['kind']

const KINDS: Record<ProviderKind, true> = {
  gmail: true,
  google_calendar: true,
  google_drive: true,
  google_docs: true,
  google_sheets: true,
  google_search_console: true,
  google_analytics: true,
  google_ads: true,
  google_play: true,
  meta_ads: true,
  stripe: true,
  github: true,
  webhook: true,
  cloudflare: true,
  google_cloud: true,
  google_drive_mcp: true,
  google_docs_mcp: true,
  google_sheets_mcp: true,
  neon: true,
  supabase: true,
  atlassian: true,
  notion: true,
  linear: true,
  mixpanel: true,
  resend: true,
  replicate: true,
  openrouter: true,
  posthog: true,
  dataforseo: true,
  ahrefs: true,
  revenuecat: true,
  expo: true,
  vercel: true,
  email: true,
  mcp: true,
}

/** A kind as a tool or playbook names it: a built-in App's, else a custom MCP server's. */
export const providerKind = (kind: string): ProviderKind =>
  Object.hasOwn(KINDS, kind) ? (kind as ProviderKind) : 'mcp'

/**
 * Each service's own mark: Google's Gmail, Calendar, Drive, Docs and Sheets icons, Search
 * Console's 2025 icon, Analytics' bars, Google Ads' bars and dot, Stripe's app icon, Cloudflare's cloud, Google Cloud's
 * four-color cloud, Neon's square N, Supabase's bolt, Atlassian's two-part A, Notion's
 * black-on-white cube, Linear's violet mark, Mixpanel's violet x, Resend's R on black, Replicate's
 * bars on black, OpenRouter's arrows on white, PostHog's ramps and hog, DataForSEO's Q on blue
 * and yellow, Ahrefs' a on blue, RevenueCat's R and C on coral, Expo's chevron and Vercel's
 * triangle (in the text color), GitHub's
 * Invertocat (in the text color, so it reads in both themes), Brigade's own Email App as an
 * envelope on a violet tile, and a generic webhook mark for custom apps.
 */
export function ProviderLogo({ kind, className }: { kind: ProviderKind; className?: string }) {
  const common = { 'aria-hidden': true, className: cn('size-6 shrink-0', className) } as const
  if (kind === 'gmail')
    return (
      <svg viewBox="52 42 88 66" {...common}>
        <path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6" />
        <path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15" />
        <path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2" />
        <path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92" />
        <path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2" />
      </svg>
    )
  if (kind === 'google_calendar')
    return (
      <svg viewBox="0 0 200 200" {...common}>
        <g transform="translate(3.75 3.75)">
          <path
            fill="#ffffff"
            d="M148.882,43.618l-47.368-5.263l-57.895,5.263L38.355,96.25l5.263,52.632l52.632,6.579l52.632-6.579 l5.263-53.947L148.882,43.618z"
          />
          <path
            fill="#1a73e8"
            d="M65.211,125.276c-3.934-2.658-6.658-6.539-8.145-11.671l9.132-3.763c0.829,3.158,2.276,5.605,4.342,7.342 c2.053,1.737,4.553,2.592,7.474,2.592c2.987,0,5.553-0.908,7.697-2.724s3.224-4.132,3.224-6.934c0-2.868-1.132-5.211-3.395-7.026 s-5.105-2.724-8.5-2.724h-5.276v-9.039H76.5c2.921,0,5.382-0.789,7.382-2.368c2-1.579,3-3.737,3-6.487 c0-2.447-0.895-4.395-2.684-5.855s-4.053-2.197-6.803-2.197c-2.684,0-4.816,0.711-6.395,2.145s-2.724,3.197-3.447,5.276 l-9.039-3.763c1.197-3.395,3.395-6.395,6.618-8.987c3.224-2.592,7.342-3.895,12.342-3.895c3.697,0,7.026,0.711,9.974,2.145 c2.947,1.434,5.263,3.421,6.934,5.947c1.671,2.539,2.5,5.382,2.5,8.539c0,3.224-0.776,5.947-2.329,8.184 c-1.553,2.237-3.461,3.947-5.724,5.145v0.539c2.987,1.25,5.421,3.158,7.342,5.724c1.908,2.566,2.868,5.632,2.868,9.211 s-0.908,6.776-2.724,9.579c-1.816,2.803-4.329,5.013-7.513,6.618c-3.197,1.605-6.789,2.421-10.776,2.421 C73.408,129.263,69.145,127.934,65.211,125.276z"
          />
          <path
            fill="#1a73e8"
            d="M121.25,79.961l-9.974,7.25l-5.013-7.605l17.987-12.974h6.895v61.197h-9.895L121.25,79.961z"
          />
          <path
            fill="#ea4335"
            d="M148.882,196.25l47.368-47.368l-23.684-10.526l-23.684,10.526l-10.526,23.684L148.882,196.25z"
          />
          <path
            fill="#34a853"
            d="M33.092,172.566l10.526,23.684h105.263v-47.368H43.618L33.092,172.566z"
          />
          <path
            fill="#4285f4"
            d="M12.039-3.75C3.316-3.75-3.75,3.316-3.75,12.039v136.842l23.684,10.526l23.684-10.526V43.618h105.263 l10.526-23.684L148.882-3.75H12.039z"
          />
          <path
            fill="#188038"
            d="M-3.75,148.882v31.579c0,8.724,7.066,15.789,15.789,15.789h31.579v-47.368H-3.75z"
          />
          <path
            fill="#fbbc04"
            d="M148.882,43.618v105.263h47.368V43.618l-23.684-10.526L148.882,43.618z"
          />
          <path
            fill="#1967d2"
            d="M196.25,43.618V12.039c0-8.724-7.066-15.789-15.789-15.789h-31.579v47.368H196.25z"
          />
        </g>
      </svg>
    )
  if (kind === 'google_search_console')
    return (
      <svg viewBox="4.45 4.15 31.4 31.4" {...common}>
        <path
          fill="#fbbc04"
          d="m11.081 30.527-4.72 4.721a.933.933 0 0 1-1.317 0l-.292-.292a.933.933 0 0 1 0-1.316l4.72-4.721a.933.933 0 0 1 1.318 0l.291.291a.93.93 0 0 1 0 1.317"
        />
        <path
          fill="#4285f4"
          d="M23.75 32.5h6.042a6.04 6.04 0 0 0 6.041-6.042v-16.25a6.04 6.04 0 0 0-6.041-6.041 6.04 6.04 0 0 0-6.042 6.041z"
        />
        <path
          fill="#fbbc04"
          d="M13.75 32.5a6.04 6.04 0 0 0 6.042-6.042 6.04 6.04 0 0 0-6.042-6.041 6.04 6.04 0 0 0-6.042 6.041A6.04 6.04 0 0 0 13.75 32.5"
        />
        <path
          fill="#34a853"
          d="M27.97 32.5h-5.887a6.04 6.04 0 0 1-6.041-6.042v-7.916a6.04 6.04 0 0 1 6.041-6.042 6.04 6.04 0 0 1 6.042 6.042v13.804a.154.154 0 0 1-.154.154z"
        />
        <path
          fill="#1967d2"
          d="M28.125 32.346V18.542a6.04 6.04 0 0 0-4.375-5.807V32.5h4.22a.154.154 0 0 0 .155-.154"
        />
        <path
          fill="#ea4335"
          d="M19.792 26.575a6.04 6.04 0 0 0-3.75-5.59v5.59c0 1.72.72 3.273 1.875 4.373a6.02 6.02 0 0 0 1.875-4.373"
        />
      </svg>
    )
  if (kind === 'google_analytics')
    return (
      <svg viewBox="0 0 192 192" {...common}>
        <path
          fill="#f9ab00"
          d="M130 29v132c0 14.77 10.19 23 21 23 10 0 21-7 21-23V30c0-13.54-10-22-21-22s-21 9.33-21 21z"
        />
        <path
          fill="#e37400"
          d="M75 96v65c0 14.77 10.19 23 21 23 10 0 21-7 21-23V97c0-13.54-10-22-21-22s-21 9.33-21 21z"
        />
        <circle fill="#e37400" cx="41" cy="163" r="21" />
      </svg>
    )
  // Google Ads: the yellow and blue bars meeting at the top, the green dot at the left one's foot.
  if (kind === 'google_ads')
    return (
      <svg viewBox="0 0 192 192" {...common}>
        <path stroke="#fbbc04" strokeWidth="44" strokeLinecap="round" d="M96 46 50 142" />
        <path stroke="#4285f4" strokeWidth="44" strokeLinecap="round" d="m96 46 46 96" />
        <circle fill="#34a853" cx="48" cy="146" r="24" />
      </svg>
    )
  // Google Play: the triangle in its four colours.
  if (kind === 'google_play')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        <path
          fill="#4285f4"
          d="M3.6 1.8 13.5 12l-9.9 10.2c-.3-.3-.5-.8-.5-1.3V3.1c0-.5.2-1 .5-1.3z"
        />
        <path fill="#34a853" d="M3.6 1.8 13.5 12l3.3-3.3L5.1 1.9c-.5-.3-1.1-.3-1.5-.1z" />
        <path fill="#ea4335" d="m3.6 22.2 9.9-10.2 3.3 3.3-11.7 6.8c-.5.3-1.1.3-1.5.1z" />
        <path fill="#fbbc04" d="M16.8 8.7 13.5 12l3.3 3.3 3.6-2.1c.9-.5.9-1.9 0-2.4z" />
      </svg>
    )
  // Meta: its blue infinity loop.
  if (kind === 'meta_ads')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        <path
          fill="#0081fb"
          d="M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z"
        />
      </svg>
    )
  if (kind === 'email')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* Brigade's own App: a white envelope on the brand violet. */}
        <rect width="24" height="24" rx="5.5" className="fill-primary" />
        <g fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <rect x="5" y="7" width="14" height="10" rx="1.75" />
          <path d="m5.5 8 6.5 5 6.5-5" />
        </g>
      </svg>
    )
  if (kind === 'webhook') return <Webhook {...common} />
  if (kind === 'mcp') return <Plug {...common} />
  if (kind === 'cloudflare')
    return (
      <svg viewBox="0 0 66 30" {...common}>
        <path
          fill="#f6821f"
          d="M52.688 13.028c-.22 0-.437.008-.654.015a.3.3 0 0 0-.102.024.37.37 0 0 0-.236.255l-.93 3.249c-.401 1.397-.252 2.687.422 3.634.618.876 1.646 1.39 2.894 1.45l5.045.306a.45.45 0 0 1 .435.41.5.5 0 0 1-.025.223.64.64 0 0 1-.547.426l-5.242.306c-2.848.132-5.912 2.456-6.987 5.29l-.378 1a.28.28 0 0 0 .248.382h18.054a.48.48 0 0 0 .464-.35c.32-1.153.482-2.344.48-3.54 0-7.22-5.79-13.072-12.933-13.072M44.807 29.578l.334-1.175c.402-1.397.253-2.687-.42-3.634-.62-.876-1.647-1.39-2.896-1.45l-23.665-.306a.47.47 0 0 1-.374-.199.5.5 0 0 1-.052-.434.64.64 0 0 1 .552-.426l23.886-.306c2.836-.131 5.9-2.456 6.975-5.29l1.362-3.6a.9.9 0 0 0 .04-.477C48.997 5.259 42.789 0 35.367 0c-6.842 0-12.647 4.462-14.73 10.665a6.92 6.92 0 0 0-4.911-1.374c-3.28.33-5.92 3.002-6.246 6.318a7.2 7.2 0 0 0 .18 2.472C4.3 18.241 0 22.679 0 28.133q0 .74.106 1.453a.46.46 0 0 0 .457.402h43.704a.57.57 0 0 0 .54-.418"
        />
      </svg>
    )
  if (kind === 'google_drive' || kind === 'google_drive_mcp')
    return (
      <svg viewBox="0 0 87.3 78" {...common}>
        <path
          fill="#0066da"
          d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z"
        />
        <path
          fill="#00ac47"
          d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0-1.2 4.5h27.5z"
        />
        <path
          fill="#ea4335"
          d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z"
        />
        <path
          fill="#00832d"
          d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z"
        />
        <path
          fill="#2684fc"
          d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z"
        />
        <path
          fill="#ffba00"
          d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z"
        />
      </svg>
    )
  if (kind === 'google_docs' || kind === 'google_docs_mcp')
    return (
      <svg viewBox="0 0 47 65" {...common}>
        <path
          fill="#4285f4"
          d="M29.375 0H4.406A4.406 4.406 0 0 0 0 4.406v56.188A4.406 4.406 0 0 0 4.406 65h38.188A4.406 4.406 0 0 0 47 60.594V17.625L29.375 0z"
        />
        <path fill="#a1c2fa" d="M29.375 0v13.219a4.406 4.406 0 0 0 4.406 4.406H47L29.375 0z" />
        <path
          fill="#f1f1f1"
          d="M11.75 47.531h23.5v-2.937h-23.5v2.937zm0 5.875h17.625v-2.937H11.75v2.937zm0-20.562v2.937h23.5v-2.937h-23.5zm0 8.812h23.5v-2.937h-23.5v2.937z"
        />
      </svg>
    )
  if (kind === 'google_sheets' || kind === 'google_sheets_mcp')
    return (
      <svg viewBox="0 0 47 65" {...common}>
        <path
          fill="#0f9d58"
          d="M29.375 0H4.406A4.406 4.406 0 0 0 0 4.406v56.188A4.406 4.406 0 0 0 4.406 65h38.188A4.406 4.406 0 0 0 47 60.594V17.625L29.375 0z"
        />
        <path fill="#87ceac" d="M29.375 0v13.219a4.406 4.406 0 0 0 4.406 4.406H47L29.375 0z" />
        <path
          fill="#f1f1f1"
          d="M11.75 31.719v20.562h23.5V31.719h-23.5zm10.281 17.625h-7.344v-3.672h7.344v3.672zm0-5.875h-7.344v-3.672h7.344v3.672zm0-5.875h-7.344v-3.672h7.344v3.672zm10.282 11.75h-7.344v-3.672h7.344v3.672zm0-5.875h-7.344v-3.672h7.344v3.672zm0-5.875h-7.344v-3.672h7.344v3.672z"
        />
      </svg>
    )
  if (kind === 'atlassian') return <AtlassianLogo className={common.className} />
  if (kind === 'google_cloud')
    return (
      <svg viewBox="0 0 256 206" {...common}>
        <path
          fill="#ea4335"
          d="M170.25 56.82l22.25-22.25 1.48-9.37C153.44-11.68 88.98-7.5 52.42 33.92 42.27 45.42 34.73 59.76 30.72 74.57l7.97-1.12 44.5-7.34 3.44-3.51c19.8-21.75 53.27-24.67 76.13-6.17l7.5.39z"
        />
        <path
          fill="#4285f4"
          d="M224.2 73.92a100.3 100.3 0 0 0-30.22-48.72l-31.23 31.23a55.5 55.5 0 0 1 20.38 44.04v5.54c15.35 0 27.8 12.45 27.8 27.8s-12.45 27.48-27.8 27.48h-55.67l-5.47 5.94v33.34l5.47 5.23h55.67c39.93.31 72.55-31.49 72.86-71.42a72.3 72.3 0 0 0-31.79-60.46"
        />
        <path
          fill="#34a853"
          d="M71.87 205.8h55.59v-44.51H71.87a27.6 27.6 0 0 1-11.4-2.5l-7.89 2.42-22.41 22.25-1.95 7.58a72 72 0 0 0 43.65 14.76"
        />
        <path
          fill="#fbbc05"
          d="M71.87 61.43C31.94 61.66-.24 94.23 0 134.16a72.3 72.3 0 0 0 28.22 56.88l32.25-32.25c-13.99-6.32-20.21-22.79-13.89-36.78s22.79-20.21 36.78-13.89a27.8 27.8 0 0 1 13.89 13.89l32.25-32.25a72.2 72.2 0 0 0-57.63-28.34"
        />
      </svg>
    )
  if (kind === 'neon')
    return (
      <svg viewBox="18 17.5 144 145" {...common}>
        <path
          className="fill-[#37c38f] dark:fill-[#34d59a]"
          d="M162 17.5406V162.5L105.812 113.897V162.5H18V17.5L162 17.5406ZM35.6515 144.901H88.1606V75.278L144.349 124.843V35.1348L35.6515 35.1037V144.901Z"
        />
      </svg>
    )
  if (kind === 'supabase')
    return (
      <svg viewBox="0 0 109 113" {...common}>
        <defs>
          <linearGradient
            id="supabase-logo-a"
            x1="53.97"
            y1="54.97"
            x2="94.16"
            y2="71.83"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="#249361" />
            <stop offset="1" stopColor="#3ecf8e" />
          </linearGradient>
          <linearGradient
            id="supabase-logo-b"
            x1="36.16"
            y1="30.58"
            x2="54.48"
            y2="65.08"
            gradientUnits="userSpaceOnUse"
          >
            <stop />
            <stop offset="1" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path
          fill="url(#supabase-logo-a)"
          d="M63.71 110.28c-2.86 3.6-8.66 1.63-8.73-2.97l-1-67.25h45.22c8.19 0 12.76 9.46 7.67 15.87z"
        />
        <path
          fill="url(#supabase-logo-b)"
          fillOpacity="0.2"
          d="M63.71 110.28c-2.86 3.6-8.66 1.63-8.73-2.97l-1-67.25h45.22c8.19 0 12.76 9.46 7.67 15.87z"
        />
        <path
          fill="#3ecf8e"
          d="M45.32 2.07c2.86-3.6 8.66-1.63 8.72 2.97l.44 67.25H9.83c-8.19 0-12.76-9.46-7.67-15.87z"
        />
      </svg>
    )
  if (kind === 'notion')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* The cube is white in both themes, as in Notion's own mark. */}
        <path
          fill="#fff"
          d="M1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"
        />
        <path
          fill="#000"
          d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"
        />
      </svg>
    )
  if (kind === 'linear')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        <path
          fill="#5e6ad2"
          d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"
        />
      </svg>
    )
  if (kind === 'mixpanel')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        <path
          fill="#7856ff"
          d="M6.967 9.996h3.053c-.763-.477-1.048-1.145-1.431-2.384L7.443 3.366C6.919 1.458 6.49.551 4.39.551H.004v1.145h.621c1.286 0 1.431.477 1.814 1.908L3.44 7.326c.524 1.814 1.337 2.67 3.53 2.67h-.003Zm7.06 0h3.053c2.194 0 2.956-.86 3.484-2.67l1.001-3.722c.382-1.431.57-1.908 1.814-1.908H24V.551h-4.34c-2.146 0-2.576.86-3.053 2.815l-1.145 4.246c-.384 1.286-.673 1.907-1.435 2.384Zm-4.007 4.008h4.007V9.996H10.02v4.008ZM0 23.449h4.39c2.1 0 2.529-.907 3.053-2.815l1.146-4.246c.383-1.239.668-1.907 1.431-2.384H6.967c-2.194 0-3.007.86-3.531 2.67l-1.001 3.722c-.383 1.431-.524 1.907-1.814 1.907H0v1.146Zm19.65 0h4.343v-1.146h-.622c-1.239 0-1.431-.476-1.814-1.907l-1.001-3.722c-.524-1.814-1.286-2.67-3.483-2.67h-3.046c.762.477 1.041 1.098 1.424 2.384l1.145 4.246c.477 1.955.907 2.815 3.054 2.815Z"
        />
      </svg>
    )
  if (kind === 'posthog')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* PostHog's logomark: blue, orange and yellow ramps, the hog in the text color. */}
        <g transform="translate(0 5.54) scale(0.4615)">
          <path
            fill="#1d4aff"
            d="M10.74 7.16 4.54.8A2.66 2.66 0 0 0 0 2.66V7.5l10.74 11.18zM9.19 28h1.55v-9.32L0 7.5v10.73zM0 25.41A2.6 2.6 0 0 0 2.58 28H9.2L0 18.23z"
          />
          <path
            fill="#f54e00"
            d="M10.74 2.66v4.5l11.22 11.52V7.63L15.3.8a2.66 2.66 0 0 0-4.56 1.86M10.74 28h8.96l-8.96-9.32zM10.74 7.16v11.52L19.7 28h2.26v-9.32z"
          />
          <path
            fill="#f9bd2b"
            d="M21.96 2.67v4.96l11.3 11.6h.02V7.75L26.63.85a2.8 2.8 0 0 0-2-.85 2.67 2.67 0 0 0-2.67 2.67M21.96 7.63v11.05L31.03 28h2.25v-8.75zM21.96 28h9.07l-9.07-9.32z"
          />
          <path
            fill="currentColor"
            d="M51.66 25.22A1.9 1.9 0 0 0 50 23.33l-.34-.04c-1-.13-1.94-.6-2.65-1.33L33.28 7.75V28H49a2.66 2.66 0 0 0 2.67-2.67zM39.2 23.54h-.09a1.78 1.78 0 1 1 .1 0"
          />
        </g>
      </svg>
    )
  if (kind === 'resend')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* Resend's R on its black tile, in both themes. */}
        <rect width="24" height="24" rx="5.5" fill="#000" />
        <path
          fill="#fff"
          transform="translate(5.4 5.4) scale(0.55)"
          d="M14.679 0c4.648 0 7.413 2.765 7.413 6.434s-2.765 6.434-7.413 6.434H12.33L24 24h-8.245l-8.88-8.44c-.636-.588-.93-1.273-.93-1.86 0-.831.587-1.565 1.713-1.883l4.574-1.224c1.737-.465 2.936-1.81 2.936-3.572 0-2.153-1.761-3.4-3.939-3.4H0V0z"
        />
      </svg>
    )
  if (kind === 'replicate')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* Replicate's three bars on its black tile, in both themes. */}
        <rect width="24" height="24" rx="5.5" fill="#000" />
        <path
          fill="#fff"
          transform="translate(6 6) scale(0.5)"
          d="M24 10.262v2.712h-9.518V24h-3.034V10.262zm0-5.131v2.717H8.755V24H5.722V5.131zM24 0v2.717H3.034V24H0V0z"
        />
      </svg>
    )
  if (kind === 'openrouter')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* OpenRouter's arrows, black on a white tile in both themes. */}
        <rect width="24" height="24" rx="5.5" fill="#fff" />
        <path
          fill="#000"
          transform="translate(4.8 4.8) scale(0.6)"
          d="M16.778 1.844v1.919q-.569-.026-1.138-.032-.708-.008-1.415.037c-1.93.126-4.023.728-6.149 2.237-2.911 2.066-2.731 1.95-4.14 2.75-.396.223-1.342.574-2.185.798-.841.225-1.753.333-1.751.333v4.229s.768.108 1.61.333c.842.224 1.789.575 2.185.799 1.41.798 1.228.683 4.14 2.75 2.126 1.509 4.22 2.11 6.148 2.236.88.058 1.716.041 2.555.005v1.918l7.222-4.168-7.222-4.17v2.176c-.86.038-1.611.065-2.278.021-1.364-.09-2.417-.357-3.979-1.465-2.244-1.593-2.866-2.027-3.68-2.508.889-.518 1.449-.906 3.822-2.59 1.56-1.109 2.614-1.377 3.978-1.466.667-.044 1.418-.017 2.278.02v2.176L24 6.014Z"
        />
      </svg>
    )
  if (kind === 'dataforseo')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* DataForSEO's icon: a disc, blue over yellow, cut by a white Q. */}
        <path fill="#202c9d" d="M0 12a12 12 0 0 1 24 0Z" />
        <path fill="#fbd000" d="M0 12a12 12 0 0 0 24 0Z" />
        <circle cx="12" cy="12" r="6.25" fill="none" stroke="#fff" strokeWidth="2.75" />
        <path
          fill="#fff"
          d="M17.922 15.977 21.402 19.457A12 12 0 0 1 19.457 21.402L15.977 17.922Z"
        />
      </svg>
    )
  if (kind === 'ahrefs')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        {/* Ahrefs' app icon: a white a on its blue tile, its stem in orange. */}
        <rect width="24" height="24" rx="5.5" fill="#3a57fc" />
        <g transform="translate(6.3 5.25) scale(0.0264)">
          <path
            fill="#fff"
            d="M47.6 0v95.3l256-.2v107.3l-142.4.2C58.4 202.6 0 256.5 0 355.2S58.4 512 161.3 512h7.4c56.7 0 100.4-22.8 134.9-56.5v44.6h125V0Zm153.1 419.3c-52.6 0-76.5-20.6-76.5-64.1s23.9-62.5 76.5-63.3h103.7c0 71.5-32.9 123.3-103.7 127.4Z"
          />
          <rect x="303.6" width="125" height="500" fill="#ff8d00" />
        </g>
      </svg>
    )
  if (kind === 'revenuecat')
    return (
      <svg viewBox="0 0 32 32" {...common}>
        {/* RevenueCat's app icon: a white R and C on its coral tile. */}
        <rect width="32" height="32" rx="7" fill="#f2545b" />
        <path
          fill="#fdfeff"
          d="M5.9375 6.86088C6.8845 6.63175 8.35075 6.5 9.67469 6.5C13.2529 6.5 15.395 7.7455 15.395 10.9154C15.395 12.8591 14.6086 14.1415 13.3753 14.8398L16.3603 19.9341C16.1281 20.102 15.6272 20.1985 14.929 20.1985C14.1426 20.1985 13.6242 20.1045 13.2489 19.9341L10.7641 15.5188H10.4778C9.86181 15.5191 9.24656 15.4751 8.63625 15.387V19.9534C8.38575 20.1045 7.93888 20.1985 7.29563 20.1985C6.67063 20.1985 6.20546 20.1037 5.9375 19.9534V6.86088ZM8.60269 12.9905C9.11075 13.0789 9.62481 13.123 10.1397 13.1222C11.695 13.1222 12.6428 12.5348 12.6428 11.0661C12.6428 9.55538 11.6417 8.93431 9.85425 8.93431C9.43475 8.93238 9.01594 8.96969 8.60269 9.04594V12.9905Z"
        />
        <path
          fill="#fdfeff"
          d="M26.7831 20.5777C26.7831 22.8454 25.6341 23.4684 24.7691 23.8872C22.5608 24.9575 19.023 23.7125 15.2629 23.3336C11.8583 22.8884 8.48163 22.5951 7.95681 23.3586C7.7595 23.552 7.71756 24.1749 7.95681 24.4289C8.66275 25.1781 10.5038 24.6558 11.8074 24.4196C12.2119 24.3559 12.6208 24.5062 12.8799 24.8138C13.1391 25.1215 13.2093 25.5398 13.064 25.9112C12.9187 26.2826 12.58 26.5507 12.1756 26.6144C11.5862 26.704 10.9906 26.7493 10.3941 26.75C9.12425 26.75 7.52763 26.5309 6.62144 25.567C6.1702 25.0875 5.70791 24.2362 6.06419 22.9041C6.74219 20.3796 10.8004 21.0032 15.5021 21.4771C18.7756 21.8067 22.3269 22.9041 23.7459 21.8964C24.1076 21.6396 24.7823 21.0639 24.4186 20.5777C24.0549 20.0917 23.4596 20.3552 22.6774 20.3552C18.7595 20.3552 16.4524 17.8314 16.4524 13.6198C16.4529 10.4557 17.761 8.24325 19.8929 7.19312C20.8193 6.73681 21.9013 6.5 23.0992 6.5C24.1433 6.5 25.2044 6.68319 25.8819 7.08537C26.3029 7.6895 26.4861 8.76906 26.3941 9.57506C25.5154 9.15413 24.71 8.93431 23.6668 8.93431C21.0853 8.93431 19.3092 10.2524 19.3092 13.4366C19.3092 16.6207 21.0666 17.8843 23.5382 17.8843C24.2418 17.8772 25.1938 17.7919 26.3941 17.6283C26.6534 18.5936 26.7831 19.5767 26.7831 20.5777Z"
        />
      </svg>
    )
  if (kind === 'expo')
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" {...common}>
        {/* Expo's mark, black on Expo's own pages: in the text color, so it reads in both themes. */}
        <path d="M0 20.084c.043.53.23 1.063.718 1.778.58.849 1.576 1.315 2.303.567.49-.505 5.794-9.776 8.35-13.29a.761.761 0 011.248 0c2.556 3.514 7.86 12.785 8.35 13.29.727.748 1.723.282 2.303-.567.57-.835.728-1.42.728-2.046 0-.426-8.26-15.798-9.092-17.078-.8-1.23-1.044-1.498-2.397-1.542h-1.032c-1.353.044-1.597.311-2.398 1.542C8.267 3.991.33 18.758 0 19.77Z" />
      </svg>
    )
  if (kind === 'vercel')
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" {...common}>
        {/* Vercel's triangle, black on Vercel's own pages: in the text color, so it reads in both themes. */}
        <path d="m12 1.608 12 20.784H0Z" />
      </svg>
    )
  if (kind === 'stripe')
    return (
      <svg viewBox="0 0 24 24" {...common}>
        <rect width="24" height="24" rx="5.5" fill="#635bff" />
        <path
          fill="#fff"
          transform="translate(4.7 4.8) scale(0.6)"
          d="M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409 0-.831.683-1.305 1.901-1.305 2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0 9.667 0 7.589.654 6.104 1.872 4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219 2.585.92 3.445 1.574 3.445 2.583 0 .98-.84 1.545-2.354 1.545-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813 1.664-1.305 2.525-3.236 2.525-5.732 0-4.128-2.524-5.851-6.594-7.305h.003z"
        />
      </svg>
    )
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" {...common}>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  )
}

/** The logo on a tile, where a connection is listed. An MCP server shows its own icon, if any. */
export function ProviderTile({
  kind,
  small,
  icons,
}: {
  kind: ProviderKind
  small?: boolean
  /** Images to try, best first (an MCP server's icon, its site's); the kind's mark if none loads. */
  icons?: string[]
}) {
  const className = small ? 'size-[18px]' : 'size-6'
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md bg-secondary text-foreground',
        small ? 'size-8' : 'size-11',
      )}
    >
      <ServerIcon
        key={icons?.join(' ')}
        icons={icons ?? []}
        className={className}
        fallback={<ProviderLogo kind={kind} className={className} />}
      />
    </span>
  )
}

/** The first of a server's images that loads, else the fallback. */
function ServerIcon({
  icons,
  className,
  fallback,
}: {
  icons: string[]
  className: string
  fallback: ReactNode
}) {
  const [failed, setFailed] = useState(0)
  const src = icons[failed]
  if (!src) return fallback
  return (
    // eslint-disable-next-line @next/next/no-img-element -- an MCP server's icon, on its own site
    <img
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      className={cn(className, 'rounded-sm object-contain')}
      onError={() => setFailed((n) => n + 1)}
    />
  )
}

/** Atlassian's mark, its left stroke in the brand gradient (an id of its own per logo). */
function AtlassianLogo({ className }: { className: string }) {
  const gradient = `atlassian${useId().replace(/\W/g, '')}`
  return (
    <svg viewBox="0 0 17.6 17.9" aria-hidden className={className}>
      <defs>
        <linearGradient
          id={gradient}
          x1="7.668"
          y1="9.543"
          x2="3.068"
          y2="17.511"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#0052cc" />
          <stop offset="0.923" stopColor="#2684ff" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradient})`}
        d="M5.3 8.2c-.2-.2-.5-.3-.7-.1-.1 0-.1.1-.2.2L.1 17c-.1.3 0 .6.2.7.1 0 .2.1.2.1h6.1c.2 0 .4-.1.5-.3C8.4 14.8 7.6 10.7 5.3 8.2z"
      />
      <path
        fill="#2684ff"
        d="M8.5.3C6.3 3.7 6 8 7.8 11.6l2.9 5.9c.1.2.3.3.5.3h6.1c.3 0 .5-.2.5-.5 0-.1 0-.2-.1-.2 0 0-8.2-16.3-8.4-16.7C9.2 0 8.9-.1 8.7 0c-.1.1-.2.2-.2.3z"
      />
    </svg>
  )
}
