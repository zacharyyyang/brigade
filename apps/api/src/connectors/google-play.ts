// Google Play connector: the Play Developer API (androidpublisher v3) for releases, store listings,
// reviews and products, and the Play Developer Reporting API for the app list and vitals, on the
// account's OAuth credential in the vault. docs/google-play.md.
import { z } from 'zod'
import { sendParts } from '../stream-parts.js'
import {
  ConnectorError,
  json,
  op,
  type ConnectorContext,
  type ConnectorDefinition,
} from './types.js'

const PUBLISHER = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications'
const REPORTING = 'https://playdeveloperreporting.googleapis.com/v1beta1'

const packageName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/, 'A package name such as com.example.app')
  .describe('The app’s package name, e.g. com.example.app (play_list_apps lists them)')
const track = z
  .string()
  .min(1)
  .max(100)
  .describe(
    'internal, alpha (closed testing), beta (open testing), production, or a custom closed track’s name',
  )
const language = z
  .string()
  .min(2)
  .max(20)
  .describe('BCP-47 language of the listing, as Play names it: en-US, fr-FR, de-DE…')
const releaseNotes = z
  .array(z.object({ language, text: z.string().max(500) }))
  .max(100)
  .default([])
  .describe('What’s new, per language (500 characters at most each)')
const sendForReview = z
  .boolean()
  .default(true)
  .describe(
    'false to save the change without sending it for review, when the app’s Play Console ' +
      'says changes are sent for review by hand (Publishing overview): someone then sends them there',
  )
const status = z
  .enum(['draft', 'inProgress', 'halted', 'completed'])
  .describe(
    'draft: saved, not rolled out. inProgress: a staged rollout to userFraction of users. ' +
      'halted: a staged rollout stopped. completed: rolled out to everyone on the track',
  )
const cancelReview = z
  .boolean()
  .default(false)
  .describe(
    'true to cancel changes already in review and send them again with this one. Default: ' +
      'refused while changes are in review, so a small change never cancels a review under way',
  )
const userFraction = z
  .number()
  .gt(0)
  .lt(1)
  .optional()
  .describe('For inProgress and halted: the share of users, e.g. 0.1 for 10%')

const app = (pkg: string, suffix = '') => `${PUBLISHER}/${encodeURIComponent(pkg)}${suffix}`

type Release = {
  name?: string
  versionCodes?: string[]
  status?: string
  userFraction?: number
  releaseNotes?: { language: string; text: string }[]
  /** A staged rollout kept to some countries: kept when the release is changed. */
  countryTargeting?: unknown
  inAppUpdatePriority?: number
}
type Track = { track: string; releases?: Release[] }

/** Changes go in an edit: opened, changed, then committed (or deleted, for a read or a failure). */
async function inEdit<T>(
  ctx: ConnectorContext,
  pkg: string,
  work: (edit: (suffix?: string) => string, id: string) => Promise<T>,
  commit: false | { sendForReview: boolean; cancelReview: boolean },
): Promise<T> {
  // One edit per app at a time from Brigade: opening another would lose this one.
  const alone =
    ctx.exclusive ??
    (<R>(_key: string, run: (signal: AbortSignal) => Promise<R>) =>
      run(new AbortController().signal))
  return alone(`google_play:${pkg}`, async (signal) => {
    // Every Play request of the edit, the upload included, stops once the hold is lost: none
    // starts after, and one under way is aborted, so it cannot touch another call's edit.
    const own = ctx.fetch
    ctx.fetch = (url, init) => {
      if (signal.aborted) return Promise.reject(signal.reason)
      return own(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      })
    }
    try {
      return await editing(ctx, pkg, work, commit)
    } finally {
      ctx.fetch = own
    }
  })
}

async function editing<T>(
  ctx: ConnectorContext,
  pkg: string,
  work: (edit: (suffix?: string) => string, id: string) => Promise<T>,
  commit: false | { sendForReview: boolean; cancelReview: boolean },
): Promise<T> {
  const { id } = await json<{ id: string }>(await ctx.fetch(app(pkg, '/edits'), { method: 'POST' }))
  const edit = (suffix = '') => app(pkg, `/edits/${encodeURIComponent(id)}${suffix}`)
  const discard = () => ctx.fetch(edit(), { method: 'DELETE' }).catch(() => undefined)
  let result: T
  try {
    result = await work(edit, id)
  } catch (error) {
    await discard()
    throw error
  }
  if (!commit) {
    await discard()
    return result
  }
  // Google's default cancels changes in review and sends everything again: only when asked.
  const query = new URLSearchParams({
    changesInReviewBehavior: commit.cancelReview
      ? 'CANCEL_IN_REVIEW_AND_SUBMIT'
      : 'ERROR_IF_IN_REVIEW',
  })
  if (!commit.sendForReview) query.set('changesNotSentForReview', 'true')
  try {
    await json(await ctx.fetch(edit(`:commit?${query}`), { method: 'POST' }))
  } catch (error) {
    await discard()
    if (error instanceof ConnectorError && /changesNotSentForReview/i.test(error.message))
      throw new ConnectorError(
        `${error.message} (This app’s changes are sent for review by hand: call again with sendForReview false, then send them for review in Play Console.)`,
        error.status,
      )
    if (error instanceof ConnectorError && /in review|IN_REVIEW/i.test(error.message))
      throw new ConnectorError(
        `${error.message} (Changes of this app are in review: wait for the review, or call again with cancelReview true to cancel it and send them again with this change.)`,
        error.status,
      )
    throw error
  }
  return result
}

/** A release as the API takes it, checked: a fraction only for a staged rollout. */
function release(i: {
  name?: string
  versionCodes: (string | number)[]
  status: 'draft' | 'inProgress' | 'halted' | 'completed'
  userFraction?: number
  releaseNotes: { language: string; text: string }[]
}): Release {
  const staged = i.status === 'inProgress' || i.status === 'halted'
  if (staged && i.userFraction === undefined)
    throw new ConnectorError(`A ${i.status} release needs userFraction, e.g. 0.1 for 10% of users`)
  if (!staged && i.userFraction !== undefined)
    throw new ConnectorError(`userFraction is only for inProgress and halted releases`)
  return {
    ...(i.name ? { name: i.name } : {}),
    versionCodes: i.versionCodes.map(String),
    status: i.status,
    ...(staged ? { userFraction: i.userFraction } : {}),
    ...(i.releaseNotes.length ? { releaseNotes: i.releaseNotes } : {}),
  }
}

/**
 * The release as changed, with what the change does not say kept from the track's release of the
 * same bundles: its countries while it stays in progress (a rollout widened from 10% to 20% in
 * France stays in France), its
 * in-app update priority, and its name and notes when none are given.
 */
export function kept(next: Release, current: Release[]): Release {
  const codes = [...(next.versionCodes ?? [])].sort().join(',')
  const same = current.find((r) => [...(r.versionCodes ?? [])].sort().join(',') === codes)
  if (!same) return next
  return {
    ...(same.name && !next.name ? { name: same.name } : {}),
    ...next,
    ...(!next.releaseNotes && same.releaseNotes ? { releaseNotes: same.releaseNotes } : {}),
    // Google takes countries only on a rollout in progress: a halt or completion leaves them out.
    ...(same.countryTargeting && next.status === 'inProgress'
      ? { countryTargeting: same.countryTargeting }
      : {}),
    ...(same.inAppUpdatePriority !== undefined
      ? { inAppUpdatePriority: same.inAppUpdatePriority }
      : {}),
  }
}

const day = (date: string) => {
  const [year, month, d] = date.split('-').map(Number)
  return { year, month, day: d, timeZone: { id: 'America/Los_Angeles' } }
}

const IMAGE_TYPES = [
  'phoneScreenshots',
  'sevenInchScreenshots',
  'tenInchScreenshots',
  'tvScreenshots',
  'wearScreenshots',
  'icon',
  'featureGraphic',
  'tvBanner',
] as const

export const googlePlay: ConnectorDefinition = {
  kind: 'google_play',
  label: 'Google Play',
  auth: 'google',
  operations: {
    play_list_apps: op({
      description: 'List the apps this Google account can reach in Play Console, by package name.',
      write: false,
      input: z.object({}),
      target: () => 'app list',
      run: async (ctx) => {
        const apps: { packageName?: string; displayName?: string }[] = []
        let pageToken: string | undefined
        do {
          const page = await json<{
            apps?: { packageName?: string; displayName?: string }[]
            nextPageToken?: string
          }>(
            await ctx.fetch(
              `${REPORTING}/apps:search?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
            ),
          )
          apps.push(...(page.apps ?? []))
          pageToken = page.nextPageToken
        } while (pageToken && apps.length < 5000)
        return {
          apps: apps.map((a) => ({ packageName: a.packageName, name: a.displayName })),
        }
      },
    }),
    play_get_releases: op({
      description:
        'The releases of one track of an app (production, beta, alpha, internal or a custom closed track): name, version codes, lifecycle state (draft, in review, approved, published…) and rollout. Read without opening an edit.',
      write: false,
      input: z.object({ packageName, track }),
      target: (i) => `releases of ${i.packageName} on ${i.track}`,
      run: async (ctx, i) => {
        const list = await json<{ releases?: unknown[] }>(
          await ctx.fetch(app(i.packageName, `/tracks/${encodeURIComponent(i.track)}/releases`)),
        )
        return { track: i.track, releases: list.releases ?? [] }
      },
    }),
    play_get_listing: op({
      description:
        'An app’s store listing in each language (title, short and full description, video), with its default language and contact details. The API reads a listing only through an edit: this opens one and deletes it, which loses another edit of the same Google account still open (an upload in progress in another tool), so it asks for approval like a change.',
      // The API reads a listing only through an edit, which loses another open edit of the same
      // account: a write, so only a read_write grant has it and a person approves it.
      write: true,
      input: z.object({ packageName, language: language.optional().describe('One language only') }),
      target: (i) => `store listing of ${i.packageName}${i.language ? ` in ${i.language}` : ''}`,
      run: (ctx, i) =>
        inEdit(
          ctx,
          i.packageName,
          async (edit) => {
            const details = await json<Record<string, unknown>>(await ctx.fetch(edit('/details')))
            const listings = i.language
              ? [await json(await ctx.fetch(edit(`/listings/${encodeURIComponent(i.language)}`)))]
              : ((await json<{ listings?: unknown[] }>(await ctx.fetch(edit('/listings'))))
                  .listings ?? [])
            return { details, listings }
          },
          false,
        ),
    }),
    play_list_reviews: op({
      description:
        'Recent reviews of an app with text (Play keeps those of about the last week here), with their rating, device, app version and any reply.',
      write: false,
      input: z.object({
        packageName,
        translationLanguage: z
          .string()
          .max(20)
          .optional()
          .describe('Translate the reviews into this language, e.g. en'),
        maxResults: z.number().int().min(1).max(100).default(50),
        pageToken: z.string().max(500).optional().describe('From the last page, for the next one'),
      }),
      target: (i) => `reviews of ${i.packageName}`,
      run: async (ctx, i) => {
        const query = new URLSearchParams({ maxResults: String(i.maxResults) })
        if (i.translationLanguage) query.set('translationLanguage', i.translationLanguage)
        if (i.pageToken) query.set('token', i.pageToken)
        const page = await json<{
          reviews?: unknown[]
          tokenPagination?: { nextPageToken?: string }
        }>(await ctx.fetch(app(i.packageName, `/reviews?${query}`)))
        return {
          reviews: page.reviews ?? [],
          ...(page.tokenPagination?.nextPageToken
            ? { nextPageToken: page.tokenPagination.nextPageToken }
            : {}),
        }
      },
    }),
    play_list_products: op({
      description:
        'An app’s one-time products (with their purchase options and offers), legacy in-app products, or subscriptions (with their base plans and offers).',
      write: false,
      input: z.object({
        packageName,
        type: z
          .enum(['onetime', 'inapp', 'subscriptions'])
          .default('subscriptions')
          .describe('onetime: one-time products. inapp: the legacy in-app products API'),
        pageToken: z.string().max(500).optional(),
      }),
      target: (i) =>
        `${i.type === 'subscriptions' ? 'subscriptions' : i.type === 'onetime' ? 'one-time products' : 'in-app products'} of ${i.packageName}`,
      run: async (ctx, i) => {
        const legacy = i.type === 'inapp'
        const query = new URLSearchParams(legacy ? { maxResults: '100' } : { pageSize: '100' })
        if (i.pageToken) query.set(legacy ? 'token' : 'pageToken', i.pageToken)
        const path = {
          onetime: 'oneTimeProducts',
          inapp: 'inappproducts',
          subscriptions: 'subscriptions',
        }[i.type]
        const page = await json<{
          inappproduct?: unknown[]
          oneTimeProducts?: unknown[]
          subscriptions?: unknown[]
          nextPageToken?: string
          tokenPagination?: { nextPageToken?: string }
        }>(await ctx.fetch(app(i.packageName, `/${path}?${query}`)))
        const next = page.nextPageToken ?? page.tokenPagination?.nextPageToken
        return {
          products:
            (i.type === 'inapp'
              ? page.inappproduct
              : i.type === 'onetime'
                ? page.oneTimeProducts
                : page.subscriptions) ?? [],
          ...(next ? { nextPageToken: next } : {}),
        }
      },
    }),
    play_vitals: op({
      description:
        'An app’s crash or ANR rate per day from Android vitals, overall or by app version, Android version or device. Data lags about two days; Google’s bad-behaviour thresholds are 1.09% user-perceived crash rate and 0.47% user-perceived ANR rate.',
      write: false,
      input: z.object({
        packageName,
        metric: z.enum(['crashes', 'anrs']).default('crashes'),
        startDate: z.iso.date().describe('YYYY-MM-DD, Pacific Time'),
        endDate: z.iso.date().describe('YYYY-MM-DD, Pacific Time, after startDate'),
        dimensions: z
          .array(
            z.enum([
              'versionCode',
              'apiLevel',
              'deviceModel',
              'deviceBrand',
              'deviceType',
              'countryCode',
            ]),
          )
          .max(3)
          .default([])
          .describe('Group by these'),
        pageSize: z.number().int().min(1).max(1000).default(100),
        pageToken: z.string().max(500).optional().describe('From the last page, for the next one'),
      }),
      target: (i) => `${i.metric} of ${i.packageName} from ${i.startDate} to ${i.endDate}`,
      run: async (ctx, i) => {
        const set = i.metric === 'crashes' ? 'crashRateMetricSet' : 'anrRateMetricSet'
        const metrics =
          i.metric === 'crashes'
            ? ['crashRate', 'userPerceivedCrashRate', 'distinctUsers']
            : ['anrRate', 'userPerceivedAnrRate', 'distinctUsers']
        const result = await json<{
          rows?: {
            startTime?: { year: number; month: number; day: number }
            dimensions?: { dimension: string; stringValue?: string; int64Value?: string }[]
            metrics?: { metric: string; decimalValue?: { value?: string } }[]
          }[]
          nextPageToken?: string
        }>(
          await ctx.fetch(`${REPORTING}/apps/${encodeURIComponent(i.packageName)}/${set}:query`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              timelineSpec: {
                aggregationPeriod: 'DAILY',
                startTime: day(i.startDate),
                endTime: day(i.endDate),
              },
              dimensions: i.dimensions,
              metrics,
              pageSize: i.pageSize,
              ...(i.pageToken ? { pageToken: i.pageToken } : {}),
            }),
          }),
        )
        return {
          rows: (result.rows ?? []).map((r) => ({
            ...(r.startTime
              ? {
                  date: `${r.startTime.year}-${String(r.startTime.month).padStart(2, '0')}-${String(r.startTime.day).padStart(2, '0')}`,
                }
              : {}),
            ...Object.fromEntries(
              (r.dimensions ?? []).map((d) => [d.dimension, d.stringValue ?? d.int64Value]),
            ),
            ...Object.fromEntries(
              (r.metrics ?? []).map((m) => [
                m.metric,
                m.decimalValue?.value === undefined ? null : Number(m.decimalValue.value),
              ]),
            ),
          })),
          ...(result.nextPageToken ? { nextPageToken: result.nextPageToken } : {}),
        }
      },
    }),
    play_error_issues: op({
      description:
        'An app’s crash and ANR clusters from Android vitals, most frequent first: the cause, where it happens, how many reports and users, and the versions it hit.',
      write: false,
      input: z.object({
        packageName,
        filter: z
          .string()
          .max(500)
          .optional()
          .describe('Reporting API filter, e.g. errorIssueType = CRASH, or versionCode = 42'),
        pageSize: z.number().int().min(1).max(50).default(20),
        pageToken: z.string().max(500).optional(),
      }),
      target: (i) => `crash and ANR clusters of ${i.packageName}`,
      run: async (ctx, i) => {
        const query = new URLSearchParams({
          pageSize: String(i.pageSize),
          orderBy: 'errorReportCount desc',
        })
        if (i.filter) query.set('filter', i.filter)
        if (i.pageToken) query.set('pageToken', i.pageToken)
        const page = await json<{ errorIssues?: unknown[]; nextPageToken?: string }>(
          await ctx.fetch(
            `${REPORTING}/apps/${encodeURIComponent(i.packageName)}/errorIssues:search?${query}`,
          ),
        )
        return {
          issues: page.errorIssues ?? [],
          ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
        }
      },
    }),
    play_upload_bundle: op({
      description:
        'Upload an Android App Bundle (.aab, 25 MB at most here; bigger builds go through EAS Submit or the Play Console) and put it on a track as a new release. Its version code must be higher than any uploaded before.',
      write: true,
      input: z.object({
        packageName,
        file: z
          .string()
          .min(1)
          .describe(
            'Path of the .aab on your computer, absolute or relative to your working folder',
          ),
        track,
        status: status.default('draft'),
        userFraction,
        releaseNotes,
        name: z
          .string()
          .max(50)
          .optional()
          .describe('The release’s name. Default: its version name'),
        sendForReview,
        cancelReview,
      }),
      files: 'file',
      target: (i) => `upload a bundle of ${i.packageName} to ${i.track} as ${i.status}`,
      run: async (ctx, i) => {
        // Checked before anything is uploaded.
        release({ ...i, versionCodes: [] })
        const source = await ctx.openFile(i.file)
        return inEdit(
          ctx,
          i.packageName,
          async (edit, id) => {
            const bundle = await json<{ versionCode: number; sha256?: string }>(
              await sendParts(
                ctx.fetch,
                `${UPLOAD}/${encodeURIComponent(i.packageName)}/edits/${encodeURIComponent(id)}/bundles?uploadType=media`,
                { method: 'POST', headers: { 'content-type': 'application/octet-stream' } },
                [{ size: source.size, open: source.open }],
              ),
            )
            const updated = await json<Track>(
              await ctx.fetch(edit(`/tracks/${encodeURIComponent(i.track)}`), {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  track: i.track,
                  releases: [release({ ...i, versionCodes: [bundle.versionCode] })],
                }),
              }),
            )
            return { versionCode: bundle.versionCode, track: updated }
          },
          { sendForReview: i.sendForReview, cancelReview: i.cancelReview },
        )
      },
    }),
    play_update_release: op({
      description:
        'Set a track’s release to bundles already uploaded: promote a build from one track to another, start, widen, halt or complete a staged rollout, or change its release notes. The release given replaces the track’s other releases in progress.',
      write: true,
      input: z.object({
        packageName,
        track,
        versionCodes: z
          .array(z.union([z.string().regex(/^\d+$/), z.number().int().positive()]))
          .min(1)
          .max(20)
          .describe('The bundles of the release, by version code'),
        status,
        userFraction,
        releaseNotes,
        name: z.string().max(50).optional(),
        sendForReview,
        cancelReview,
      }),
      target: (i) =>
        `${i.track} release of ${i.packageName} (${i.versionCodes.join(', ')}) as ${i.status}${i.userFraction ? ` to ${Math.round(i.userFraction * 1000) / 10}%` : ''}`,
      run: async (ctx, i) => {
        // Checked before an edit is opened.
        const next = release(i)
        return inEdit(
          ctx,
          i.packageName,
          async (edit) => {
            const url = edit(`/tracks/${encodeURIComponent(i.track)}`)
            const current = await json<Track>(await ctx.fetch(url))
            return {
              track: await json<Track>(
                await ctx.fetch(url, {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    track: i.track,
                    releases: [kept(next, current.releases ?? [])],
                  }),
                }),
              ),
            }
          },
          { sendForReview: i.sendForReview, cancelReview: i.cancelReview },
        )
      },
    }),
    play_update_listing: op({
      description:
        'Change an app’s store listing in one language (a language not listed yet is added): title, short description, full description, promo video. Fields left out stay as they are.',
      write: true,
      input: z.object({
        packageName,
        language,
        title: z.string().min(1).max(30).optional(),
        shortDescription: z.string().min(1).max(80).optional(),
        fullDescription: z.string().min(1).max(4000).optional(),
        video: z.url().max(500).optional().describe('A YouTube URL'),
        sendForReview,
        cancelReview,
      }),
      target: (i) => `store listing of ${i.packageName} in ${i.language}`,
      run: (ctx, i) => {
        const changes = Object.fromEntries(
          (['title', 'shortDescription', 'fullDescription', 'video'] as const)
            .filter((k) => i[k] !== undefined)
            .map((k) => [k, i[k]]),
        )
        if (!Object.keys(changes).length) throw new ConnectorError('Nothing to change')
        return inEdit(
          ctx,
          i.packageName,
          async (edit) => {
            const url = edit(`/listings/${encodeURIComponent(i.language)}`)
            // PATCH needs the listing to exist; a new language is made with PUT.
            const current = await ctx.fetch(url)
            const exists = current.ok
            await current.body?.cancel()
            return {
              listing: await json(
                await ctx.fetch(url, {
                  method: exists ? 'PATCH' : 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ language: i.language, ...changes }),
                }),
              ),
            }
          },
          { sendForReview: i.sendForReview, cancelReview: i.cancelReview },
        )
      },
    }),
    play_upload_image: op({
      description:
        'Add a screenshot or graphic to an app’s store listing in one language (PNG or JPEG), or replace them all of that type. icon, featureGraphic and tvBanner hold one image, which an upload replaces.',
      write: true,
      input: z.object({
        packageName,
        language,
        imageType: z.enum(IMAGE_TYPES),
        file: z
          .string()
          .min(1)
          .describe(
            'Path of the image on your computer, absolute or relative to your working folder',
          ),
        replaceAll: z
          .boolean()
          .default(false)
          .describe('Delete the listing’s images of this type first (to put a new set in order)'),
        sendForReview,
        cancelReview,
      }),
      files: 'file',
      target: (i) =>
        `${i.replaceAll ? 'replace' : 'add'} ${i.imageType} of ${i.packageName} in ${i.language}`,
      run: async (ctx, i) => {
        const source = await ctx.openFile(i.file)
        const type =
          /png$/i.test(source.contentType) || /\.png$/i.test(source.name)
            ? 'image/png'
            : 'image/jpeg'
        return inEdit(
          ctx,
          i.packageName,
          async (_edit, id) => {
            const path = `/edits/${encodeURIComponent(id)}/listings/${encodeURIComponent(i.language)}/${i.imageType}`
            if (i.replaceAll)
              await json(await ctx.fetch(app(i.packageName, path), { method: 'DELETE' }))
            const uploaded = await json<{ image?: unknown }>(
              await sendParts(
                ctx.fetch,
                `${UPLOAD}/${encodeURIComponent(i.packageName)}${path}?uploadType=media`,
                { method: 'POST', headers: { 'content-type': type } },
                [{ size: source.size, open: source.open }],
              ),
            )
            return { image: uploaded.image ?? null }
          },
          { sendForReview: i.sendForReview, cancelReview: i.cancelReview },
        )
      },
    }),
    play_reply_review: op({
      description:
        'Reply to a review on Google Play, or replace the reply already there. The reply is public and the reviewer is told of it.',
      write: true,
      input: z.object({
        packageName,
        reviewId: z.string().min(1).max(500),
        text: z.string().min(1).max(350).describe('350 characters at most'),
      }),
      target: (i) => `reply to review ${i.reviewId} of ${i.packageName}`,
      run: async (ctx, i) => {
        const result = await json<{ result?: unknown }>(
          await ctx.fetch(app(i.packageName, `/reviews/${encodeURIComponent(i.reviewId)}:reply`), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ replyText: i.text }),
          }),
        )
        return { reply: result.result ?? null }
      },
    }),
  },
}
