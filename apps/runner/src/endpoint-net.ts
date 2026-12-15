// How the runner reaches an OpenAI-compatible endpoint (endpoint.ts), at its sign-in (its models) and
// for Pi's requests (endpoint-relay.ts). On a cloud computer the runner reaches what its teammates
// may not: the computer itself, its private networks, the provider's metadata. So every call to an
// endpoint goes out here, and:
// - follows no redirect: an endpoint cannot send the runner on to another address;
// - on a cloud computer, goes only to a public address, checked on the very addresses it connects
//   to (guardedLookup), not on a lookup made before: a name that resolves to a public address when
//   checked, then to a private one when connected (DNS rebinding), is refused at the connection.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import { EndpointUrl } from '@brigade/contracts'
import { CLOUD } from './config.js'

/** Networks the runner never calls from a cloud computer (IPv4). */
const PRIVATE_V4 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // the computer itself
  ['169.254.0.0', 16], // link-local: the provider's metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const)
  PRIVATE_V4.addSubnet(network, prefix, 'ipv4')

/** Likewise for IPv6, besides IPv4 addresses written in it (checked as IPv4: v4Inside). */
const PRIVATE_V6 = new BlockList()
for (const [network, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // the computer itself
  ['64:ff9b::', 96], // NAT64: an IPv4 address behind it
  ['64:ff9b:1::', 48], // local NAT64
  ['2002::', 16], // 6to4: likewise
  ['2001::', 32], // Teredo
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const)
  PRIVATE_V6.addSubnet(network, prefix, 'ipv6')

/** An IPv6 address's 8 groups, whichever way it is written (`::`, a dotted IPv4 tail). */
function groups(ip: string): number[] | undefined {
  let text = ip
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) {
    const [a, b, c, d] = dotted[2]!.split('.').map(Number) as [number, number, number, number]
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail, extra] = text.split('::')
  if (extra !== undefined) return undefined
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const missing = 8 - left.length - right.length
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined
  const all = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right]
  const values = all.map((g) => parseInt(g, 16))
  return values.length === 8 && values.every((v) => v >= 0 && v <= 0xffff) ? values : undefined
}

/**
 * The IPv4 address an IPv6 one stands for: IPv4-mapped (`::ffff:7f00:1`, `::ffff:127.0.0.1`, which
 * Node's URL writes in hex) or IPv4-compatible (`::7f00:1`, deprecated, still routed by some stacks).
 */
function v4Inside(ip: string): string | undefined {
  const g = groups(ip)
  if (!g || g.slice(0, 5).some((v) => v !== 0) || (g[5] !== 0xffff && g[5] !== 0)) return undefined
  // `::` and `::1` are IPv6's own, not IPv4-compatible ones.
  if (g[5] === 0 && g[6] === 0) return undefined
  return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join('.')
}

/**
 * Whether an IP address is one the runner never calls from a cloud computer: the computer itself, a
 * private, carrier-grade NAT, link-local (metadata), multicast or reserved network's, in any of its
 * IPv6 spellings. Not an IP at all: false (a name is checked by the addresses it resolves to).
 */
export function privateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '').toLowerCase()
  const version = isIP(ip)
  if (version === 4) return PRIVATE_V4.check(ip, 'ipv4')
  if (version !== 6) return false
  const v4 = v4Inside(ip)
  if (v4) return PRIVATE_V4.check(v4, 'ipv4')
  return PRIVATE_V6.check(ip, 'ipv6')
}

/**
 * Whether the runner may call this address, by its text alone. On a cloud computer, never the
 * computer itself nor a private or link-local address: the runner reaches what its teammates may
 * not (its own services, the provider's metadata). On a member's own machine, their localhost too
 * (a local Ollama). `reachableNow` also resolves the name.
 */
export function reachable(baseUrl: string, cloud = CLOUD): boolean {
  if (!EndpointUrl.safeParse(baseUrl).success) return false
  if (!cloud) return true
  const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal'))
    return false
  return !isIP(host) || !privateAddress(host)
}

/**
 * Whether the runner may call this address now: by its text, and on a cloud computer by every
 * address its name resolves to, none of them private (a public name pointing inside). Asked before
 * each call the runner makes to it (the models list) and before each Pi session on it; https on a
 * cloud computer keeps a name that resolves elsewhere since from completing a handshake with the
 * computer's plain-http services (its metadata).
 */
export async function reachableNow(
  baseUrl: string,
  cloud = CLOUD,
  resolve: (host: string) => Promise<string[]> = async (host) =>
    (await lookup(host, { all: true, verbatim: true })).map((a) => a.address),
): Promise<boolean> {
  if (!reachable(baseUrl, cloud)) return false
  if (!cloud) return true
  const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return true
  const addresses = await resolve(host).catch(() => [] as string[])
  return addresses.length > 0 && !addresses.some(privateAddress)
}

/** Why a call is refused: the address is not one the runner calls from a cloud computer. */
export const NOT_PUBLIC =
  'This endpoint’s address is not one Brigade calls from a cloud computer: use its public https address.'

/**
 * A lookup for the connection itself: on a cloud computer, a name with any private address is
 * refused (ENOTPUBLIC), so the address connected to is the one checked.
 */
export function guardedLookup(cloud = CLOUD): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true, verbatim: true }, (error, found) => {
      const addresses = (found ?? []) as unknown as LookupAddress[]
      if (error) return callback(error, '', 0)
      if (cloud && (addresses.length === 0 || addresses.some((a) => privateAddress(a.address))))
        return callback(
          Object.assign(new Error(NOT_PUBLIC), { code: 'ENOTPUBLIC' }) as NodeJS.ErrnoException,
          '',
          0,
        )
      if (addresses.length === 0)
        return callback(
          Object.assign(new Error(`${hostname} has no address`), { code: 'ENOTFOUND' }),
          '',
          0,
        )
      if (options.all)
        return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
      callback(null, addresses[0]!.address, addresses[0]!.family)
    })
  }
}

export type EndpointRequest = {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: Buffer
  signal?: AbortSignal
}

/**
 * One request to an endpoint, `url` being under its address: the response as it comes, a redirect
 * included (it is never followed: the caller refuses it). Rejects for an address the runner does
 * not call from here (NOT_PUBLIC).
 */
export function endpointRequest(
  url: string,
  init: EndpointRequest,
  cloud = CLOUD,
): Promise<http.IncomingMessage> {
  const target = new URL(url)
  // Checked by its address alone (no query, nothing after it): an IP is not looked up, so this is
  // what keeps a private one out; a name's addresses are checked at the connection.
  if (!reachable(`${target.origin}${target.pathname}`, cloud))
    return Promise.reject(new Error(NOT_PUBLIC))
  const client = target.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const request = client.request(
      target,
      {
        method: init.method,
        // Uncompressed: the relay streams the answer on as it comes, without its encoding header,
        // and the models list is read as it is.
        headers: { ...init.headers, 'accept-encoding': 'identity' },
        lookup: guardedLookup(cloud),
        // Its own connection, never one pooled with another address's.
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      resolve,
    )
    request.on('error', reject)
    request.end(init.body)
  })
}

/** A redirect from an endpoint, which the runner never follows. */
export const isRedirect = (status: number | undefined) =>
  status !== undefined && status >= 300 && status < 400

/** Why a redirect from an endpoint is refused. */
export const REDIRECTED =
  'The endpoint redirected to another address, which Brigade does not follow: give it the address it answers at.'

/**
 * `fetch` for an endpoint (its models and its key's check, at the sign-in), through
 * endpointRequest: GET, or POST with a text body; never a redirect followed (one rejects with
 * REDIRECTED).
 */
export const guardedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  const post = init?.method?.toUpperCase() === 'POST'
  const response = await endpointRequest(url, {
    method: post ? 'POST' : 'GET',
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    ...(post && typeof init?.body === 'string' ? { body: Buffer.from(init.body) } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
  })
  if (isRedirect(response.statusCode)) {
    response.resume()
    throw new Error(REDIRECTED)
  }
  const headers = new Headers()
  for (const [name, value] of Object.entries(response.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  const status = response.statusCode ?? 502
  const empty = status === 204 || status === 304
  if (empty) response.resume()
  return new Response(empty ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
    status,
    headers,
  })
}) as typeof fetch
