import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

/** The addresses of a host name, like `dns.lookup(host, { all: true })`. */
export type ResolveAddresses = (
  hostname: string
) => Promise<readonly { address: string }[]>

export interface SafeFetchOptions {
  /** Resolves the host names. Defaults to `dns.lookup()` of `node:dns/promises`. */
  resolve?: ResolveAddresses
  /** The fetch of the checked requests. Defaults to the global `fetch`. */
  fetch?: typeof fetch
  /** Timeout of a request, body included. Defaults to 5 seconds. */
  timeoutMs?: number
  /** Largest body read. Defaults to 1 MiB. */
  maxBytes?: number
}

/**
 * The addresses an IdP of a tenant must not reach: this network, loopback,
 * private, shared (CGNAT), link-local (cloud metadata), benchmark,
 * documentation, multicast and reserved ranges, and their IPv6 forms.
 */
const BLOCKED = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  // IPv4-mapped addresses (::ffff:0:0/96) are checked against the IPv4
  // ranges by BlockList itself.
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6')
}

/** Whether an address is public: routable on the Internet. */
export const isPublicAddress = (address: string) => {
  const version = isIP(address)
  return (
    version !== 0 && !BLOCKED.check(address, version === 6 ? 'ipv6' : 'ipv4')
  )
}

const resolveWithDns: ResolveAddresses = (hostname) =>
  lookup(hostname, { all: true, verbatim: true })

/** The body of a response, refused beyond `maxBytes`. */
const readCapped = async (response: Response, maxBytes: number) => {
  const length = Number(response.headers.get('content-length'))
  if (length > maxBytes) {
    await response.body?.cancel()
    throw new TypeError('safeFetch: the response is too large.')
  }
  if (!response.body) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) {
      throw new TypeError('safeFetch: the response is too large.')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/**
 * A `fetch` for the requests to the IdPs of the tenants (`createSso({
 * fetch })`): their URLs come from the owners of the organizations, so a
 * request must not reach the network of the server (SSRF). It allows
 * https only, to a host whose every address is public, without following
 * redirects, within a timeout, and reads at most `maxBytes`.
 *
 * Limit: the host is resolved here, then again by `fetch` when it
 * connects. A DNS server answering a public address first and a private
 * one next (DNS rebinding) passes the check. To close that gap, send the
 * requests through an egress proxy that refuses the private ranges, or
 * pin the checked address in the connection (an undici `Agent` with a
 * `connect.lookup`).
 */
export const createSafeFetch = ({
  resolve = resolveWithDns,
  fetch: send = fetch,
  timeoutMs = 5000,
  maxBytes = 1024 * 1024,
}: SafeFetchOptions = {}): typeof fetch => {
  const safeFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol !== 'https:') {
      throw new TypeError('safeFetch: only https URLs are allowed.')
    }
    // `[::1]` is the hostname of an IPv6 literal.
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
    const addresses =
      isIP(host) === 0 ? await resolve(host) : [{ address: host }]
    if (
      addresses.length === 0 ||
      !addresses.every(({ address }) => isPublicAddress(address))
    ) {
      throw new TypeError(`safeFetch: ${url.host} is not a public host.`)
    }

    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeout])
      : timeout
    const response = await send(input, { ...init, redirect: 'manual', signal })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      throw new TypeError(`safeFetch: ${url.host} answered a redirect.`)
    }
    const body = await readCapped(response, maxBytes)
    return new Response(body.byteLength > 0 ? body : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
  return safeFetch
}
