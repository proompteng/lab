import { createHash, createHmac } from 'node:crypto'

export const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const DEFAULT_REGION = 'us-east-1'
const DEFAULT_MULTIPART_THRESHOLD_BYTES = 16 * 1024 * 1024
const DEFAULT_MULTIPART_PART_SIZE_BYTES = 8 * 1024 * 1024
const MAX_MULTIPART_PARTS = 10_000
const S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const NON_NEGATIVE_INT_PATTERN = /^\d+$/

export type S3SigV4ErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_KEY'
  | 'INVALID_URI'
  | 'PRECONDITION_FAILED'
  | 'NOT_FOUND'
  | 'HTTP_ERROR'
  | 'TRANSPORT_ERROR'
  | 'MALFORMED_RESPONSE'
  | 'TRUNCATED_BODY'
  | 'BODY_TOO_LARGE'

export class S3SigV4Error extends Error {
  readonly _tag = 'S3SigV4Error' as const
  readonly code: S3SigV4ErrorCode
  readonly status: number | undefined
  readonly key: string | undefined

  constructor(options: {
    readonly code: S3SigV4ErrorCode
    readonly message: string
    readonly status?: number | undefined
    readonly key?: string | undefined
  }) {
    super(options.message)
    this.name = 'S3SigV4Error'
    this.code = options.code
    this.status = options.status
    this.key = options.key
  }
}

export type S3Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface S3SigV4Config {
  readonly endpoint: string
  readonly bucket: string
  readonly region?: string | undefined
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | undefined
  readonly multipartThresholdBytes?: number | undefined
  readonly multipartPartSizeBytes?: number | undefined
  readonly fetchImpl?: S3Fetch | undefined
  readonly now?: (() => Date) | undefined
}

export interface SignS3RequestInput {
  readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE'
  readonly endpoint: string
  readonly bucket: string
  readonly key: string
  readonly region?: string | undefined
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | undefined
  readonly query?: Readonly<Record<string, string>> | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly body?: Uint8Array | undefined
  readonly unsignedPayload?: boolean | undefined
  readonly now?: Date | undefined
}

export interface SignedS3Request {
  readonly url: string
  readonly canonicalUri: string
  readonly canonicalQueryString: string
  readonly canonicalHeaders: string
  readonly signedHeaders: string
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly amzDate: string
  readonly dateStamp: string
  readonly payloadHash: string
  readonly signature: string
  readonly authorization: string
  readonly headers: Readonly<Record<string, string>>
}

export interface S3PutObjectInput {
  readonly key: string
  readonly body: Uint8Array | string | AsyncIterable<Uint8Array>
  readonly contentType?: string | undefined
  readonly ifNoneMatch?: '*' | undefined
  readonly signal?: AbortSignal | undefined
}

export interface S3PutObjectResult {
  readonly uri: string
  readonly key: string
  readonly etag: string | null
  readonly sha256: string
  readonly bytes: number
  readonly multipart: boolean
  readonly partCount: number
}

export interface S3HeadObjectResult {
  readonly exists: boolean
  readonly contentLength: number | null
  readonly etag: string | null
}

export interface S3GetObjectStreamHashResult {
  readonly sha256: string
  readonly bytes: number
  readonly contentLength: number | null
  readonly etag: string | null
}

export interface S3GetObjectBytesResult {
  readonly bytes: Uint8Array
  readonly sha256: string
  readonly contentLength: number | null
  readonly etag: string | null
}

export interface S3SigV4Client {
  readonly bucket: string
  readonly endpoint: string
  readonly region: string
  readonly s3Uri: (key: string) => string
  readonly headObject: (input: {
    readonly key: string
    readonly signal?: AbortSignal | undefined
  }) => Promise<S3HeadObjectResult>
  readonly putObject: (input: S3PutObjectInput) => Promise<S3PutObjectResult>
  readonly getObjectStreamAndHash: (input: {
    readonly key: string
    readonly signal?: AbortSignal | undefined
  }) => Promise<S3GetObjectStreamHashResult>
  readonly getObjectBytes: (input: {
    readonly key: string
    readonly maxBytes: number
    readonly signal?: AbortSignal | undefined
  }) => Promise<S3GetObjectBytesResult>
}

const compareAscii = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const sha256Hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')

const hmacSha256 = (key: Uint8Array | string, data: string): Buffer => createHmac('sha256', key).update(data).digest()

const hmacSha256Hex = (key: Uint8Array | string, data: string): string =>
  createHmac('sha256', key).update(data).digest('hex')

export const awsUriEncode = (value: string, encodeSlash = true): string => {
  const bytes = Buffer.from(value, 'utf8')
  let encoded = ''
  for (const byte of bytes) {
    const unreserved =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d ||
      byte === 0x5f ||
      byte === 0x2e ||
      byte === 0x7e ||
      (!encodeSlash && byte === 0x2f)
    encoded += unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return encoded
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

export const formatAmzDate = (date: Date): { readonly amzDate: string; readonly dateStamp: string } => {
  const year = String(date.getUTCFullYear()).padStart(4, '0')
  const month = pad2(date.getUTCMonth() + 1)
  const day = pad2(date.getUTCDate())
  const hours = pad2(date.getUTCHours())
  const minutes = pad2(date.getUTCMinutes())
  const seconds = pad2(date.getUTCSeconds())
  const dateStamp = `${year}${month}${day}`
  return { dateStamp, amzDate: `${dateStamp}T${hours}${minutes}${seconds}Z` }
}

export const validateS3Bucket = (bucket: string): string => {
  if (!S3_BUCKET_PATTERN.test(bucket)) {
    throw new S3SigV4Error({
      code: 'INVALID_CONFIG',
      message: 'S3 bucket name must match lowercase RFC S3 bucket naming rules',
    })
  }
  return bucket
}

export const validateS3Key = (key: string): string => {
  if (
    key.length === 0 ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    /\s/.test(key) ||
    key.includes('\0') ||
    key.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new S3SigV4Error({
      code: 'INVALID_KEY',
      message: 'S3 object key must be a normalized non-empty relative path without whitespace or traversal segments',
      key,
    })
  }
  return key
}

export const parseS3Uri = (uri: string): { readonly bucket: string; readonly key: string } => {
  if (!uri.startsWith('s3://')) {
    throw new S3SigV4Error({ code: 'INVALID_URI', message: 'S3 URI must begin with s3://' })
  }
  const rest = uri.slice('s3://'.length)
  const slashIndex = rest.indexOf('/')
  if (slashIndex <= 0) {
    throw new S3SigV4Error({ code: 'INVALID_URI', message: 'S3 URI must include both bucket and object key' })
  }
  const bucket = validateS3Bucket(rest.slice(0, slashIndex))
  const key = validateS3Key(rest.slice(slashIndex + 1))
  return { bucket, key }
}

const parseEndpointUrl = (endpoint: string): URL => {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new S3SigV4Error({ code: 'INVALID_CONFIG', message: 'S3 endpoint must be a valid HTTP or HTTPS URL' })
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new S3SigV4Error({
      code: 'INVALID_CONFIG',
      message: 'S3 endpoint must be an http:// or https:// URL without embedded credentials',
    })
  }
  return parsed
}

const sanitizeText = (text: string, secrets: readonly string[]): string => {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join('[REDACTED]')
  }
  out = out.replace(
    /AWS4-HMAC-SHA256\s+Credential=[^,\r\n]+,\s*SignedHeaders=[^,\r\n]+,\s*Signature=[0-9a-f]+/gi,
    '[REDACTED_SIGV4]',
  )
  out = out.replace(/authorization\s*:\s*[^\r\n]+/gi, 'authorization: [REDACTED]')
  return out
}

const escapeXml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

const decodeXmlEntities = (value: string): string =>
  value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

const extractXmlTag = (xml: string, tagName: string): string | undefined => {
  const pattern = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'i')
  const match = pattern.exec(xml)
  const raw = match?.[1]
  return raw === undefined ? undefined : decodeXmlEntities(raw.trim())
}

const parseContentLength = (header: string | null): number | null => {
  if (header === null) return null
  const trimmed = header.trim()
  if (!NON_NEGATIVE_INT_PATTERN.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : null
}

const toFetchBody = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

export const signS3Request = (input: SignS3RequestInput): SignedS3Request => {
  const endpointUrl = parseEndpointUrl(input.endpoint)
  const bucket = validateS3Bucket(input.bucket)
  const key = validateS3Key(input.key)
  const region = (input.region ?? DEFAULT_REGION).trim()
  if (region.length === 0 || input.accessKeyId.trim().length === 0 || input.secretAccessKey.trim().length === 0) {
    throw new S3SigV4Error({
      code: 'INVALID_CONFIG',
      message: 'S3 region, accessKeyId, and secretAccessKey must be non-empty',
    })
  }

  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date())
  const basePath = endpointUrl.pathname.replace(/\/+$/, '')
  const canonicalUri = `${basePath}/${awsUriEncode(bucket, true)}/${awsUriEncode(key, false)}`

  const queryPairs: [string, string][] = []
  if (input.query !== undefined) {
    for (const [qKey, qValue] of Object.entries(input.query)) {
      queryPairs.push([awsUriEncode(qKey, true), awsUriEncode(qValue, true)])
    }
    queryPairs.sort((left, right) => compareAscii(left[0], right[0]) || compareAscii(left[1], right[1]))
  }
  const canonicalQueryString = queryPairs.map(([qKey, qValue]) => `${qKey}=${qValue}`).join('&')

  const payloadHash =
    input.unsignedPayload === true
      ? 'UNSIGNED-PAYLOAD'
      : input.body !== undefined
        ? sha256Hex(input.body)
        : EMPTY_PAYLOAD_SHA256

  const headerMap = new Map<string, string>()
  headerMap.set('host', endpointUrl.host)
  headerMap.set('x-amz-content-sha256', payloadHash)
  headerMap.set('x-amz-date', amzDate)
  if (input.sessionToken !== undefined && input.sessionToken.length > 0) {
    headerMap.set('x-amz-security-token', input.sessionToken.trim())
  }
  if (input.headers !== undefined) {
    for (const [rawName, rawValue] of Object.entries(input.headers)) {
      const normalizedName = rawName.trim().toLowerCase()
      if (normalizedName.length === 0 || normalizedName === 'authorization' || normalizedName === 'host') continue
      headerMap.set(normalizedName, rawValue.trim().replace(/\s+/g, ' '))
    }
  }

  const sortedHeaders = [...headerMap.entries()].sort((left, right) => compareAscii(left[0], right[0]))
  const canonicalHeaders = sortedHeaders.map(([name, value]) => `${name}:${value}\n`).join('')
  const signedHeaders = sortedHeaders.map(([name]) => name).join(';')

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = hmacSha256Hex(kSigning, stringToSign)
  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const requestHeaders: Record<string, string> = {}
  for (const [name, value] of sortedHeaders) {
    if (name === 'host') continue
    requestHeaders[name] = value
  }
  requestHeaders['authorization'] = authorization

  const url = `${endpointUrl.origin}${canonicalUri}${canonicalQueryString.length > 0 ? `?${canonicalQueryString}` : ''}`
  return {
    url,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    amzDate,
    dateStamp,
    payloadHash,
    signature,
    authorization,
    headers: requestHeaders,
  }
}

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const takeFromBuffer = (
  queue: Uint8Array[],
  size: number,
): { readonly taken: Uint8Array<ArrayBuffer>; readonly remainingBytes: number } => {
  const out = new Uint8Array(size)
  let offset = 0
  while (offset < size && queue.length > 0) {
    const head = queue[0]
    if (head === undefined) break
    const needed = size - offset
    if (head.byteLength <= needed) {
      out.set(head, offset)
      offset += head.byteLength
      queue.shift()
    } else {
      out.set(head.subarray(0, needed), offset)
      queue[0] = head.subarray(needed)
      offset += needed
    }
  }
  let remainingBytes = 0
  for (const chunk of queue) remainingBytes += chunk.byteLength
  return { taken: out.subarray(0, offset) as Uint8Array<ArrayBuffer>, remainingBytes }
}

const isAsyncIterable = (value: Uint8Array | string | AsyncIterable<Uint8Array>): value is AsyncIterable<Uint8Array> =>
  typeof value !== 'string' && !(value instanceof Uint8Array)

export const createS3SigV4Client = (config: S3SigV4Config): S3SigV4Client => {
  const endpointUrl = parseEndpointUrl(config.endpoint)
  const normalizedEndpoint = endpointUrl.toString().replace(/\/+$/, '')
  const bucket = validateS3Bucket(config.bucket)
  const region = (config.region ?? DEFAULT_REGION).trim()
  const accessKeyId = config.accessKeyId
  const secretAccessKey = config.secretAccessKey
  const sessionToken = config.sessionToken
  if (region.length === 0 || accessKeyId.trim().length === 0 || secretAccessKey.trim().length === 0) {
    throw new S3SigV4Error({
      code: 'INVALID_CONFIG',
      message: 'S3 region, accessKeyId, and secretAccessKey must be non-empty',
    })
  }
  const multipartThresholdBytes = config.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES
  const multipartPartSizeBytes = config.multipartPartSizeBytes ?? DEFAULT_MULTIPART_PART_SIZE_BYTES
  if (
    !Number.isSafeInteger(multipartThresholdBytes) ||
    multipartThresholdBytes < 1 ||
    !Number.isSafeInteger(multipartPartSizeBytes) ||
    multipartPartSizeBytes < 1
  ) {
    throw new S3SigV4Error({
      code: 'INVALID_CONFIG',
      message: 'S3 multipartThresholdBytes and multipartPartSizeBytes must be positive integers',
    })
  }
  const fetchFn: S3Fetch = config.fetchImpl ?? ((url, init) => globalThis.fetch(url, init))
  const clock = config.now ?? (() => new Date())
  const secrets = sessionToken !== undefined ? [secretAccessKey, sessionToken] : [secretAccessKey]

  const sendSigned = async (request: {
    readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE'
    readonly key: string
    readonly query?: Readonly<Record<string, string>> | undefined
    readonly headers?: Readonly<Record<string, string>> | undefined
    readonly extraUnsignedHeaders?: Readonly<Record<string, string>> | undefined
    readonly body?: Uint8Array | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<Response> => {
    const signed = signS3Request({
      method: request.method,
      endpoint: normalizedEndpoint,
      bucket,
      key: request.key,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken,
      query: request.query,
      headers: request.headers,
      body: request.body,
      now: clock(),
    })
    const headers: Record<string, string> = {
      ...signed.headers,
      ...request.extraUnsignedHeaders,
    }
    try {
      return await fetchFn(signed.url, {
        method: request.method,
        headers,
        body: request.body === undefined ? null : toFetchBody(request.body),
        redirect: 'error',
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
    } catch (cause) {
      const detail = cause instanceof Error ? sanitizeText(cause.message, secrets) : 'unknown transport failure'
      throw new S3SigV4Error({
        code: 'TRANSPORT_ERROR',
        message: `S3 ${request.method} transport failed for ${request.key}: ${detail}`,
        key: request.key,
      })
    }
  }

  const readErrorSnippet = async (response: Response): Promise<string> => {
    try {
      const text = await response.text()
      const code = extractXmlTag(text, 'Code')
      const message = extractXmlTag(text, 'Message')
      const combined =
        code !== undefined || message !== undefined
          ? `${code ?? 'S3Error'}: ${message ?? ''}`.trim()
          : text.slice(0, 256)
      return sanitizeText(combined, secrets)
    } catch {
      return ''
    }
  }

  const s3Uri = (key: string): string => `s3://${bucket}/${validateS3Key(key)}`

  const headObject: S3SigV4Client['headObject'] = async ({ key, signal }) => {
    const validKey = validateS3Key(key)
    const response = await sendSigned({ method: 'HEAD', key: validKey, signal })
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 404) {
      return { exists: false, contentLength: null, etag: null }
    }
    if (!response.ok) {
      throw new S3SigV4Error({
        code: 'HTTP_ERROR',
        message: `S3 HEAD failed with HTTP ${response.status} for ${validKey}`,
        status: response.status,
        key: validKey,
      })
    }
    return {
      exists: true,
      contentLength: parseContentLength(response.headers.get('content-length')),
      etag: response.headers.get('etag'),
    }
  }

  const putSinglePart = async (input: {
    readonly key: string
    readonly bytes: Uint8Array<ArrayBuffer>
    readonly contentType?: string | undefined
    readonly ifNoneMatch?: '*' | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<S3PutObjectResult> => {
    const headers: Record<string, string> = {}
    if (input.contentType !== undefined) headers['content-type'] = input.contentType
    if (input.ifNoneMatch !== undefined) headers['if-none-match'] = input.ifNoneMatch
    const digest = sha256Hex(input.bytes)
    const response = await sendSigned({
      method: 'PUT',
      key: input.key,
      headers,
      body: input.bytes,
      signal: input.signal,
    })
    if (response.status === 412) {
      const detail = await readErrorSnippet(response)
      throw new S3SigV4Error({
        code: 'PRECONDITION_FAILED',
        message: `S3 PUT precondition failed (HTTP 412) for ${input.key}${detail.length > 0 ? `: ${detail}` : ''}`,
        status: 412,
        key: input.key,
      })
    }
    if (!response.ok) {
      const detail = await readErrorSnippet(response)
      throw new S3SigV4Error({
        code: 'HTTP_ERROR',
        message: `S3 PUT failed with HTTP ${response.status} for ${input.key}${detail.length > 0 ? `: ${detail}` : ''}`,
        status: response.status,
        key: input.key,
      })
    }
    await response.body?.cancel().catch(() => undefined)
    return {
      uri: s3Uri(input.key),
      key: input.key,
      etag: response.headers.get('etag'),
      sha256: digest,
      bytes: input.bytes.byteLength,
      multipart: false,
      partCount: 1,
    }
  }

  const abortMultipartUpload = async (key: string, uploadId: string): Promise<void> => {
    try {
      const response = await sendSigned({
        method: 'DELETE',
        key,
        query: { uploadId },
      })
      await response.body?.cancel().catch(() => undefined)
    } catch {
      // Best-effort abort so the original upload failure is preserved.
    }
  }

  const putMultipart = async (input: {
    readonly key: string
    readonly parts: AsyncIterable<Uint8Array<ArrayBuffer>>
    readonly contentType?: string | undefined
    readonly ifNoneMatch?: '*' | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<S3PutObjectResult> => {
    if (input.ifNoneMatch === '*') {
      const existing = await headObject({ key: input.key, signal: input.signal })
      if (existing.exists) {
        throw new S3SigV4Error({
          code: 'PRECONDITION_FAILED',
          message: `S3 object already exists (If-None-Match: *) for ${input.key}`,
          status: 412,
          key: input.key,
        })
      }
    }

    const createHeaders: Record<string, string> = {}
    if (input.contentType !== undefined) createHeaders['content-type'] = input.contentType
    const createResponse = await sendSigned({
      method: 'POST',
      key: input.key,
      query: { uploads: '' },
      headers: createHeaders,
      signal: input.signal,
    })
    if (!createResponse.ok) {
      const detail = await readErrorSnippet(createResponse)
      throw new S3SigV4Error({
        code: 'HTTP_ERROR',
        message: `S3 CreateMultipartUpload failed with HTTP ${createResponse.status} for ${input.key}${detail.length > 0 ? `: ${detail}` : ''}`,
        status: createResponse.status,
        key: input.key,
      })
    }
    const createXml = await createResponse.text()
    const uploadId = extractXmlTag(createXml, 'UploadId')
    if (uploadId === undefined || uploadId.length === 0) {
      throw new S3SigV4Error({
        code: 'MALFORMED_RESPONSE',
        message: `S3 CreateMultipartUpload response missing UploadId for ${input.key}`,
        status: createResponse.status,
        key: input.key,
      })
    }

    const overallHash = createHash('sha256')
    let totalBytes = 0
    const uploadedParts: { readonly partNumber: number; readonly etag: string }[] = []

    try {
      let partNumber = 0
      for await (const partBytes of input.parts) {
        if (partBytes.byteLength === 0) continue
        partNumber += 1
        if (partNumber > MAX_MULTIPART_PARTS) {
          throw new S3SigV4Error({
            code: 'BODY_TOO_LARGE',
            message: `S3 multipart upload exceeded ${MAX_MULTIPART_PARTS} parts for ${input.key}`,
            key: input.key,
          })
        }
        overallHash.update(partBytes)
        totalBytes += partBytes.byteLength
        const partResponse = await sendSigned({
          method: 'PUT',
          key: input.key,
          query: { partNumber: String(partNumber), uploadId },
          body: partBytes,
          signal: input.signal,
        })
        if (!partResponse.ok) {
          const detail = await readErrorSnippet(partResponse)
          throw new S3SigV4Error({
            code: 'HTTP_ERROR',
            message: `S3 UploadPart ${partNumber} failed with HTTP ${partResponse.status} for ${input.key}${detail.length > 0 ? `: ${detail}` : ''}`,
            status: partResponse.status,
            key: input.key,
          })
        }
        const etag = partResponse.headers.get('etag')
        await partResponse.body?.cancel().catch(() => undefined)
        if (etag === null || etag.trim().length === 0) {
          throw new S3SigV4Error({
            code: 'MALFORMED_RESPONSE',
            message: `S3 UploadPart ${partNumber} response missing ETag for ${input.key}`,
            status: partResponse.status,
            key: input.key,
          })
        }
        uploadedParts.push({ partNumber, etag: etag.trim() })
      }

      if (uploadedParts.length === 0) {
        throw new S3SigV4Error({
          code: 'MALFORMED_RESPONSE',
          message: `S3 multipart upload had zero non-empty parts for ${input.key}`,
          key: input.key,
        })
      }

      const completeXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<CompleteMultipartUpload>',
        ...uploadedParts.map(
          (part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`,
        ),
        '</CompleteMultipartUpload>',
      ].join('')
      const completeBody = toFetchBody(Buffer.from(completeXml, 'utf8'))
      const completeHeaders: Record<string, string> = { 'content-type': 'application/xml' }
      if (input.ifNoneMatch !== undefined) completeHeaders['if-none-match'] = input.ifNoneMatch
      const completeResponse = await sendSigned({
        method: 'POST',
        key: input.key,
        query: { uploadId },
        headers: completeHeaders,
        body: completeBody,
        signal: input.signal,
      })
      if (completeResponse.status === 412) {
        const detail = await readErrorSnippet(completeResponse)
        throw new S3SigV4Error({
          code: 'PRECONDITION_FAILED',
          message: `S3 CompleteMultipartUpload precondition failed (HTTP 412) for ${input.key}${detail.length > 0 ? `: ${detail}` : ''}`,
          status: 412,
          key: input.key,
        })
      }
      if (!completeResponse.ok) {
        const detail = await readErrorSnippet(completeResponse)
        throw new S3SigV4Error({
          code: 'HTTP_ERROR',
          message: `S3 CompleteMultipartUpload failed with HTTP ${completeResponse.status} for ${input.key}${detail.length > 0 ? `: ${detail}` : ''}`,
          status: completeResponse.status,
          key: input.key,
        })
      }
      const completeResponseXml = await completeResponse.text()
      const embeddedErrorCode = extractXmlTag(completeResponseXml, 'Code')
      if (embeddedErrorCode !== undefined && /<Error[\s>]/i.test(completeResponseXml)) {
        const embeddedMessage = extractXmlTag(completeResponseXml, 'Message') ?? ''
        throw new S3SigV4Error({
          code: 'HTTP_ERROR',
          message: sanitizeText(
            `S3 CompleteMultipartUpload returned XML error ${embeddedErrorCode}: ${embeddedMessage}`,
            secrets,
          ),
          status: completeResponse.status,
          key: input.key,
        })
      }
      const etag = extractXmlTag(completeResponseXml, 'ETag') ?? completeResponse.headers.get('etag')
      return {
        uri: s3Uri(input.key),
        key: input.key,
        etag: etag ?? null,
        sha256: overallHash.digest('hex'),
        bytes: totalBytes,
        multipart: true,
        partCount: uploadedParts.length,
      }
    } catch (cause) {
      await abortMultipartUpload(input.key, uploadId)
      throw cause
    }
  }

  const putObject: S3SigV4Client['putObject'] = async (input) => {
    const validKey = validateS3Key(input.key)
    if (!isAsyncIterable(input.body)) {
      const bytes =
        typeof input.body === 'string' ? toFetchBody(Buffer.from(input.body, 'utf8')) : toFetchBody(input.body)
      if (bytes.byteLength <= multipartThresholdBytes) {
        return putSinglePart({
          key: validKey,
          bytes,
          contentType: input.contentType,
          ifNoneMatch: input.ifNoneMatch,
          signal: input.signal,
        })
      }
      async function* sliceParts(): AsyncIterable<Uint8Array<ArrayBuffer>> {
        for (let offset = 0; offset < bytes.byteLength; offset += multipartPartSizeBytes) {
          const end = Math.min(offset + multipartPartSizeBytes, bytes.byteLength)
          const slice = new Uint8Array(end - offset)
          slice.set(bytes.subarray(offset, end))
          yield slice
        }
      }
      return putMultipart({
        key: validKey,
        parts: sliceParts(),
        contentType: input.contentType,
        ifNoneMatch: input.ifNoneMatch,
        signal: input.signal,
      })
    }

    const iterator = input.body[Symbol.asyncIterator]()
    const queued: Uint8Array[] = []
    let queuedBytes = 0
    let done = false

    const closeIterator = async (): Promise<void> => {
      if (done) return
      done = true
      try {
        await iterator.return?.()
      } catch {
        // Best-effort cleanup so iterator close errors never mask the primary upload result or error.
      }
    }

    try {
      while (!done && queuedBytes <= multipartThresholdBytes) {
        const next = await iterator.next()
        if (next.done === true) {
          done = true
          break
        }
        if (next.value.byteLength > 0) {
          queued.push(next.value)
          queuedBytes += next.value.byteLength
        }
      }

      if (done) {
        return await putSinglePart({
          key: validKey,
          bytes: concatChunks(queued, queuedBytes),
          contentType: input.contentType,
          ifNoneMatch: input.ifNoneMatch,
          signal: input.signal,
        })
      }

      async function* streamParts(): AsyncIterable<Uint8Array<ArrayBuffer>> {
        let bufferedBytes = queuedBytes
        while (bufferedBytes >= multipartPartSizeBytes) {
          const { taken, remainingBytes } = takeFromBuffer(queued, multipartPartSizeBytes)
          bufferedBytes = remainingBytes
          yield taken
        }
        for (;;) {
          const next = await iterator.next()
          if (next.done === true) {
            done = true
            break
          }
          if (next.value.byteLength === 0) continue
          queued.push(next.value)
          bufferedBytes += next.value.byteLength
          while (bufferedBytes >= multipartPartSizeBytes) {
            const { taken, remainingBytes } = takeFromBuffer(queued, multipartPartSizeBytes)
            bufferedBytes = remainingBytes
            yield taken
          }
        }
        if (bufferedBytes > 0) {
          yield concatChunks(queued, bufferedBytes)
        }
      }

      return await putMultipart({
        key: validKey,
        parts: streamParts(),
        contentType: input.contentType,
        ifNoneMatch: input.ifNoneMatch,
        signal: input.signal,
      })
    } finally {
      await closeIterator()
    }
  }

  const getObjectStreamAndHash: S3SigV4Client['getObjectStreamAndHash'] = async ({ key, signal }) => {
    const validKey = validateS3Key(key)
    const response = await sendSigned({
      method: 'GET',
      key: validKey,
      extraUnsignedHeaders: { 'accept-encoding': 'identity' },
      signal,
    })
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined)
      throw new S3SigV4Error({
        code: 'NOT_FOUND',
        message: `S3 object not found (HTTP 404) for ${validKey}`,
        status: 404,
        key: validKey,
      })
    }
    if (!response.ok) {
      const detail = await readErrorSnippet(response)
      throw new S3SigV4Error({
        code: 'HTTP_ERROR',
        message: `S3 GET failed with HTTP ${response.status} for ${validKey}${detail.length > 0 ? `: ${detail}` : ''}`,
        status: response.status,
        key: validKey,
      })
    }
    const contentLength = parseContentLength(response.headers.get('content-length'))
    const etag = response.headers.get('etag')
    if (response.body === null) {
      if (contentLength === 0) {
        return { sha256: EMPTY_PAYLOAD_SHA256, bytes: 0, contentLength: 0, etag }
      }
      throw new S3SigV4Error({
        code: 'MALFORMED_RESPONSE',
        message: `S3 GET response missing body stream for ${validKey}`,
        status: response.status,
        key: validKey,
      })
    }
    const reader = response.body.getReader()
    const hash = createHash('sha256')
    let bytes = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        hash.update(chunk.value)
        bytes += chunk.value.byteLength
      }
    } catch (cause) {
      await reader.cancel().catch(() => undefined)
      const detail = cause instanceof Error ? sanitizeText(cause.message, secrets) : 'stream read failed'
      throw new S3SigV4Error({
        code: 'TRANSPORT_ERROR',
        message: `S3 GET body stream failed for ${validKey}: ${detail}`,
        key: validKey,
      })
    } finally {
      reader.releaseLock()
    }
    if (contentLength !== null && bytes !== contentLength) {
      throw new S3SigV4Error({
        code: 'TRUNCATED_BODY',
        message: `S3 GET body byte length ${bytes} differs from Content-Length ${contentLength} for ${validKey}`,
        status: response.status,
        key: validKey,
      })
    }
    return {
      sha256: hash.digest('hex'),
      bytes,
      contentLength,
      etag,
    }
  }

  const getObjectBytes: S3SigV4Client['getObjectBytes'] = async ({ key, maxBytes, signal }) => {
    const validKey = validateS3Key(key)
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new S3SigV4Error({ code: 'INVALID_CONFIG', message: 'maxBytes must be a positive integer', key: validKey })
    }
    const response = await sendSigned({
      method: 'GET',
      key: validKey,
      extraUnsignedHeaders: { 'accept-encoding': 'identity' },
      signal,
    })
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined)
      throw new S3SigV4Error({
        code: 'NOT_FOUND',
        message: `S3 object not found (HTTP 404) for ${validKey}`,
        status: 404,
        key: validKey,
      })
    }
    if (!response.ok) {
      const detail = await readErrorSnippet(response)
      throw new S3SigV4Error({
        code: 'HTTP_ERROR',
        message: `S3 GET failed with HTTP ${response.status} for ${validKey}${detail.length > 0 ? `: ${detail}` : ''}`,
        status: response.status,
        key: validKey,
      })
    }
    const contentLength = parseContentLength(response.headers.get('content-length'))
    const etag = response.headers.get('etag')
    if (contentLength !== null && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new S3SigV4Error({
        code: 'BODY_TOO_LARGE',
        message: `S3 object ${validKey} Content-Length ${contentLength} exceeds maxBytes ${maxBytes}`,
        status: response.status,
        key: validKey,
      })
    }
    if (response.body === null) {
      throw new S3SigV4Error({
        code: 'MALFORMED_RESPONSE',
        message: `S3 GET response missing body stream for ${validKey}`,
        status: response.status,
        key: validKey,
      })
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    const hash = createHash('sha256')
    let totalBytes = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        totalBytes += chunk.value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new S3SigV4Error({
            code: 'BODY_TOO_LARGE',
            message: `S3 object ${validKey} exceeded maxBytes ${maxBytes}`,
            status: response.status,
            key: validKey,
          })
        }
        hash.update(chunk.value)
        chunks.push(chunk.value)
      }
    } catch (cause) {
      if (cause instanceof S3SigV4Error) throw cause
      await reader.cancel().catch(() => undefined)
      const detail = cause instanceof Error ? sanitizeText(cause.message, secrets) : 'stream read failed'
      throw new S3SigV4Error({
        code: 'TRANSPORT_ERROR',
        message: `S3 GET body stream failed for ${validKey}: ${detail}`,
        key: validKey,
      })
    } finally {
      reader.releaseLock()
    }
    if (contentLength !== null && totalBytes !== contentLength) {
      throw new S3SigV4Error({
        code: 'TRUNCATED_BODY',
        message: `S3 GET body byte length ${totalBytes} differs from Content-Length ${contentLength} for ${validKey}`,
        status: response.status,
        key: validKey,
      })
    }
    return {
      bytes: concatChunks(chunks, totalBytes),
      sha256: hash.digest('hex'),
      contentLength,
      etag,
    }
  }

  return {
    bucket,
    endpoint: normalizedEndpoint,
    region,
    s3Uri,
    headObject,
    putObject,
    getObjectStreamAndHash,
    getObjectBytes,
  }
}
