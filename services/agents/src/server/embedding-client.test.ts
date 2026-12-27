import { expect, it, vi } from 'vitest'

import { requestEmbedding } from './embedding-client'

it('cancels a stalled embedding at the caller deadline before the configured provider timeout', async () => {
  let providerSignal: AbortSignal | undefined
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const signal = init?.signal
    if (!signal) throw new Error('Missing embedding cancellation signal')
    providerSignal = signal
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  try {
    const controller = new AbortController()
    const pending = requestEmbedding(
      'query',
      {
        apiBaseUrl: 'http://embedding.example.test/v1',
        apiKey: '',
        model: 'test',
        dimension: 3,
        timeoutMs: 120_000,
        maxInputChars: 100,
      },
      controller.signal,
    )
    controller.abort(new Error('Memory source deadline'))
    await expect(pending).rejects.toThrow('Memory source deadline')
    expect(providerSignal?.aborted).toBe(true)
  } finally {
    fetcher.mockRestore()
  }
})

it('routes interactive queries to the interactive endpoint with deadline header and marks background writes', async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = []
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    seen.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    })
    return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] })
  })
  try {
    const config = {
      apiBaseUrl: 'http://saigak.saigak.svc.cluster.local:11434/v1',
      interactiveApiBaseUrl: 'http://saigak.saigak.svc.cluster.local:11436/v1',
      apiKey: null,
      model: 'qwen3-embedding-saigak:8b',
      dimension: 3,
      timeoutMs: 120_000,
      maxInputChars: 100,
    }
    await requestEmbedding('interactive query', config, undefined, {
      trafficClass: 'interactive',
      deadlineMs: 14_500,
    })
    await requestEmbedding('background save', config, undefined, { trafficClass: 'background' })

    expect(seen).toEqual([
      {
        url: 'http://saigak.saigak.svc.cluster.local:11436/v1/embeddings',
        headers: {
          'content-type': 'application/json',
          'x-saigak-deadline-ms': '14500',
        },
      },
      {
        url: 'http://saigak.saigak.svc.cluster.local:11434/v1/embeddings',
        headers: {
          'content-type': 'application/json',
          'x-saigak-traffic-class': 'background',
        },
      },
    ])
  } finally {
    fetcher.mockRestore()
  }
})
