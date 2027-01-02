import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { signS3Request } from './s3-sigv4'

export interface MockS3Object {
  readonly bytes: Uint8Array
  readonly contentType: string
  readonly etag: string
}

export interface MockS3RecordedRequest {
  readonly method: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly headers: Readonly<Record<string, string>>
}

export interface MockS3ServerOptions {
  readonly bucket: string
  readonly region?: string | undefined
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | undefined
}

export interface MockS3Server {
  readonly endpoint: string
  readonly bucket: string
  readonly objects: Map<string, MockS3Object>
  readonly requests: MockS3RecordedRequest[]
  readonly activeMultipartUploads: Map<
    string,
    {
      readonly key: string
      readonly contentType: string
      readonly parts: Map<number, { readonly bytes: Uint8Array; readonly etag: string }>
    }
  >
  readonly abortedUploadIds: Set<string>
  readonly corruptGetKeys: Set<string>
  readonly truncateGetKeys: Set<string>
  failPartUpload:
    | ((input: { readonly key: string; readonly partNumber: number; readonly uploadId: string }) => number | null)
    | null
  readonly close: () => Promise<void>
}

const md5Etag = (bytes: Uint8Array): string => `"${createHash('md5').update(bytes).digest('hex')}"`
const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const readBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

const parseAmzDateToDate = (amzDate: string): Date | null => {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate)
  if (match === null) return null
  const [, y, m, d, hh, mm, ss] = match
  return new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}.000Z`)
}

const parseAuthorization = (
  header: string | undefined,
): {
  readonly accessKeyId: string
  readonly dateStamp: string
  readonly region: string
  readonly signedHeaders: readonly string[]
  readonly signature: string
} | null => {
  if (header === undefined) return null
  const match =
    /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(
      header.trim(),
    )
  if (match === null) return null
  const [, accessKeyId, dateStamp, region, signedHeadersRaw, signature] = match
  if (
    accessKeyId === undefined ||
    dateStamp === undefined ||
    region === undefined ||
    signedHeadersRaw === undefined ||
    signature === undefined
  )
    return null
  return {
    accessKeyId,
    dateStamp,
    region,
    signedHeaders: signedHeadersRaw.split(';'),
    signature,
  }
}

const xmlError = (code: string, message: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`

const sendXml = (res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
  const payload = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/xml',
    'content-length': String(payload.byteLength),
    ...headers,
  })
  res.end(payload)
}

export const startMockS3Server = async (options: MockS3ServerOptions): Promise<MockS3Server> => {
  const region = options.region ?? 'us-east-1'
  const objects = new Map<string, MockS3Object>()
  const requests: MockS3RecordedRequest[] = []
  const activeMultipartUploads = new Map<
    string,
    {
      readonly key: string
      readonly contentType: string
      readonly parts: Map<number, { readonly bytes: Uint8Array; readonly etag: string }>
    }
  >()
  const abortedUploadIds = new Set<string>()
  const corruptGetKeys = new Set<string>()
  const truncateGetKeys = new Set<string>()
  let nextUploadNumber = 1

  const serverRef: {
    failPartUpload: MockS3Server['failPartUpload']
  } = { failPartUpload: null }

  const server: Server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const host = req.headers.host ?? '127.0.0.1'
      const rawUrl = new URL(req.url ?? '/', `http://${host}`)
      const body = await readBody(req)

      const query: Record<string, string> = {}
      for (const [k, v] of rawUrl.searchParams.entries()) {
        query[k] = v
      }

      const rawHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') rawHeaders[k.toLowerCase()] = v
        else if (Array.isArray(v)) rawHeaders[k.toLowerCase()] = v.join(',')
      }

      requests.push({ method, path: rawUrl.pathname, query, headers: rawHeaders })

      const segments = rawUrl.pathname.split('/').filter((segment) => segment.length > 0)
      const reqBucket = segments[0] !== undefined ? decodeURIComponent(segments[0]) : ''
      const reqKey = segments
        .slice(1)
        .map((segment) => decodeURIComponent(segment))
        .join('/')
      if (reqBucket !== options.bucket || reqKey.length === 0) {
        sendXml(res, 404, xmlError('NoSuchBucket', 'Bucket or key not found'))
        return
      }

      // Strictly verify AWS SigV4 signature & x-amz-content-sha256 on every request!
      const parsedAuth = parseAuthorization(rawHeaders['authorization'])
      const amzDate = rawHeaders['x-amz-date']
      const contentSha256 = rawHeaders['x-amz-content-sha256']
      const requestDate = amzDate !== undefined ? parseAmzDateToDate(amzDate) : null
      if (parsedAuth === null || requestDate === null || contentSha256 === undefined) {
        sendXml(res, 403, xmlError('AccessDenied', 'Missing or malformed AWS SigV4 headers'))
        return
      }
      if (parsedAuth.accessKeyId !== options.accessKeyId || parsedAuth.region !== region) {
        sendXml(res, 403, xmlError('InvalidAccessKeyId', 'Access key or region mismatch'))
        return
      }
      if (options.sessionToken !== undefined && rawHeaders['x-amz-security-token'] !== options.sessionToken) {
        sendXml(res, 403, xmlError('InvalidToken', 'Session token mismatch'))
        return
      }
      const unsignedPayload = contentSha256 === 'UNSIGNED-PAYLOAD'
      if (!unsignedPayload && sha256Hex(body) !== contentSha256) {
        sendXml(res, 400, xmlError('XAmzContentSHA256Mismatch', 'Body digest differs from x-amz-content-sha256'))
        return
      }

      const headersToSign: Record<string, string> = {}
      for (const name of parsedAuth.signedHeaders) {
        if (
          name === 'host' ||
          name === 'x-amz-date' ||
          name === 'x-amz-content-sha256' ||
          name === 'x-amz-security-token'
        ) {
          continue
        }
        const value = rawHeaders[name]
        if (value === undefined) {
          sendXml(res, 403, xmlError('SignatureDoesNotMatch', `Missing signed header ${name}`))
          return
        }
        headersToSign[name] = value
      }

      const expected = signS3Request({
        method: method as 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE',
        endpoint: `http://${host}`,
        bucket: reqBucket,
        key: reqKey,
        region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        sessionToken: options.sessionToken,
        query,
        headers: headersToSign,
        body: unsignedPayload ? undefined : body,
        unsignedPayload,
        now: requestDate,
      })
      if (expected.signature !== parsedAuth.signature) {
        sendXml(res, 403, xmlError('SignatureDoesNotMatch', 'Calculated SigV4 signature does not match'))
        return
      }

      // Route verified S3 operations
      if (method === 'HEAD') {
        const stored = objects.get(reqKey)
        if (stored === undefined) {
          res.writeHead(404)
          res.end()
          return
        }
        res.writeHead(200, {
          'content-length': String(stored.bytes.byteLength),
          'content-type': stored.contentType,
          etag: stored.etag,
        })
        res.end()
        return
      }

      if (method === 'GET') {
        const stored = objects.get(reqKey)
        if (stored === undefined) {
          sendXml(res, 404, xmlError('NoSuchKey', 'The specified key does not exist'))
          return
        }
        const payload = Buffer.from(stored.bytes)
        if (corruptGetKeys.has(reqKey) && payload.byteLength > 0) {
          payload[0] = (payload[0] ?? 0) ^ 0xff
        }
        if (truncateGetKeys.has(reqKey) && payload.byteLength > 1) {
          res.writeHead(200, {
            'content-length': String(payload.byteLength),
            'content-type': stored.contentType,
            etag: stored.etag,
          })
          res.write(payload.subarray(0, payload.byteLength - 1))
          res.destroy()
          return
        }
        res.writeHead(200, {
          'content-length': String(payload.byteLength),
          'content-type': stored.contentType,
          etag: stored.etag,
        })
        res.end(payload)
        return
      }

      if (method === 'POST' && 'uploads' in query) {
        const uploadId = `upload-${nextUploadNumber++}`
        activeMultipartUploads.set(uploadId, {
          key: reqKey,
          contentType: rawHeaders['content-type'] ?? 'application/octet-stream',
          parts: new Map(),
        })
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${reqBucket}</Bucket><Key>${reqKey}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        )
        return
      }

      if (method === 'PUT' && query['uploadId'] !== undefined && query['partNumber'] !== undefined) {
        const uploadId = query['uploadId']
        const partNumber = Number(query['partNumber'])
        const session = activeMultipartUploads.get(uploadId)
        if (session === undefined || session.key !== reqKey) {
          sendXml(res, 404, xmlError('NoSuchUpload', 'Multipart upload does not exist'))
          return
        }
        const forcedFailure = serverRef.failPartUpload?.({ key: reqKey, partNumber, uploadId }) ?? null
        if (forcedFailure !== null) {
          sendXml(res, forcedFailure, xmlError('InternalError', `Injected part ${partNumber} upload failure`))
          return
        }
        const etag = md5Etag(body)
        session.parts.set(partNumber, { bytes: new Uint8Array(body), etag })
        res.writeHead(200, { etag })
        res.end()
        return
      }

      if (method === 'POST' && query['uploadId'] !== undefined) {
        const uploadId = query['uploadId']
        const session = activeMultipartUploads.get(uploadId)
        if (session === undefined || session.key !== reqKey) {
          sendXml(res, 404, xmlError('NoSuchUpload', 'Multipart upload does not exist'))
          return
        }
        if (rawHeaders['if-none-match'] === '*' && objects.has(reqKey)) {
          sendXml(
            res,
            412,
            xmlError('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold'),
          )
          return
        }
        const xmlText = body.toString('utf8')
        const partMatches = [...xmlText.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)]
        if (partMatches.length === 0) {
          sendXml(res, 400, xmlError('MalformedXML', 'Missing parts in CompleteMultipartUpload'))
          return
        }
        const orderedBuffers: Buffer[] = []
        for (const match of partMatches) {
          const partNum = Number(match[1])
          const rawEtag = (match[2] ?? '').replaceAll('&quot;', '"')
          const storedPart = session.parts.get(partNum)
          if (storedPart === undefined || storedPart.etag !== rawEtag) {
            sendXml(res, 400, xmlError('InvalidPart', `Part ${partNum} missing or ETag mismatch`))
            return
          }
          orderedBuffers.push(Buffer.from(storedPart.bytes))
        }
        const assembled = new Uint8Array(Buffer.concat(orderedBuffers))
        const etag = `"${createHash('md5').update(assembled).digest('hex')}-${partMatches.length}"`
        objects.set(reqKey, { bytes: assembled, contentType: session.contentType, etag })
        activeMultipartUploads.delete(uploadId)
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${reqBucket}</Bucket><Key>${reqKey}</Key><ETag>${etag}</ETag></CompleteMultipartUploadResult>`,
          { etag },
        )
        return
      }

      if (method === 'DELETE' && query['uploadId'] !== undefined) {
        const uploadId = query['uploadId']
        abortedUploadIds.add(uploadId)
        activeMultipartUploads.delete(uploadId)
        res.writeHead(204)
        res.end()
        return
      }

      if (method === 'PUT') {
        if (rawHeaders['if-none-match'] === '*' && objects.has(reqKey)) {
          sendXml(res, 412, xmlError('PreconditionFailed', 'Object already exists'))
          return
        }
        const storedBytes = new Uint8Array(body)
        const etag = md5Etag(storedBytes)
        objects.set(reqKey, {
          bytes: storedBytes,
          contentType: rawHeaders['content-type'] ?? 'application/octet-stream',
          etag,
        })
        res.writeHead(200, { etag })
        res.end()
        return
      }

      sendXml(res, 405, xmlError('MethodNotAllowed', `Unsupported method ${method}`))
    } catch (error) {
      sendXml(res, 500, xmlError('InternalError', error instanceof Error ? error.message : 'Mock server error'))
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  const endpoint = `http://127.0.0.1:${address.port}`

  return {
    endpoint,
    bucket: options.bucket,
    objects,
    requests,
    activeMultipartUploads,
    abortedUploadIds,
    corruptGetKeys,
    truncateGetKeys,
    get failPartUpload() {
      return serverRef.failPartUpload
    },
    set failPartUpload(value) {
      serverRef.failPartUpload = value
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      }),
  }
}
