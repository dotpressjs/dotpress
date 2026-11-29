import { SmsSendError } from '../errors.js'
import { checkKeys } from '../message.js'

/** Options shared by the providers based on an HTTP API. */
export interface HttpProviderOptions {
  /** Base URL of the API (region, proxy, tests). */
  baseUrl?: string | undefined
  /** `fetch` implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch | undefined
}

/**
 * Checks the options of an HTTP provider: unknown options, required
 * strings, optional strings, `baseUrl` and `fetch`. `others` are accepted,
 * checked by the provider. Throws a `TypeError` prefixed with `label`,
 * like `createTwilioProvider()`.
 */
export const checkHttpOptions = <K extends string, O extends string = never>(
  label: string,
  options: unknown,
  required: readonly K[],
  defaultBaseUrl: string,
  optional: readonly O[] = [],
  others: readonly string[] = []
) => {
  const values = checkKeys(
    label,
    options,
    new Set<string>([...required, ...optional, ...others, 'baseUrl', 'fetch'])
  )
  for (const key of required) {
    const value = values[key]
    if (typeof value !== 'string' || value === '') {
      throw new TypeError(`${label}: ${key} must be a non-empty string.`)
    }
  }
  for (const key of optional) {
    const value = values[key]
    if (value !== undefined && (typeof value !== 'string' || value === '')) {
      throw new TypeError(`${label}: ${key} must be a non-empty string.`)
    }
  }
  const { baseUrl = defaultBaseUrl, fetch: fetchFn = globalThis.fetch } = values
  if (typeof baseUrl !== 'string' || !/^https?:\/\/[^/]/.test(baseUrl)) {
    throw new TypeError(`${label}: baseUrl must be an http(s) URL.`)
  }
  if (typeof fetchFn !== 'function') {
    throw new TypeError(`${label}: fetch must be a function.`)
  }
  return {
    values: values as Record<K, string> &
      Partial<Record<O, string>> &
      Record<string, unknown>,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    fetch: fetchFn as typeof fetch,
  }
}

/** JSON body of a response, or undefined (no body, not JSON). */
export const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text().catch(() => '')
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * Send error of an API response: its status, and the message of the API
 * (`detail`) or the status text.
 */
export const responseError = (
  provider: string,
  response: Response,
  detail: string | undefined
) =>
  new SmsSendError(
    provider,
    `${response.status} ${detail ?? response.statusText}`.trim(),
    { status: response.status }
  )

/** Property of a JSON value, if any. */
const propertyOf = (value: unknown, key: string) =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined

/** String property of a JSON value, if any. */
export const stringOf = (value: unknown, key: string) => {
  const property = propertyOf(value, key)
  return typeof property === 'string' && property !== '' ? property : undefined
}

/** String or number property of a JSON value, as a string, if any. */
export const idOf = (value: unknown, key: string) => {
  const property = propertyOf(value, key)
  return typeof property === 'number' ? String(property) : stringOf(value, key)
}

/** `code: detail`, or the one that is set. */
export const withCode = (
  code: string | number | undefined,
  detail: string | undefined
) => (code !== undefined && detail ? `${code}: ${detail}` : detail)
