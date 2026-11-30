import {
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { SignedXml } from 'xml-crypto'

/** An RSA key pair and its self-signed certificate. */
export interface TestSigningKeyPair {
  /** PKCS#8 PEM. */
  privateKey: string
  /** X.509 PEM. */
  certificate: string
}

// Minimal DER: what a self-signed X.509 certificate needs.
const der = (tag: number, content: Buffer): Buffer => {
  const { length } = content
  const header =
    length < 0x80
      ? [length]
      : length < 0x100
        ? [0x81, length]
        : [0x82, length >> 8, length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...header]), content])
}

const sequence = (...items: Buffer[]) => der(0x30, Buffer.concat(items))

const oid = (value: string): Buffer => {
  const [first, second, ...rest] = value.split('.').map(Number)
  const bytes = [first * 40 + second]
  for (const arc of rest) {
    const chunk = [arc & 0x7f]
    for (let remaining = arc >> 7; remaining > 0; remaining >>= 7) {
      chunk.unshift((remaining & 0x7f) | 0x80)
    }
    bytes.push(...chunk)
  }
  return der(0x06, Buffer.from(bytes))
}

const SHA256_WITH_RSA = sequence(
  oid('1.2.840.113549.1.1.11'),
  Buffer.from([0x05, 0x00])
)

const distinguishedName = (commonName: string) =>
  sequence(
    der(
      0x31,
      sequence(oid('2.5.4.3'), der(0x0c, Buffer.from(commonName, 'utf8')))
    )
  )

const selfSignedCertificate = (
  commonName: string,
  privateKey: KeyObject,
  publicKey: KeyObject
): string => {
  const name = distinguishedName(commonName)
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([0x02]))), // v3
    der(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(8)])),
    SHA256_WITH_RSA,
    name,
    sequence(
      der(0x17, Buffer.from('000101000000Z')),
      der(0x17, Buffer.from('491231235959Z'))
    ),
    name,
    publicKey.export({ format: 'der', type: 'spki' })
  )
  const certificate = sequence(
    tbs,
    SHA256_WITH_RSA,
    der(
      0x03,
      Buffer.concat([Buffer.from([0x00]), sign('sha256', tbs, privateKey)])
    )
  )
  const lines = certificate.toString('base64').match(/.{1,64}/g) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}

/** An RSA key pair and its self-signed certificate, for tests. */
export const createTestSigningKeyPair = (
  commonName = 'Dotpress test'
): TestSigningKeyPair => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })
  return {
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    certificate: selfSignedCertificate(commonName, privateKey, publicKey),
  }
}

/** The answer of a user to an AuthnRequest, given to {@link FakeSamlIdp.respond}. */
export interface FakeSamlResponseInput {
  /** `NameID` of the subject. */
  nameId: string
  /** Defaults to `urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified`. */
  nameIdFormat?: string
  /** The `email` attribute. */
  email?: string
  attributes?: Record<string, string | readonly string[]>
  /** `AuthnContextClassRef`. Defaults to `PasswordProtectedTransport`. */
  authnContext?: string
  /** Defaults to the issuer of the request. */
  audience?: string
  /** `Recipient` of the confirmation. Defaults to the ACS URL of the request. */
  recipient?: string
  /** `Destination` of the response. Defaults to `recipient`. */
  destination?: string
  /** Issuer of the response and the assertion. Defaults to `entityId`. */
  issuer?: string
  /** Defaults to the ID of the request; none without request. */
  inResponseTo?: string
  /** Defaults to now. */
  notBefore?: Date
  /** Defaults to 5 minutes from now. */
  notOnOrAfter?: Date
  /** Defaults to a random ID. */
  assertionId?: string
  /** Defaults to `true`. */
  signAssertion?: boolean
  /** Defaults to `false`. */
  signResponse?: boolean
  /** Signs with a key whose certificate is not `certificate`. */
  signWithOtherKey?: boolean
  /** Signs and digests with SHA-1 instead of SHA-256. */
  sha1?: boolean
  /** `StatusCode` of the response. Defaults to `Success`. */
  status?: string
}

/** An AuthnRequest of a redirect URL, read by {@link FakeSamlIdp.readRequest}. */
export interface FakeSamlRequest {
  id: string
  issuer: string
  destination: string | undefined
  assertionConsumerServiceUrl: string | undefined
  /** The XML of the request. */
  xml: string
  /** The query parameters of the redirect URL. */
  parameters: URLSearchParams
}

/** A SAML 2.0 identity provider in memory, for tests. */
export interface FakeSamlIdp {
  readonly entityId: string
  /** Single sign-on URL (HTTP-Redirect binding). */
  readonly ssoUrl: string
  /** Signing certificate (PEM). */
  readonly certificate: string
  /** Reads the AuthnRequest of a redirect URL. */
  readRequest(authnRequestUrl: string | URL): FakeSamlRequest
  /**
   * Plays the login of a user: the form parameters posted to the ACS
   * (`SAMLResponse`). Without request URL, an IdP-initiated response:
   * `audience` and `recipient` are then required.
   */
  respond(
    authnRequestUrl: string | URL | undefined,
    input: FakeSamlResponseInput
  ): URLSearchParams
}

export interface FakeSamlIdpOptions {
  /** Defaults to `https://idp.example.com/saml`. */
  entityId?: string
}

const SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success'
const UNSPECIFIED = 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified'
const PASSWORD =
  'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport'
const PROTOCOL_NS = 'urn:oasis:names:tc:SAML:2.0:protocol'
const ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion'

const escapeXml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const unescapeXml = (value: string) =>
  value
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

const attributeIn = (xml: string, name: string): string | undefined => {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(xml)
  return match ? unescapeXml(match[1]) : undefined
}

const signXml = (
  xml: string,
  element: 'Assertion' | 'Response',
  privateKey: string,
  sha1 = false
): string => {
  const signer = new SignedXml({
    privateKey,
    signatureAlgorithm: sha1
      ? 'http://www.w3.org/2000/09/xmldsig#rsa-sha1'
      : 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  })
  const xpath =
    element === 'Assertion'
      ? "/*[local-name(.)='Response']/*[local-name(.)='Assertion']"
      : "/*[local-name(.)='Response']"
  signer.addReference({
    xpath,
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/2001/10/xml-exc-c14n#',
    ],
    digestAlgorithm: sha1
      ? 'http://www.w3.org/2000/09/xmldsig#sha1'
      : 'http://www.w3.org/2001/04/xmlenc#sha256',
  })
  signer.computeSignature(xml, {
    prefix: 'ds',
    location: {
      reference: `${xpath}/*[local-name(.)='Issuer']`,
      action: 'after',
    },
  })
  return signer.getSignedXml()
}

const randomId = () => `_${randomBytes(16).toString('hex')}`

/**
 * A SAML 2.0 IdP in memory, for the tests of `createSamlProtocol()`: reads
 * AuthnRequests, signs responses with `xml-crypto`.
 */
export const createFakeSamlIdp = (
  options: FakeSamlIdpOptions = {}
): FakeSamlIdp => {
  const entityId = options.entityId ?? 'https://idp.example.com/saml'
  const keys = createTestSigningKeyPair('Fake SAML IdP')
  const otherKeys = createTestSigningKeyPair('Other SAML IdP')

  const readRequest = (authnRequestUrl: string | URL): FakeSamlRequest => {
    const parameters = new URL(authnRequestUrl).searchParams
    const encoded = parameters.get('SAMLRequest')
    if (!encoded) throw new Error('No SAMLRequest in the URL.')
    const xml = inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8')
    const id = attributeIn(xml, 'ID')
    const issuer = /<(?:\w+:)?Issuer[^>]*>([^<]*)<\/(?:\w+:)?Issuer>/.exec(xml)
    if (!id || !issuer) throw new Error('Not an AuthnRequest.')
    return {
      id,
      issuer: unescapeXml(issuer[1]),
      destination: attributeIn(xml, 'Destination'),
      assertionConsumerServiceUrl: attributeIn(
        xml,
        'AssertionConsumerServiceURL'
      ),
      xml,
      parameters,
    }
  }

  return {
    entityId,
    ssoUrl: `${new URL(entityId).origin}/sso`,
    certificate: keys.certificate,
    readRequest,

    respond(authnRequestUrl, input) {
      const request =
        authnRequestUrl === undefined ? undefined : readRequest(authnRequestUrl)
      const audience = input.audience ?? request?.issuer
      const recipient = input.recipient ?? request?.assertionConsumerServiceUrl
      if (!audience || !recipient) {
        throw new TypeError(
          'respond(): give audience and recipient without request.'
        )
      }
      const destination = input.destination ?? recipient
      const issuer = escapeXml(input.issuer ?? entityId)
      const inResponseTo = input.inResponseTo ?? request?.id
      const inResponseToAttribute =
        inResponseTo === undefined
          ? ''
          : ` InResponseTo="${escapeXml(inResponseTo)}"`
      const now = new Date()
      const notBefore = (input.notBefore ?? now).toISOString()
      const notOnOrAfter = (
        input.notOnOrAfter ?? new Date(now.getTime() + 5 * 60_000)
      ).toISOString()
      const attributes = {
        ...(input.email === undefined ? {} : { email: input.email }),
        ...input.attributes,
      }
      const attributeStatement = Object.keys(attributes).length
        ? `<saml:AttributeStatement>${Object.entries(attributes)
            .map(
              ([name, value]) =>
                `<saml:Attribute Name="${escapeXml(name)}">${(typeof value === 'string' ? [value] : value).map((one) => `<saml:AttributeValue>${escapeXml(one)}</saml:AttributeValue>`).join('')}</saml:Attribute>`
            )
            .join('')}</saml:AttributeStatement>`
        : ''

      const assertion =
        `<saml:Assertion xmlns:saml="${ASSERTION_NS}" ID="${escapeXml(input.assertionId ?? randomId())}" Version="2.0" IssueInstant="${now.toISOString()}">` +
        `<saml:Issuer>${issuer}</saml:Issuer>` +
        `<saml:Subject><saml:NameID Format="${escapeXml(input.nameIdFormat ?? UNSPECIFIED)}">${escapeXml(input.nameId)}</saml:NameID>` +
        `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${inResponseToAttribute} NotOnOrAfter="${notOnOrAfter}" Recipient="${escapeXml(recipient)}"/></saml:SubjectConfirmation></saml:Subject>` +
        `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}"><saml:AudienceRestriction><saml:Audience>${escapeXml(audience)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
        `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="${randomId()}"><saml:AuthnContext><saml:AuthnContextClassRef>${escapeXml(input.authnContext ?? PASSWORD)}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
        attributeStatement +
        `</saml:Assertion>`
      let xml =
        `<samlp:Response xmlns:samlp="${PROTOCOL_NS}" xmlns:saml="${ASSERTION_NS}" ID="${randomId()}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${escapeXml(destination)}"${inResponseToAttribute}>` +
        `<saml:Issuer>${issuer}</saml:Issuer>` +
        `<samlp:Status><samlp:StatusCode Value="${escapeXml(input.status ?? SUCCESS)}"/></samlp:Status>` +
        assertion +
        `</samlp:Response>`

      const privateKey = input.signWithOtherKey
        ? otherKeys.privateKey
        : keys.privateKey
      if (input.signAssertion ?? true) {
        xml = signXml(xml, 'Assertion', privateKey, input.sha1)
      }
      if (input.signResponse) {
        xml = signXml(xml, 'Response', privateKey, input.sha1)
      }
      return new URLSearchParams({
        SAMLResponse: Buffer.from(xml, 'utf8').toString('base64'),
      })
    },
  }
}
