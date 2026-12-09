import { createHash, createHmac } from 'node:crypto'

export type ArtifactUploadConfig = {
  endpoint: string
  accessKey: string
  secretKey: string
  bucket: string
  region: string
  secure: boolean
}

export type ArtifactUploadOptions = {
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  now?: () => Date
  signal?: AbortSignal
}

const DEFAULT_REGION = 'us-east-1'

const normalizeNonEmpty = (value: string | undefined | null) => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

const parseBool = (value: string | undefined | null) => {
  const normalized = value?.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

const firstNonEmpty = (...values: Array<string | undefined | null>) => {
  for (const value of values) {
    const normalized = normalizeNonEmpty(value)
    if (normalized) return normalized
  }
  return null
}

export class ArtifactUploadConfigurationError extends Error {
  constructor(readonly missingCredentials: boolean) {
    super(
      'artifact upload requires AGENTS_ARTIFACTS_ENDPOINT, AGENTS_ARTIFACTS_ACCESS_KEY_ID, AGENTS_ARTIFACTS_SECRET_ACCESS_KEY, and AGENTS_ARTIFACTS_BUCKET',
    )
  }
}

export const resolveArtifactUploadConfig = (
  env: Record<string, string | undefined> = process.env,
): ArtifactUploadConfig | null => {
  const endpointRaw = firstNonEmpty(
    env.AGENTS_ARTIFACTS_ENDPOINT,
    env.MINIO_ENDPOINT,
    env.AWS_ENDPOINT_URL_S3,
    env.AWS_ENDPOINT_URL,
  )
  const accessKey = firstNonEmpty(
    env.AGENTS_ARTIFACTS_ACCESS_KEY_ID,
    env.MINIO_ACCESS_KEY,
    env.AWS_ACCESS_KEY_ID,
    env.accesskey,
  )
  const secretKey = firstNonEmpty(
    env.AGENTS_ARTIFACTS_SECRET_ACCESS_KEY,
    env.MINIO_SECRET_KEY,
    env.AWS_SECRET_ACCESS_KEY,
    env.secretkey,
  )
  const bucket = firstNonEmpty(env.AGENTS_ARTIFACTS_BUCKET, env.MINIO_BUCKET, env.ARTIFACT_BUCKET)
  if (!endpointRaw && !accessKey && !secretKey && !bucket) return null
  if (!endpointRaw || !accessKey || !secretKey || !bucket) {
    throw new ArtifactUploadConfigurationError(!accessKey || !secretKey)
  }

  const explicitSecure = parseBool(env.AGENTS_ARTIFACTS_SECURE) || parseBool(env.MINIO_SECURE)
  const endpoint =
    endpointRaw.startsWith('http://') || endpointRaw.startsWith('https://')
      ? endpointRaw
      : `${explicitSecure ? 'https' : 'http'}://${endpointRaw}`

  return {
    endpoint,
    accessKey,
    secretKey,
    bucket,
    region: firstNonEmpty(env.AGENTS_ARTIFACTS_REGION, env.MINIO_REGION, env.AWS_REGION) ?? DEFAULT_REGION,
    secure: endpoint.startsWith('https://'),
  }
}

const awsEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

const encodePath = (path: string) =>
  path
    .split('/')
    .map((segment) => awsEncode(segment))
    .join('/')
    .replace(/\/+/g, '/')

const sha256Hex = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest()

const hmacHex = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest('hex')

const toAmzDates = (date: Date) => {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    datestamp: iso.slice(0, 8),
  }
}

const signingKey = (secretKey: string, datestamp: string, region: string) => {
  const dateKey = hmac(`AWS4${secretKey}`, datestamp)
  const regionKey = hmac(dateKey, region)
  const serviceKey = hmac(regionKey, 's3')
  return hmac(serviceKey, 'aws4_request')
}

export const normalizeArtifactKey = (key: string) =>
  key
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('/')

const buildObjectUrl = (config: ArtifactUploadConfig, key: string) => {
  const endpoint = new URL(config.endpoint)
  const basePath = endpoint.pathname === '/' ? '' : endpoint.pathname.replace(/\/$/, '')
  const canonicalUri = encodePath(`${basePath}/${config.bucket}/${key}`)
  endpoint.pathname = canonicalUri
  endpoint.search = ''
  return { url: endpoint.toString(), canonicalUri, host: endpoint.host }
}

const requestS3Object = async (input: {
  method: 'GET' | 'PUT'
  range?: string
  ifNoneMatch?: string
  allowPreconditionFailed?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  config: ArtifactUploadConfig
  key: string
  body: Buffer
  fetch: typeof fetch
  now: Date
}) => {
  input.signal?.throwIfAborted()
  const key = normalizeArtifactKey(input.key)
  if (!key) throw new Error('artifact upload key is empty')

  const { amzDate, datestamp } = toAmzDates(input.now)
  const payloadHash = sha256Hex(input.body)
  const { url, canonicalUri, host } = buildObjectUrl(input.config, key)
  const signedHeaderEntries: Array<[string, string]> = [
    ['host', host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ]
  if (input.ifNoneMatch) {
    signedHeaderEntries.push(['if-none-match', input.ifNoneMatch])
  }
  signedHeaderEntries.sort(([left], [right]) => left.localeCompare(right))
  const signedHeaders = signedHeaderEntries.map(([name]) => name).join(';')
  const canonicalHeaders = `${signedHeaderEntries.map(([name, value]) => `${name}:${value}`).join('\n')}\n`
  const canonicalRequest = [input.method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${datestamp}/${input.config.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = hmacHex(signingKey(input.config.secretKey, datestamp, input.config.region), stringToSign)
  const authorization = [
    `AWS4-HMAC-SHA256 Credential=${input.config.accessKey}/${scope}`,
    `SignedHeaders=${signedHeaders}`,
    `Signature=${signature}`,
  ].join(', ')

  const timeout = AbortSignal.timeout(input.timeoutMs ?? 15_000)
  const requestInit: RequestInit & { decompress?: boolean } = {
    method: input.method,
    redirect: 'error',
    headers: {
      Authorization: authorization,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...(input.ifNoneMatch ? { 'if-none-match': input.ifNoneMatch } : {}),
      ...(input.range ? { Range: input.range } : {}),
    },
    ...(input.method === 'PUT' ? { body: new Uint8Array(input.body).buffer } : { decompress: false }),
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  }
  const response = await input.fetch(url, requestInit)
  if (!response.ok && !(input.allowPreconditionFailed && response.status === 412)) {
    await response.body?.cancel()
    throw new ArtifactStorageError(
      response.status,
      `artifact ${input.method === 'PUT' ? 'upload' : 'read'} failed for s3://${input.config.bucket}/${key}: HTTP ${response.status}`,
    )
  }
  return response
}

export class ArtifactStorageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export class ArtifactConflictError extends Error {}

export class ArtifactVerificationError extends Error {}

type S3ObjectRequest = {
  timeoutMs?: number
  signal?: AbortSignal
  config: ArtifactUploadConfig
  key: string
  fetch: typeof fetch
  now: Date
}

export const putS3Object = async (input: S3ObjectRequest & { body: Buffer; ifNoneMatch?: string }) => {
  const response = await requestS3Object({ ...input, method: 'PUT' })
  await response.body?.cancel()
}

export const readS3ObjectSha256 = async (input: S3ObjectRequest & { maxBytes: number }) => {
  const response = await requestS3Object({
    ...input,
    method: 'GET',
    body: Buffer.alloc(0),
  })
  const reader = response.body?.getReader()
  const hash = createHash('sha256')
  let bytes = 0
  if (reader) {
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        bytes += chunk.value.byteLength
        if (bytes > input.maxBytes) {
          throw new ArtifactVerificationError('artifact readback exceeds its byte budget')
        }
        hash.update(chunk.value)
      }
    } finally {
      await reader.cancel()
    }
  }
  return { sha256: hash.digest('hex'), bytes }
}

export const putAndVerifyS3Object = async (
  input: S3ObjectRequest & {
    body: Buffer
    expectedSha256?: string
    ifNoneMatch?: string
    maxBytes: number
  },
) => {
  const normalizedKey = normalizeArtifactKey(input.key)
  if (!normalizedKey) throw new Error('artifact upload key is empty')
  const computedSha256 = sha256Hex(input.body)
  if (input.expectedSha256 && input.expectedSha256 !== computedSha256) {
    throw new ArtifactVerificationError('uploaded artifact body does not match declared SHA-256')
  }
  const ifNoneMatch = input.ifNoneMatch ?? '*'
  const putResponse = await requestS3Object({
    ...input,
    key: normalizedKey,
    method: 'PUT',
    ifNoneMatch,
    allowPreconditionFailed: ifNoneMatch === '*',
  })
  const existed = putResponse.status === 412
  await putResponse.body?.cancel()

  const readback = await readS3ObjectSha256({
    ...input,
    key: normalizedKey,
    maxBytes: input.maxBytes,
  })
  if (readback.bytes !== input.body.byteLength || readback.sha256 !== computedSha256) {
    if (existed) {
      throw new ArtifactConflictError(
        `artifact already exists at s3://${input.config.bucket}/${normalizedKey} with different content`,
      )
    }
    throw new ArtifactVerificationError(
      `artifact readback SHA-256 verification failed for s3://${input.config.bucket}/${normalizedKey}`,
    )
  }

  return {
    key: normalizedKey,
    url: `s3://${input.config.bucket}/${normalizedKey}`,
    sha256: readback.sha256,
    bytes: readback.bytes,
    verifiedReadback: true as const,
  }
}

export const getS3ObjectTail = async (input: S3ObjectRequest & { maxBytes?: number }) => {
  const maxBytes = input.maxBytes ?? 524_288
  const response = await requestS3Object({
    ...input,
    method: 'GET',
    body: Buffer.alloc(0),
    range: `bytes=-${maxBytes}`,
  })
  const reader = response.body?.getReader()
  if (!reader) throw new Error('retained log response has no body')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > maxBytes) throw new Error('retained log response exceeds its byte budget')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel()
  }
  const start = Number(response.headers.get('content-range')?.match(/^bytes (\d+)-/)?.[1] ?? 0)
  const text = Buffer.concat(chunks).toString('utf8')
  const firstNewline = text.indexOf('\n')
  return { text: start > 0 ? (firstNewline < 0 ? '' : text.slice(firstNewline + 1)) : text, truncated: start > 0 }
}
