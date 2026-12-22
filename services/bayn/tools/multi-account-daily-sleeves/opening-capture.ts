import type { Effect } from 'effect'
import { Result } from 'effect'
import { canonicalHashV1Result } from '@/src/hash'
import type { openingHistory } from './intraday-shadow/market'

export type OpeningHistory = NonNullable<Effect.Success<ReturnType<typeof openingHistory>>>
export type OpeningCapture = {
  readonly sessionDate: string
  readonly sourceRevision: string
} & (
  | { readonly status: 'READY'; readonly history: OpeningHistory; readonly historyHash: string }
  | { readonly status: 'READ_FAILED' | 'CLOSED' | 'LATE' }
)

export const historyDigest = (history: OpeningHistory) => Result.getOrThrow(canonicalHashV1Result(history))

export const summarizeCapture = (capture: OpeningCapture) => {
  if (capture.status !== 'READY') return capture
  const { history, ...summary } = capture
  return { ...summary, bars: history.prior.length, capturedAtMs: history.prior[0]?.ingested }
}
