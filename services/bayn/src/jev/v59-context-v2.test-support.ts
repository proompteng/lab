import { Result } from 'effect'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, type candidateJevProtocolV58Document } from './protocol'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'

export const makeRollingObservation = (options?: {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV58Document
  readonly missingMinutesBySymbol?: Readonly<Record<string, ReadonlySet<number>>>
  readonly atr10RangeBpsBySymbol?: Readonly<Record<string, number>>
  readonly intradayWave?: number
  readonly firstOpen?: number
  readonly graceClose?: number
  readonly dropClosingBars?: boolean
  readonly trending?: boolean
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV59Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const origin = minute >= 45 ? minute - (minute % 15) : 1
  const wave = options?.intradayWave ?? 0.2
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars
        .filter((bar) => {
          const m = (Date.parse(bar.eventAt) - openMs) / 60_000
          return !(options?.missingMinutesBySymbol?.[bar.symbol]?.has(m) ?? false)
        })
        .map((bar) => {
          const m = (Date.parse(bar.eventAt) - openMs) / 60_000
          const wobble = Math.sin(m * 0.1) * wave
          if (minute >= 45) {
            const isLookbackStart = m === origin - 30
            const close =
              m > origin && options?.graceClose !== undefined
                ? options.graceClose
                : isLookbackStart
                  ? 100
                  : m === origin
                    ? 100.25
                    : Number((100.1 + wobble).toFixed(2))
            const openPx = isLookbackStart ? 100 : Number((100.05 + wobble).toFixed(2))
            return {
              ...bar,
              open: openPx,
              high: Number((Math.max(openPx, close) + 0.05).toFixed(2)),
              low: Number((Math.min(openPx, close) - 0.05).toFixed(2)),
              close,
              vwap: close,
            }
          }
          const openPx = m === 0 && options?.firstOpen !== undefined ? options.firstOpen : bar.open
          return {
            ...bar,
            open: openPx,
            high: Math.max(bar.high, openPx),
            close: 100.2,
          }
        }),
    },
    query,
  )
  const fx = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, options?.trending ?? true)
  const xenonHistory = fx.xenonHistory.map((day, idx) => ({
    ...day,
    symbols: perSymbol((symbol) => {
      const base = day.symbols[symbol]!
      const overrideRange = options?.atr10RangeBpsBySymbol?.[symbol]
      const { closingBars, ...withoutClosing } = base
      const keepClosing = !(options?.dropClosingBars === true && idx === fx.xenonHistory.length - 1)
      return {
        ...withoutClosing,
        ...(overrideRange === undefined ? {} : { rangeBps: overrideRange }),
        ...(keepClosing && closingBars !== undefined ? { closingBars } : {}),
      }
    }),
  }))
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const payload = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility: fx.equityShortEligibility,
    }),
  ).payload
  const observation = Result.getOrThrow(ownJevObservation(payload)).verified
  return { observation, payload, observedAt }
}
