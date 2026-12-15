// The public page's side of an app's bridge (docs/apps.md, Public links): what the app's page asks,
// for anyone with its link, without a session. Its calls go to the link's own routes
// (/api/shared/:token/app/*), which decide what it may do as its sharer; this side only refuses
// early what the API would refuse anyway, so the app hears why: no state of a visitor's own, no
// writes, no message to a thread.
import type { SharedFile, ToolBridgeRequest, ToolCallResult } from '@brigade/contracts'
import type { ToolAnswer } from '@/lib/tool-host'

export type PublicToolHost = {
  app: NonNullable<SharedFile['app']>
  /** POST to the link's routes: /api/shared/:token/app/<path>. Throws a PublicRefusal when refused. */
  post: <T>(path: 'call' | 'query' | 'operations' | 'state' | 'files', body: unknown) => Promise<T>
}

/** A call refused, with the code the app's page gets on its Error. */
export class PublicRefusal extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

const READ_ONLY = 'This app is shared read only: it changes nothing here'

const text = (v: unknown) => (typeof v === 'string' ? v : undefined)

async function perform(host: PublicToolHost, request: ToolBridgeRequest): Promise<unknown> {
  const p = request.params
  switch (request.method) {
    case 'me':
      return { memberId: null, name: 'Guest' }
    case 'files.list': {
      const folder = text(p.folder)
      if (!folder) throw new PublicRefusal('Name a library folder')
      return host.post('files', { folder })
    }
    case 'state.get':
    case 'state.list': {
      const op = request.method.slice('state.'.length) as 'get' | 'list'
      // A visitor keeps no state of their own: theirs is always empty.
      if (p.shared !== true)
        return op === 'get'
          ? { key: text(p.key) ?? '', value: null, version: 0, updatedAt: null }
          : { entries: [] }
      const prefix = text(p.prefix)
      const after = text(p.after)
      const body =
        op === 'get'
          ? { op, key: text(p.key) ?? '' }
          : { op, ...(prefix && { prefix }), ...(after && { after }) }
      return (await host.post<{ result: unknown }>('state', body)).result
    }
    case 'state.set':
    case 'state.delete':
    case 'thread.send':
      throw new PublicRefusal(READ_ONLY, 'read_only')
    case 'apps.list':
      return host.app.accounts.map((a) => ({
        connectionId: a.ref,
        kind: a.kind,
        app: a.app,
        // The account's name stays private: no label or address of the sharer's is published.
        account: '',
        access: 'read',
        usable: true,
        changed: false,
      }))
    case 'apps.operations': {
      const account = text(p.account)
      if (!account) throw new PublicRefusal('Name the account', 'no_account')
      return host.post('operations', { account })
    }
    case 'apps.call': {
      const account = text(p.account)
      const operation = text(p.operation)
      if (!account) throw new PublicRefusal('Name the account', 'no_account')
      if (!operation) throw new PublicRefusal('Name the operation to call')
      const result = await host.post<ToolCallResult>('call', {
        account,
        operation,
        input: p.input ?? {},
      })
      if (!result.ok) throw new PublicRefusal(result.error, 'app_error')
      return result.output
    }
    case 'apps.query': {
      const name = text(p.name)
      if (!name) throw new PublicRefusal('Name the query to run')
      const account = text(p.account)
      const result = await host.post<ToolCallResult>('query', {
        name,
        params: p.params ?? {},
        ...(account && { account }),
      })
      if (!result.ok) throw new PublicRefusal(result.error, 'app_error')
      return result.output
    }
    case 'badge.set':
      return { shown: false }
  }
}

/** Answer one call of the app's page. */
export async function answerPublic(
  host: PublicToolHost,
  request: ToolBridgeRequest,
): Promise<ToolAnswer> {
  try {
    const result = await perform(host, request)
    return { source: 'brigade-host', id: request.id, ok: true, result: result ?? null }
  } catch (error) {
    const code = error instanceof PublicRefusal ? error.code : undefined
    return {
      source: 'brigade-host',
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(code && { code }),
    }
  }
}

/** POST to an app's link routes, as the public page reads the link: the API's error as a refusal. */
export function publicPoster(apiUrl: string, token: string): PublicToolHost['post'] {
  return async <T>(path: string, body: unknown) => {
    const response = await fetch(`${apiUrl}/api/shared/${encodeURIComponent(token)}/app/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // As the page reads the link: cross-origin in production, so no cookie goes, and none is read.
      cache: 'no-store',
    })
    const reply = (await response.json().catch(() => ({}))) as {
      error?: string
      code?: string
    }
    if (!response.ok)
      throw new PublicRefusal(
        reply.error ??
          (response.status === 404
            ? 'This link is off or no longer exists'
            : `The call failed (${response.status})`),
        reply.code ?? (response.status === 404 ? 'link_off' : undefined),
      )
    return reply as T
  }
}
