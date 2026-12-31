import { isDeepStrictEqual } from 'node:util'
import type { XenonHistory } from './xenon-history'
import {
  isXenonProtocol,
  hasCompositeEntryProtocol,
  isJevProtocolV55OrNewer,
  isJevProtocolV56OrNewer,
  isJevProtocolV57OrNewer,
} from './protocol-features'
import { exchangeSessions, isContinuousMarket, regularEquitySessions } from '../market-hours'
import { jevMarketForFeed, jevBenchmarkSymbol } from './markets'
import { quantityScale } from '../quantity'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../internal-brand'
import { maximumBrokerObservationAgeMs } from '../broker/alpaca/observed-snapshot'
import {
  compareIntradayInstants,
  intradayAgeNanos,
  intradayInstantNanos,
  millisecondsAsNanos,
} from '../market-data/intraday/time'
import { strictParseOptions } from '../schemas'
import { parseUtcMillis } from '../time'
import { reproduceStrategySnapshot } from '../market-data/streaming/replay'

import { IntradayBenchmarkEvidencePolicy, IntradaySnapshotFailure } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import {
  hasEvaluatedTrailing5sTradeBucketForSnapshot,
  hftOfiBucketsForSnapshot,
  replayWithTrailing5sTradeBuckets,
  trailing5sTradeBucketsForSnapshot,
  isOwnedMarketSnapshot,
  type StrategyMarketSnapshot,
  type VerifiedStrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import type { HftOfiQuoteBucket, HftOfiTradeBucket } from './hft-ofi-gate'
import { JevContractError } from './contract'
import { JevObservationSchema, RetainedJevObservationSchema } from './observation-contract'
import { JevObservationCheck, JevObservationField } from './observation-diagnostics'
import {
  decodeJevPortfolio,
  isOwnedJevPortfolio,
  jevPortfolioCandidates,
  JevPurpose,
  type JevPortfolio,
} from './portfolio'
import type { JevProtocol } from './protocol'
import { usesXenonCompletedOrderFlow } from './protocol-schema'
import { compactCompleted5sSymbolBuckets, validateCompleted5sSymbolBuckets } from './xenon-order-flow'
import {
  TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
  evaluateTrailing5sTradeBucketTiming,
  isValidTrailing5sTradeBucketValues,
  type Trailing5sTradeBucket,
} from './trade-anchored-entry'
import { jevEquityEntryCutoffMs } from './v47-equity-policy'
import type { EquityShortEligibility } from '../execution/equity-short'
import { jevHistoryStartMs, jevSignalWindowEndMs } from './observation-query'

const invalidObservation = (
  observationCheck: JevObservationCheck,
  cause?: unknown,
  observationField?: JevObservationField,
) =>
  new JevContractError({
    message: `Jev candidate observation cannot be reproduced [${observationCheck}${observationField === undefined ? '' : `:${observationField}`}]`,
    observationCheck,
    ...(observationField === undefined ? {} : { observationField }),
    ...(cause === undefined ? {} : { cause }),
  })

const verifyObservation = <
  Observation extends typeof JevObservationSchema.Type | typeof RetainedJevObservationSchema.Type,
>(
  observation: Observation,
  snapshot: StrategyMarketSnapshot,
) =>
  Result.gen(function* () {
    const candidates =
      observation.portfolio.purpose === 'ENTRY'
        ? []
        : jevPortfolioCandidates(observation.portfolio, observation.protocol.candidateSymbols)
    const market = jevMarketForFeed(
      snapshot.manifest.feed,
      observation.protocol.marketProfiles.find((profile) => profile.feed === snapshot.manifest.feed)?.universeId,
    )
    const requestedCandidates =
      observation.portfolio.purpose === 'ENTRY' ? (snapshot.manifest.candidateSymbols ?? []) : candidates
    if (observation.trailing5sTradeBuckets !== undefined) {
      if (!isJevProtocolV57OrNewer(observation.protocol) || observation.portfolio.purpose !== JevPurpose.Entry)
        return yield* Result.fail(invalidObservation(JevObservationCheck.Schema, 'unexpected trailing trade buckets'))
      for (const [symbol, bucket] of Object.entries(observation.trailing5sTradeBuckets)) {
        if (!requestedCandidates.includes(symbol))
          return yield* Result.fail(invalidObservation(JevObservationCheck.Schema, 'invalid trailing trade bucket'))
        if (bucket === null) continue
        const timing = evaluateTrailing5sTradeBucketTiming(
          bucket,
          observation.observedAt,
          TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
        )
        if (!isValidTrailing5sTradeBucketValues(bucket) || (timing.status !== 'FRESH' && timing.status !== 'UNTIMED'))
          return yield* Result.fail(invalidObservation(JevObservationCheck.Schema, 'invalid trailing trade bucket'))
      }
    }
    const hasReference =
      snapshot.manifest.benchmarkEvidencePolicy !== undefined ||
      snapshot.manifest.symbols.some((symbol) => !requestedCandidates.includes(symbol))
    const benchmarks = hasReference ? [...new Set(requestedCandidates.map(jevBenchmarkSymbol))].sort() : []
    const symbols = [...new Set([...requestedCandidates, ...benchmarks])].sort()
    if (snapshot.manifest.observedAt !== observation.observedAt)
      return yield* Result.fail(invalidObservation(JevObservationCheck.ObservationTime))
    if (
      [...snapshot.bars, ...snapshot.quotes, ...snapshot.trades].some(
        (record) =>
          intradayAgeNanos(observation.observedAt, record.eventAt) < 0n ||
          intradayAgeNanos(observation.observedAt, record.ingestedAt) < 0n,
      )
    )
      return yield* Result.fail(
        invalidObservation(
          JevObservationCheck.Snapshot,
          new IntradaySnapshotFailure({
            reason: 'not-ready',
            message: 'Jev is waiting for a market snapshot without future event or ingestion timestamps',
          }),
        ),
      )
    if (
      snapshot.manifest.candidateSymbols?.join('|') !== requestedCandidates.join('|') ||
      requestedCandidates.length === 0 ||
      requestedCandidates.some((symbol) => !snapshot.manifest.symbols.includes(symbol))
    )
      return yield* Result.fail(invalidObservation(JevObservationCheck.Candidates))
    if (observation.schemaVersion === 'bayn.jev-observation.v1') {
      const { protocol, portfolio } = observation
      const manifest = snapshot.manifest
      if (
        observation.xenonFilledSymbols !== undefined &&
        (!isXenonProtocol(protocol) ||
          portfolio.purpose !== JevPurpose.Entry ||
          observation.xenonFilledSymbols.some(
            (symbol) =>
              !protocol.candidateSymbols.includes(symbol) ||
              !portfolio.brokerState.positions.some(
                (position) => position.symbol === symbol && BigInt(position.quantityAtoms) !== 0n,
              ),
          ))
      )
        return yield* Result.fail(invalidObservation(JevObservationCheck.Schema, 'unreconciled Xenon fill'))
      if (
        observation.xenonFilledWaterfillQuantities !== undefined &&
        (!isXenonProtocol(protocol) ||
          portfolio.purpose !== JevPurpose.Entry ||
          observation.xenonFilledSymbols === undefined ||
          Object.keys(observation.xenonFilledWaterfillQuantities).length === 0 ||
          Object.entries(observation.xenonFilledWaterfillQuantities).some(([symbol, qtyAtoms]) => {
            if (observation.xenonFilledSymbols?.includes(symbol) !== true) return true
            const allocated = BigInt(qtyAtoms)
            if (allocated <= 0n || allocated % quantityScale !== 0n) return true
            const pos = portfolio.brokerState.positions.find((p) => p.symbol === symbol)
            return pos === undefined || BigInt(pos.quantityAtoms) === 0n
          }))
      )
        return yield* Result.fail(
          invalidObservation(JevObservationCheck.Schema, 'unreconciled Xenon waterfill quantity'),
        )
      if (observation.xenonHistory !== undefined) {
        if (
          !isXenonProtocol(protocol) ||
          observation.xenonHistory.some(
            (day) =>
              day.sessionDate >= manifest.sessionDate ||
              protocol.candidateSymbols.some((symbol) => day.symbols[symbol] === undefined),
          )
        )
          return yield* Result.fail(invalidObservation(JevObservationCheck.Schema, 'invalid prior Xenon sessions'))
      } else if (isXenonProtocol(protocol) && portfolio.purpose === JevPurpose.Entry) {
        return yield* Result.fail(invalidObservation(JevObservationCheck.Schema, 'Xenon entry requires prior sessions'))
      }
      const observed = parseUtcMillis(observation.observedAt)
      if (observed === undefined) return yield* Result.fail(invalidObservation(JevObservationCheck.Window))
      const end = jevSignalWindowEndMs(observed, protocol)
      const session = isContinuousMarket(manifest.calendar)
        ? undefined
        : exchangeSessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
      const regularSession = isContinuousMarket(manifest.calendar)
        ? undefined
        : regularEquitySessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
      const state = portfolio.brokerState
      if (
        manifest.universeId !== market.universeId ||
        manifest.universeSymbolHash !== market.universeSymbolHash ||
        manifest.universe?.join('|') !== market.universe.join('|') ||
        manifest.symbols.join('|') !== symbols.join('|') ||
        requestedCandidates.some((symbol) => !protocol.candidateSymbols.includes(symbol))
      )
        return yield* Result.fail(invalidObservation(JevObservationCheck.Universe))
      const optionalSpy =
        hasCompositeEntryProtocol(protocol) &&
        market.feed === 'iex' &&
        manifest.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.OptionalSpyBars
      if (
        manifest.feed !== market.feed ||
        manifest.delayClass !== market.delayClass ||
        manifest.maximumQuoteAgeMs !== protocol.maximumQuoteAgeMs ||
        manifest.candidateEvidencePolicy !== protocol.candidateEvidencePolicy ||
        manifest.benchmarkEvidencePolicy !==
          (optionalSpy
            ? IntradayBenchmarkEvidencePolicy.OptionalSpyBars
            : hasReference && 'benchmarkEvidencePolicy' in market
              ? market.benchmarkEvidencePolicy
              : undefined) ||
        manifest.benchmarkSymbols?.join('|') !==
          (optionalSpy || (hasReference && 'benchmarkEvidencePolicy' in market) ? benchmarks.join('|') : undefined)
      )
        return yield* Result.fail(invalidObservation(JevObservationCheck.Feed))
      if (
        manifest.sourceTopics.bars !== market.sourceTopics.bars ||
        manifest.sourceTopics.quotes !== market.sourceTopics.quotes ||
        manifest.sourceTopics.trades !== market.sourceTopics.trades
      )
        return yield* Result.fail(invalidObservation(JevObservationCheck.Topics))
      const rangeStartMs = parseUtcMillis(manifest.rangeStartAt)
      const rangeEndMs = parseUtcMillis(manifest.rangeEndAt)
      if (
        rangeEndMs === undefined ||
        rangeEndMs !== end ||
        (isJevProtocolV55OrNewer(protocol) && !isContinuousMarket(manifest.calendar)
          ? regularSession === undefined || manifest.rangeStartAt !== regularSession.openAt
          : rangeStartMs === undefined ||
            rangeStartMs !==
              jevHistoryStartMs(
                manifest.calendar,
                manifest.sessionDate,
                end,
                isContinuousMarket(manifest.calendar)
                  ? protocol.lookbackMinutes.crypto
                  : protocol.lookbackMinutes.equity,
              ))
      )
        return yield* Result.fail(invalidObservation(JevObservationCheck.Window))
      if (observed - end - protocol.decisionDelaySeconds * 1000 > protocol.maximumDecisionLagMs)
        return yield* Result.fail(invalidObservation(JevObservationCheck.DecisionLag))
      if (!isContinuousMarket(manifest.calendar)) {
        const sessionOpenMs = session === undefined ? undefined : parseUtcMillis(session.openAt)
        const sessionCloseMs = session === undefined ? undefined : parseUtcMillis(session.closeAt)
        if (
          session === undefined ||
          regularSession === undefined ||
          rangeStartMs === undefined ||
          sessionOpenMs === undefined ||
          sessionCloseMs === undefined ||
          rangeStartMs < sessionOpenMs ||
          observed >=
            (portfolio.purpose === JevPurpose.Entry
              ? Math.min(
                  sessionCloseMs - protocol.entryCutoffMinutesBeforeClose * 60_000,
                  jevEquityEntryCutoffMs(protocol, regularSession),
                )
              : sessionCloseMs - protocol.entryCutoffMinutesBeforeClose * 60_000)
        )
          return yield* Result.fail(invalidObservation(JevObservationCheck.Session))
      }
      const brokerTimes = [
        [JevObservationField.Account, state.account.observedAt],
        [JevObservationField.Positions, state.positionsObservedAt],
        [JevObservationField.Orders, state.ordersObservedAt],
        [JevObservationField.Reconciliation, state.reconciliation.reconciledAt],
      ] as const
      for (const [field, at] of brokerTimes) {
        const atMs = parseUtcMillis(at)
        if (atMs === undefined || atMs > observed)
          return yield* Result.fail(invalidObservation(JevObservationCheck.PortfolioPremature, undefined, field))
        if (observed - atMs >= maximumBrokerObservationAgeMs)
          return yield* Result.fail(invalidObservation(JevObservationCheck.PortfolioStale, undefined, field))
      }
      if (
        manifest.streaming.features.some(
          ({ topic, value }) =>
            topic !== market.streamingInput.featureTopic ||
            value.material.definitionId !== market.streamingInput.requiredDefinitionId ||
            value.material.definitionHash !== market.streamingInput.requiredDefinitionHash,
        )
      )
        return yield* Result.fail(invalidObservation(JevObservationCheck.Features))

      if (manifest.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.CompletedBars) {
        if (
          manifest.benchmarkSymbols?.join('|') !==
          [...new Set(requestedCandidates.map(jevBenchmarkSymbol))].sort().join('|')
        )
          return yield* Result.fail(invalidObservation(JevObservationCheck.Candidates))
        for (const symbol of new Set(requestedCandidates.map(jevBenchmarkSymbol))) {
          if (
            !manifest.streaming.features.some((feature) => feature.value.material.symbol === symbol) ||
            !snapshot.bars.some((bar) => bar.symbol === symbol && Date.parse(bar.eventAt) === end - 60_000)
          )
            return yield* Result.fail(invalidObservation(JevObservationCheck.Features, { requiredBenchmark: symbol }))
        }
      }
      if (observation.hftOfiBuckets !== undefined) {
        if (!isJevProtocolV56OrNewer(protocol))
          return yield* Result.fail(
            invalidObservation(JevObservationCheck.Schema, 'hftOfiBuckets requires protocol v56 or newer'),
          )
        const orderFlowMode = usesXenonCompletedOrderFlow(protocol)
        if (orderFlowMode && (portfolio.purpose !== JevPurpose.Entry || regularSession === undefined))
          return yield* Result.fail(
            invalidObservation(
              JevObservationCheck.Schema,
              'completed 5s order flow requires a regular-session V60 order-flow entry',
            ),
          )
        const observedAtNanos = intradayInstantNanos(observation.observedAt)
        const bucketDurationNanos = millisecondsAsNanos(5_000)
        const candidateSet = new Set(requestedCandidates)
        for (const [symbol, entry] of Object.entries(observation.hftOfiBuckets)) {
          if (!candidateSet.has(symbol))
            return yield* Result.fail(
              invalidObservation(JevObservationCheck.Candidates, { hftOfiUnexpectedSymbol: symbol }),
            )
          if (orderFlowMode) {
            if (
              (entry.quoteBuckets.length === 0 && entry.tradeBuckets.length === 0) ||
              !validateCompleted5sSymbolBuckets({
                symbol,
                observedAt: observation.observedAt,
                sessionOpenAt: regularSession!.openAt,
                sessionCloseAt: regularSession!.closeAt,
                quoteBuckets: entry.quoteBuckets,
                tradeBuckets: entry.tradeBuckets,
              })
            ) {
              return yield* Result.fail(
                invalidObservation(JevObservationCheck.Schema, { invalidCompletedOrderFlow: symbol }),
              )
            }
            continue
          }
          let prevQuoteStart: string | null = null
          for (const bucket of entry.quoteBuckets) {
            if (
              bucket.symbol !== symbol ||
              (prevQuoteStart !== null && compareIntradayInstants(bucket.bucketStartAt, prevQuoteStart) <= 0) ||
              intradayInstantNanos(bucket.bucketStartAt) + bucketDurationNanos > observedAtNanos
            )
              return yield* Result.fail(
                invalidObservation(JevObservationCheck.Schema, { invalidHftOfiQuoteBucket: symbol }),
              )
            prevQuoteStart = bucket.bucketStartAt
          }
          let prevTradeStart: string | null = null
          for (const bucket of entry.tradeBuckets) {
            if (
              bucket.symbol !== symbol ||
              (prevTradeStart !== null && compareIntradayInstants(bucket.bucketStartAt, prevTradeStart) <= 0) ||
              intradayInstantNanos(bucket.bucketStartAt) + bucketDurationNanos > observedAtNanos
            )
              return yield* Result.fail(
                invalidObservation(JevObservationCheck.Schema, { invalidHftOfiTradeBucket: symbol }),
              )
            prevTradeStart = bucket.bucketStartAt
          }
        }
      }
    }
    return { ...observation, snapshot, contentHash: yield* canonicalHashV1Result(observation) }
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof JevContractError && cause.observationCheck !== undefined
        ? cause
        : invalidObservation(JevObservationCheck.Identity, cause),
    ),
  )

const reproduceObservation = <
  Observation extends typeof JevObservationSchema.Type | typeof RetainedJevObservationSchema.Type,
>(
  observation: Observation,
) =>
  reproduceStrategySnapshot(observation.manifest, observation.rows).pipe(
    Result.mapError((cause) => invalidObservation(JevObservationCheck.Snapshot, cause)),
    Result.flatMap((snapshot) =>
      verifyObservation(
        observation,
        observation.trailing5sTradeBuckets === undefined
          ? snapshot
          : replayWithTrailing5sTradeBuckets(snapshot, observation.trailing5sTradeBuckets),
      ),
    ),
  )

type VerifiedJevObservation = typeof JevObservationSchema.Type & {
  readonly snapshot: StrategyMarketSnapshot
  readonly contentHash: string
}

const verifiedRestoredObservationSlot = createInternalSlot<VerifiedJevObservation>(
  'bayn.jev.verifiedRestoredObservation',
)

export const isVerifiedRestoredJevObservation = (value: unknown): value is typeof JevObservationSchema.Type =>
  isFrozenEvidence(value) && verifiedRestoredObservationSlot.has(value)

export const verifiedObservationSnapshot = (observation: unknown): StrategyMarketSnapshot | undefined =>
  isFrozenEvidence(observation) ? verifiedRestoredObservationSlot.get(observation)?.snapshot : undefined

export const reproduceDecodedJevCandidateObservation = (
  observation: typeof JevObservationSchema.Type,
): Result.Result<VerifiedJevObservation, JevContractError> => reproduceObservation(observation)

export const reproduceJevCandidateObservation = (
  input: unknown,
): Result.Result<VerifiedJevObservation, JevContractError> => {
  const restored = isFrozenEvidence(input) ? verifiedRestoredObservationSlot.get(input) : undefined
  if (restored !== undefined) return Result.succeed(restored)
  return Schema.decodeUnknownResult(
    JevObservationSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => invalidObservation(JevObservationCheck.Schema, cause)),
    Result.flatMap(reproduceObservation),
  )
}

// Financial evidence reader only; current observation and execution admission remain strict.
export const reproduceRetainedJevCandidateObservation = (input: unknown) =>
  Schema.decodeUnknownResult(
    RetainedJevObservationSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => invalidObservation(JevObservationCheck.Schema, cause)),
    Result.flatMap(reproduceObservation),
  )

const OwnedObservationTypeId: unique symbol = Symbol('OwnedJevObservation')

export interface OwnedJevObservation {
  readonly [OwnedObservationTypeId]: true
  readonly payload: JevObservation
  readonly verified: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>
}

const ownedObservationFlag = createInternalFlag('bayn.jev.ownedObservation')

const sealObservation = (payload: JevObservation, verified: OwnedJevObservation['verified']): OwnedJevObservation => {
  verifiedRestoredObservationSlot.attach(payload, verified)
  const source: OwnedJevObservation = { [OwnedObservationTypeId]: true, payload, verified }
  ownedObservationFlag.mark(source)
  return freezeEvidence(source)
}

const detachObservation = <A>(input: A) =>
  Result.try({
    try: () => structuredClone(input),
    catch: (cause) => invalidObservation(JevObservationCheck.Identity, cause),
  })

export const ownJevObservation = (input: JevObservation) =>
  Result.gen(function* () {
    const payload = yield* detachObservation(input)
    const verified = yield* reproduceJevCandidateObservation(payload)
    // An external payload must still match the identity of its decoded representation.
    if ((yield* canonicalHashV1Result(payload)) !== verified.contentHash)
      return yield* Result.fail(invalidObservation(JevObservationCheck.Identity))
    const { snapshot: _snapshot, contentHash: _contentHash, ...sealedPayload } = verified
    verifiedRestoredObservationSlot.attach(sealedPayload, verified)
    freezeEvidence(sealedPayload)
    return sealObservation(sealedPayload as unknown as JevObservation, verified)
  })

export const isOwnedJevObservation = (observation: OwnedJevObservation) => ownedObservationFlag.has(observation)

const jevObservationPayload = (input: {
  readonly cycleId: string
  readonly authorityGenerationHash: string
  readonly protocol: JevProtocol
  readonly portfolio: JevPortfolio
  readonly snapshot: VerifiedStrategyMarketSnapshot
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
  readonly xenonHistory?: XenonHistory
  readonly xenonFilledSymbols?: readonly string[]
  readonly xenonFilledWaterfillQuantities?: Readonly<Record<string, string>>
  readonly hftOfiBuckets?: Readonly<
    Record<
      string,
      {
        readonly quoteBuckets: readonly HftOfiQuoteBucket[]
        readonly tradeBuckets: readonly HftOfiTradeBucket[]
      }
    >
  >
}) =>
  Result.gen(function* () {
    const rows = yield* persistIntradayRecordRows(input.snapshot)
    const captureCompletedOrderFlow =
      usesXenonCompletedOrderFlow(input.protocol) && input.portfolio.purpose === JevPurpose.Entry
    const rawHftOfiBuckets =
      input.hftOfiBuckets !== undefined
        ? input.hftOfiBuckets
        : captureCompletedOrderFlow || (isJevProtocolV56OrNewer(input.protocol) && !isXenonProtocol(input.protocol))
          ? hftOfiBucketsForSnapshot(input.snapshot)
          : undefined
    const candidateSymbols = input.snapshot.manifest.candidateSymbols
    // Latest-trade rows alone cannot reconstruct the completed range used for entry pricing.
    const trailing5sTradeBuckets =
      isJevProtocolV57OrNewer(input.protocol) && input.portfolio.purpose === JevPurpose.Entry
        ? (() => {
            const rawBuckets = trailing5sTradeBucketsForSnapshot(input.snapshot)
            const symbols = [...new Set(candidateSymbols ?? input.snapshot.manifest.symbols)].sort()
            const persisted: Record<string, Trailing5sTradeBucket | null> = {}
            let hasAny = false
            for (const symbol of symbols) {
              const bucket = rawBuckets?.[symbol]
              if (bucket !== undefined) {
                persisted[symbol] = bucket
                hasAny = true
              } else if (hasEvaluatedTrailing5sTradeBucketForSnapshot(input.snapshot, symbol)) {
                persisted[symbol] = null
                hasAny = true
              }
            }
            return hasAny ? Object.freeze(persisted) : undefined
          })()
        : undefined
    let hftOfiBuckets: typeof rawHftOfiBuckets
    if (captureCompletedOrderFlow && rawHftOfiBuckets !== undefined && candidateSymbols !== undefined) {
      const regularSession = isContinuousMarket(input.snapshot.manifest.calendar)
        ? undefined
        : regularEquitySessions(input.snapshot.manifest.calendar).find(
            (entry) => entry.date === input.snapshot.manifest.sessionDate,
          )
      if (regularSession === undefined) {
        return yield* Result.fail(
          invalidObservation(JevObservationCheck.Session, 'completed 5s order flow requires regular equity session'),
        )
      }
      const filtered: Record<
        string,
        {
          readonly quoteBuckets: readonly HftOfiQuoteBucket[]
          readonly tradeBuckets: readonly HftOfiTradeBucket[]
        }
      > = {}
      let hasAny = false
      for (const symbol of [...new Set(candidateSymbols)].sort()) {
        const entry = rawHftOfiBuckets[symbol]
        if (entry === undefined) continue
        const compacted = yield* compactCompleted5sSymbolBuckets({
          symbol,
          observedAt: input.snapshot.manifest.observedAt,
          sessionOpenAt: regularSession.openAt,
          sessionCloseAt: regularSession.closeAt,
          buckets: entry,
        }).pipe(Result.mapError((cause) => invalidObservation(JevObservationCheck.Schema, cause)))
        if (compacted.quoteBuckets.length > 0 || compacted.tradeBuckets.length > 0) {
          filtered[symbol] = compacted
          hasAny = true
        }
      }
      if (hasAny) hftOfiBuckets = filtered
    } else if (rawHftOfiBuckets !== undefined && candidateSymbols !== undefined) {
      const filtered: Record<
        string,
        {
          readonly quoteBuckets: readonly HftOfiQuoteBucket[]
          readonly tradeBuckets: readonly HftOfiTradeBucket[]
        }
      > = {}
      let hasAny = false
      for (const symbol of [...new Set(candidateSymbols)].sort()) {
        const entry = rawHftOfiBuckets[symbol]
        if (entry !== undefined && (entry.quoteBuckets.length > 0 || entry.tradeBuckets.length > 0)) {
          filtered[symbol] = entry
          hasAny = true
        }
      }
      if (hasAny) hftOfiBuckets = filtered
    } else if (rawHftOfiBuckets !== undefined && Object.keys(rawHftOfiBuckets).length > 0) {
      hftOfiBuckets = rawHftOfiBuckets
    }
    return {
      schemaVersion: 'bayn.jev-observation.v1' as const,
      cycleId: input.cycleId,
      authorityGenerationHash: input.authorityGenerationHash,
      observedAt: input.snapshot.manifest.observedAt,
      protocol: input.protocol,
      portfolio: input.portfolio,
      ...(input.equityShortEligibility === undefined ? {} : { equityShortEligibility: input.equityShortEligibility }),
      ...(input.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: input.xenonFilledSymbols }),
      ...(input.xenonFilledWaterfillQuantities === undefined ||
      Object.keys(input.xenonFilledWaterfillQuantities).length === 0
        ? {}
        : { xenonFilledWaterfillQuantities: input.xenonFilledWaterfillQuantities }),
      ...(input.xenonHistory === undefined ? {} : { xenonHistory: input.xenonHistory }),
      ...(hftOfiBuckets === undefined ? {} : { hftOfiBuckets }),
      ...(trailing5sTradeBuckets === undefined ? {} : { trailing5sTradeBuckets }),
      manifest: input.snapshot.manifest,
      rows,
    }
  })

export type JevObservation = Result.Result.Success<ReturnType<typeof jevObservationPayload>>

export const makeJevObservation = (input: Parameters<typeof jevObservationPayload>[0]) =>
  jevObservationPayload(input).pipe(
    Result.flatMap((payload) =>
      Result.map(reproduceJevCandidateObservation(payload), ({ contentHash }) => ({ contentHash, payload })),
    ),
  )

const decodeObservationEnvelope = Schema.decodeUnknownResult(
  Schema.Struct({ ...JevObservationSchema.fields, portfolio: Schema.Unknown }),
  strictParseOptions,
)

export const makeOwnedJevObservation = (input: Parameters<typeof jevObservationPayload>[0]) =>
  Result.gen(function* () {
    const { snapshot, portfolio: suppliedPortfolio, ...context } = input
    if (!isOwnedMarketSnapshot(snapshot)) return yield* Result.fail(invalidObservation(JevObservationCheck.Snapshot))
    const portfolio = isOwnedJevPortfolio(suppliedPortfolio)
      ? suppliedPortfolio
      : yield* decodeJevPortfolio(suppliedPortfolio).pipe(
          Result.mapError((cause) => invalidObservation(JevObservationCheck.Schema, cause)),
        )
    const {
      portfolio: _portfolio,
      manifest,
      rows,
      ...observation
    } = yield* jevObservationPayload({
      ...context,
      snapshot,
      portfolio,
    })
    // The owned snapshot supplies a frozen manifest and freshly materialized archive rows.
    // Detach only caller-owned context, then persist the same graph that verifyObservation hashes.
    const detached = yield* detachObservation(observation)
    const {
      manifest: _manifest,
      rows: _rows,
      portfolio: _decodedPortfolio,
      ...decoded
    } = yield* decodeObservationEnvelope({
      ...detached,
      manifest,
      rows,
      portfolio,
    }).pipe(Result.mapError((cause) => invalidObservation(JevObservationCheck.Schema, cause)))
    if (!isDeepStrictEqual(decoded, detached))
      return yield* Result.fail(invalidObservation(JevObservationCheck.Identity))
    const frozenRows = freezeEvidence(rows)
    const frozenManifest = freezeEvidence(manifest) as unknown as Readonly<Record<string, unknown>>
    const payload = { ...decoded, manifest: frozenManifest, rows: frozenRows, portfolio }
    const verified = yield* verifyObservation(payload, snapshot)
    return sealObservation(payload as unknown as JevObservation, verified)
  })

/** Restore the current typed graph while retaining the exact admitted source identity. */
export const restoreVerifiedJevObservation = (verified: VerifiedJevObservation) =>
  Result.gen(function* () {
    const { snapshot, contentHash, ...source } = verified
    const observation: JevObservation = {
      ...source,
      manifest: snapshot.manifest,
      rows: yield* persistIntradayRecordRows(snapshot),
    }
    verifiedRestoredObservationSlot.attach(observation, freezeEvidence(verified))
    freezeEvidence(observation)
    if ((yield* canonicalHashV1Result(observation)) !== contentHash)
      return yield* Result.fail(invalidObservation(JevObservationCheck.Identity))
    return { observation, snapshot, contentHash }
  })

export const restoreJevObservation = (input: unknown) =>
  reproduceJevCandidateObservation(input).pipe(Result.flatMap(restoreVerifiedJevObservation))

export type RestoredJevObservation = Result.Result.Success<ReturnType<typeof restoreJevObservation>>
