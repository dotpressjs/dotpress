// SAML 2.0 of the SSO, with @node-saml/node-saml: Node.js only.
/// <reference types="node" />
import {
  createPrivateKey,
  randomBytes,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import {
  SAML,
  ValidateInResponseTo,
  type CacheProvider,
  type Profile,
  type SamlConfig,
} from '@node-saml/node-saml'
import type { Duration } from '@dotpress/core'
import { AuthError } from '../core/errors.js'
import { wholeSeconds } from '../options/assert.js'
import type {
  SamlSsoConnection,
  SsoConnection,
  SsoProfile,
  SsoProtocol,
  SsoUrls,
} from '../sso/types.js'

export interface SamlProtocolOptions {
  /**
   * RSA private key of the service provider (PKCS#8 PEM): signs the
   * AuthnRequests of the connections with `signRequests`.
   */
  signingKey?: string
  /**
   * Certificate of `signingKey` (PEM), published in the metadata of the
   * connections with `signRequests`.
   */
  signingCertificate?: string
  /** Clock difference tolerated with the IdPs. Defaults to `'2m'`. */
  clockSkew?: Duration
}

const FN = 'createSamlProtocol()'

const OPTIONS = [
  'signingKey',
  'signingCertificate',
  'clockSkew',
] satisfies (keyof SamlProtocolOptions)[]

const SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success'
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer'
const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'
const TRANSIENT_FORMAT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient'

/** Signature algorithms accepted on a response: SHA-256 and stronger. */
const SIGNATURE_ALGORITHMS: readonly string[] = [
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
  'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1',
]

/** Digest algorithms accepted on a response: SHA-256 and stronger. */
const DIGEST_ALGORITHMS: readonly string[] = [
  'http://www.w3.org/2001/04/xmlenc#sha256',
  'http://www.w3.org/2001/04/xmldsig-more#sha384',
  'http://www.w3.org/2001/04/xmlenc#sha512',
]

const EMAIL_ATTRIBUTES = [
  'email',
  'mail',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
  'urn:oid:0.9.2342.19200300.100.1.3',
]
const NAME_ATTRIBUTES = [
  'displayName',
  'http://schemas.microsoft.com/identity/claims/displayname',
  'name',
]
const GIVEN_NAME_ATTRIBUTES = [
  'givenName',
  'givenname',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
  'urn:oid:2.5.4.42',
]
const SURNAME_ATTRIBUTES = [
  'sn',
  'surname',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname',
  'urn:oid:2.5.4.4',
]
const MFA_CONTEXTS = [
  'http://schemas.microsoft.com/claims/multipleauthn',
  'https://refeds.org/profile/mfa',
]

// node-saml keeps no request ID: the flow of the auth carries it.
const NO_CACHE: CacheProvider = {
  saveAsync: async () => null,
  getAsync: async () => null,
  removeAsync: async () => null,
}

const invalid = (reason: string) =>
  new AuthError('SSO_ASSERTION_INVALID', { cause: new Error(reason) })

/**
 * Runs a validation: other errors than `AuthError` are
 * `SSO_ASSERTION_INVALID`, caused by their message only, never the XML.
 */
const guard = async <T>(step: () => Promise<T>): Promise<T> => {
  try {
    return await step()
  } catch (error) {
    if (error instanceof AuthError) throw error
    throw new AuthError('SSO_ASSERTION_INVALID', {
      cause: error instanceof Error ? new Error(error.message) : undefined,
    })
  }
}

// Compared as parsed URLs: the case of the scheme and host and a default
// port don't count, the path does.
const isSameUrl = (received: string, expected: string): boolean => {
  try {
    return new URL(received).href === new URL(expected).href
  } catch {
    return false
  }
}

const timeOf = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined
  const time = Date.parse(value)
  if (Number.isNaN(time)) throw invalid('Invalid time')
  return time
}

/** An element of the envelope of a response: names and attributes only. */
interface XmlElement {
  readonly name: string
  readonly attributes: ReadonlyMap<string, string>
  readonly children: XmlElement[]
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

const decodeEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(parseInt(entity.slice(1), 10))
    }
    return ENTITIES[entity] ?? match
  })

const localName = (name: string) => name.slice(name.indexOf(':') + 1)

const START_TAG =
  /<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y
const END_TAG = /<\/([^\s>]+)\s*>/y
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/**
 * The elements of a document, without text: reads the envelope of a
 * response (status, destination), which node-saml leaves unchecked when
 * the assertion is signed. Rejects document type declarations.
 */
const parseElements = (xml: string): XmlElement => {
  const stack: XmlElement[] = []
  let root: XmlElement | undefined
  let index = 0
  const skipPast = (end: string) => {
    const at = xml.indexOf(end, index)
    if (at < 0) throw invalid('Malformed XML')
    index = at + end.length
  }
  for (;;) {
    const open = xml.indexOf('<', index)
    if (open < 0) break
    index = open
    if (xml.startsWith('<!--', index)) skipPast('-->')
    else if (xml.startsWith('<![CDATA[', index)) skipPast(']]>')
    else if (xml.startsWith('<?', index)) skipPast('?>')
    else if (xml.startsWith('<!', index)) {
      throw invalid('Document type declarations are not allowed')
    } else if (xml.startsWith('</', index)) {
      END_TAG.lastIndex = index
      const match = END_TAG.exec(xml)
      const element = stack.pop()
      if (!match || !element || localName(match[1]) !== element.name) {
        throw invalid('Malformed XML')
      }
      index = END_TAG.lastIndex
    } else {
      START_TAG.lastIndex = index
      const match = START_TAG.exec(xml)
      if (!match) throw invalid('Malformed XML')
      index = START_TAG.lastIndex
      const attributes = new Map<string, string>()
      for (const [, name, double, single] of match[2].matchAll(ATTRIBUTE)) {
        attributes.set(localName(name), decodeEntities(double ?? single))
      }
      const element: XmlElement = {
        name: localName(match[1]),
        attributes,
        children: [],
      }
      const parent = stack.at(-1)
      if (parent) parent.children.push(element)
      else if (root) throw invalid('Malformed XML')
      else root = element
      if (match[3] !== '/') stack.push(element)
    }
  }
  if (!root || stack.length > 0) throw invalid('Malformed XML')
  return root
}

const childNamed = (element: XmlElement, name: string) =>
  element.children.filter((child) => child.name === name)

/**
 * Refuses a response with a signature in SHA-1 (or another algorithm
 * outside the lists), which node-saml would verify: every signature of
 * the document signs and digests with SHA-256 or stronger.
 */
const checkAlgorithms = (element: XmlElement): void => {
  if (element.name === 'Signature') {
    const signedInfo = childNamed(element, 'SignedInfo')[0]
    const method = signedInfo && childNamed(signedInfo, 'SignatureMethod')[0]
    const references = signedInfo ? childNamed(signedInfo, 'Reference') : []
    if (
      !SIGNATURE_ALGORITHMS.includes(method?.attributes.get('Algorithm') ?? '')
    ) {
      throw invalid('Signature algorithm weaker than SHA-256')
    }
    for (const reference of references) {
      const digest = childNamed(reference, 'DigestMethod')[0]
      if (
        !DIGEST_ALGORITHMS.includes(digest?.attributes.get('Algorithm') ?? '')
      ) {
        throw invalid('Digest algorithm weaker than SHA-256')
      }
    }
  }
  for (const child of element.children) checkAlgorithms(child)
}

/** A node of the xml2js tree of node-saml: `$` attributes, `_` text. */
type XmlJsNode = Record<string, unknown>

const isXmlJsNode = (value: unknown): value is XmlJsNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const childrenOf = (node: XmlJsNode | undefined, name: string): XmlJsNode[] => {
  const value = node?.[name]
  return Array.isArray(value) ? value.filter(isXmlJsNode) : []
}

const attributeOf = (
  node: XmlJsNode | undefined,
  name: string
): string | undefined => {
  const attributes = node?.$
  if (!isXmlJsNode(attributes)) return undefined
  const value = attributes[name]
  return typeof value === 'string' ? value : undefined
}

/** The first non-empty text of an attribute among `names`. */
const attributeText = (
  attributes: Record<string, unknown>,
  names: readonly string[]
): string | undefined => {
  for (const name of names) {
    const raw = attributes[name]
    const values: unknown[] = Array.isArray(raw) ? raw : [raw]
    for (const value of values) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  }
  return undefined
}

const nameOf = (attributes: Record<string, unknown>): string | undefined => {
  const name = attributeText(attributes, NAME_ATTRIBUTES)
  if (name) return name
  const full = [
    attributeText(attributes, GIVEN_NAME_ATTRIBUTES),
    attributeText(attributes, SURNAME_ATTRIBUTES),
  ]
    .filter((part) => part !== undefined)
    .join(' ')
  return full || undefined
}

const samlConnectionOf = (connection: SsoConnection): SamlSsoConnection => {
  if (connection?.protocol !== 'saml') {
    throw new TypeError(`${FN}: a SAML connection is required.`)
  }
  if (
    !Array.isArray(connection.idpCertificates) ||
    connection.idpCertificates.length === 0
  ) {
    throw new TypeError(
      `${FN}: connection "${connection.id}" has no idpCertificates.`
    )
  }
  return connection
}

/**
 * The checks node-saml leaves to its caller, on the verified assertion: a
 * bearer confirmation for this ACS and this request, an ID, an end.
 */
const checkAssertion = (
  profile: Profile | null,
  urls: SsoUrls,
  input: {
    requestId: string | undefined
    clockSkewMs: number
    trustEmail: boolean
  }
): { profile: SsoProfile; assertionId: string; expiresAt: Date } => {
  const { requestId, clockSkewMs } = input
  const parsed = profile?.getAssertion?.()
  const assertion = isXmlJsNode(parsed?.Assertion)
    ? parsed.Assertion
    : undefined
  if (!profile || !assertion) throw invalid('No assertion')
  const assertionId = attributeOf(assertion, 'ID')
  if (!assertionId) throw invalid('No assertion ID')

  const now = Date.now()
  const confirmation = childrenOf(
    childrenOf(assertion, 'Subject')[0],
    'SubjectConfirmation'
  )
    .filter((candidate) => attributeOf(candidate, 'Method') === BEARER)
    .map((candidate) => childrenOf(candidate, 'SubjectConfirmationData')[0])
    .find((data) => {
      const recipient = attributeOf(data, 'Recipient')
      const notBefore = timeOf(attributeOf(data, 'NotBefore'))
      const notOnOrAfter = timeOf(attributeOf(data, 'NotOnOrAfter'))
      return (
        recipient !== undefined &&
        isSameUrl(recipient, urls.callback) &&
        attributeOf(data, 'InResponseTo') === requestId &&
        (notBefore === undefined || now + clockSkewMs >= notBefore) &&
        notOnOrAfter !== undefined &&
        now - clockSkewMs < notOnOrAfter
      )
    })
  if (!confirmation) throw invalid('No bearer confirmation for this request')
  const ends = [
    timeOf(attributeOf(confirmation, 'NotOnOrAfter')),
    timeOf(attributeOf(childrenOf(assertion, 'Conditions')[0], 'NotOnOrAfter')),
  ].filter((end) => end !== undefined)

  if (typeof profile.nameID !== 'string' || profile.nameID === '') {
    throw invalid('No NameID')
  }
  // A transient NameID changes at each login: it cannot name an identity.
  if (profile.nameIDFormat === TRANSIENT_FORMAT) {
    throw invalid('Transient NameID: the IdP must send a persistent subject')
  }
  const attributes: Record<string, unknown> = isXmlJsNode(profile.attributes)
    ? { ...profile.attributes }
    : {}
  const email =
    (profile.nameIDFormat === EMAIL_FORMAT
      ? profile.nameID
      : attributeText(attributes, EMAIL_ATTRIBUTES)
    )
      ?.trim()
      .toLowerCase() || undefined
  const mfa = childrenOf(assertion, 'AuthnStatement')
    .flatMap((statement) => childrenOf(statement, 'AuthnContext'))
    .flatMap((context) => childrenOf(context, 'AuthnContextClassRef'))
    .some(({ _: classRef }) => {
      const value = typeof classRef === 'string' ? classRef.trim() : ''
      return MFA_CONTEXTS.includes(value) || value.includes('MultiFactor')
    })

  return {
    profile: {
      subject: profile.nameID,
      email,
      // Only an IdP that verifies the addresses vouches for them.
      emailVerified: email !== undefined && input.trustEmail,
      name: nameOf(attributes),
      attributes,
      mfa,
    },
    assertionId,
    // Remembered while a copy could still be accepted.
    expiresAt: new Date(Math.min(...ends) + clockSkewMs),
  }
}

const signingKeyOf = (value: unknown): KeyObject | undefined => {
  if (value === undefined) return undefined
  let key: KeyObject | undefined
  try {
    key = typeof value === 'string' ? createPrivateKey(value) : undefined
  } catch {
    key = undefined
  }
  if (key?.asymmetricKeyType !== 'rsa') {
    throw new TypeError(
      `${FN}: signingKey must be an RSA private key, in PKCS#8 PEM.`
    )
  }
  return key
}

const signingCertificateOf = (
  value: unknown,
  key: KeyObject | undefined
): string | undefined => {
  if (value === undefined) return undefined
  let certificate: X509Certificate | undefined
  try {
    certificate =
      typeof value === 'string' ? new X509Certificate(value) : undefined
  } catch {
    certificate = undefined
  }
  if (!certificate) {
    throw new TypeError(`${FN}: signingCertificate must be a PEM certificate.`)
  }
  if (!key) {
    throw new TypeError(`${FN}: signingCertificate requires signingKey.`)
  }
  if (!certificate.checkPrivateKey(key)) {
    throw new TypeError(`${FN}: signingCertificate is not of signingKey.`)
  }
  return value as string
}

const resolveOptions = (input: SamlProtocolOptions | undefined) => {
  const options = input ?? {}
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(`${FN}: options must be an object.`)
  }
  for (const key of Object.keys(options)) {
    if (!(OPTIONS as readonly string[]).includes(key)) {
      throw new TypeError(`${FN}: unknown option "${key}".`)
    }
  }
  const key = signingKeyOf(options.signingKey)
  return {
    signingKey: key ? options.signingKey : undefined,
    signingCertificate: signingCertificateOf(options.signingCertificate, key),
    clockSkewMs:
      wholeSeconds('clockSkew', options.clockSkew ?? '2m', 0, FN) * 1000,
  }
}

/**
 * The SAML 2.0 protocol of `createSso()`, with `@node-saml/node-saml` (an
 * optional peer dependency of `@dotpress/auth`), on Node.js: AuthnRequests
 * with the HTTP-Redirect binding, responses with the HTTP-POST binding.
 * A response must be signed with a certificate of the connection, come
 * from its IdP, for this service provider and this request, within its
 * validity (`clockSkew` tolerated); an assertion is accepted once.
 *
 * @example
 * import { createSamlProtocol } from '@dotpress/auth/saml'
 * import { createSso } from '@dotpress/auth/sso'
 *
 * const sso = createSso({
 *   // …
 *   protocols: [
 *     createSamlProtocol({
 *       signingKey: process.env.SAML_SIGNING_KEY,
 *       signingCertificate: process.env.SAML_SIGNING_CERTIFICATE,
 *     }),
 *   ],
 * })
 */
export const createSamlProtocol = (
  options?: SamlProtocolOptions
): SsoProtocol => {
  const { signingKey, signingCertificate, clockSkewMs } =
    resolveOptions(options)

  const configOf = (
    connection: SamlSsoConnection,
    urls: SsoUrls
  ): SamlConfig => ({
    entryPoint: connection.idpSsoUrl,
    issuer: urls.entityId,
    callbackUrl: urls.callback,
    audience: urls.entityId,
    idpCert: [...connection.idpCertificates],
    idpIssuer: connection.idpEntityId,
    wantAssertionsSigned: connection.wantAssertionsSigned ?? true,
    // A signed assertion is enough; a signed response covers its assertion.
    wantAuthnResponseSigned: false,
    acceptedClockSkewMs: clockSkewMs,
    // InResponseTo and replays are checked here, from the flow and `remember`.
    validateInResponseTo: ValidateInResponseTo.never,
    rejectReplayedAssertions: false,
    cacheProvider: NO_CACHE,
    // The IdP chooses the NameID format and the authentication context.
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    signatureAlgorithm: 'sha256',
    digestAlgorithm: 'sha256',
  })

  const signingKeyFor = (connection: SamlSsoConnection) => {
    if (!connection.signRequests) return undefined
    if (!signingKey) {
      throw new TypeError(
        `${FN}: connection "${connection.id}" signs its requests (signRequests): give signingKey.`
      )
    }
    return signingKey
  }

  return Object.freeze({
    protocol: 'saml',

    async start({ connection, urls }) {
      const saml = samlConnectionOf(connection)
      const privateKey = signingKeyFor(saml)
      const requestId = `_${randomBytes(20).toString('hex')}`
      const client = new SAML({
        ...configOf(saml, urls),
        generateUniqueId: () => requestId,
        ...(privateKey === undefined ? {} : { privateKey }),
      })
      const url = new URL(await client.getAuthorizeUrlAsync('', {}))
      return { url, flow: { requestId } }
    },

    async finish({ connection, urls, parameters, flow, remember }) {
      const saml = samlConnectionOf(connection)
      const { profile, assertionId, expiresAt } = await guard(async () => {
        const encoded = parameters.get('SAMLResponse')
        if (!encoded) throw invalid('No SAMLResponse')
        let requestId: string | undefined
        if (flow === undefined) {
          if (!saml.allowIdpInitiated) {
            throw invalid('IdP-initiated responses are not allowed')
          }
        } else {
          requestId = flow.requestId
          if (typeof requestId !== 'string' || requestId === '') {
            throw invalid('No request ID in the flow')
          }
        }

        const envelope = parseElements(
          Buffer.from(encoded, 'base64').toString('utf8')
        )
        if (envelope.name !== 'Response') throw invalid('Not a Response')
        checkAlgorithms(envelope)
        const status = envelope.children
          .find((child) => child.name === 'Status')
          ?.children.find((child) => child.name === 'StatusCode')
          ?.attributes.get('Value')
        if (status !== SUCCESS) throw invalid('Status is not Success')
        const destination = envelope.attributes.get('Destination')
        if (
          destination !== undefined &&
          !isSameUrl(destination, urls.callback)
        ) {
          throw invalid('Destination mismatch')
        }
        const inResponseTo = envelope.attributes.get('InResponseTo')
        if (inResponseTo !== undefined && inResponseTo !== requestId) {
          throw invalid('InResponseTo mismatch')
        }

        const { profile } = await new SAML(
          configOf(saml, urls)
        ).validatePostResponseAsync({ SAMLResponse: encoded })
        return checkAssertion(profile, urls, {
          requestId,
          clockSkewMs,
          trustEmail: saml.trustEmail === true,
        })
      })
      if (!(await remember(`saml:${saml.id}:${assertionId}`, expiresAt))) {
        throw invalid('Replayed assertion')
      }
      return profile
    },

    metadata({ connection, urls }) {
      const saml = samlConnectionOf(connection)
      const privateKey = signingKeyFor(saml)
      if (privateKey !== undefined && signingCertificate === undefined) {
        throw new TypeError(
          `${FN}: connection "${saml.id}" signs its requests (signRequests): give signingCertificate for its metadata.`
        )
      }
      return new SAML({
        ...configOf(saml, urls),
        ...(privateKey === undefined ? {} : { privateKey }),
      }).generateServiceProviderMetadata(
        null,
        privateKey === undefined ? null : signingCertificate
      )
    },
  } satisfies SsoProtocol)
}
