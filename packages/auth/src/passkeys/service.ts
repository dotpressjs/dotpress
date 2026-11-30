import { completeLogin, type LoginResult } from '../accounts/login.js'
import type { AccountsKit } from '../accounts/shared.js'
import { AuthError } from '../core/errors.js'
import { keepsLoginMethod } from '../core/login-methods.js'
import { randomToken, sha256, type SecretBox } from '../core/secrets.js'
import {
  assertRecentSecondFactor,
  revokeOneFactorSessions,
  verifiedFactors,
} from '../mfa/engine.js'
import { replaceRecoveryCodes, revokeTrustedDevices } from '../mfa/service.js'
import type { AmrValue, DataProvider, RequestMeta } from '../types.js'
import type {
  PasskeyDeviceType,
  PasskeysFeature,
  StoredPasskey,
  WebAuthnJson,
} from './types.js'

/** A passkey as the API shows it: never its public key. */
export interface PasskeyInfo {
  id: string
  name: string
  deviceType: PasskeyDeviceType
  backedUp: boolean
  transports: string[]
  createdAt: Date
  lastUsedAt: Date | null
}

/** Options for the browser, and the `challengeToken` to send back with its response. */
export interface PasskeyChallenge {
  challengeToken: string
  expiresAt: Date
  options: WebAuthnJson
}

export interface PasskeysService {
  /** Login without password (`passkeys.passwordless`). */
  readonly login: {
    /** A challenge for any passkey of the site (discoverable credentials). */
    options(input?: { meta?: RequestMeta }): Promise<PasskeyChallenge>
    /**
     * Starts the session of the user of the passkey: once per challenge.
     * Throws `PASSKEY_VERIFICATION_FAILED`, `PASSKEY_COUNTER_INVALID`, or a
     * rejection of the login (account gate, client, `beforeSession`).
     */
    verify(input: {
      challengeToken: string
      response: unknown
      meta?: RequestMeta
      /** Skips the second factor while valid (`mfa.trustedDevices`). */
      trustedDeviceToken?: string
    }): Promise<LoginResult>
  }
  /**
   * Registration and removal. With `mfa`, passkeys are second factors:
   * `mfaVerifiedAt`, the last second factor of the session
   * (`lastMfaVerification()`), must be within 10 minutes for a user with
   * a second factor (a verified factor or a passkey), else `MFA_REQUIRED`.
   */
  readonly registration: {
    /** A challenge to create a passkey. Throws `PASSKEY_LIMIT_REACHED`. */
    options(input: {
      userId: string
      mfaVerifiedAt?: Date
      meta?: RequestMeta
    }): Promise<PasskeyChallenge>
    /**
     * Stores the passkey of a response. With `mfa`, the first second
     * factor of a user gets the recovery codes (`mfa.recoveryCodes`),
     * returned once, and revokes the other sessions (`mfa_enabled`):
     * `sessionId`, the registering session, is kept and records the
     * second factor. Throws `PASSKEY_VERIFICATION_FAILED`,
     * `PASSKEY_ALREADY_REGISTERED` or `PASSKEY_LIMIT_REACHED`.
     */
    verify(input: {
      userId: string
      challengeToken: string
      response: unknown
      name?: string
      sessionId?: string
      mfaVerifiedAt?: Date
      meta?: RequestMeta
    }): Promise<{ passkeyId: string; recoveryCodes: string[] | undefined }>
  }
  /** Passkeys of a user, oldest first. */
  list(userId: string): Promise<PasskeyInfo[]>
  /** Throws `PASSKEY_NOT_FOUND`. */
  rename(input: {
    userId: string
    passkeyId: string
    name: string
  }): Promise<void>
  /**
   * Removes a passkey (`mfaVerifiedAt` like `registration`). Throws
   * `PASSKEY_NOT_FOUND`, or `LAST_LOGIN_METHOD` for the last way to log
   * in of an account without password.
   */
  remove(input: {
    userId: string
    passkeyId: string
    mfaVerifiedAt?: Date
    meta?: RequestMeta
  }): Promise<void>
}

/** Checks the passkey responses of the logins, second factors and step-ups. */
export interface PasskeyAssertions {
  /** Options of a challenge: the passkeys of `userId`, or any passkey. */
  options(input: { challenge: string; userId?: string }): Promise<WebAuthnJson>
  /**
   * The passkey of a response, recorded as used, and its `amr`. Throws
   * `PASSKEY_VERIFICATION_FAILED`, or `PASSKEY_COUNTER_INVALID` (with the
   * `passkey.counter_invalid` event).
   */
  verify(input: {
    response: unknown
    challenge: string
    /** Accepts the passkeys of this user only. */
    userId?: string
    meta: RequestMeta | undefined
  }): Promise<{ passkey: StoredPasskey; amr: AmrValue[] }>
}

export interface PasskeysKit {
  readonly accounts: AccountsKit
  readonly feature: PasskeysFeature
  readonly secrets: SecretBox | undefined
}

const PURPOSE = 'passkey_challenge'

/** `hwk` (device-bound) or `swk` (synced), and the user verification. */
export const passkeyAmr = (
  deviceType: PasskeyDeviceType,
  userVerified: boolean
): AmrValue[] => [
  deviceType === 'multiDevice' ? 'swk' : 'hwk',
  // Possession and inherence or knowledge: two factors.
  ...(userVerified ? (['user', 'mfa'] as const) : []),
]

const infoOf = (passkey: StoredPasskey): PasskeyInfo => ({
  id: passkey.id,
  name: passkey.name,
  deviceType: passkey.deviceType,
  backedUp: passkey.backedUp,
  transports: [...passkey.transports],
  createdAt: passkey.createdAt,
  lastUsedAt: passkey.lastUsedAt,
})

const credentialIdOf = (response: unknown) =>
  typeof response === 'object' &&
  response !== null &&
  typeof (response as { id?: unknown }).id === 'string'
    ? (response as { id: string }).id
    : undefined

const descriptorOf = (passkey: StoredPasskey) => ({
  id: passkey.credentialId,
  transports: passkey.transports,
})

/** Stores a challenge; the `challengeToken` finds it once. */
export const createPasskeyChallenge = async (
  provider: DataProvider,
  input: { userId: string | null; scope: string; ttl: number }
) => {
  const challengeToken = randomToken()
  const challenge = randomToken()
  const expiresAt = new Date(Date.now() + input.ttl * 1000)
  await provider.tokens!.create({
    purpose: PURPOSE,
    tokenHash: await sha256(challengeToken),
    userId: input.userId,
    identifier: null,
    scope: input.scope,
    payload: { challenge },
    expiresAt,
    maxAttempts: 1,
  })
  return { challengeToken, challenge, expiresAt }
}

/**
 * Consumes a challenge of the scope: the challenge of the response, or
 * `PASSKEY_VERIFICATION_FAILED`.
 */
export const consumePasskeyChallenge = async (
  provider: DataProvider,
  input: {
    challengeToken: unknown
    scope: (scope: string) => boolean
    userId: string | null
  }
) => {
  const stored =
    typeof input.challengeToken === 'string' && input.challengeToken !== ''
      ? await provider.tokens!.consume({
          tokenHash: await sha256(input.challengeToken),
          purpose: PURPOSE,
          at: new Date(),
        })
      : undefined
  const challenge = stored?.payload.challenge
  if (
    !stored ||
    !stored.scope ||
    !input.scope(stored.scope) ||
    stored.userId !== input.userId ||
    typeof challenge !== 'string'
  ) {
    throw new AuthError('PASSKEY_VERIFICATION_FAILED')
  }
  return challenge
}

export const createPasskeyAssertions = (
  settings: AccountsKit['settings'],
  run: AccountsKit['run'],
  feature: PasskeysFeature
): PasskeyAssertions => {
  const store = () => settings.dataProvider.passkeys!

  return {
    async options({ challenge, userId }) {
      const allow =
        userId === undefined
          ? []
          : (await store().list(userId)).map(descriptorOf)
      return feature.authenticationOptions({ challenge, allow })
    },

    async verify({ response, challenge, userId, meta }) {
      const credentialId = credentialIdOf(response)
      const passkey =
        credentialId === undefined
          ? undefined
          : await store().findByCredentialId(credentialId)
      if (!passkey || (userId !== undefined && passkey.userId !== userId)) {
        throw new AuthError('PASSKEY_VERIFICATION_FAILED')
      }
      const verified = await feature.verifyAuthentication({
        response,
        challenge,
        passkey,
      })
      if (!verified) throw new AuthError('PASSKEY_VERIFICATION_FAILED')
      // Authenticators without counter always send 0.
      if (
        (verified.counter > 0 || passkey.counter > 0) &&
        verified.counter <= passkey.counter
      ) {
        await run({ meta }, (_provider, record) =>
          record({
            type: 'passkey.counter_invalid',
            userId: passkey.userId,
            passkeyId: passkey.id,
          })
        )
        throw new AuthError('PASSKEY_COUNTER_INVALID')
      }
      await run({ meta }, (provider) =>
        provider.passkeys!.updateUsage(passkey.id, {
          counter: verified.counter,
          lastUsedAt: new Date(),
          backedUp: verified.backedUp,
        })
      )
      return {
        passkey,
        amr: passkeyAmr(verified.deviceType, verified.userVerified),
      }
    },
  }
}

export const createPasskeysService = (
  kit: PasskeysKit,
  assertions: PasskeyAssertions
): PasskeysService => {
  const { accounts, feature, secrets } = kit
  const { settings, run } = accounts
  const options = feature.options
  const mfa = settings.mfa
  const store = () => settings.dataProvider.passkeys!

  const ownPasskey = async (userId: string, passkeyId: string) => {
    const passkey = (await store().list(userId)).find(
      (item) => item.id === passkeyId
    )
    if (!passkey) throw new AuthError('PASSKEY_NOT_FOUND')
    return passkey
  }

  const assertPasswordless = () => {
    if (!options.passwordless) {
      throw new TypeError(
        'auth.passkeys.login: the login with a passkey needs passkeys.passwordless.'
      )
    }
  }

  return {
    login: {
      async options(input = {}) {
        assertPasswordless()
        const created = await run({ meta: input.meta }, (provider) =>
          createPasskeyChallenge(provider, {
            userId: null,
            // Each login its own challenge.
            scope: `login:${crypto.randomUUID()}`,
            ttl: options.challengeTtl,
          })
        )
        return {
          challengeToken: created.challengeToken,
          expiresAt: created.expiresAt,
          options: await assertions.options({ challenge: created.challenge }),
        }
      },

      async verify(input) {
        assertPasswordless()
        const challenge = await run({ meta: input.meta }, (provider) =>
          consumePasskeyChallenge(provider, {
            challengeToken: input.challengeToken,
            scope: (scope) => scope.startsWith('login:'),
            userId: null,
          })
        )
        const { passkey, amr } = await assertions.verify({
          response: input.response,
          challenge,
          meta: input.meta,
        })
        return completeLogin(
          accounts,
          {
            userId: passkey.userId,
            clientId: input.meta?.clientId,
            method: 'passkey',
            amr,
          },
          {
            identifier: passkey.userId,
            meta: input.meta,
            trustedDeviceToken: input.trustedDeviceToken,
          }
        )
      },
    },

    registration: {
      async options({ userId, mfaVerifiedAt, meta }) {
        await assertRecentSecondFactor(settings, userId, mfaVerifiedAt)
        const passkeys = await store().list(userId)
        if (passkeys.length >= options.maxPerUser) {
          throw new AuthError('PASSKEY_LIMIT_REACHED')
        }
        const account = await settings.dataProvider.users?.findAccount?.(userId)
        const created = await run({ meta }, (provider) =>
          createPasskeyChallenge(provider, {
            userId,
            // A new challenge of a user replaces the previous one.
            scope: 'registration',
            ttl: options.challengeTtl,
          })
        )
        return {
          challengeToken: created.challengeToken,
          expiresAt: created.expiresAt,
          options: await feature.registrationOptions({
            challenge: created.challenge,
            userId,
            userName: account?.email ?? userId,
            exclude: passkeys.map(descriptorOf),
          }),
        }
      },

      async verify(input) {
        const { userId, challengeToken, response, name, meta } = input
        await assertRecentSecondFactor(settings, userId, input.mfaVerifiedAt)
        const challenge = await run({ meta }, (provider) =>
          consumePasskeyChallenge(provider, {
            challengeToken,
            scope: (scope) => scope === 'registration',
            userId,
          })
        )
        const verified = await feature.verifyRegistration({
          response,
          challenge,
        })
        if (!verified) throw new AuthError('PASSKEY_VERIFICATION_FAILED')

        return run({ meta }, async (provider, record) => {
          const before = await provider.passkeys!.list(userId)
          if (before.length >= options.maxPerUser) {
            throw new AuthError('PASSKEY_LIMIT_REACHED')
          }
          const created = await provider.passkeys!.create({
            userId,
            credentialId: verified.credentialId,
            publicKey: verified.publicKey,
            counter: verified.counter,
            transports: verified.transports,
            deviceType: verified.deviceType,
            backedUp: verified.backedUp,
            name: name?.trim() || `Passkey ${before.length + 1}`,
            aaguid: verified.aaguid,
          })
          if (created === 'taken') {
            throw new AuthError('PASSKEY_ALREADY_REGISTERED')
          }
          await record({
            type: 'passkey.registered',
            userId,
            passkeyId: created.id,
            deviceType: verified.deviceType,
            backedUp: verified.backedUp,
          })
          await revokeTrustedDevices(
            provider,
            record,
            userId,
            'factors_changed'
          )
          // The first second factor of the user (with `mfa`): the other
          // sessions are revoked, and it gets the recovery codes.
          const first =
            mfa !== undefined &&
            before.length === 0 &&
            verifiedFactors((await provider.mfa?.listFactors(userId)) ?? [])
              .length === 0
          if (!first) return { passkeyId: created.id, recoveryCodes: undefined }
          await revokeOneFactorSessions(
            accounts.sessions,
            provider,
            record,
            userId,
            input.sessionId
          )
          const recoveryCodes =
            mfa.recoveryCodes && secrets && provider.mfa
              ? await replaceRecoveryCodes(
                  provider,
                  secrets,
                  mfa.recoveryCodes.count,
                  userId
                )
              : undefined
          return { passkeyId: created.id, recoveryCodes }
        })
      },
    },

    list: async (userId) => (await store().list(userId)).map(infoOf),

    async rename({ userId, passkeyId, name }) {
      await ownPasskey(userId, passkeyId)
      const trimmed = typeof name === 'string' ? name.trim() : ''
      if (trimmed === '') {
        throw new TypeError('auth.passkeys.rename(): name must not be empty.')
      }
      await run({}, (provider) => provider.passkeys!.rename(passkeyId, trimmed))
    },

    async remove({ userId, passkeyId, mfaVerifiedAt, meta }) {
      await assertRecentSecondFactor(settings, userId, mfaVerifiedAt)
      await ownPasskey(userId, passkeyId)
      await run({ meta }, async (provider, record) => {
        const left = (await provider.passkeys!.list(userId)).filter(
          (passkey) => passkey.id !== passkeyId
        )
        if (!(await keepsLoginMethod(provider, userId, { passkeyId }))) {
          throw new AuthError('LAST_LOGIN_METHOD')
        }
        await provider.passkeys!.delete(passkeyId)
        await record({ type: 'passkey.removed', userId, passkeyId })
        if (
          left.length === 0 &&
          provider.mfa &&
          verifiedFactors(await provider.mfa.listFactors(userId)).length === 0
        ) {
          await provider.mfa.deleteRecoveryCodes(userId)
        }
        await revokeTrustedDevices(provider, record, userId, 'factors_changed')
      })
    },
  }
}
