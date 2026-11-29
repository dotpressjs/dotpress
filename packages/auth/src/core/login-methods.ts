import type { DataProvider } from '../types.js'

/**
 * Whether a user keeps a way to log in without a passkey or an identity
 * being removed: a password, another passkey, or another identity.
 * Unknown accounts (without `users.findAccount`) count as having one.
 */
export const keepsLoginMethod = async (
  provider: DataProvider,
  userId: string,
  removed: { passkeyId?: string; identityId?: string }
) => {
  const account = await provider.users?.findAccount?.(userId)
  if (!account || account.hasPassword) return true
  const passkeys = (await provider.passkeys?.list(userId)) ?? []
  if (passkeys.some((passkey) => passkey.id !== removed.passkeyId)) return true
  const identities = (await provider.identities?.listByUser(userId)) ?? []
  return identities.some((identity) => identity.id !== removed.identityId)
}
