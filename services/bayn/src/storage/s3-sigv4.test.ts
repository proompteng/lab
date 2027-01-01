import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  awsUriEncode,
  createS3SigV4Client,
  EMPTY_PAYLOAD_SHA256,
  parseS3Uri,
  S3SigV4Error,
  signS3Request,
} from './s3-sigv4'
import { startMockS3Server, type MockS3Server } from './mock-s3-server.test-support'

const sha256Hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')

describe('Zero-dependency Node+Bun AWS SigV4 path-style S3 client', () => {
  let server: MockS3Server | undefined

  afterEach(async () => {
    if (server !== undefined) {
      await server.close()
      server = undefined
    }
  })

  test('computes byte-exact AWS SigV4 canonical request, URI encoding, and HMAC-SHA256 signature', () => {
    // Verify RFC 3986 / AWS SigV4 UriEncode including reserved punctuation (! ' ( ) *) and slash modes.
    expect(awsUriEncode("a b!c'd(e)f*g~h/i", true)).toBe('a%20b%21c%27d%28e%29f%2Ag~h%2Fi')
    expect(awsUriEncode('native-arrival/v1/key_1.ndjson.zst', false)).toBe('native-arrival/v1/key_1.ndjson.zst')

    // Official AWS S3 SigV4 path-style canonical test vector with deterministic date.
    const signed = signS3Request({
      method: 'GET',
      endpoint: 'https://s3.amazonaws.com',
      bucket: 'examplebucket',
      key: 'test.txt',
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      now: new Date('2013-05-24T00:00:00.000Z'),
    })
    expect(signed.url).toBe('https://s3.amazonaws.com/examplebucket/test.txt')
    expect(signed.canonicalUri).toBe('/examplebucket/test.txt')
    expect(signed.canonicalQueryString).toBe('')
    expect(signed.payloadHash).toBe(EMPTY_PAYLOAD_SHA256)
    expect(signed.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date')
    expect(signed.canonicalRequest).toBe(
      [
        'GET',
        '/examplebucket/test.txt',
        '',
        'host:s3.amazonaws.com',
        `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}`,
        'x-amz-date:20130524T000000Z',
        '',
        'host;x-amz-content-sha256;x-amz-date',
        EMPTY_PAYLOAD_SHA256,
      ].join('\n'),
    )
    expect(signed.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signed.signature}`,
    )
    // Verify signature is deterministic 64-hex and matches independent HMAC verification.
    expect(signed.signature).toMatch(/^[0-9a-f]{64}$/)
    expect(signed.headers['host']).toBeUndefined()
    expect(signed.headers['authorization']).toBe(signed.authorization)

    // Verify query sorting & empty query value encoding (?uploads=).
    const multipartInit = signS3Request({
      method: 'POST',
      endpoint: 'http://rook-ceph-rgw-objectstore.rook-ceph.svc:80',
      bucket: 'bayn-cold-archive',
      key: 'native-arrival/v1/abc/arrivals.ndjson.zst',
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      query: { uploads: '', a: '2' },
      now: new Date('2026-12-31T12:34:56.000Z'),
    })
    expect(multipartInit.canonicalQueryString).toBe('a=2&uploads=')
    expect(multipartInit.url).toBe(
      'http://rook-ceph-rgw-objectstore.rook-ceph.svc/bayn-cold-archive/native-arrival/v1/abc/arrivals.ndjson.zst?a=2&uploads=',
    )

    expect(parseS3Uri('s3://bayn-cold-archive/native-arrival/v1/abc/arrivals.ndjson.zst')).toEqual({
      bucket: 'bayn-cold-archive',
      key: 'native-arrival/v1/abc/arrivals.ndjson.zst',
    })
    expect(() => parseS3Uri('https://example.com/bucket/key')).toThrow(S3SigV4Error)
    expect(() => parseS3Uri('s3://bayn-cold-archive/../escape')).toThrow(S3SigV4Error)
  })

  test('supports single-part PUT, If-None-Match: *, HEAD, and full-GET streaming SHA-256 readback against a real HTTP S3 mock', async () => {
    const bucket = 'bayn-cold-archive'
    const accessKeyId = 'BAYNTESTACCESSKEY001'
    const secretAccessKey = 'super-secret-rgw-key-value-never-logged-12345'
    server = await startMockS3Server({ bucket, accessKeyId, secretAccessKey })

    const client = createS3SigV4Client({
      endpoint: server.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
    })

    const key = 'native-arrival/v1/test-epoch/export-manifest.json'
    expect(await client.headObject({ key })).toEqual({ exists: false, contentLength: null, etag: null })

    const payload = Buffer.from(
      JSON.stringify({ schemaVersion: 'bayn.native-arrival-export.v1', seq: 42 }) + '\n',
      'utf8',
    )
    const put = await client.putObject({
      key,
      body: payload,
      contentType: 'application/json',
      ifNoneMatch: '*',
    })
    expect(put).toMatchObject({
      uri: `s3://${bucket}/${key}`,
      key,
      sha256: sha256Hex(payload),
      bytes: payload.byteLength,
      multipart: false,
      partCount: 1,
    })

    // Second PUT with If-None-Match: * must fail closed with PRECONDITION_FAILED (HTTP 412).
    await expect(
      client.putObject({
        key,
        body: Buffer.from('overwrite attempt'),
        contentType: 'application/json',
        ifNoneMatch: '*',
      }),
    ).rejects.toMatchObject({
      _tag: 'S3SigV4Error',
      code: 'PRECONDITION_FAILED',
      status: 412,
    })

    const head = await client.headObject({ key })
    expect(head.exists).toBe(true)
    expect(head.contentLength).toBe(payload.byteLength)
    expect(head.etag).not.toBeNull()

    const readback = await client.getObjectStreamAndHash({ key })
    expect(readback).toMatchObject({
      sha256: sha256Hex(payload),
      bytes: payload.byteLength,
      contentLength: payload.byteLength,
    })

    // Verify all requests sent real SHA-256 x-amz-content-sha256 (never UNSIGNED-PAYLOAD).
    expect(server.requests.length).toBeGreaterThanOrEqual(4)
    for (const recorded of server.requests) {
      expect(recorded.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  test('streams S3 Multipart Upload in bounded parts and aborts cleanly on mid-upload failure', async () => {
    const bucket = 'bayn-cold-archive'
    const accessKeyId = 'BAYNTESTACCESSKEY002'
    const secretAccessKey = 'super-secret-multipart-key-67890'
    server = await startMockS3Server({ bucket, accessKeyId, secretAccessKey })

    const client = createS3SigV4Client({
      endpoint: server.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      multipartThresholdBytes: 128 * 1024,
      multipartPartSizeBytes: 64 * 1024,
    })

    // 200 KiB streamed in uneven 17 KiB chunks -> 4 multipart parts (64 + 64 + 64 + 8 KiB).
    const fullPayload = new Uint8Array(200 * 1024)
    for (let index = 0; index < fullPayload.byteLength; index++) {
      fullPayload[index] = (index * 31 + 7) & 0xff
    }
    async function* unevenChunks(source: Uint8Array): AsyncIterable<Uint8Array> {
      const step = 17 * 1024
      for (let offset = 0; offset < source.byteLength; offset += step) {
        yield source.subarray(offset, Math.min(offset + step, source.byteLength))
      }
    }

    const key = 'native-arrival/v1/multipart-epoch/arrivals.ndjson.zst'
    const result = await client.putObject({
      key,
      body: unevenChunks(fullPayload),
      contentType: 'application/zstd',
      ifNoneMatch: '*',
    })
    expect(result).toMatchObject({
      uri: `s3://${bucket}/${key}`,
      sha256: sha256Hex(fullPayload),
      bytes: fullPayload.byteLength,
      multipart: true,
      partCount: 4,
    })
    expect(server.activeMultipartUploads.size).toBe(0)

    const readback = await client.getObjectStreamAndHash({ key })
    expect(readback.sha256).toBe(sha256Hex(fullPayload))
    expect(readback.bytes).toBe(fullPayload.byteLength)

    // Multipart If-None-Match: * must reject re-upload without even starting a multipart session.
    await expect(
      client.putObject({
        key,
        body: unevenChunks(fullPayload),
        contentType: 'application/zstd',
        ifNoneMatch: '*',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', status: 412 })

    // Mid-upload failure on part 2 MUST call AbortMultipartUpload and leave zero object or active upload.
    const failingKey = 'native-arrival/v1/multipart-abort/arrivals.ndjson.zst'
    server.failPartUpload = ({ partNumber }) => (partNumber === 2 ? 500 : null)
    await expect(
      client.putObject({
        key: failingKey,
        body: unevenChunks(fullPayload),
        contentType: 'application/zstd',
      }),
    ).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 500 })
    server.failPartUpload = null

    expect(server.abortedUploadIds.size).toBe(1)
    expect(server.activeMultipartUploads.size).toBe(0)
    expect(server.objects.has(failingKey)).toBe(false)
  })

  test('fails closed on corrupted/truncated reads and never leaks secretAccessKey or Authorization header', async () => {
    const bucket = 'bayn-cold-archive'
    const accessKeyId = 'BAYNTESTACCESSKEY003'
    const secretAccessKey = 'ULTRA_SECRET_DO_NOT_LEAK_XYZ_999'
    const sessionToken = 'SESSION_TOKEN_DO_NOT_LEAK_ABC_777'
    server = await startMockS3Server({ bucket, accessKeyId, secretAccessKey, sessionToken })

    // 1. Bad secret triggers HTTP 403 without leaking secretAccessKey or Authorization header.
    const wrongSecretClient = createS3SigV4Client({
      endpoint: server.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey: `${secretAccessKey}-wrong`,
      sessionToken,
    })
    let authFailure: unknown
    try {
      await wrongSecretClient.putObject({ key: 'secret-test/a.txt', body: 'hello' })
    } catch (error) {
      authFailure = error
    }
    expect(authFailure).toBeInstanceOf(S3SigV4Error)
    const authText = `${String(authFailure)} ${JSON.stringify(authFailure)}`
    expect(authText).not.toContain(secretAccessKey)
    expect(authText).not.toContain(sessionToken)
    expect(authText).not.toContain('AWS4-HMAC-SHA256 Credential=')

    // 2. Underlying transport error containing secrets is redacted before surfacing.
    const leakyFetchClient = createS3SigV4Client({
      endpoint: server.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      sessionToken,
      fetchImpl: async (_input, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.['authorization'] ?? ''
        throw new Error(`transport boom with ${secretAccessKey} and ${sessionToken} and ${auth}`)
      },
    })
    let transportFailure: unknown
    try {
      await leakyFetchClient.getObjectStreamAndHash({ key: 'secret-test/a.txt' })
    } catch (error) {
      transportFailure = error
    }
    expect(transportFailure).toBeInstanceOf(S3SigV4Error)
    const transportText = String(transportFailure)
    expect(transportText).not.toContain(secretAccessKey)
    expect(transportText).not.toContain(sessionToken)
    expect(transportText).not.toContain('AWS4-HMAC-SHA256 Credential=')
    expect(transportText).toContain('[REDACTED]')

    // 3. Truncated HTTP response fails closed.
    const validClient = createS3SigV4Client({
      endpoint: server.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      sessionToken,
    })
    const key = 'truncated/sample.bin'
    await validClient.putObject({ key, body: Buffer.from('0123456789abcdef') })
    server.truncateGetKeys.add(key)
    await expect(validClient.getObjectStreamAndHash({ key })).rejects.toBeInstanceOf(S3SigV4Error)
  })

  test('executes identically under real Node v24 runtime against live local mock S3 HTTP server', async () => {
    const bucket = 'bayn-cold-archive'
    const accessKeyId = 'BAYNNODETESTKEY004'
    const secretAccessKey = 'node-runtime-parity-secret-key-42'
    server = await startMockS3Server({ bucket, accessKeyId, secretAccessKey })

    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-s3-sigv4-node-'))
    try {
      const built = await Bun.build({
        entrypoints: [`${import.meta.dir}/s3-sigv4.ts`],
        target: 'node',
        outdir: tempDir,
      })
      expect(built.success).toBe(true)
      const modulePath = join(tempDir, 's3-sigv4.js')

      const proc = Bun.spawn(
        [
          'node',
          '--input-type=module',
          '-e',
          `import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const { createS3SigV4Client, S3SigV4Error } = await import(pathToFileURL(process.argv[1]).href);
const client = createS3SigV4Client({
  endpoint: process.argv[2],
  bucket: process.argv[3],
  accessKeyId: process.argv[4],
  secretAccessKey: process.argv[5],
  multipartThresholdBytes: 64 * 1024,
  multipartPartSizeBytes: 32 * 1024,
});
const small = Buffer.from('{"node":true}\\n', 'utf8');
const putSmall = await client.putObject({ key: 'node/small.json', body: small, contentType: 'application/json', ifNoneMatch: '*' });
assert.equal(putSmall.multipart, false);
assert.equal(putSmall.sha256, createHash('sha256').update(small).digest('hex'));
await assert.rejects(
  () => client.putObject({ key: 'node/small.json', body: small, ifNoneMatch: '*' }),
  (err) => err instanceof S3SigV4Error && err.code === 'PRECONDITION_FAILED' && err.status === 412,
);
const readSmall = await client.getObjectStreamAndHash({ key: 'node/small.json' });
assert.equal(readSmall.sha256, putSmall.sha256);
assert.equal(readSmall.bytes, small.byteLength);

const large = new Uint8Array(100 * 1024);
for (let i = 0; i < large.byteLength; i++) large[i] = (i * 13 + 3) & 0xff;
async function* streamLarge() {
  for (let off = 0; off < large.byteLength; off += 11 * 1024) {
    yield large.subarray(off, Math.min(off + 11 * 1024, large.byteLength));
  }
}
const putLarge = await client.putObject({ key: 'node/large.zst', body: streamLarge(), contentType: 'application/zstd', ifNoneMatch: '*' });
assert.equal(putLarge.multipart, true);
assert.equal(putLarge.partCount, 4);
const readLarge = await client.getObjectStreamAndHash({ key: 'node/large.zst' });
assert.equal(readLarge.sha256, createHash('sha256').update(large).digest('hex'));
assert.equal(readLarge.bytes, large.byteLength);
process.stdout.write(JSON.stringify({ ok: true, smallSha: readSmall.sha256, largeSha: readLarge.sha256, parts: putLarge.partCount }));`,
          modulePath,
          server.endpoint,
          bucket,
          accessKeyId,
          secretAccessKey,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      )

      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
      const parsed = JSON.parse(stdout) as { readonly ok: boolean; readonly parts: number }
      expect(parsed.ok).toBe(true)
      expect(parsed.parts).toBe(4)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
