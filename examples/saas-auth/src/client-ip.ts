import { BlockList, isIP } from 'node:net'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

/** An IPv4 address mapped in IPv6 (`::ffff:10.0.0.1`), as its IPv4 address. */
const unmapIPv4 = (address: string) => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  return mapped?.[1] ?? address
}

const familyOf = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4')

/** A list of addresses and CIDR ranges, like `['10.0.0.0/8', '::1']`. */
const addressListOf = (entries: readonly string[]) => {
  const list = new BlockList()
  for (const entry of entries) {
    const [address = '', prefix] = entry.split('/')
    const bits = Number(prefix)
    if (
      isIP(address) === 0 ||
      (prefix !== undefined && !(Number.isInteger(bits) && bits >= 0))
    ) {
      throw new Error(
        `TRUSTED_PROXIES: "${entry}" is neither an IP address nor a CIDR range.`
      )
    }
    if (prefix === undefined) list.addAddress(address, familyOf(address))
    else list.addSubnet(address, bits, familyOf(address))
  }
  return list
}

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
 * `getIp` of `honoAdapter()` on Node.js: the client address behind the
 * `trustedProxies`, for the IP rate limits and the session records.
 */
export const nodeClientIp = (trustedProxies: readonly string[]) => {
  const resolve = createClientIpResolver(trustedProxies)
  return (c: Context) =>
    resolve(getConnInfo(c).remote.address, c.req.header('x-forwarded-for'))
}
