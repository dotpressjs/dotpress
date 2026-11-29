import type { AuthCookieOptions, ResolvedCookieOptions } from '../types.js'

export const DEFAULT_COOKIE_SETTINGS: ResolvedCookieOptions = {
  enabled: false,
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
  refreshTokenPath: '/auth',
  refreshTokenSameSite: 'strict',
  trustedOrigins: [],
  accessTokenName: 'dotpress_access_token',
  refreshTokenName: 'dotpress_refresh_token',
  trustedDeviceName: 'dotpress_trusted_device',
  accessTokenInCookie: false,
  domain: undefined,
}

/**
 * Name of a cookie. Like Auth.js, the default names get the strongest
 * prefix the attributes allow: `__Host-` (secure, no domain, path `/`)
 * cannot be overwritten by a subdomain or an insecure page; `__Secure-`
 * (secure) cannot be overwritten by an insecure page.
 */
const cookieName = (
  setting: 'accessTokenName' | 'refreshTokenName' | 'trustedDeviceName',
  name: string | undefined,
  base: string,
  attributes: { secure: boolean; domain: string | undefined; path: string }
) => {
  const { secure, domain, path } = attributes
  const hostAllowed = secure && domain === undefined && path === '/'
  if (name === undefined) {
    if (!secure) return base
    return hostAllowed ? `__Host-${base}` : `__Secure-${base}`
  }

  // Browsers silently reject a prefixed cookie without its requirements.
  const lowerName = name.toLowerCase()
  if (lowerName.startsWith('__host-') && !hostAllowed) {
    throw new TypeError(
      `createAuth(): cookies.${setting}: a __Host- cookie must be secure, without domain, and with path "/".`
    )
  }
  if (lowerName.startsWith('__secure-') && !secure) {
    throw new TypeError(
      `createAuth(): cookies.${setting}: a __Secure- cookie must be secure.`
    )
  }
  return name
}

export const resolveCookies = (
  settings: AuthCookieOptions = {}
): ResolvedCookieOptions => {
  const merged: ResolvedCookieOptions = { ...DEFAULT_COOKIE_SETTINGS }
  for (const [key, value] of Object.entries(settings)) {
    // An explicit `undefined` keeps the default.
    if (value !== undefined) Object.assign(merged, { [key]: value })
  }
  for (const key of ['path', 'refreshTokenPath'] as const) {
    if (!merged[key].startsWith('/')) {
      throw new TypeError(`createAuth(): cookies.${key} must start with "/".`)
    }
  }
  const { secure, domain } = merged

  return {
    ...merged,
    refreshTokenSameSite:
      settings.refreshTokenSameSite ??
      (settings.sameSite === 'none' ? 'none' : 'strict'),
    accessTokenName: cookieName(
      'accessTokenName',
      settings.accessTokenName,
      'dotpress_access_token',
      { secure, domain, path: merged.path }
    ),
    refreshTokenName: cookieName(
      'refreshTokenName',
      settings.refreshTokenName,
      'dotpress_refresh_token',
      { secure, domain, path: merged.refreshTokenPath }
    ),
    trustedDeviceName: cookieName(
      'trustedDeviceName',
      settings.trustedDeviceName,
      'dotpress_trusted_device',
      { secure, domain, path: merged.refreshTokenPath }
    ),
  }
}
