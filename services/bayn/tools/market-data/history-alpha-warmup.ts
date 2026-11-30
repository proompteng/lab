import { Effect, Schema } from 'effect'

import {
  HistoricalDatasetFailure,
  readHistoricalChunk,
  type HistoricalDataset,
} from '@/src/market-data/alpaca-history/dataset'
import {
  ModeledAlphaWarmupSchema,
  deriveModeledAlphaBaselines,
  modeledAlphaDevelopmentCutoff,
  modeledAlphaWarmupStart,
  type ModeledAlphaWarmup,
} from '@/src/market-data/alpaca-history/modeled-alpha-warmup'
import { pureEtfCheckpointMinutes, pureEtfFullSessionMinimumBars } from '@/src/market-data/intraday/trailing-baseline'
import { IsoDateSchema, type IsoDate } from '@/src/schemas'
import { loadActiveStrategyProtocol } from '@/src/strategy'
import { intradayAlphaStrategyIdentity } from '@/src/strategy/intraday-alpha/policy'

/** Only the independently verified historical bar chunks enter the reduced warm-up. */
export const exportModeledAlphaWarmup = (
  dataset: HistoricalDataset,
  targetSessions: readonly IsoDate[],
  protocolHash: string,
) =>
  Effect.gen(function* () {
    const policy = yield* Effect.fromResult(loadActiveStrategyProtocol())
    const identity = yield* Effect.fromResult(intradayAlphaStrategyIdentity(policy))
    const first = targetSessions[0]
    const last = targetSessions.at(-1)
    if (
      first === undefined ||
      last === undefined ||
      dataset.manifest.request.endDate > modeledAlphaDevelopmentCutoff ||
      last > modeledAlphaDevelopmentCutoff ||
      protocolHash !== identity.protocolHash ||
      !policy.candidateSymbols.every((symbol) => dataset.manifest.request.symbols.includes(symbol)) ||
      !dataset.manifest.request.symbols.includes(policy.benchmarkSymbol)
    )
      return yield* new HistoricalDatasetFailure({
        message: 'Modeled Pure ETF warm-up needs a development-only dataset containing its candidates and benchmark',
      })
    const calendarStartDate = yield* Schema.decodeUnknownEffect(IsoDateSchema)(
      modeledAlphaWarmupStart(first, policy.trailingBaseline.lookbackSessions),
    )
    if (dataset.manifest.request.startDate > calendarStartDate)
      return yield* new HistoricalDatasetFailure({
        message: 'Historical dataset is shorter than the baseline calendar lookback',
      })
    const calendar = dataset.sessions.filter((session) => session.date >= calendarStartDate && session.date <= last)
    const barChunks: ModeledAlphaWarmup['barChunks'][number][] = []
    const dailyRows: ModeledAlphaWarmup['dailyRows'][number][] = []
    const checkpointRows: ModeledAlphaWarmup['checkpointRows'][number][] = []
    for (const session of calendar) {
      if (session.date === last) break
      const sessionDate = yield* Schema.decodeUnknownEffect(IsoDateSchema)(session.date)
      const chunks = dataset.manifest.chunks.filter(
        (chunk) => chunk.kind === 'bars' && chunk.sessionDate === session.date,
      )
      const chunk = chunks[0]
      if (chunks.length !== 1 || chunk === undefined)
        return yield* new HistoricalDatasetFailure({
          message: `Missing or duplicate warm-up bar chunk for ${session.date}`,
        })
      const capture = yield* readHistoricalChunk(dataset, chunk)
      if (capture.kind !== 'bars')
        return yield* new HistoricalDatasetFailure({ message: 'Warm-up source is not a bar capture' })
      barChunks.push({ sessionDate, sha256: chunk.sha256 })
      const openAt = Date.parse(session.openAt)
      const closeAt = Date.parse(session.closeAt)
      const minutes = (closeAt - openAt) / 60_000
      for (const symbol of policy.candidateSymbols) {
        const rows = capture.rows
          .filter((bar) => bar.symbol === symbol && Date.parse(bar.eventAt) < closeAt)
          .map((bar) => ({ bar, minute: (Date.parse(bar.eventAt) - openAt) / 60_000 }))
          .sort((a, b) => a.minute - b.minute)
        if (
          rows.some(
            ({ bar, minute }) =>
              !Number.isInteger(minute) ||
              minute < 0 ||
              !bar.eventAt.endsWith('.000000000Z') ||
              Math.min(bar.open, bar.high, bar.low, bar.close) <= 0,
          ) ||
          new Set(rows.map(({ minute }) => minute)).size !== rows.length
        )
          return yield* new HistoricalDatasetFailure({
            message: `Invalid warm-up minute rows for ${symbol} on ${session.date}`,
          })
        const open = rows[0]
        const close = rows.at(-1)
        if (close === undefined) continue
        if (
          open?.minute === 0 &&
          close.minute === minutes - 1 &&
          rows.length * 390 >= pureEtfFullSessionMinimumBars * minutes
        )
          dailyRows.push({
            symbol,
            sessionDate,
            open: open.bar.open,
            high: Math.max(...rows.map(({ bar }) => bar.high)),
            low: Math.min(...rows.map(({ bar }) => bar.low)),
            close: close.bar.close,
          })
        for (const minuteFromOpen of pureEtfCheckpointMinutes) {
          if (minuteFromOpen > close.minute + 1) break
          const row = rows.findLast(({ minute }) => minute < minuteFromOpen)
          if (row !== undefined) checkpointRows.push({ symbol, sessionDate, minuteFromOpen, close: row.bar.close })
        }
      }
    }
    const warmup = yield* Schema.decodeUnknownEffect(ModeledAlphaWarmupSchema)({
      schemaVersion: 'bayn.modeled-alpha-warmup.v1',
      protocolHash,
      targetSessions,
      calendarStartDate,
      calendar,
      barChunks,
      dailyRows,
      checkpointRows,
    })
    yield* Effect.fromResult(deriveModeledAlphaBaselines(warmup, policy))
    return warmup
  })
