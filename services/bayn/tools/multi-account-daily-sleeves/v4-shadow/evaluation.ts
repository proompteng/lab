import { Result } from 'effect'

import { oppositeAlphaBandCrossed } from '@/src/jev/exit'
import {
  pureEtfCheckpointMinutes,
  type IntradayAlphaTrailingBaseline,
} from '@/src/market-data/intraday/trailing-baseline'
import { quantityScale } from '@/src/quantity'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { intradayAlphaBenchmarkSymbol, intradayAlphaNoiseAreaSymbols } from '@/src/strategy/intraday-alpha/constants'
import {
  makeIntradayAlphaFundedExitPlan,
  type IntradayAlphaFundedExitPlan,
  type IntradayAlphaFundingObservation,
} from '@/src/strategy/intraday-alpha/exit-plan'
import { IntradayAlphaPhase, type IntradayAlphaV4PolicyMaterial } from '@/src/strategy/intraday-alpha/policy'
import {
  allocateInverseAtrSideWeights,
  extractIntradayAlphaCandidates,
  rankV4ReversionCandidates,
  resolveAlphaSessionContext,
  selectIntradayAlphaLegs,
  selectV4ReversionLegs,
  type SelectedAlphaLeg,
} from '@/src/strategy/intraday-alpha/signals'
import { utcInstantFromEpochMillis } from '@/src/time'
import type { Quotes } from '../intraday-shadow/book'
import type { ShadowSession, V4AssetShortInfo } from '../intraday-shadow/market'
import { shadowAccountId, v4ShadowCanonicalPolicy, v4ShadowVariants } from './policy'
import { buildShortEligibilityMap, buildV4ShadowSnapshot, makeShadowFundingObservation } from './snapshot'
import {
  priceToMicros,
  type V4ShadowCut,
  type V4ShadowEntryProposal,
  type V4ShadowExitProposal,
  type V4ShadowExitReason,
  type V4ShadowJournal,
  type V4ShadowVariantConfig,
} from './types'

export type V4ShadowExitReasonKind = 'PROFIT_TARGET' | 'PROTECTIVE_STOP' | 'OPPOSITE_BAND' | 'TIMED_FLATTEN'

export const decideV4TicketExitReason = (input: {
  readonly existingExitReason: V4ShadowExitReasonKind | null
  readonly flattenReached: boolean
  readonly freshSignalReason: V4ShadowExitReasonKind | null
}): V4ShadowExitReasonKind | null => {
  // Preserve any previously triggered stop/target/band exit across quote retries even if flattenMinute arrives.
  if (input.existingExitReason !== null) return input.existingExitReason
  if (input.flattenReached) return 'TIMED_FLATTEN'
  return input.freshSignalReason
}

const planEntryLimitMicros = (plan: IntradayAlphaFundedExitPlan): bigint =>
  'minimumEntryPriceMicros' in plan.levels
    ? BigInt(plan.levels.minimumEntryPriceMicros)
    : BigInt(plan.levels.maximumEntryPriceMicros)

const planNotionalMicros = (plan: IntradayAlphaFundedExitPlan): bigint => {
  const qty = BigInt(plan.maximumQuantityAtoms)
  const price = planEntryLimitMicros(plan)
  return (qty * price + quantityScale - 1n) / quantityScale
}

const capLegToLimits = (
  leg: SelectedAlphaLeg,
  variant: V4ShadowVariantConfig,
  symbolOpenMicros: bigint,
  remainingGrossMicros: bigint,
): SelectedAlphaLeg | null => {
  const equity = BigInt(variant.shadowEquityMicros)
  const symCap = BigInt(variant.maxSymbolNotionalMicros) - symbolOpenMicros
  const allowedNotional = symCap < remainingGrossMicros ? symCap : remainingGrossMicros
  if (equity <= 0n || allowedNotional <= 0n) return null
  const maxAllowedWeight = Number((allowedNotional * 1_000_000n) / equity) / 1_000_000
  const cappedWeight = Math.min(leg.targetWeight, maxAllowedWeight)
  if (cappedWeight <= 0) return null
  return cappedWeight === leg.targetWeight ? leg : { ...leg, targetWeight: cappedWeight }
}

const fundMatchedPairs = (input: {
  readonly policy: IntradayAlphaV4PolicyMaterial
  readonly observation: IntradayAlphaFundingObservation
  readonly legs: readonly SelectedAlphaLeg[]
  readonly variant: V4ShadowVariantConfig
  readonly sideGrossWeight: number
  readonly maximumWeightPerLeg: number
  readonly openBySymbol: ReadonlyMap<string, bigint>
  readonly openGrossMicros: bigint
}): readonly { readonly leg: SelectedAlphaLeg; readonly plan: IntradayAlphaFundedExitPlan }[] => {
  const { policy, observation, legs, variant, sideGrossWeight, maximumWeightPerLeg, openBySymbol, openGrossMicros } =
    input
  const maxGross = BigInt(variant.maxGrossNotionalMicros)
  const availableGross = maxGross > openGrossMicros ? maxGross - openGrossMicros : 0n
  if (availableGross <= 0n) return []

  const equity = BigInt(variant.shadowEquityMicros)
  const maxEffectiveSideGross = Math.min(
    sideGrossWeight,
    Number(((availableGross / 2n) * 1_000_000n) / equity) / 1_000_000,
  )
  if (maxEffectiveSideGross <= 0) return []

  const fundOne = (leg: SelectedAlphaLeg): IntradayAlphaFundedExitPlan | null => {
    const symOpen = openBySymbol.get(leg.symbol) ?? 0n
    const capped = capLegToLimits(leg, variant, symOpen, availableGross)
    if (capped === null) return null
    const res = makeIntradayAlphaFundedExitPlan({ policy, observation, leg: capped })
    if (Result.isFailure(res) || res.success === null) return null
    return res.success.plan
  }

  const fundedInitial: { readonly leg: SelectedAlphaLeg; readonly plan: IntradayAlphaFundedExitPlan }[] = []
  for (const leg of legs) {
    const plan = fundOne(leg)
    if (plan !== null) fundedInitial.push({ leg, plan })
  }
  const fundedLongs = fundedInitial.filter((x) => x.leg.direction === 'LONG')
  const fundedShorts = fundedInitial.filter((x) => x.leg.direction === 'SHORT')
  const pairs = Math.min(fundedLongs.length, fundedShorts.length)
  if (pairs === 0) return []

  const totalNotional = fundedInitial.reduce((sum, x) => sum + planNotionalMicros(x.plan), 0n)
  if (pairs * 2 === legs.length && totalNotional <= availableGross) {
    return fundedInitial
  }

  const keptLongs = fundedLongs.slice(0, pairs).map((x) => x.leg)
  const keptShorts = fundedShorts.slice(0, pairs).map((x) => x.leg)
  const effectiveSideGross = Math.min(maxEffectiveSideGross, pairs * maximumWeightPerLeg)
  if (effectiveSideGross <= 0) return []
  const longWeights = allocateInverseAtrSideWeights(
    keptLongs.map((leg) => ({ symbol: leg.symbol, atr14Ratio: leg.atr14Ratio ?? 0 })),
    effectiveSideGross,
    maximumWeightPerLeg,
  )
  const shortWeights = allocateInverseAtrSideWeights(
    keptShorts.map((leg) => ({ symbol: leg.symbol, atr14Ratio: leg.atr14Ratio ?? 0 })),
    effectiveSideGross,
    maximumWeightPerLeg,
  )
  const rebalanced: { readonly leg: SelectedAlphaLeg; readonly plan: IntradayAlphaFundedExitPlan }[] = []
  let sumNotional = 0n
  for (const leg of [...keptLongs, ...keptShorts]) {
    const weight = (leg.direction === 'LONG' ? longWeights : shortWeights).get(leg.symbol)
    if (weight === undefined || weight <= 0) return []
    const plan = fundOne({ ...leg, targetWeight: weight })
    if (plan === null) return []
    sumNotional += planNotionalMicros(plan)
    rebalanced.push({ leg: { ...leg, targetWeight: weight }, plan })
  }
  return sumNotional <= availableGross ? rebalanced : []
}

export const evaluateV4ShadowTick = (input: {
  readonly day: ShadowSession
  readonly throughMinute: number
  readonly observedAtMs: number
  readonly panel: Panel
  readonly baseline: IntradayAlphaTrailingBaseline
  readonly indications: Quotes
  readonly shortableAssets: Readonly<Record<string, V4AssetShortInfo>>
  readonly journal: V4ShadowJournal
  readonly variants?: readonly V4ShadowVariantConfig[]
}): V4ShadowCut => {
  const { day, throughMinute, observedAtMs, panel, baseline, indications, shortableAssets, journal } = input
  const variants = input.variants ?? v4ShadowVariants
  const observedAt = utcInstantFromEpochMillis(observedAtMs)
  const snapshot = buildV4ShadowSnapshot({ day, throughMinute, observedAtMs, panel, indications })
  const shortEligibility = buildShortEligibilityMap(shadowAccountId, shortableAssets, observedAt)
  const elapsed = throughMinute + 1

  const exits: V4ShadowExitProposal[] = []
  const exitingTicketIds = new Set<string>()

  // 1. Evaluate exits on all open/monitoring tickets across all variants
  for (const ticket of journal.tickets) {
    if (!ticket.open) continue
    let freshSignalReason: V4ShadowExitReason | null = null
    if (ticket.exitReason === null && elapsed < ticket.flattenMinute) {
      if (ticket.sleeve === 'NOISE_AREA_TREND') {
        const opp = oppositeAlphaBandCrossed(snapshot, ticket.plan)
        if (Result.isSuccess(opp) && opp.success) {
          freshSignalReason = 'OPPOSITE_BAND'
        }
      }
      if (freshSignalReason === null) {
        const stopMicros = BigInt(ticket.stopPriceMicros)
        const targetMicros = BigInt(ticket.profitLimitPriceMicros)
        const scanStart = Math.max(ticket.decidedMinute + 1, journal.lastMinute + 1)
        const series = panel[ticket.symbol]
        for (let m = scanStart; m <= throughMinute; m++) {
          const bar = series?.[m]
          if (bar === null || bar === undefined) continue
          const barLowMicros = priceToMicros(bar.low, 'DOWN')
          const barHighMicros = priceToMicros(bar.high, 'UP')
          if (ticket.direction === 'LONG') {
            if (barLowMicros <= stopMicros) {
              freshSignalReason = 'PROTECTIVE_STOP'
              break
            }
            if (barHighMicros >= targetMicros) {
              freshSignalReason = 'PROFIT_TARGET'
              break
            }
          } else {
            if (barHighMicros >= stopMicros) {
              freshSignalReason = 'PROTECTIVE_STOP'
              break
            }
            if (barLowMicros <= targetMicros) {
              freshSignalReason = 'PROFIT_TARGET'
              break
            }
          }
        }
      }
    }
    const reason = decideV4TicketExitReason({
      existingExitReason: ticket.exitReason,
      flattenReached: elapsed >= ticket.flattenMinute,
      freshSignalReason,
    })
    if (reason !== null) {
      exitingTicketIds.add(ticket.ticketId)
      exits.push({
        ticketId: ticket.ticketId,
        variantId: ticket.variantId,
        symbol: ticket.symbol,
        direction: ticket.direction,
        reason,
        decidedMinute: ticket.exitDecidedMinute ?? throughMinute,
      })
    }
  }

  // 2. Evaluate entries for each variant
  const entries: V4ShadowEntryProposal[] = []
  const sessionContextResult = resolveAlphaSessionContext({
    snapshot,
    policy: v4ShadowCanonicalPolicy,
  })
  const baseContext = Result.isSuccess(sessionContextResult) ? sessionContextResult.success : null

  for (const variant of variants) {
    // Keep exposure reserved across all open tickets (including collar-missed/quote-failed IEX marks)
    // because post-close SIP audits can still admit those entries against variant notional limits.
    const activeVariantTickets = journal.tickets.filter((t) => t.variantId === variant.id && t.open)
    const openBySymbol = new Map<string, bigint>()
    let openGrossMicros = 0n
    for (const t of activeVariantTickets) {
      const notional = planNotionalMicros(t.plan)
      openGrossMicros += notional
      openBySymbol.set(t.symbol, (openBySymbol.get(t.symbol) ?? 0n) + notional)
    }
    const occupiedAll = [...openBySymbol.keys()]
    const takenSleeve1 = journal.takenSleeve1ByVariant[variant.id] ?? {}
    const takenNoiseSymbols = Object.entries(takenSleeve1)
      .filter(([, count]) => count >= variant.sleeve1.maxEntriesPerSymbolPerSession)
      .map(([sym]) => sym)
    const completedTurns = journal.completedTurnsByVariant[variant.id] ?? []

    if (variant.kind === 'production-v4') {
      const turn0 = variant.sleeve2Turns[0]
      const middayCompleted = turn0 === undefined || completedTurns.includes(turn0.turnId)
      const extractedResult = extractIntradayAlphaCandidates({
        snapshot,
        policy: v4ShadowCanonicalPolicy,
        trailingBaseline: baseline,
        equityShortEligibility: shortEligibility,
        accountId: shadowAccountId,
        occupiedSymbols: occupiedAll,
        noiseAreaTakenSymbols: takenNoiseSymbols,
        middayReversionCompleted: middayCompleted,
      })
      if (Result.isFailure(extractedResult)) continue
      const extracted = extractedResult.success
      if (extracted.context.phase === IntradayAlphaPhase.OutsideWindow) continue

      const chosenLegs = selectIntradayAlphaLegs({
        context: extracted.context,
        policy: v4ShadowCanonicalPolicy,
        longPool: extracted.longPool,
        shortPool: extracted.shortPool,
        vetoedSymbols: new Set(),
      })
      if (chosenLegs.length === 0) continue

      const observation = makeShadowFundingObservation({
        snapshot,
        trailingBaseline: baseline,
        observedAt,
        equityMicros: variant.shadowEquityMicros,
        occupiedSymbols: occupiedAll,
      })

      if (extracted.context.phase === IntradayAlphaPhase.NoiseAreaTrend) {
        const flattenMinute = day.minutes - variant.sleeve1.flattenBeforeCloseMinutes
        const maxGross = BigInt(variant.maxGrossNotionalMicros)
        let runningGross = openGrossMicros
        for (const leg of chosenLegs) {
          if (openBySymbol.has(leg.symbol)) continue
          const remainingGross = maxGross > runningGross ? maxGross - runningGross : 0n
          const capped = capLegToLimits(leg, variant, 0n, remainingGross)
          if (capped === null) continue
          const funded = makeIntradayAlphaFundedExitPlan({
            policy: v4ShadowCanonicalPolicy,
            observation,
            leg: capped,
          })
          if (Result.isFailure(funded) || funded.success === null) continue
          const plan = funded.success.plan
          const notional = planNotionalMicros(plan)
          if (runningGross + notional > maxGross) continue
          runningGross += notional
          const bar = panel[leg.symbol]?.[throughMinute]
          entries.push({
            ticketId: `${variant.id}:s1:${leg.symbol}:m${throughMinute}`,
            variantId: variant.id,
            sleeve: 'NOISE_AREA_TREND',
            turnId: null,
            symbol: leg.symbol,
            direction: leg.direction,
            decidedMinute: throughMinute,
            flattenMinute,
            shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
            quantityAtoms: plan.maximumQuantityAtoms,
            entryLimitMicros: planEntryLimitMicros(plan).toString(),
            barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
            plan,
          })
        }
      } else if (extracted.context.phase === IntradayAlphaPhase.MiddayReversion) {
        const turn = variant.sleeve2Turns[0]
        if (turn === undefined || completedTurns.includes(turn.turnId)) continue
        const fundedPairs = fundMatchedPairs({
          policy: v4ShadowCanonicalPolicy,
          observation,
          legs: chosenLegs,
          variant,
          sideGrossWeight: turn.sideGrossWeight,
          maximumWeightPerLeg: turn.maximumWeightPerLeg,
          openBySymbol,
          openGrossMicros,
        })
        for (const { leg, plan } of fundedPairs) {
          const bar = panel[leg.symbol]?.[throughMinute]
          entries.push({
            ticketId: `${variant.id}:${turn.turnId}:${leg.symbol}:m${throughMinute}`,
            variantId: variant.id,
            sleeve: 'MIDDAY_REVERSION',
            turnId: turn.turnId,
            symbol: leg.symbol,
            direction: leg.direction,
            decidedMinute: throughMinute,
            flattenMinute: turn.flattenMinuteFromOpen,
            shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
            quantityAtoms: plan.maximumQuantityAtoms,
            entryLimitMicros: planEntryLimitMicros(plan).toString(),
            barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
            plan,
          })
        }
      }
      continue
    }

    // Parameterized v5 challenger variant (shares Sleeve 1 production engine + multi-turn Sleeve 2)
    let runningGross = openGrossMicros
    const runningBySymbol = new Map(openBySymbol)
    const maxGross = BigInt(variant.maxGrossNotionalMicros)

    if (
      variant.sleeve1.enabled &&
      pureEtfCheckpointMinutes.some((cp) => cp === elapsed) &&
      elapsed <= day.minutes - variant.sleeve1.lastEntryMinutesBeforeClose
    ) {
      const s1Occupied = [...runningBySymbol.keys()].filter((sym) =>
        (intradayAlphaNoiseAreaSymbols as readonly string[]).includes(sym),
      )
      const extractedResult = extractIntradayAlphaCandidates({
        snapshot,
        policy: v4ShadowCanonicalPolicy,
        trailingBaseline: baseline,
        equityShortEligibility: shortEligibility,
        accountId: shadowAccountId,
        occupiedSymbols: s1Occupied,
        noiseAreaTakenSymbols: takenNoiseSymbols,
        middayReversionCompleted: true,
      })
      if (
        Result.isSuccess(extractedResult) &&
        extractedResult.success.context.phase === IntradayAlphaPhase.NoiseAreaTrend
      ) {
        const chosenS1 = selectIntradayAlphaLegs({
          context: extractedResult.success.context,
          policy: v4ShadowCanonicalPolicy,
          longPool: extractedResult.success.longPool,
          shortPool: extractedResult.success.shortPool,
          vetoedSymbols: new Set(),
        })
        if (chosenS1.length > 0) {
          const observation = makeShadowFundingObservation({
            snapshot,
            trailingBaseline: baseline,
            observedAt,
            equityMicros: variant.shadowEquityMicros,
            occupiedSymbols: s1Occupied,
          })
          const flattenMinute = day.minutes - variant.sleeve1.flattenBeforeCloseMinutes
          for (const leg of chosenS1) {
            if (runningBySymbol.has(leg.symbol)) continue
            const remainingGross = maxGross > runningGross ? maxGross - runningGross : 0n
            const capped = capLegToLimits(leg, variant, 0n, remainingGross)
            if (capped === null) continue
            const funded = makeIntradayAlphaFundedExitPlan({
              policy: v4ShadowCanonicalPolicy,
              observation,
              leg: capped,
            })
            if (Result.isFailure(funded) || funded.success === null) continue
            const plan = funded.success.plan
            const notional = planNotionalMicros(plan)
            if (runningGross + notional > maxGross) continue
            runningGross += notional
            runningBySymbol.set(leg.symbol, (runningBySymbol.get(leg.symbol) ?? 0n) + notional)
            const bar = panel[leg.symbol]?.[throughMinute]
            entries.push({
              ticketId: `${variant.id}:s1:${leg.symbol}:m${throughMinute}`,
              variantId: variant.id,
              sleeve: 'NOISE_AREA_TREND',
              turnId: null,
              symbol: leg.symbol,
              direction: leg.direction,
              decidedMinute: throughMinute,
              flattenMinute,
              shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
              quantityAtoms: plan.maximumQuantityAtoms,
              entryLimitMicros: planEntryLimitMicros(plan).toString(),
              barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
              plan,
            })
          }
        }
      }
    }

    if (baseContext !== null) {
      // Compute benchmark SPY VWAP deviation for relative scoring metadata
      const spySeries = panel[intradayAlphaBenchmarkSymbol]
      let spyVwapDevBps = 0
      if (spySeries !== undefined) {
        let pv = 0
        let vol = 0
        let lastClose = 0
        for (let m = 0; m <= throughMinute; m++) {
          const b = spySeries[m]
          if (b === null || b === undefined) continue
          pv += b.vwap * b.volume
          vol += b.volume
          lastClose = b.close
        }
        if (vol > 0 && lastClose > 0) {
          const vwap = pv / vol
          if (vwap > 0) spyVwapDevBps = ((lastClose - vwap) / vwap) * 10_000
        }
      }

      for (const turn of variant.sleeve2Turns) {
        if (
          day.minutes < turn.minimumSessionMinutes ||
          completedTurns.includes(turn.turnId) ||
          throughMinute < turn.entryStartMinuteFromOpen ||
          throughMinute > turn.entryEndMinuteFromOpen
        ) {
          continue
        }
        const turnContext = {
          ...baseContext,
          phase: IntradayAlphaPhase.MiddayReversion,
        }
        const canShort = (symbol: string): boolean => {
          const el = shortEligibility[symbol]
          return (
            el !== undefined &&
            el.accountActive &&
            el.shortingEnabled === true &&
            el.noShorting === false &&
            el.assetActive &&
            el.tradable &&
            el.marginable === true &&
            el.shortable === true &&
            el.easyToBorrow === true
          )
        }
        // Each turn ranks only its own frozen universe.
        const { longPool, shortPool } = rankV4ReversionCandidates({
          context: turnContext,
          snapshot,
          trailingBaseline: baseline,
          equitySymbols: variant.equitySymbols,
          minimumBaselineSessions: v4ShadowCanonicalPolicy.trailingBaseline.minimumSessions,
          spyVwapDevBps,
          excluded: new Set(),
          occupied: new Set(),
          canShort,
          config: {
            minimumSessionBars: turn.minimumSessionBars,
            minimumRecent15MinBars: turn.minimumRecent15MinBars,
            weightPrevClose: turn.weightPrevClose,
            weightPrev2Close: turn.weightPrev2Close,
            weightSessionOpen: turn.weightSessionOpen,
          },
        })
        const chosenLegs = selectV4ReversionLegs({
          context: turnContext,
          longs: longPool,
          shorts: shortPool,
          maximumHoldingMinutes: v4ShadowCanonicalPolicy.maximumHoldingMinutes,
          config: {
            targetPairs: turn.targetPairs,
            sideGrossWeight: turn.sideGrossWeight,
            maximumWeightPerLeg: turn.maximumWeightPerLeg,
            protectiveStopBps: turn.protectiveStopBps,
            profitTargetBps: turn.profitTargetBps,
            flattenMinuteFromOpen: turn.flattenMinuteFromOpen,
          },
        })
        if (chosenLegs.length === 0) continue

        const observation = makeShadowFundingObservation({
          snapshot,
          trailingBaseline: baseline,
          observedAt,
          equityMicros: variant.shadowEquityMicros,
          occupiedSymbols: [],
        })
        const fundedPairs = fundMatchedPairs({
          policy: v4ShadowCanonicalPolicy,
          observation,
          legs: chosenLegs,
          variant,
          sideGrossWeight: turn.sideGrossWeight,
          maximumWeightPerLeg: turn.maximumWeightPerLeg,
          openBySymbol: runningBySymbol,
          openGrossMicros: runningGross,
        })
        for (const { leg, plan } of fundedPairs) {
          const notional = planNotionalMicros(plan)
          runningGross += notional
          runningBySymbol.set(leg.symbol, (runningBySymbol.get(leg.symbol) ?? 0n) + notional)
          const bar = panel[leg.symbol]?.[throughMinute]
          entries.push({
            ticketId: `${variant.id}:${turn.turnId}:${leg.symbol}:m${throughMinute}`,
            variantId: variant.id,
            sleeve: 'MIDDAY_REVERSION',
            turnId: turn.turnId,
            symbol: leg.symbol,
            direction: leg.direction,
            decidedMinute: throughMinute,
            flattenMinute: turn.flattenMinuteFromOpen,
            shares: (BigInt(plan.maximumQuantityAtoms) / quantityScale).toString(),
            quantityAtoms: plan.maximumQuantityAtoms,
            entryLimitMicros: planEntryLimitMicros(plan).toString(),
            barCloseMicros: priceToMicros(bar?.close ?? 0).toString(),
            plan,
          })
        }
      }
    }
  }

  return { minute: throughMinute, at: observedAtMs, entries, exits }
}
