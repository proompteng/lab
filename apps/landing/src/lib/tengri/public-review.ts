import { parseReviewData, reviewEndpoint, reviewRead, reviewResponseLimit } from './review-api'
import type { z } from 'zod'

type Read = z.output<typeof reviewRead>
type Result = { data: unknown } | { error: string }

// Public data only. Never forward a caller's cookies, authorization, or
// headers to GitHub. Bound responses while streaming, including after gzip.
export async function publicReview(
  query: Read,
  signal: AbortSignal,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Result> {
  try {
    const response = await request('https://api.github.com/' + reviewEndpoint(query), {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'tengri-code-review',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      if (response.status === 404)
        return {
          error:
            'Pull request or resource not found. Check the link or connect workspace GitHub for private repositories.',
        }
      if (response.status === 403 || response.status === 429)
        return { error: 'Public GitHub access is limited. Connect workspace GitHub or try again later.' }
      return { error: 'GitHub could not load this review. Try again.' }
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let bytes = 0
    let result = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > reviewResponseLimit) {
        await reader.cancel()
        return { error: 'This response is too large for Tengri. Open it on GitHub.' }
      }
      result += decoder.decode(chunk.value, { stream: true })
    }
    const raw: unknown = JSON.parse(result + decoder.decode())
    return { data: parseReviewData(query.part, raw) }
  } catch {
    return { error: 'Couldn’t read this part of the review from GitHub. Refresh to try again.' }
  }
}
