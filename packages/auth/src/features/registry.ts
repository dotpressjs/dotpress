import type { RouteGroup } from '@dotpress/core'
import type { RouteContext } from '../routes/shared.js'
import type { DataProvider, ResolvedAuthOptions } from '../types.js'
import {
  emailChangeFeature,
  emailVerificationFeature,
  handoffFeature,
  magicLinkFeature,
  passwordChangeFeature,
  passwordResetFeature,
  signUpFeature,
} from './accounts.js'
import { baseFeature } from './base.js'
import { mfaFeature } from './mfa.js'
import { oauthFeature } from './oauth.js'
import { ssoFeature } from './sso.js'
import { passkeysFeature } from './passkeys.js'
import { sessionsFeature } from './sessions.js'

/** Registers one route of a feature under the prefix of the plugin. */
export type RegisterRoute = (group: RouteGroup, context: RouteContext) => void

/**
 * A capability of the auth service. The base feature (login, tokens,
 * sessions) is always on; the others are enabled by their option of
 * `createAuth()`.
 */
export interface AuthFeature<Resolved = unknown> {
  /** Name used in the error messages: the option, or `base`. */
  readonly name: string
  /**
   * Resolved options, or `undefined` when the feature is off. Throws a
   * `TypeError` when a setting it needs is missing.
   */
  resolve(settings: ResolvedAuthOptions): Resolved | undefined
  /**
   * Methods of the data provider the feature calls, as paths from the
   * provider: `findRefreshToken`, `users.create`… `settings` gives the
   * stores the provider defines, for the methods called when they are.
   */
  stores(resolved: Resolved, settings: ResolvedAuthOptions): readonly string[]
  /** Routes of the feature, by name of their `authPlugin({ routes })` toggle. */
  readonly routes: Readonly<Record<string, RegisterRoute>>
}

/** A feature enabled by the options, with its resolved options. */
export interface EnabledFeature {
  readonly feature: AuthFeature
  readonly resolved: unknown
}

/** Every feature, in the order of their routes. */
const FEATURES: readonly AuthFeature[] = [
  baseFeature as AuthFeature,
  sessionsFeature as AuthFeature,
  signUpFeature as AuthFeature,
  emailVerificationFeature as AuthFeature,
  passwordResetFeature as AuthFeature,
  passwordChangeFeature as AuthFeature,
  emailChangeFeature as AuthFeature,
  magicLinkFeature as AuthFeature,
  handoffFeature as AuthFeature,
  mfaFeature as AuthFeature,
  passkeysFeature as AuthFeature,
  oauthFeature as AuthFeature,
  ssoFeature as AuthFeature,
]

/** Names of the routes of every feature, enabled or not. */
export const ROUTE_NAMES: ReadonlySet<string> = new Set(
  FEATURES.flatMap((feature) => Object.keys(feature.routes))
)

const hasMethod = (provider: DataProvider, path: string) => {
  let value: unknown = provider
  for (const key of path.split('.')) {
    if (typeof value !== 'object' || value === null) return false
    value = (value as Record<string, unknown>)[key]
  }
  return typeof value === 'function'
}

/**
 * The features enabled by the options. Throws a `TypeError` naming the
 * methods of the data provider that an enabled feature needs and lacks.
 */
export const resolveFeatures = (
  settings: ResolvedAuthOptions
): readonly EnabledFeature[] =>
  FEATURES.flatMap((feature) => {
    const provider: DataProvider = settings.dataProvider
    const resolved = feature.resolve(settings)
    if (resolved === undefined) return []

    const missing = feature
      .stores(resolved, settings)
      .filter((path) => !hasMethod(provider, path))
    if (missing.length > 0) {
      const methods = missing.map((path) => `dataProvider.${path}()`).join(', ')
      const subject =
        feature.name === 'base' ? 'the auth service' : feature.name
      throw new TypeError(`createAuth(): ${subject} requires ${methods}.`)
    }
    return [{ feature, resolved }]
  })
