import { lookup } from 'node:dns/promises'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'

/** The addresses of a host name, like `dns.lookup(host, { all: true })`. */
export type ResolveAddresses = (
  hostname: string
) => Promise<readonly { address: string }[]>

/** Sends a request, like `request()` of `node:https`. */
export type HttpsRequest = (
  url: URL,
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void
) => ClientRequest

export interface SafeFetchOptions {
  /** Resolves the host names. Defaults to `dns.lookup()` of `node:dns/promises`. */
  resolve?: ResolveAddresses
  /** Sends the checked requests. Defaults to `request()` of `node:https`. */
  request?: HttpsRequest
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

/**
 * A `lookup` of `net.connect()` that answers the checked address: the
 * connection goes where the check looked, whatever the DNS answers now.
 * Node.js asks every address (`all`) when it tries both families.
 */
const pinnedLookup =
  (address: string): LookupFunction =>
  (_hostname, options, callback) => {
    const family = isIP(address)
    if (options.all) callback(null, [{ address, family }])
    else callback(null, address, family)
  }

/** Sends a request and waits for the head of its response. */
const send = (
  request: HttpsRequest,
  url: URL,
  options: RequestOptions,
  body: Buffer | undefined
) =>
  new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = request(url, options, resolve)
    outgoing.on('error', reject)
    outgoing.end(body)
  })

/** The body of a response, refused beyond `maxBytes`. */
const readCapped = async (response: IncomingMessage, maxBytes: number) => {
  const length = Number(response.headers['content-length'])
  if (length > maxBytes) {
    response.destroy()
    throw new TypeError('safeFetch: the response is too large.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    const bytes = chunk as Buffer
    size += bytes.byteLength
    if (size > maxBytes) {
      response.destroy()
      throw new TypeError('safeFetch: the response is too large.')
    }
    chunks.push(bytes)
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
 * The host is resolved once: the connection goes to the address checked
 * (a `lookup` answering it), so a DNS server answering a public address
 * first and a private one next (DNS rebinding) reaches the public one.
 * The URL keeps the host name: TLS checks the certificate of that name
 * (SNI), and the `Host` header names it.
 */
export const createSafeFetch = ({
  resolve = resolveWithDns,
  request = httpsRequest,
  timeoutMs = 5000,
  maxBytes = 1024 * 1024,
}: SafeFetchOptions = {}): typeof fetch => {
  const safeFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const outgoing = new Request(input, init)
    const url = new URL(outgoing.url)
    if (url.protocol !== 'https:') {
      throw new TypeError('safeFetch: only https URLs are allowed.')
    }
    // `[::1]` is the hostname of an IPv6 literal.
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
    const addresses =
      isIP(host) === 0 ? await resolve(host) : [{ address: host }]
    const [checked] = addresses
    if (
      !checked ||
      !addresses.every(({ address }) => isPublicAddress(address))
    ) {
      throw new TypeError(`safeFetch: ${url.host} is not a public host.`)
    }

    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeout])
      : timeout
    const body = outgoing.body
      ? Buffer.from(await outgoing.arrayBuffer())
      : undefined
    const response = await send(
      request,
      url,
      {
        method: outgoing.method,
        headers: { ...Object.fromEntries(outgoing.headers), host: url.host },
        lookup: pinnedLookup(checked.address),
        ...(isIP(host) === 0 && { servername: host }),
        // A connection of its own: no socket of the pool, opened to
        // another address, is reused.
        agent: false,
        signal,
      },
      body
    )
    const status = response.statusCode ?? 0
    if (status >= 300 && status < 400) {
      response.destroy()
      throw new TypeError(`safeFetch: ${url.host} answered a redirect.`)
    }
    const content = await readCapped(response, maxBytes)
    const headers = new Headers()
    for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
      headers.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!)
    }
    return new Response(content.byteLength > 0 ? content : null, {
      status,
      statusText: response.statusMessage ?? '',
      headers,
    })
  }
  return safeFetch
}
