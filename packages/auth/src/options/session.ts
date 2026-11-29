import type {
  ResolvedSessionOptions,
  ResolvedSessionSettings,
  SessionOptions,
  SessionSettings,
} from '../types.js'
import { assertKnown, wholeSeconds } from './assert.js'

const DEFAULT_IDLE_TIMEOUT = 14 * 24 * 60 * 60
const DEFAULT_TOUCH_INTERVAL = 5 * 60

const LIFETIME_OPTIONS = [
  'idleTimeout',
  'absoluteTimeout',
] satisfies (keyof SessionOptions)[]

const SESSION_OPTIONS = [
  ...LIFETIME_OPTIONS,
  'touchInterval',
  'resolve',
  'revokeOthersRequiresRecentAuth',
] satisfies (keyof SessionSettings)[]

/** Session lifetimes in seconds; missing keys stay missing. */
export const resolveSessionLifetimes = (
  session: SessionOptions | undefined,
  name: string
): Partial<ResolvedSessionOptions> => {
  assertKnown(session, LIFETIME_OPTIONS, `${name}.`)
  const resolved: Partial<ResolvedSessionOptions> = {}
  for (const key of LIFETIME_OPTIONS) {
    if (session === undefined || !(key in session)) continue
    const value = session[key]
    // An explicit `absoluteTimeout: undefined` removes the global limit.
    resolved[key] =
      value === undefined ? undefined : wholeSeconds(`${name}.${key}`, value, 1)
  }
  return resolved
}

/** The `session` setting, with its defaults. */
export const resolveSessionSettings = (
  session: SessionSettings | undefined
): ResolvedSessionSettings => {
  assertKnown(session, SESSION_OPTIONS, 'session.')
  const { touchInterval, resolve, revokeOthersRequiresRecentAuth, ...rest } =
    session ?? {}
  const lifetimes = resolveSessionLifetimes(rest, 'session')
  if (resolve !== undefined && typeof resolve !== 'function') {
    throw new TypeError('createAuth(): session.resolve must be a function.')
  }
  if (
    revokeOthersRequiresRecentAuth !== undefined &&
    typeof revokeOthersRequiresRecentAuth !== 'boolean'
  ) {
    throw new TypeError(
      'createAuth(): session.revokeOthersRequiresRecentAuth must be a boolean.'
    )
  }
  return {
    idleTimeout: lifetimes.idleTimeout ?? DEFAULT_IDLE_TIMEOUT,
    absoluteTimeout: lifetimes.absoluteTimeout,
    touchInterval:
      touchInterval === undefined
        ? DEFAULT_TOUCH_INTERVAL
        : wholeSeconds('session.touchInterval', touchInterval, 0),
    resolve,
    revokeOthersRequiresRecentAuth: revokeOthersRequiresRecentAuth ?? true,
  }
}
