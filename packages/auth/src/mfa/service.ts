import { AuthError } from '../core/errors.js'
import type { RecordEvent } from '../core/events.js'
import type { AuthenticationFlow } from '../core/flow.js'
import {
  randomRecoveryCode,
  randomToken,
  sha256,
  type SecretBox,
} from '../core/secrets.js'
import { sessionClaimsOf } from '../core/sessions.js'
import type { TokenService } from '../core/tokens.js'
import type { PasskeyChallenge } from '../passkeys/service.js'
import type { WebAuthnJson } from '../passkeys/types.js'
import type { InternalPasswordService } from '../password/service.js'
import type {
  AmrValue,
  AuthSession,
  DataProvider,
  IssuedTokens,
  RequestMeta,
} from '../types.js'
import {
  createCodeToken,
  normalizeRecoveryCode,
  verifiedFactors,
  type MfaEngine,
  type MfaKit,
} from './engine.js'
import { generateTotpSecret, totpUri, verifyTotp } from './totp.js'
import type {
  MfaFactor,
  MfaFactorType,
  MfaMethod,
  TrustedDevice,
} from './types.js'

/** Pending factors older than this are ignored. */
const PENDING_FACTOR_TTL = 24 * 60 * 60 * 1000

/** A login completed by a second factor. */
export interface MfaLoginResult {
  status: 'authenticated'
  userId: string
  tokens: IssuedTokens
  /** With `rememberDevice`: skips the second factor of the next logins. */
  trustedDeviceToken: string | undefined
}

/** A factor as the API shows it: never its secret. */
export interface MfaFactorInfo {
  id: string
  type: MfaFactorType
  label: string | null
  primary: boolean
  verified: boolean
  /** Masked phone number of an SMS factor. */
  phoneNumber: string | undefined
  createdAt: Date
  lastUsedAt: Date | null
}

/** A code sent by email or SMS: `challengeToken` goes back with the code. */
export interface SentCode {
  challengeToken: string
  factorId: string
  expiresAt: Date
}

export interface MfaService {
  /** The second step of a login. */
  readonly challenge: {
    /** Sends a code by email or SMS for a challenge. */
    send(input: {
      challengeToken: string
      factorId?: string
      meta?: RequestMeta
      locale?: string
    }): Promise<{ factorId: string; expiresAt: Date }>
    /**
     * Options for a passkey of the user of a challenge: its response goes
     * to `verify()` with `method: 'passkey'`. Throws `INVALID_MFA_CHALLENGE`
     * or `PASSKEY_NOT_FOUND`.
     */
    passkeyOptions(input: {
      challengeToken: string
    }): Promise<{ options: WebAuthnJson }>
    /**
     * Starts the session of a challenge with a code: once. Throws
     * `INVALID_MFA_CHALLENGE`, `INVALID_CODE` (the attempt is counted), or
     * a rejection of the login (account gate, `beforeSession`).
     */
    verify(input: {
      challengeToken: string
      method: MfaMethod
      factorId?: string
      /** The code, except for `method: 'passkey'`. */
      code?: string
      /** The passkey response, for `method: 'passkey'`. */
      response?: unknown
      rememberDevice?: boolean
      meta?: RequestMeta
    }): Promise<MfaLoginResult>
  }
  readonly factors: {
    /** Verified factors, and pending ones of less than 24 hours. */
    list(userId: string): Promise<MfaFactorInfo[]>
    /**
     * Starts the enrollment of a factor: a TOTP secret to scan, or a code
     * sent to the phone number or the verified address, with the
     * `challengeToken` of its confirmation.
     */
    startEnrollment(input: {
      userId: string
      type: MfaFactorType
      label?: string
      phoneNumber?: string
      meta?: RequestMeta
      locale?: string
    }): Promise<{
      factorId: string
      secret?: string
      otpauthUri?: string
      challengeToken?: string
    }>
    /**
     * Confirms an enrollment with a code (and the `challengeToken` of an
     * email or SMS factor). The first factor of a user gets the recovery
     * codes, returned once.
     */
    confirm(input: {
      userId: string
      factorId: string
      code: string
      challengeToken?: string
      meta?: RequestMeta
    }): Promise<{ recoveryCodes: string[] | undefined }>
    setPrimary(input: { userId: string; factorId: string }): Promise<void>
    /** Removes a factor; the last one takes the recovery codes with it. */
    remove(input: {
      userId: string
      factorId: string
      meta?: RequestMeta
    }): Promise<void>
  }
  readonly recoveryCodes: {
    /** New codes, returned once: the previous ones stop working. */
    regenerate(userId: string): Promise<string[]>
  }
}

export interface TrustedDevicesService {
  /** Active devices of a user, newest first. */
  list(userId: string): Promise<TrustedDevice[]>
  /** Revokes a device of the user; `false` for an unknown one. */
  revoke(input: { userId: string; deviceId: string }): Promise<boolean>
  /** Revokes every device of the user; returns how many. */
  revokeAll(userId: string): Promise<number>
}

export interface StepUpService {
  /** Sends a code by email or SMS for a step-up of a session. */
  send(input: {
    session: AuthSession
    factorId?: string
    meta?: RequestMeta
    locale?: string
  }): Promise<SentCode>
  /**
   * Options for a passkey of the user, for a step-up of a session: the
   * response goes to `verify()` with `method: 'passkey'` and the
   * `challengeToken`. Throws `PASSKEY_NOT_FOUND`.
   */
  passkeyOptions(input: {
    session: AuthSession
    meta?: RequestMeta
  }): Promise<PasskeyChallenge>
  /**
   * Authenticates a session again: password, or a second factor (with the
   * `challengeToken` of `send()` for a code by email or SMS). Records it
   * in the session (`reauthenticatedAt`, `mfaVerifiedAt`), and issues a
   * new token pair of the session whose `amr` reflects it. Throws
   * `INVALID_PASSWORD` or `INVALID_CODE`.
   */
  verify(
    input: { session: AuthSession; meta?: RequestMeta } & (
      | { method: 'password'; password: string }
      | {
          method: MfaMethod
          /** The code, except for `method: 'passkey'`. */
          code?: string
          /** The passkey response, for `method: 'passkey'`. */
          response?: unknown
          factorId?: string
          challengeToken?: string
        }
    )
  ): Promise<{
    tokens: IssuedTokens
    reauthenticatedAt: Date
    mfaVerifiedAt: Date | undefined
  }>
}

export interface MfaServicesKit extends MfaKit {
  readonly engine: MfaEngine
  readonly flow: AuthenticationFlow
  readonly tokens: TokenService
  readonly passwords: InternalPasswordService
}

/** The request of a service call without `meta`. */
const NO_META: RequestMeta = {
  ipAddress: '',
  userAgent: '',
  requestId: '',
  clientId: undefined,
}

const isLive = (factor: MfaFactor, now: number) =>
  factor.verifiedAt !== null ||
  now - factor.createdAt.getTime() < PENDING_FACTOR_TTL

/** E.164: `+` and 8 to 15 digits; spaces, dashes and parentheses ignored. */
const normalizePhone = (value: string | undefined) => {
  const phone = value?.replace(/[\s\-().]/g, '')
  if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw new TypeError(
      'mfa.factors.startEnrollment(): phoneNumber must be an E.164 number, like +33612345678.'
    )
  }
  return phone
}

/** Revokes the trusted devices of a user after a change of credentials. */
export const revokeTrustedDevices = async (
  provider: DataProvider,
  record: RecordEvent,
  userId: string,
  reason: 'factors_changed' | 'password_changed'
) => {
  if (!provider.trustedDevices) return
  const count = await provider.trustedDevices.revokeAll(userId, new Date())
  if (count > 0) {
    await record({
      type: 'trusted_device.revoked',
      userId,
      deviceId: undefined,
      count,
      reason,
    })
  }
}

export interface MfaServices {
  mfa: MfaService
  /** With `mfa.trustedDevices` and the `trustedDevices` store. */
  trustedDevices: TrustedDevicesService | undefined
  stepUp: StepUpService
  /** The user of a challenge; throws `INVALID_MFA_CHALLENGE`. */
  challengeUser(challengeToken: string): Promise<string>
}

/**
 * New recovery codes of a user, returned once: the previous ones stop
 * working.
 */
export const replaceRecoveryCodes = async (
  provider: DataProvider,
  secrets: SecretBox,
  count: number,
  userId: string
) => {
  const codes = Array.from({ length: count }, () => randomRecoveryCode())
  // Stored with the active key: the other keys only verify.
  const hashes = await Promise.all(
    codes.map(
      async (code) =>
        (await secrets.lookupHashes(normalizeRecoveryCode(code)))[0]!
    )
  )
  await provider.mfa!.replaceRecoveryCodes(userId, hashes)
  return codes
}

export const createMfaServices = (kit: MfaServicesKit): MfaServices => {
  const { settings, mfa, run, engine, flow, secrets } = kit
  const store = engine.store

  /** A valid code token of the user, by its `challengeToken` and scope. */
  const findCodeToken = async (
    challengeToken: string | undefined,
    purpose: 'mfa_enrollment' | 'mfa_challenge',
    userId: string,
    scope: string
  ) => {
    if (typeof challengeToken !== 'string' || challengeToken === '') {
      return undefined
    }
    const stored = await settings.dataProvider.tokens!.find({
      tokenHash: await sha256(challengeToken),
      purpose,
      at: new Date(),
    })
    return stored?.userId === userId && stored.scope === scope
      ? stored
      : undefined
  }

  const newRecoveryCodes = (provider: DataProvider, userId: string) =>
    replaceRecoveryCodes(provider, secrets!, mfa.recoveryCodes!.count, userId)

  const ownFactor = async (userId: string, factorId: string) => {
    const factor = (await store().listFactors(userId)).find(
      (item) => item.id === factorId
    )
    if (!factor || !isLive(factor, Date.now())) {
      throw new AuthError('MFA_FACTOR_NOT_FOUND')
    }
    return factor
  }

  /** Counts a wrong code, and throws `INVALID_CODE`. */
  const wrongCode = async (
    input: {
      userId: string
      method: MfaMethod
      factorId: string | undefined
      tokenId: string | undefined
    },
    meta: RequestMeta | undefined
  ): Promise<never> => {
    await run({ meta }, async (provider, record) => {
      if (input.tokenId) {
        await provider.tokens!.recordFailedAttempt!(input.tokenId)
      }
      await record({
        type: 'mfa.failed',
        userId: input.userId,
        method: input.method,
        factorId: input.factorId,
      })
    })
    throw new AuthError('INVALID_CODE')
  }

  const service: MfaService = {
    challenge: {
      async send(input) {
        const stored = await engine.findChallenge(input.challengeToken)
        return engine.sendCode({
          token: stored,
          userId: stored.userId,
          factorId: input.factorId,
          accountEmail: stored.payload.accountEmail === true,
          purpose: 'login',
          meta: input.meta,
          locale: input.locale,
        })
      },

      async passkeyOptions(input) {
        const stored = await engine.findChallenge(input.challengeToken)
        return {
          options: await engine.passkeyOptions(stored),
        }
      },

      async verify(input) {
        const stored = await engine.findChallenge(input.challengeToken)
        const { userId } = stored
        const meta = input.meta
        const checked = await run({ meta }, async (provider, record) => {
          const result = await engine.checkCode(
            {
              userId,
              method: input.method,
              factorId: input.factorId,
              code: input.code ?? '',
              response: input.response,
              token: stored,
            },
            record
          )
          if (!result) return undefined
          // Single use: of two parallel verifications, one wins.
          const consumed = await provider.tokens!.consume({
            tokenHash: stored.tokenHash,
            purpose: 'mfa_challenge',
            at: new Date(),
          })
          if (!consumed) throw new AuthError('INVALID_MFA_CHALLENGE')
          return result
        })
        if (!checked) {
          return wrongCode(
            {
              userId,
              method: input.method,
              factorId: input.factorId,
              tokenId: stored.id,
            },
            meta
          )
        }

        let trustedDeviceToken: string | undefined
        const factor = engine.factorOf(stored.payload, userId, checked.amr)
        const outcome = await flow.complete(
          factor,
          { meta: meta ?? NO_META, mfaPassed: true },
          async (provider, record, issued) => {
            await record({
              type: 'mfa.succeeded',
              userId,
              method: input.method,
              factorId: checked.factorId,
            })
            await record({
              type: 'login.succeeded',
              userId,
              sessionId: issued.sessionId,
              method: factor.method,
              clientId: factor.clientId,
            })
            if (
              input.rememberDevice === true &&
              mfa.trustedDevices &&
              provider.trustedDevices
            ) {
              trustedDeviceToken = randomToken()
              const { id } = await provider.trustedDevices.create({
                userId,
                tokenHash: await sha256(trustedDeviceToken),
                label: meta?.userAgent ?? '',
                expiresAt: new Date(Date.now() + mfa.trustedDevices.ttl * 1000),
                meta: meta ?? NO_META,
              })
              await record({
                type: 'trusted_device.created',
                userId,
                deviceId: id,
              })
            }
          }
        )
        if (outcome.status === 'rejected') throw outcome.error
        if (outcome.status !== 'authenticated') {
          throw new AuthError('INVALID_MFA_CHALLENGE')
        }
        return {
          status: 'authenticated',
          userId,
          tokens: outcome.tokens,
          trustedDeviceToken,
        }
      },
    },

    factors: {
      async list(userId) {
        const now = Date.now()
        return (await store().listFactors(userId))
          .filter((factor) => isLive(factor, now))
          .map((factor) => ({
            id: factor.id,
            type: factor.type,
            label: factor.label,
            primary: factor.primary,
            verified: factor.verifiedAt !== null,
            phoneNumber: factor.phoneNumber
              ? `•••• ${factor.phoneNumber.slice(-2)}`
              : undefined,
            createdAt: factor.createdAt,
            lastUsedAt: factor.lastUsedAt,
          }))
      },

      async startEnrollment(input) {
        const { userId, type } = input
        if (!mfa[type]) throw new AuthError('MFA_FACTOR_NOT_FOUND')
        const now = Date.now()
        const factors = (await store().listFactors(userId)).filter((factor) =>
          isLive(factor, now)
        )
        if (factors.length >= mfa.maxFactors) {
          throw new AuthError('MFA_FACTOR_LIMIT_REACHED')
        }
        const phoneNumber =
          type === 'sms' ? normalizePhone(input.phoneNumber) : null
        if (
          verifiedFactors(factors).some(
            (factor) =>
              factor.type === type &&
              (type !== 'sms' || factor.phoneNumber === phoneNumber)
          )
        ) {
          throw new AuthError('MFA_FACTOR_ALREADY_ENROLLED')
        }
        const account = await settings.dataProvider.users?.findAccount?.(userId)

        if (type === 'totp') {
          const secret = generateTotpSecret()
          const { factorId } = await store().createFactor({
            userId,
            type,
            label: input.label ?? null,
            secret: await secrets!.seal(secret),
            phoneNumber: null,
          })
          const totp = mfa.totp!
          return {
            factorId,
            secret,
            otpauthUri: totpUri({
              issuer: totp.issuer,
              accountName: account?.email ?? userId,
              secret,
              digits: totp.digits,
              period: totp.period,
            }),
          }
        }

        if (type === 'email' && (!account?.email || !account.emailVerified)) {
          throw new AuthError('EMAIL_NOT_VERIFIED')
        }
        const to = type === 'sms' ? phoneNumber! : account!.email!
        const { factorId } = await store().createFactor({
          userId,
          type,
          label: input.label ?? null,
          secret: null,
          phoneNumber,
        })
        const token = await run({ meta: input.meta }, (provider) =>
          createCodeToken(provider, {
            purpose: 'mfa_enrollment',
            userId,
            scope: factorId,
            payload: {},
            ttl: mfa[type]!.ttl,
            maxAttempts: mfa.challenge.maxAttempts,
          })
        )
        await engine.sendCode({
          token: { id: token.id, payload: {}, expiresAt: token.expiresAt },
          userId,
          factorId,
          accountEmail: false,
          purpose: 'enrollment',
          meta: input.meta,
          locale: input.locale,
          target: { channel: type, to, factorId },
        })
        return { factorId, challengeToken: token.token }
      },

      async confirm(input) {
        const { userId, factorId, code } = input
        const factor = await ownFactor(userId, factorId)
        if (factor.verifiedAt !== null) {
          throw new AuthError('MFA_FACTOR_ALREADY_ENROLLED')
        }

        let step: number | undefined
        let enrollment: { id: string; tokenHash: string } | undefined
        if (factor.type === 'totp') {
          const secret = factor.secret && (await secrets!.open(factor.secret))
          step =
            secret && typeof code === 'string'
              ? await verifyTotp(secret, code, mfa.totp!)
              : undefined
          if (step === undefined) {
            return wrongCode(
              { userId, method: 'totp', factorId, tokenId: undefined },
              input.meta
            )
          }
        } else {
          const token = await findCodeToken(
            input.challengeToken,
            'mfa_enrollment',
            userId,
            factorId
          )
          const result =
            token &&
            (await run({ meta: input.meta }, (_provider, record) =>
              engine.checkCode(
                { userId, method: factor.type, factorId, code, token },
                record
              )
            ))
          if (!result) {
            return wrongCode(
              { userId, method: factor.type, factorId, tokenId: token?.id },
              input.meta
            )
          }
          enrollment = token
        }

        return run({ meta: input.meta }, async (provider, record) => {
          if (enrollment) {
            const consumed = await provider.tokens!.consume({
              tokenHash: enrollment.tokenHash,
              purpose: 'mfa_enrollment',
              at: new Date(),
            })
            if (!consumed) throw new AuthError('INVALID_CODE')
          }
          if (step !== undefined) {
            await provider.mfa!.touchFactor(factorId, {
              lastUsedAt: new Date(),
              lastUsedStep: step,
            })
          }
          const first =
            verifiedFactors(await provider.mfa!.listFactors(userId)).length ===
            0
          await provider.mfa!.verifyFactor(factorId, new Date(), {
            makePrimary: first,
          })
          await record({
            type: 'mfa.factor_added',
            userId,
            factorId,
            factorType: factor.type,
          })
          await revokeTrustedDevices(
            provider,
            record,
            userId,
            'factors_changed'
          )
          const recoveryCodes =
            first && mfa.recoveryCodes
              ? await newRecoveryCodes(provider, userId)
              : undefined
          return { recoveryCodes }
        })
      },

      async setPrimary({ userId, factorId }) {
        const factor = await ownFactor(userId, factorId)
        if (factor.verifiedAt === null) {
          throw new AuthError('MFA_FACTOR_NOT_VERIFIED')
        }
        await run({}, async (provider, record) => {
          await provider.mfa!.setPrimary(userId, factorId)
          await record({ type: 'mfa.primary_changed', userId, factorId })
        })
      },

      async remove({ userId, factorId, meta }) {
        const factor = await ownFactor(userId, factorId)
        await run({ meta }, async (provider, record) => {
          await provider.mfa!.deleteFactor(factorId)
          if (factor.verifiedAt === null) return
          const left = verifiedFactors(await provider.mfa!.listFactors(userId))
          if (left.length === 0) {
            await provider.mfa!.deleteRecoveryCodes(userId)
          } else if (factor.primary) {
            await provider.mfa!.setPrimary(userId, left[0]!.id)
          }
          await record({
            type: 'mfa.factor_removed',
            userId,
            factorId,
            factorType: factor.type,
          })
          await revokeTrustedDevices(
            provider,
            record,
            userId,
            'factors_changed'
          )
        })
      },
    },

    recoveryCodes: {
      async regenerate(userId) {
        if (
          !mfa.recoveryCodes ||
          verifiedFactors(await store().listFactors(userId)).length === 0
        ) {
          throw new AuthError('MFA_NOT_ENABLED')
        }
        return run({}, async (provider, record) => {
          const codes = await newRecoveryCodes(provider, userId)
          await record({ type: 'mfa.recovery_codes_regenerated', userId })
          return codes
        })
      },
    },
  }

  const devices = settings.dataProvider.trustedDevices
  const trustedDevices: TrustedDevicesService | undefined =
    mfa.trustedDevices && devices
      ? {
          list: (userId) => devices.list(userId),
          async revoke({ userId, deviceId }) {
            const owned = (await devices.list(userId)).some(
              (device) => device.id === deviceId
            )
            if (!owned) return false
            return run({}, async (provider, record) => {
              const revoked = await provider.trustedDevices!.revoke(
                deviceId,
                new Date()
              )
              if (revoked) {
                await record({
                  type: 'trusted_device.revoked',
                  userId,
                  deviceId,
                  count: 1,
                  reason: 'user',
                })
              }
              return revoked
            })
          },
          revokeAll: (userId) =>
            run({}, async (provider, record) => {
              const count = await provider.trustedDevices!.revokeAll(
                userId,
                new Date()
              )
              if (count > 0) {
                await record({
                  type: 'trusted_device.revoked',
                  userId,
                  deviceId: undefined,
                  count,
                  reason: 'user',
                })
              }
              return count
            }),
        }
      : undefined

  const stepUp: StepUpService = {
    async send({ session, factorId, meta, locale }) {
      const token = await run({ meta }, async (provider, record) => {
        const created = await createCodeToken(provider, {
          purpose: 'mfa_challenge',
          userId: session.userId,
          // One step-up code per session: a new one replaces it.
          scope: `step_up:${session.sessionId}`,
          payload: {},
          ttl: mfa.challenge.ttl,
          maxAttempts: mfa.challenge.maxAttempts,
        })
        await record({
          type: 'mfa.challenge_created',
          userId: session.userId,
          kind: 'step_up',
        })
        return created
      })
      const sent = await engine.sendCode({
        token: { id: token.id, payload: {}, expiresAt: token.expiresAt },
        userId: session.userId,
        factorId,
        accountEmail: false,
        purpose: 'step_up',
        meta,
        locale,
      })
      return { challengeToken: token.token, ...sent }
    },

    async passkeyOptions({ session, meta }) {
      const token = await run({ meta }, async (provider, record) => {
        const created = await createCodeToken(provider, {
          purpose: 'mfa_challenge',
          userId: session.userId,
          scope: `step_up:${session.sessionId}`,
          payload: {},
          ttl: mfa.challenge.ttl,
          maxAttempts: mfa.challenge.maxAttempts,
        })
        await record({
          type: 'mfa.challenge_created',
          userId: session.userId,
          kind: 'step_up',
        })
        return created
      })
      const options = await engine.passkeyOptions({
        id: token.id,
        userId: session.userId,
        payload: {},
      })
      return {
        challengeToken: token.token,
        expiresAt: token.expiresAt,
        options,
      }
    },

    async verify(input) {
      const { session, meta } = input
      const { userId, sessionId } = session
      let added: readonly AmrValue[]
      let codeToken: { id: string; tokenHash: string } | undefined

      if (input.method === 'password') {
        const account = await settings.dataProvider.users!.findAccount!(userId)
        if (
          !(await kit.passwords.verify(input.password, account?.passwordHash))
        ) {
          throw new AuthError('INVALID_PASSWORD')
        }
        added = ['pwd']
      } else {
        const { method, factorId } = input
        const token =
          method === 'email' || method === 'sms' || method === 'passkey'
            ? await findCodeToken(
                input.challengeToken,
                'mfa_challenge',
                userId,
                `step_up:${sessionId}`
              )
            : undefined
        const result = await run({ meta }, (_provider, record) =>
          engine.checkCode(
            {
              userId,
              method,
              factorId,
              code: input.code ?? '',
              response: input.response,
              token,
            },
            record
          )
        )
        if (!result) {
          return wrongCode(
            { userId, method, factorId, tokenId: token?.id },
            meta
          )
        }
        codeToken = token
        added = [...result.amr, 'mfa']
      }

      return run({ meta }, async (provider, record) => {
        if (codeToken) {
          const consumed = await provider.tokens!.consume({
            tokenHash: codeToken.tokenHash,
            purpose: 'mfa_challenge',
            at: new Date(),
          })
          if (!consumed) throw new AuthError('INVALID_CODE')
        }
        const stored = await provider.sessions!.find(sessionId)
        if (!stored || stored.revokedAt) {
          throw new AuthError('SESSION_REVOKED')
        }
        const now = new Date()
        const amr = [...new Set([...stored.amr, ...session.amr, ...added])]
        const mfaVerifiedAt = added.includes('mfa') ? now : undefined
        await provider.sessions!.update(sessionId, {
          reauthenticatedAt: now,
          amr,
          ...(mfaVerifiedAt && { mfaVerifiedAt }),
        })
        // A new pair of the same session: its access token carries the
        // new `amr`, for the verifiers without the sessions store.
        const claims = sessionClaimsOf(session.claims, {
          sub: userId,
          auth_time: Math.floor(session.authTime.getTime() / 1000),
          client_id: session.clientId,
        })
        const tokens = await kit.tokens.issue(
          { ...claims, amr },
          sessionId,
          provider
        )
        await record({
          type: 'session.step_up',
          userId,
          sessionId,
          method: input.method,
        })
        if (input.method !== 'password') {
          await record({
            type: 'mfa.succeeded',
            userId,
            method: input.method,
            factorId: input.factorId,
          })
        }
        return { tokens, reauthenticatedAt: now, mfaVerifiedAt }
      })
    },
  }

  return {
    mfa: service,
    trustedDevices,
    stepUp,
    challengeUser: async (challengeToken) =>
      (await engine.findChallenge(challengeToken)).userId,
  }
}
