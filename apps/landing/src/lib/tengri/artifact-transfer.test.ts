import { rejects } from 'node:assert/strict'
import { expect, test } from 'bun:test'
import { artifactURL, isDownloadPath, playableType } from './artifact-path'
import { artifactResponse, type DownloadPart } from './artifact-transfer'

const path = '/workspace/Downloads/June, Bai & Cookie.mp4'
const request = (range?: string, inline = true) =>
  new Request('https://desktop.test' + artifactURL('my-workspace', path, inline), {
    headers: range ? { Range: range } : {},
  })
const chunk = 2 * 1024 * 1024
const content = new Uint8Array(2 * chunk + 113)
for (let i = 0; i < content.length; i++) content[i] = i % 251
const serve = async ({ offset, length }: DownloadPart) => ({
  size: content.length,
  version: 'first',
  content: content.slice(offset, offset + length),
})

test('download links keep only ordinary workspace Downloads paths and encode filenames once', () => {
  expect(isDownloadPath(path)).toBe(true)
  expect(isDownloadPath('/workspace/Downloads/demo/図表 ③.zip')).toBe(true)
  const link = new URL(artifactURL('my-workspace', path), 'https://desktop.test')
  expect(link.searchParams.get('path')).toBe(path)
  expect(playableType('film.MP4')).toBe('video/mp4')
  expect(playableType('site.svg')).toBe('')
  for (const file of [
    '/workspace/data.txt',
    '/workspace/Downloads/',
    '/workspace/Downloads/./a',
    '/workspace/Downloads/.private',
    '/workspace/Downloads/a//b',
    '/workspace/Downloads/../x',
    '/workspace/Downloads/b?x=3',
    '/workspace/Downloads/evil\n',
    '/workspace/Downloads/name\u202e.pdf',
    '/workspace/Downloads/' + '界'.repeat(1500),
  ])
    expect(isDownloadPath(file)).toBe(false)
})
test('a full download pins the first version and reads only requested chunks', async () => {
  const reads: DownloadPart[] = []
  const reply = await artifactResponse(request(undefined, false), path, content.length, async (p) => {
    reads.push(p)
    return serve(p)
  })
  expect(reply.status).toBe(200)
  expect(reply.headers.get('Content-Type')).toBe('application/octet-stream')
  expect(reply.headers.get('Content-Disposition')).toContain('attachment;')
  expect(reply.headers.get('Content-Disposition')).toContain('June%2C%20Bai%20%26%20Cookie.mp4')
  expect(reply.headers.get('Content-Length')).toBe(String(content.length))
  expect(reads).toHaveLength(1)
  expect(Buffer.from(await reply.arrayBuffer()).equals(Buffer.from(content))).toBe(true)
  expect(reads).toEqual([
    { offset: 0, length: chunk, version: undefined },
    { offset: chunk, length: chunk, version: 'first' },
    { offset: chunk * 2, length: 113, version: 'first' },
  ])
})
test('video ranges include first, middle, open and suffix requests, plus invalid and empty cases', async () => {
  const n = content.length
  for (const [requestRange, begin, end] of [
    ['0-0', 0, 1],
    ['31-36', 31, 37],
    [n - 6 + '-', n - 6, n],
    [n - 3 + '-' + (n + 2), n - 3, n],
    ['-10', n - 10, n],
  ] as const) {
    const reply = await artifactResponse(request('bytes=' + requestRange), path, n, serve)
    expect(reply.status).toBe(206)
    expect(reply.headers.get('Content-Type')).toBe('video/mp4')
    expect(reply.headers.get('Content-Range')).toBe('bytes ' + begin + '-' + (end - 1) + '/' + n)
    expect(new Uint8Array(await reply.arrayBuffer())).toEqual(content.slice(begin, end))
  }
  for (const bad of ['bytes=-0', 'bytes=52-48', 'bytes=' + n + '-']) {
    const r = await artifactResponse(request(bad), path, n, async () => {
      throw new Error('unexpected read')
    })
    expect(r.status).toBe(416)
    expect(r.headers.get('Content-Range')).toBe('bytes */' + n)
  }
  const empty = await artifactResponse(request(), path, 0, async () => ({
    content: new Uint8Array(),
    size: 0,
    version: 'empty',
  }))
  expect((await empty.arrayBuffer()).byteLength).toBe(0)
  const head = await artifactResponse(new Request(request(), { method: 'HEAD' }), path, n, async () => {
    throw new Error('unexpected read')
  })
  expect(head.headers.get('Content-Length')).toBe(String(n))
  expect(head.body).toBeNull()
})
test('a partial stream rejects replacement, size churn, missing bytes and stops after cancellation', async () => {
  for (const changed of [{ version: 'new' }, { size: 9 }, { content: new Uint8Array() }]) {
    const reply = await artifactResponse(request(), path, content.length, async (p) => ({
      ...(await serve(p)),
      ...(p.offset ? changed : {}),
    }))
    await rejects(reply.arrayBuffer(), /file changed/)
  }
  let calls = 0
  const r = await artifactResponse(request(), path, content.length, async (p) => {
    calls++
    return serve(p)
  })
  await r.body!.cancel()
  expect(calls).toBe(1)
})
test('an executable file downloads as an attachment even if media display is requested', async () => {
  const r = await artifactResponse(request('bytes=0-0'), '/workspace/Downloads/猫 "play".html', content.length, serve)
  expect(r.headers.get('Content-Disposition')).toContain('attachment;')
  expect(r.headers.get('Content-Type')).toBe('application/octet-stream')
  expect(r.headers.get('Content-Security-Policy')).toContain('sandbox')
  expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(r.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
})

test('a change before the first read reports a conflict and abort during a read stops the stream', async () => {
  const changed = await artifactResponse(request(), path, content.length - 1, serve)
  expect(changed.status).toBe(409)
  expect(changed.headers.has('Content-Disposition')).toBe(false)
  const abort = new AbortController()
  const reply = await artifactResponse(
    new Request(request(), { signal: abort.signal }),
    path,
    content.length,
    async (part) => {
      if (part.offset) abort.abort()
      return serve(part)
    },
  )
  await rejects(reply.arrayBuffer(), { name: 'AbortError' })
})
