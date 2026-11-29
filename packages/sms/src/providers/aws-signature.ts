import { hex, hmacSha256, sha256Hex, utf8 } from '../encoding.js'

/** AWS credentials: of an IAM user, or temporary ones (role, Lambda). */
export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  /** Token of temporary credentials. */
  sessionToken?: string | undefined
}

/** A POST request to sign, without query string. */
export interface AwsRequest {
  url: string
  headers: Record<string, string>
  body: string
  region: string
  service: string
  credentials: AwsCredentials
  date: Date
}

/**
 * Headers of a POST request signed with AWS Signature Version 4: the given
 * headers, `x-amz-date`, `x-amz-security-token` for temporary credentials,
 * and `authorization`. Web Crypto only.
 */
export const signAwsRequest = async (
  request: AwsRequest
): Promise<Record<string, string>> => {
  const { url, body, region, service, credentials, date } = request
  const { host, pathname } = new URL(url)
  // 2026-11-29T12:36:00.000Z → 20261129T123600Z
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [
        name.toLowerCase(),
        value.trim().replace(/\s+/g, ' '),
      ])
    ),
    'x-amz-date': amzDate,
    ...(credentials.sessionToken === undefined
      ? {}
      : { 'x-amz-security-token': credentials.sessionToken }),
  }
  const signed = { ...headers, host }
  const names = Object.keys(signed).sort()
  const signedHeaders = names.join(';')
  const canonicalRequest = [
    'POST',
    pathname,
    '',
    ...names.map((name) => `${name}:${signed[name as keyof typeof signed]}`),
    '',
    signedHeaders,
    await sha256Hex(body),
  ].join('\n')
  const scope = `${day}/${region}/${service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n')

  let key: ArrayBuffer | Uint8Array = utf8(`AWS4${credentials.secretAccessKey}`)
  for (const part of [day, region, service, 'aws4_request']) {
    key = await hmacSha256(key, part)
  }
  const signature = hex(await hmacSha256(key, stringToSign))

  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}
