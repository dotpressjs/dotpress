import type { RunWithMessages } from '../accounts/shared.js'
import type {
  StoredVerificationToken,
  VerificationPurpose,
} from '../accounts/types.js'
import { AuthError } from '../core/errors.js'
import type { RecordEvent, RunStep } from '../core/events.js'
import type {
  FirstFactor,
  SecondFactorCheck,
  SecondFactorGate,
} from '../core/flow.js'
import {
  randomCode,
  randomToken,
  sha256,
  type SecretBox,
} from '../core/secrets.js'
import type {
  AmrValue,
  AuthAccount,
  AuthMethod,
  DataProvider,
  RequestMeta,
  ResolvedAuthOptions,
} from '../types.js'
import { verifyTotp } from './totp.js'
import type {
  MfaChallenge,
  MfaChallengeFactor,
  MfaFactor,
  MfaMethod,
  MfaStore,
  ResolvedMfaOptions,
} from './types.js'
import type { PasskeyAssertions } from '../passkeys/service.js'
import type { WebAuthnJson } from '../passkeys/types.js'

/** Id of the code by email of a user without factor (`mfa.required`). */
export const ACCOUNT_EMAIL_FACTOR = 'account-email'

/** Recovery codes are compared without case, spaces and dashes. */
export const normalizeRecoveryCode = (code: string) =>
  code.toLowerCase().replace(/[^0-9a-z]/g, '')

const AMR: Readonly<Record<Exclude<MfaMethod, 'passkey'>, AmrValue>> = {
  totp: 'otp',
  recovery_code: 'otp',
  email: 'email',
  sms: 'sms',
}

/** `a***@example.com` */
const maskEmail = (email: string) => {
  const [name = '', domain = ''] = email.split('@')
  return `${name.slice(0, 1)}***@${domain}`
}

/** `•••• 42` */
const maskPhone = (phone: string) => `•••• ${phone.slice(-2)}`

/** A code sent by email or SMS, kept hashed in its token. */
interface PendingCode {
  hash: string
  factorId: string
  expiresAt: string
}

/** A code to check against the factors of a user. */
export interface CodeInput {
  userId: string
  method: MfaMethod
  factorId: string | undefined
  code: string
  /** Passkey response, for `method: 'passkey'`. */
  response?: unknown
  /** Token holding the code sent by email or SMS. */
  token: { id: string; payload: Record<string, unknown> } | undefined
}

/** What the services of the second factors share. */
export interface MfaKit {
  readonly settings: ResolvedAuthOptions
  readonly mfa: ResolvedMfaOptions
  readonly run: RunStep
  readonly runWithMessages: RunWithMessages
  readonly secrets: SecretBox | undefined
  /** Passkeys as second factor, with `passkeys`. */
  readonly passkeys: PasskeyAssertions | undefined
}

export const verifiedFactors = (factors: readonly MfaFactor[]) =>
  factors.filter((factor) => factor.verifiedAt !== null)

/** Whether the settings still offer a factor of this type. */
const isOffered = (mfa: ResolvedMfaOptions, factor: MfaFactor) =>
  mfa[factor.type] !== undefined

/** Stores a token of a code: the challenge of a login, or a step-up. */
export const createCodeToken = async (
  provider: DataProvider,
  input: {
    purpose: VerificationPurpose
    userId: string
    scope: string
    payload: Record<string, unknown>
    ttl: number
    maxAttempts: number
  }
) => {
  const token = randomToken()
  const expiresAt = new Date(Date.now() + input.ttl * 1000)
  const { id } = await provider.tokens!.create({
    purpose: input.purpose,
    tokenHash: await sha256(token),
    userId: input.userId,
    identifier: null,
    scope: input.scope,
    payload: input.payload,
    expiresAt,
    maxAttempts: input.maxAttempts,
  })
  return { id, token, expiresAt }
}

const codeHash = (tokenId: string, code: string) => sha256(`${tokenId}:${code}`)

/** A code sent by email or SMS for a token. */
export interface SendCodeInput {
  token: { id: string; payload: Record<string, unknown>; expiresAt: Date }
  userId: string
  /** A verified email or SMS factor; the primary one when omitted. */
  factorId: string | undefined
  /** Accepts `account-email` (challenge of a user without factor). */
  accountEmail: boolean
  purpose: 'login' | 'step_up' | 'enrollment'
  meta: RequestMeta | undefined
  locale: string | undefined
  /** Where the code goes, for a factor being enrolled. */
  target?: { channel: 'email' | 'sms'; to: string; factorId: string }
}

/** The second factor machinery shared by the MFA services. */
export interface MfaEngine {
  readonly gate: SecondFactorGate
  sendCode(input: SendCodeInput): Promise<{ factorId: string; expiresAt: Date }>
  checkCode(
    input: CodeInput,
    record: RecordEvent
  ): Promise<
    { amr: readonly AmrValue[]; factorId: string | undefined } | undefined
  >
  /** A valid challenge of a login, or `INVALID_MFA_CHALLENGE`. */
  findChallenge(
    challengeToken: string
  ): Promise<StoredVerificationToken & { userId: string }>
  /** The first factor of a challenge, with the `amr` of its second one. */
  factorOf(
    payload: Record<string, unknown>,
    userId: string,
    amr: readonly AmrValue[]
  ): FirstFactor
  /**
   * Options for a passkey of the user of a token, whose payload keeps the
   * challenge. Throws `PASSKEY_NOT_FOUND` for a user without passkey.
   */
  passkeyOptions(token: {
    id: string
    userId: string
    payload: Record<string, unknown>
  }): Promise<WebAuthnJson>
  store(): MfaStore
}

export const createMfaEngine = (kit: MfaKit): MfaEngine => {
  const { settings, mfa, run, runWithMessages, secrets } = kit
  const store = () => settings.dataProvider.mfa!

  /** Where a code goes: the address of the account, or the phone number. */
  const codeTarget = async (
    userId: string,
    factorId: string | undefined,
    options: { accountEmail: boolean }
  ): Promise<{
    channel: 'email' | 'sms'
    to: string
    factorId: string
  }> => {
    // A challenge without factor offers the address of the account only.
    if (options.accountEmail) {
      const account = await settings.dataProvider.users!.findAccount!(userId)
      if (
        (factorId === undefined || factorId === ACCOUNT_EMAIL_FACTOR) &&
        account?.email &&
        account.emailVerified
      ) {
        return {
          channel: 'email',
          to: account.email,
          factorId: ACCOUNT_EMAIL_FACTOR,
        }
      }
      throw new AuthError('MFA_FACTOR_NOT_FOUND')
    }
    const factors = verifiedFactors(await store().listFactors(userId)).filter(
      (factor) =>
        (factor.type === 'email' || factor.type === 'sms') &&
        isOffered(mfa, factor)
    )
    const factor =
      factorId === undefined
        ? (factors.find((item) => item.primary) ?? factors[0])
        : factors.find((item) => item.id === factorId)
    if (!factor) throw new AuthError('MFA_FACTOR_NOT_FOUND')
    if (factor.type === 'sms') {
      return { channel: 'sms', to: factor.phoneNumber!, factorId: factor.id }
    }
    const account = await settings.dataProvider.users!.findAccount!(userId)
    if (!account?.email || !account.emailVerified) {
      throw new AuthError('EMAIL_NOT_VERIFIED')
    }
    return { channel: 'email', to: account.email, factorId: factor.id }
  }

  /**
   * Sends a code by email or SMS for a token (a challenge, a step-up),
   * and keeps its hash in the token: a new code replaces the previous one.
   */
  const sendCode = async (input: SendCodeInput) => {
    const target =
      input.target ??
      (await codeTarget(input.userId, input.factorId, {
        accountEmail: input.accountEmail,
      }))
    const ttl = (target.channel === 'sms' ? mfa.sms : mfa.email)?.ttl
    if (ttl === undefined) throw new AuthError('MFA_FACTOR_NOT_FOUND')
    const code = randomCode(6)
    const expiresAt = new Date(
      Math.min(Date.now() + ttl * 1000, input.token.expiresAt.getTime())
    )
    const pending: PendingCode = {
      hash: await codeHash(input.token.id, code),
      factorId: target.factorId,
      expiresAt: expiresAt.toISOString(),
    }
    await runWithMessages(
      { meta: input.meta, locale: input.locale },
      async (provider, _record, outbox) => {
        await provider.tokens!.update!(input.token.id, {
          ...input.token.payload,
          code: pending,
        })
        await outbox.add({
          type: 'mfa_code',
          channel: target.channel,
          to: target.to,
          userId: input.userId,
          code,
          purpose: input.purpose,
          expiresAt,
        })
      }
    )
    return { factorId: target.factorId, expiresAt }
  }

  /**
   * Checks a code or a passkey of a second factor. Returns its `amr`, or
   * `undefined` for a wrong code. A TOTP code and a recovery code are
   * accepted once.
   */
  const checkCode = async (
    input: CodeInput,
    record: RecordEvent
  ): Promise<
    { amr: readonly AmrValue[]; factorId: string | undefined } | undefined
  > => {
    const { userId, method, code } = input
    if (method === 'passkey') {
      const challenge = input.token?.payload.passkey
      if (!kit.passkeys || typeof challenge !== 'string') return undefined
      try {
        const { passkey, amr } = await kit.passkeys.verify({
          response: input.response,
          challenge,
          userId,
          meta: undefined,
        })
        return { amr, factorId: passkey.id }
      } catch (error) {
        if (
          error instanceof AuthError &&
          error.code === 'PASSKEY_VERIFICATION_FAILED'
        ) {
          return undefined
        }
        throw error
      }
    }
    if (typeof code !== 'string' || code === '') return undefined

    if (method === 'recovery_code') {
      if (!mfa.recoveryCodes || !secrets) return undefined
      const hashes = await secrets.lookupHashes(normalizeRecoveryCode(code))
      const used = await store().useRecoveryCode(userId, hashes, new Date())
      if (!used) return undefined
      await record({
        type: 'mfa.recovery_code_used',
        userId,
        remaining: used.remaining,
      })
      return { amr: [AMR.recovery_code], factorId: undefined }
    }

    if (method === 'totp') {
      if (!mfa.totp || !secrets) return undefined
      const factors = verifiedFactors(await store().listFactors(userId)).filter(
        (factor) => factor.type === 'totp'
      )
      const candidates =
        input.factorId === undefined
          ? factors
          : factors.filter((factor) => factor.id === input.factorId)
      for (const factor of candidates) {
        const secret = factor.secret && (await secrets.open(factor.secret))
        if (!secret) continue
        const step = await verifyTotp(secret, code, mfa.totp)
        if (step === undefined) continue
        const fresh = await store().touchFactor(factor.id, {
          lastUsedAt: new Date(),
          lastUsedStep: step,
        })
        return fresh ? { amr: [AMR.totp], factorId: factor.id } : undefined
      }
      return undefined
    }

    const pending = input.token?.payload.code as PendingCode | undefined
    if (
      !pending ||
      (input.factorId !== undefined && pending.factorId !== input.factorId) ||
      Date.parse(pending.expiresAt) <= Date.now() ||
      (input.token && pending.hash !== (await codeHash(input.token.id, code)))
    ) {
      return undefined
    }
    const factor =
      pending.factorId === ACCOUNT_EMAIL_FACTOR
        ? undefined
        : (await store().listFactors(userId)).find(
            (item) => item.id === pending.factorId
          )
    if (pending.factorId !== ACCOUNT_EMAIL_FACTOR && factor?.type !== method) {
      return undefined
    }
    if (pending.factorId === ACCOUNT_EMAIL_FACTOR && method !== 'email') {
      return undefined
    }
    if (factor) {
      await store().touchFactor(factor.id, { lastUsedAt: new Date() })
    }
    return { amr: [AMR[method]], factorId: pending.factorId }
  }

  /** The factors a challenge offers, without their secrets. */
  const challengeFactors = async (
    factors: readonly MfaFactor[],
    account: AuthAccount | undefined,
    accountEmail: boolean
  ): Promise<MfaChallengeFactor[]> => {
    if (accountEmail) {
      return [
        {
          id: ACCOUNT_EMAIL_FACTOR,
          type: 'email',
          label: null,
          primary: true,
          hint: account?.email && maskEmail(account.email),
        },
      ]
    }
    return factors.map((factor) => ({
      id: factor.id,
      type: factor.type,
      label: factor.label,
      primary: factor.primary,
      hint:
        factor.type === 'sms' && factor.phoneNumber
          ? maskPhone(factor.phoneNumber)
          : factor.type === 'email' && account?.email
            ? maskEmail(account.email)
            : undefined,
    }))
  }

  const isRequired = async (input: SecondFactorCheck, enrolled: boolean) => {
    if (input.requested) return true
    const { required } = mfa
    if (required === 'when_enrolled') return enrolled
    if (required === 'always') return true
    return required({
      userId: input.factor.userId,
      account: input.account,
      status: input.status,
    })
  }

  /** Passkeys of a user, when the passkeys are on. */
  const passkeysOf = async (userId: string) =>
    kit.passkeys && settings.dataProvider.passkeys
      ? settings.dataProvider.passkeys.list(userId)
      : []

  const gate: SecondFactorGate = {
    async check(input) {
      const { factor, account, meta } = input
      // A first factor that already counts as multi-factor.
      if (factor.amr.includes('mfa')) return undefined
      const userId = factor.userId
      const factors = verifiedFactors(await store().listFactors(userId)).filter(
        (item) => isOffered(mfa, item)
      )
      const passkeys = await passkeysOf(userId)
      const enrolled = factors.length > 0 || passkeys.length > 0
      if (!(await isRequired(input, enrolled))) return undefined

      const devices = settings.dataProvider.trustedDevices
      if (input.trustedDeviceToken && mfa.trustedDevices && devices) {
        const device = await devices.findValid({
          userId,
          tokenHash: await sha256(input.trustedDeviceToken),
          at: new Date(),
        })
        if (device) return undefined
      }

      const accountEmail =
        factors.length === 0 &&
        passkeys.length === 0 &&
        mfa.email !== undefined &&
        account?.emailVerified === true &&
        account.email !== undefined
      if (factors.length === 0 && passkeys.length === 0 && !accountEmail) {
        throw new AuthError('MFA_ENROLLMENT_REQUIRED')
      }
      const recoveryCode =
        mfa.recoveryCodes !== undefined &&
        (factors.length > 0 || passkeys.length > 0) &&
        (await store().countRecoveryCodes(userId)) > 0

      const created = await run({ meta }, async (provider, record) => {
        const token = await createCodeToken(provider, {
          purpose: 'mfa_challenge',
          userId,
          // Each login its own challenge: the parallel logins of a user
          // keep theirs.
          scope: `login:${crypto.randomUUID()}`,
          payload: {
            first: {
              method: factor.method,
              amr: [...factor.amr],
              clientId: factor.clientId,
              username: factor.username,
            },
            accountEmail,
          },
          ttl: mfa.challenge.ttl,
          maxAttempts: mfa.challenge.maxAttempts,
        })
        await record({ type: 'mfa.challenge_created', userId, kind: 'login' })
        return token
      })
      return {
        challengeToken: created.token,
        expiresAt: created.expiresAt,
        factors: await challengeFactors(factors, account, accountEmail),
        passkey: passkeys.length > 0,
        recoveryCode,
      } satisfies MfaChallenge
    },
  }

  /**
   * Options for a passkey of the user, as the second factor of a token
   * (login challenge or step-up): the token keeps the challenge.
   */
  const passkeyOptions = async (token: {
    id: string
    userId: string
    payload: Record<string, unknown>
  }) => {
    if (!kit.passkeys || (await passkeysOf(token.userId)).length === 0) {
      throw new AuthError('PASSKEY_NOT_FOUND')
    }
    const challenge = randomToken()
    await settings.dataProvider.tokens!.update!(token.id, {
      ...token.payload,
      passkey: challenge,
    })
    return kit.passkeys.options({ challenge, userId: token.userId })
  }

  /** A valid challenge of a login, or `INVALID_MFA_CHALLENGE`. */
  const findChallenge = async (challengeToken: string) => {
    const stored =
      typeof challengeToken === 'string' && challengeToken !== ''
        ? await settings.dataProvider.tokens!.find({
            tokenHash: await sha256(challengeToken),
            purpose: 'mfa_challenge',
            at: new Date(),
          })
        : undefined
    if (!stored?.userId || !stored.scope?.startsWith('login:')) {
      throw new AuthError('INVALID_MFA_CHALLENGE')
    }
    return stored as typeof stored & { userId: string }
  }

  /** The first factor of a challenge, and the `amr` of its second one. */
  const factorOf = (
    payload: Record<string, unknown>,
    userId: string,
    amr: readonly AmrValue[]
  ): FirstFactor => {
    const first = (payload.first ?? {}) as {
      method?: AuthMethod
      amr?: AmrValue[]
      clientId?: string
      username?: string
    }
    return {
      userId,
      username: first.username,
      clientId: first.clientId,
      method: first.method ?? 'password',
      amr: [...new Set([...(first.amr ?? []), ...amr, 'mfa' as const])],
    }
  }

  return {
    gate,
    sendCode,
    checkCode,
    findChallenge,
    factorOf,
    passkeyOptions,
    store,
  }
}
