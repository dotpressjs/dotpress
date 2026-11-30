import type {
  EmailChangeOptions,
  EmailVerificationOptions,
  HandoffOptions,
  LinksOptions,
  LinkType,
  MagicLinkOptions,
  MessageChannel,
  MessagesOptions,
  PasswordResetOptions,
  RedirectsOptions,
  ResolvedEmailChangeOptions,
  ResolvedEmailVerificationOptions,
  ResolvedHandoffOptions,
  ResolvedMagicLinkOptions,
  ResolvedMessagesOptions,
  ResolvedPasswordResetOptions,
  ResolvedSignUpOptions,
  SignUpOptions,
} from '../accounts/types.js'
import { assertKnown, wholeSeconds } from './assert.js'

const LINK_TYPES = [
  'email_verification',
  'password_reset',
  'email_change',
  'magic_link',
] satisfies LinkType[]

const isUrl = (value: unknown, check: (url: URL) => boolean) => {
  try {
    return typeof value === 'string' && check(new URL(value))
  } catch {
    return false
  }
}

const isHttp = (url: URL) =>
  url.protocol === 'https:' || url.protocol === 'http:'

const optionalBoolean = (
  label: string,
  value: unknown,
  fallback: boolean
): boolean => {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new TypeError(`createAuth(): ${label} must be a boolean.`)
  }
  return value
}

/** A feature option: `false`/`undefined` (off), `true`, or an object. */
const featureOptions = <T extends object>(
  name: string,
  value: T | boolean | undefined,
  known: readonly (keyof T & string)[]
): Partial<T> | undefined => {
  if (value === undefined || value === false) return undefined
  if (value === true) return {}
  assertKnown(value, known, `${name}.`)
  return value
}

const MESSAGE_CHANNELS: readonly MessageChannel[] = ['email', 'sms']

export const resolveMessages = (
  input: MessagesOptions | undefined
): ResolvedMessagesOptions | undefined => {
  if (input === undefined) return undefined
  assertKnown(input, ['send', 'timing', 'channels'], 'messages.')
  if (typeof input.send !== 'function') {
    throw new TypeError('createAuth(): messages.send must be a function.')
  }
  const timing = input.timing ?? 'after_commit'
  if (timing !== 'after_commit' && timing !== 'in_transaction') {
    throw new TypeError(
      'createAuth(): messages.timing must be "after_commit" or "in_transaction".'
    )
  }
  const channels = input.channels ?? MESSAGE_CHANNELS
  if (
    !Array.isArray(channels) ||
    channels.length === 0 ||
    channels.some((channel) => !MESSAGE_CHANNELS.includes(channel))
  ) {
    throw new TypeError(
      'createAuth(): messages.channels must be a non-empty list of "email" and "sms".'
    )
  }
  return { send: input.send, timing, channels: [...new Set(channels)] }
}

export const resolveLinks = (
  input: LinksOptions | undefined
): LinksOptions | undefined => {
  if (input === undefined) return undefined
  assertKnown(input, ['baseUrl', 'paths', 'build'], 'links.')
  assertKnown(input.paths, LINK_TYPES, 'links.paths.')
  if (input.build !== undefined && typeof input.build !== 'function') {
    throw new TypeError('createAuth(): links.build must be a function.')
  }
  if (input.build === undefined && input.baseUrl === undefined) {
    throw new TypeError('createAuth(): links needs a baseUrl or a build().')
  }
  if (input.baseUrl !== undefined && !isUrl(input.baseUrl, isHttp)) {
    throw new TypeError(
      'createAuth(): links.baseUrl must be an http or https URL, such as https://app.example.com.'
    )
  }
  for (const [type, path] of Object.entries(input.paths ?? {})) {
    if (typeof path !== 'string' || !path.startsWith('/')) {
      throw new TypeError(
        `createAuth(): links.paths.${type} must be a path starting with "/".`
      )
    }
  }
  return input
}

export const resolveRedirects = (
  input: RedirectsOptions | undefined
): readonly URL[] => {
  if (input === undefined) return []
  assertKnown(input, ['allowed'], 'redirects.')
  if (!Array.isArray(input.allowed)) {
    throw new TypeError(
      'createAuth(): redirects.allowed must be a list of URLs.'
    )
  }
  return input.allowed.map((value: unknown) => {
    if (
      !isUrl(
        value,
        (url) => isHttp(url) && url.search === '' && url.hash === ''
      )
    ) {
      throw new TypeError(
        `createAuth(): redirects.allowed: ${JSON.stringify(value)} is not an http or https URL without query or fragment.`
      )
    }
    return new URL(value as string)
  })
}

export const resolveSignUp = (
  input: SignUpOptions | boolean | undefined,
  emailVerification: ResolvedEmailVerificationOptions | undefined
): ResolvedSignUpOptions | undefined => {
  const options = featureOptions('signUp', input, [
    'mode',
    'schema',
    'autoLogin',
  ])
  if (!options) return undefined
  const mode = options.mode ?? 'open'
  if (!['open', 'invite_only', 'closed'].includes(mode)) {
    throw new TypeError(
      'createAuth(): signUp.mode must be "open", "invite_only" or "closed".'
    )
  }
  if (options.schema !== undefined && typeof options.schema !== 'function') {
    throw new TypeError(
      'createAuth(): signUp.schema must be a function of z returning the fields.'
    )
  }
  const required = emailVerification?.required ?? false
  // With a verification, the session starts once the address is proven:
  // a session opened before belongs to whoever typed the address.
  const autoLogin = optionalBoolean(
    'signUp.autoLogin',
    options.autoLogin,
    emailVerification === undefined
  )
  if (autoLogin && required) {
    throw new TypeError(
      'createAuth(): signUp.autoLogin cannot be true with emailVerification.required: the session starts once the email is verified (emailVerification.autoLogin).'
    )
  }
  return { mode, schema: options.schema, autoLogin }
}

export const resolveEmailVerification = (
  input: EmailVerificationOptions | boolean | undefined
): ResolvedEmailVerificationOptions | undefined => {
  const options = featureOptions('emailVerification', input, [
    'required',
    'ttl',
    'autoLogin',
  ])
  if (!options) return undefined
  return {
    required: optionalBoolean(
      'emailVerification.required',
      options.required,
      false
    ),
    ttl: wholeSeconds('emailVerification.ttl', options.ttl ?? '24h', 60),
    autoLogin: optionalBoolean(
      'emailVerification.autoLogin',
      options.autoLogin,
      false
    ),
  }
}

export const resolvePasswordReset = (
  input: PasswordResetOptions | boolean | undefined
): ResolvedPasswordResetOptions | undefined => {
  const options = featureOptions('passwordReset', input, [
    'ttl',
    'revokeSessions',
    'autoLogin',
  ])
  if (!options) return undefined
  return {
    ttl: wholeSeconds('passwordReset.ttl', options.ttl ?? '1h', 60),
    revokeSessions: optionalBoolean(
      'passwordReset.revokeSessions',
      options.revokeSessions,
      true
    ),
    autoLogin: optionalBoolean(
      'passwordReset.autoLogin',
      options.autoLogin,
      false
    ),
  }
}

export const resolveEmailChange = (
  input: EmailChangeOptions | boolean | undefined
): ResolvedEmailChangeOptions | undefined => {
  const options = featureOptions('emailChange', input, [
    'ttl',
    'notifyOldAddress',
    'revokeSessions',
  ])
  if (!options) return undefined
  return {
    ttl: wholeSeconds('emailChange.ttl', options.ttl ?? '1h', 60),
    notifyOldAddress: optionalBoolean(
      'emailChange.notifyOldAddress',
      options.notifyOldAddress,
      true
    ),
    revokeSessions: optionalBoolean(
      'emailChange.revokeSessions',
      options.revokeSessions,
      true
    ),
  }
}

export const resolveMagicLink = (
  input: MagicLinkOptions | boolean | undefined
): ResolvedMagicLinkOptions | undefined => {
  const options = featureOptions('magicLink', input, ['ttl', 'signUp'])
  if (!options) return undefined
  return {
    ttl: wholeSeconds('magicLink.ttl', options.ttl ?? '15m', 60),
    signUp: optionalBoolean('magicLink.signUp', options.signUp, false),
  }
}

export const resolveHandoff = (
  input: HandoffOptions | boolean | undefined
): ResolvedHandoffOptions | undefined => {
  const options = featureOptions('handoff', input, ['ttl', 'pkce'])
  if (!options) return undefined
  const pkce = options.pkce ?? 'required'
  if (pkce !== 'required' && pkce !== 'optional') {
    throw new TypeError(
      'createAuth(): handoff.pkce must be "required" or "optional".'
    )
  }
  return { ttl: wholeSeconds('handoff.ttl', options.ttl ?? '60s', 1), pkce }
}
