import { BlockList, isIP } from 'node:net'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

/** An IPv4 address mapped in IPv6 (`::ffff:10.0.0.1`), as its IPv4 address. */
const unmapIPv4 = (address: string) => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  return mapped?.[1] ?? address
}

const familyOf = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4')

// A prefix length: a decimal integer without sign, spaces or leading zero.
const PREFIX = /^(0|[1-9]\d{0,2})$/

/** A list of addresses and CIDR ranges, like `['10.0.0.0/8', '::1']`. */
const addressListOf = (entries: readonly string[]) => {
  const list = new BlockList()
  for (const entry of entries) {
    const [address = '', prefix, ...rest] = entry.split('/')
    const version = isIP(address)
    const bits = Number(prefix)
    if (
      version === 0 ||
      rest.length > 0 ||
      (prefix !== undefined &&
        !(PREFIX.test(prefix) && bits <= (version === 6 ? 128 : 32)))
    ) {
      throw new Error(
        `TRUSTED_PROXIES: "${entry}" is neither an IP address nor a CIDR range (like 10.0.0.0/8, prefix 0 to 32, or fd00::/8, prefix 0 to 128).`
      )
    }
    if (prefix === undefined) list.addAddress(address, familyOf(address))
    else list.addSubnet(address, bits, familyOf(address))
  }
  return list
}

/** The eight 16-bit groups of an IPv6 address. */
const ipv6Groups = (address: string): number[] => {
  // The zone of a link-local address (`fe80::1%eth0`) is not part of it.
  let text = address.split('%')[0] ?? ''
  // A trailing IPv4 part (`64:ff9b::192.0.2.1`) is two groups.
  const ipv4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (ipv4) {
    const [a, b, c, d] = ipv4.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
    ]
    text = `${text.slice(0, ipv4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const groupsOf = (part: string | undefined) =>
    part ? part.split(':').map((group) => Number.parseInt(group, 16)) : []
  const [head, tail] = text.split('::')
  const start = groupsOf(head)
  const end = groupsOf(tail)
  return [
    ...start,
    ...Array<number>(8 - start.length - end.length).fill(0),
    ...end,
  ]
}

/**
 * The key of a client in the IP rate limits: its IPv4 address, or the /64
 * network of its IPv6 address. An ISP gives a whole /64 (or more) to one
 * customer, who could otherwise use a new address for each try.
 */
export const rateLimitKeyOf = (address: string) =>
  isIP(address) === 6
    ? `${ipv6Groups(address)
        .slice(0, 4)
        .map((group) => group.toString(16))
        .join(':')}::/64`
    : address

/**
 * The client address of a request: the address of the connection, unless
 * it is a trusted proxy. Then `X-Forwarded-For` is read from its end (the
 * entry of the nearest proxy): the first address that is not a trusted
 * proxy is the client. The entries before it come from the client, which
 * may forge them: they are never read.
 */
export const createClientIpResolver = (trustedProxies: readonly string[]) => {
  const trusted = addressListOf(trustedProxies)
  const isTrusted = (address: string) =>
    isIP(address) !== 0 && trusted.check(address, familyOf(address))

  return (
    remoteAddress: string | undefined,
    forwardedFor: string | undefined
  ): string | undefined => {
    if (remoteAddress === undefined) return undefined
    let client = unmapIPv4(remoteAddress)
    if (!isTrusted(client)) return client
    const hops = (forwardedFor ?? '').split(',').reverse()
    for (const entry of hops) {
      const hop = unmapIPv4(entry.trim())
      // A malformed entry ends the chain: the last trusted hop is kept.
      if (isIP(hop) === 0) return client
      client = hop
      if (!isTrusted(hop)) return hop
    }
    return client
  }
}

/**
 * `getIp` of `honoAdapter()` on Node.js: the client behind the
 * `trustedProxies`, as its IPv4 address or its IPv6 /64 network
 * (`rateLimitKeyOf()`). The IP rate limits count it, and the session
 * records keep it.
 */
export const nodeClientIp = (trustedProxies: readonly string[]) => {
  const resolve = createClientIpResolver(trustedProxies)
  return (c: Context) => {
    const address = resolve(
      getConnInfo(c).remote.address,
      c.req.header('x-forwarded-for')
    )
    return address === undefined ? undefined : rateLimitKeyOf(address)
  }
}
