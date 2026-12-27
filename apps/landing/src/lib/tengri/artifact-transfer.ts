import { playableType } from './artifact-path'

export type DownloadPart = { offset: number; length: number; version?: string }
type Reader = (
  part: DownloadPart,
  signal: AbortSignal,
) => Promise<{ version: string; content: Uint8Array; size: number }>
class FileChanged extends Error {}
const chunkBytes = 2 * 1024 * 1024

// A browser may ask for a suffix to find a video index. Multiple ranges
// aren't needed here and are served as a normal full response.
function rangeFor(value: string | null, total: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value?.trim() ?? '')
  if (!match || (!match[1] && !match[2])) return { start: 0, end: total, partial: false }
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]) + 1, total) : total
  if (start >= end || start >= total) return null
  return { start, end, partial: true }
}

function disposition(path: string, inline: boolean) {
  const name = path.split('/').at(-1) || 'download'
  const ascii = name.replace(/[^A-Za-z0-9. _-]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return (inline ? 'inline' : 'attachment') + '; filename="' + ascii + "\"; filename*=UTF-8''" + encoded
}

export async function artifactResponse(request: Request, path: string, total: number, read: Reader) {
  const media = new URL(request.url).searchParams.get('media') === '1' ? playableType(path) : ''
  const range = rangeFor(request.headers.has('if-range') ? null : request.headers.get('range'), total)
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  })
  if (!range) {
    headers.set('Content-Range', 'bytes */' + total)
    return new Response(null, { status: 416, headers })
  }
  const { start, end, partial } = range
  if (partial) headers.set('Content-Range', 'bytes ' + start + '-' + (end - 1) + '/' + total)
  headers.set('Content-Disposition', disposition(path, Boolean(media)))
  headers.set('Content-Type', media || 'application/octet-stream')
  headers.set('Content-Length', String(end - start))
  const init = { status: partial ? 206 : 200, headers }
  if (request.method === 'HEAD') return new Response(null, init)

  const cancel = new AbortController()
  const signal = AbortSignal.any([request.signal, cancel.signal])
  let offset = start,
    version: string | undefined
  async function next() {
    signal.throwIfAborted()
    const length = Math.min(chunkBytes, end - offset)
    const part = await read({ offset, length: Math.max(1, length), version }, signal)
    if (part.size !== total || part.content.length !== length || !part.version || (version && part.version !== version))
      throw new FileChanged('The file changed. Start the download again.')
    offset += length
    version = part.version
    return part.content
  }
  // Authorize and verify the first read before committing the HTTP status.
  let first: Uint8Array
  try {
    first = await next()
  } catch (error) {
    if (!(error instanceof FileChanged)) throw error
    return Response.json({ error: error.message }, { status: 409, headers: { 'Cache-Control': 'private, no-store' } })
  }
  if (offset === end) return new Response(new Uint8Array(first), init)
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(first)
      },
      async pull(controller) {
        const content = await next()
        signal.throwIfAborted()
        controller.enqueue(content)
        if (offset === end) controller.close()
      },
      cancel() {
        cancel.abort()
      },
    }),
    init,
  )
}
