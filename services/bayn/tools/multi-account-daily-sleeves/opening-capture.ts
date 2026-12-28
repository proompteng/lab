import type { Effect } from 'effect'
import { Result } from 'effect'
import { canonicalHashV1Result } from '@/src/hash'
import type { openingHistory } from './intraday-shadow/market'

export type OpeningHistory = Effect.Success<ReturnType<typeof openingHistory>>
type OpeningBars = Extract<OpeningHistory, { readonly prior: readonly unknown[] }>
export type OpeningCapture = {
  readonly sessionDate: string
  readonly sourceRevision: string
} & (
  | { readonly status: 'READY'; readonly history: OpeningBars; readonly historyHash: string }
  | Extract<OpeningHistory, { readonly status: 'CLOSED' }>
  | { readonly status: 'READ_FAILED' | 'LATE' }
)

export const historyDigest = (history: OpeningBars) => Result.getOrThrow(canonicalHashV1Result(history))

export const summarizeCapture = (capture: OpeningCapture) => {
  if (capture.status !== 'READY') return capture
  const { history, ...summary } = capture
  return { ...summary, bars: history.prior.length, capturedAtMs: history.prior[0]?.ingested }
}
