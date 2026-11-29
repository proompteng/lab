export class BodyTooLargeError extends Error {}

export async function* readBoundedChunks(message: Request | Response, maxBytes: number, signal: AbortSignal) {
  if (Number(message.headers.get('content-length')) > maxBytes) {
    void message.body?.cancel().catch(() => undefined)
    throw new BodyTooLargeError()
  }
  if (!message.body) return
  const reader = message.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const cancel = () => void reader.cancel().catch(() => undefined)
  signal.addEventListener('abort', cancel, { once: true })
  let bytes = 0
  let ended = false
  try {
    while (true) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) {
        ended = true
        yield decoder.decode()
        return
      }
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) throw new BodyTooLargeError()
      yield decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    if (!ended) cancel()
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export const readBoundedText = async (message: Request | Response, maxBytes: number, signal: AbortSignal) => {
  let text = ''
  for await (const chunk of readBoundedChunks(message, maxBytes, signal)) text += chunk
  return text
}
