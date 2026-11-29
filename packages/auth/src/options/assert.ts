import { parseDuration } from '@dotpress/core'

/** A duration option, in whole seconds, at least `min`. */
export const wholeSeconds = (
  label: string,
  value: unknown,
  min: number,
  fn = 'createAuth()'
) => {
  const result = Math.round(parseDuration(value, `${fn}: ${label}`) / 1000)
  if (result < min) {
    throw new RangeError(
      `${fn}: ${label} must be at least ${min} second${min === 1 ? '' : 's'}.`
    )
  }
  return result
}

/** Throws a `TypeError` for an unknown key of `options`. */
export const assertKnown = (
  options: unknown,
  known: readonly string[],
  prefix = ''
): void => {
  if (options === undefined) return
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(
      `createAuth(): ${prefix ? prefix.slice(0, -1) : 'options'} must be an object.`
    )
  }
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) {
      throw new TypeError(`createAuth(): unknown option "${prefix}${key}".`)
    }
  }
}
