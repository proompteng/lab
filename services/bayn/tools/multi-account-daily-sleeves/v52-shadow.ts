import { Result } from 'effect'

import { quantizeInstrumentPriceMicros } from '@/src/broker/alpaca-price'
import { cryptoMaximumTakerFeeBps, cryptoTakerFeeBps } from '@/src/broker/crypto-fees'
import { OrderSide, OrderType } from '@/src/execution/contracts'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { evaluateModeledRewardRiskDeadZoneGate } from '@/src/jev/intraday-alpha-filter'
import { jevExitLimitValue } from '@/src/jev/liquidation-economics'
import { candidateJevProtocolV52Document, candidateJevProtocolV52Identity } from '@/src/jev/protocol'
import { shortCoverCostMicros } from '@/src/jev/short-entry'
import {
  equityAlphaFilterPolicyForProtocol,
  protectiveStopLimitSlippageBps,
  rewardRiskStopLimitSlippageBps,
  v52CandidateSymbols,
  v52EntryCutoffMinutesBeforeClose,
} from '@/src/jev/v47-equity-policy'
import { quantityScale } from '@/src/quantity'
import { calculateSessionFees } from '@/src/strategy/execution-model/fees'
import { before, type AuditOrder, type AuditSession } from '@/tools/reports/live-profitability/evidence'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'

const digest = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const gates = ['RR_EXCLUDED', 'PRE_CLOSE_240M_CUTOFF', 'EXCLUDED_SYMBOL'] as const
export type V52ShadowGate = (typeof gates)[number]

const v52CandidateSet = new Set<string>(v52CandidateSymbols)
const controlPrograms = [jevPrograms.JEV_V50, jevPrograms.JEV_V49] as const
const rrSlippageBps = rewardRiskStopLimitSlippageBps(candidateJevProtocolV52Document)
const execStopSlippageBps = protectiveStopLimitSlippageBps(candidateJevProtocolV52Document)
const alphaFilterPolicy = equityAlphaFilterPolicyForProtocol(candidateJevProtocolV52Document)

const rule = {
  version: 'bayn.jev.v52-shadow.v1',
  controls: controlPrograms.map(({ cohort, strategyProtocol }) => ({ cohort, strategyProtocol })),
  candidateSchemaVersion: candidateJevProtocolV52Document.schemaVersion,
  candidateParameterHash: candidateJevProtocolV52Identity.parameterHash,
  candidateProtocol: candidateJevProtocolV52Identity.protocolHash,
  gates,
  minimumRewardRiskBps: alphaFilterPolicy.minimumModeledRewardRiskBps ?? 0,
  minimumTargetDistanceBps: alphaFilterPolicy.minimumTargetDistanceBps ?? null,
  wideStopMinimumRewardRiskGate: alphaFilterPolicy.wideStopMinimumRewardRiskGate ?? null,
  excludedRewardRiskMinInclusiveBps: alphaFilterPolicy.excludedModeledRewardRiskMinInclusiveBps,
  excludedRewardRiskMaxExclusiveBps: alphaFilterPolicy.excludedModeledRewardRiskMaxExclusiveBps,
  rewardRiskStopLimitSlippageBps: rrSlippageBps,
  protectiveStopLimitSlippageBps: execStopSlippageBps,
  entryCutoffMinutesBeforeClose: v52EntryCutoffMinutesBeforeClose,
  candidateSymbols: v52CandidateSymbols,
  morningWindow: {
    cutoffBeforeCloseMinutes: v52EntryCutoffMinutesBeforeClose,
  },
  historySessions: 20,
  gap: 'archive-and-restart-rolling',
  cost: 'retain-posted-fees-plus-1bp-each-side',
  evaluationScope: 'observed-control-episode-filter-only',
  simulatesReplacementEntries: false,
  simulatesStopCollarFills: false,
  simulatesMultiSlotConcurrency: false,
} as const

export const v52ShadowPolicy = { ...rule, hash: digest(rule) }

export interface V52ShadowClocks {
  readonly strategyProtocol: string | null
  readonly available: ReadonlyMap<string, string | null>
  readonly decisions: ReadonlyMap<string, string>
  readonly nextOpen: string | null
}

const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n)
const perMicro = quantityScale * 1_000n
const stress = (units: bigint) => (units + perMicro * 10_000n - 1n) / (perMicro * 10_000n)

const initialProtectiveTerms = (
  orders: readonly AuditOrder[],
  entryId: string,
  entrySide: OrderSide,
): { readonly stopMicros: bigint | null; readonly targetMicros: bigint | null } => {
  const protective = orders.filter((order) => order.entryId === entryId && order.protective)
  let initialStop: { readonly openedAt: string; readonly stopMicros: bigint } | null = null
  let initialTarget: { readonly openedAt: string; readonly limitMicros: bigint } | null = null
  for (const order of protective) {
    if (order.type === OrderType.StopLimit && order.stopMicros !== null) {
      const stopMicros = BigInt(order.stopMicros)
      if (
        initialStop === null ||
        before(order.openedAt, initialStop.openedAt) ||
        (order.openedAt === initialStop.openedAt &&
          (entrySide === OrderSide.Buy ? stopMicros < initialStop.stopMicros : stopMicros > initialStop.stopMicros))
      ) {
        initialStop = { openedAt: order.openedAt, stopMicros }
      }
    } else if (order.type === OrderType.Limit && order.limitMicros !== null) {
      const limitMicros = BigInt(order.limitMicros)
      if (
        initialTarget === null ||
        before(order.openedAt, initialTarget.openedAt) ||
        (order.openedAt === initialTarget.openedAt &&
          (entrySide === OrderSide.Buy
            ? limitMicros > initialTarget.limitMicros
            : limitMicros < initialTarget.limitMicros))
      ) {
        initialTarget = { openedAt: order.openedAt, limitMicros }
      }
    }
  }
  return {
    stopMicros: initialStop?.stopMicros ?? null,
    targetMicros: initialTarget?.limitMicros ?? null,
  }
}

const evaluateModeledRewardRiskPayoffs = (input: {
  readonly symbol: string
  readonly side: OrderSide
  readonly quantityAtoms: bigint
  readonly entryLimitMicros: bigint
  readonly stopMicros: bigint
  readonly targetMicros: bigint
  readonly feeAt: string
}): {
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  readonly executableStopModeledLossMicros: bigint
} | null => {
  const { symbol, side, quantityAtoms, entryLimitMicros, stopMicros, targetMicros, feeAt } = input
  if (quantityAtoms <= 0n || entryLimitMicros <= 0n || stopMicros <= 0n || targetMicros <= 0n) return null
  const notionalMicros = (entryLimitMicros * quantityAtoms + quantityScale - 1n) / quantityScale
  if (side === OrderSide.Buy) {
    const entryFees = calculateSessionFees(
      [{ symbol, side: 'buy', quantityAtoms, notionalMicros }],
      candidateJevProtocolV52Document.executionModel,
      1_000_000n,
      cryptoTakerFeeBps(null),
      feeAt,
    )
    const rrStopLimit = quantizeInstrumentPriceMicros(
      symbol,
      (stopMicros * BigInt(10_000 - rrSlippageBps) + 9_999n) / 10_000n,
      'UP',
    )
    const execStopLimit = quantizeInstrumentPriceMicros(
      symbol,
      (stopMicros * BigInt(10_000 - execStopSlippageBps) + 9_999n) / 10_000n,
      'UP',
    )
    if (
      rrStopLimit <= 0n ||
      rrStopLimit > stopMicros ||
      execStopLimit <= 0n ||
      execStopLimit > stopMicros ||
      stopMicros >= entryLimitMicros ||
      targetMicros <= entryLimitMicros
    )
      return null
    const stopValue = jevExitLimitValue({
      protocol: candidateJevProtocolV52Document,
      feeAt,
      symbol,
      quantityAtoms,
      limitPriceMicros: rrStopLimit,
    })
    const execStopValue =
      execStopLimit === rrStopLimit
        ? stopValue
        : jevExitLimitValue({
            protocol: candidateJevProtocolV52Document,
            feeAt,
            symbol,
            quantityAtoms,
            limitPriceMicros: execStopLimit,
          })
    const targetValue = jevExitLimitValue({
      protocol: candidateJevProtocolV52Document,
      feeAt,
      symbol,
      quantityAtoms,
      limitPriceMicros: targetMicros,
    })
    if (
      Result.isFailure(entryFees) ||
      Result.isFailure(stopValue) ||
      Result.isFailure(execStopValue) ||
      Result.isFailure(targetValue)
    )
      return null
    const acquisitionCostMicros = notionalMicros + entryFees.success.cashMicros
    if (stopValue.success.conservativeNetMicros <= 0n || execStopValue.success.conservativeNetMicros <= 0n) return null
    const modeledGainMicros = targetValue.success.conservativeNetMicros - acquisitionCostMicros
    const modeledLossMicros = acquisitionCostMicros - stopValue.success.conservativeNetMicros
    const executableStopModeledLossMicros = acquisitionCostMicros - execStopValue.success.conservativeNetMicros
    if (modeledGainMicros <= 0n || modeledLossMicros <= 0n || executableStopModeledLossMicros <= 0n) return null
    return {
      modeledGainMicros,
      modeledLossMicros,
      executableStopModeledLossMicros,
    }
  }

  const entryFees = calculateSessionFees(
    [{ symbol, side: 'sell', quantityAtoms, notionalMicros }],
    candidateJevProtocolV52Document.executionModel,
    1_000_000n,
    cryptoMaximumTakerFeeBps,
    feeAt,
  )
  const rrStopLimit = quantizeInstrumentPriceMicros(
    symbol,
    (stopMicros * BigInt(10_000 + rrSlippageBps)) / 10_000n,
    'DOWN',
  )
  const execStopLimit = quantizeInstrumentPriceMicros(
    symbol,
    (stopMicros * BigInt(10_000 + execStopSlippageBps)) / 10_000n,
    'DOWN',
  )
  if (
    targetMicros >= entryLimitMicros ||
    stopMicros <= entryLimitMicros ||
    rrStopLimit < stopMicros ||
    execStopLimit < stopMicros
  )
    return null
  const stopCover = shortCoverCostMicros({
    protocol: candidateJevProtocolV52Document,
    symbol,
    feeAt,
    quantityAtoms,
    priceMicros: rrStopLimit,
  })
  const execStopCover =
    execStopLimit === rrStopLimit
      ? stopCover
      : shortCoverCostMicros({
          protocol: candidateJevProtocolV52Document,
          symbol,
          feeAt,
          quantityAtoms,
          priceMicros: execStopLimit,
        })
  const targetCover = shortCoverCostMicros({
    protocol: candidateJevProtocolV52Document,
    symbol,
    feeAt,
    quantityAtoms,
    priceMicros: targetMicros,
  })
  if (
    Result.isFailure(entryFees) ||
    Result.isFailure(stopCover) ||
    Result.isFailure(execStopCover) ||
    Result.isFailure(targetCover)
  )
    return null
  const proceeds = notionalMicros - entryFees.success.cashMicros
  if (proceeds <= 0n) return null
  const modeledGainMicros = proceeds - targetCover.success
  const modeledLossMicros = stopCover.success - proceeds
  const executableStopModeledLossMicros = execStopCover.success - proceeds
  if (modeledGainMicros <= 0n || modeledLossMicros <= 0n || executableStopModeledLossMicros <= 0n) return null
  return {
    modeledGainMicros,
    modeledLossMicros,
    executableStopModeledLossMicros,
  }
}

export const measureV52Shadow = (
  account: string,
  session: AuditSession,
  episodes: readonly ClosedEpisode[],
  clocks?: V52ShadowClocks,
) => {
  try {
    const { calendar, date, fills, orders } = session
    if (
      calendar === null ||
      clocks === undefined ||
      clocks.nextOpen === null ||
      clocks.nextOpen.slice(0, 10) <= date ||
      session.pendingFees !== 0 ||
      session.missingFillEvents !== 0 ||
      session.unverifiedDecisions !== 0
    )
      return null
    const control = controlPrograms.find((program) => program.strategyProtocol === clocks.strategyProtocol)
    if (
      control === undefined ||
      session.entries.some((e) => e.sleeve !== control.cohort) ||
      session.openingPositions.some((p) => p.quantityAtoms !== '0')
    )
      return null

    const closeMs = Date.parse(calendar.closeAt)
    const cutoffMs = closeMs - rule.entryCutoffMinutesBeforeClose * 60_000
    const closed = new Set<string>()
    const seen = new Set<string>()
    const gateBuckets = new Map<V52ShadowGate, { count: number; pnl: bigint; units: bigint }>(
      gates.map((gate) => [gate, { count: 0, pnl: 0n, units: 0n }]),
    )

    let totalUnits = 0n
    let grossPnl = 0n
    let skippedCount = 0
    let skippedPnl = 0n
    let skippedUnits = 0n
    let unpricedProtection = 0
    let morningRetainedEntries = 0
    let morningRetainedPnl = 0n
    let morningRetainedUnits = 0n
    const rows = []

    for (const { entry, entered, exited } of episodes) {
      const { id, symbol, side } = entry
      const decision = clocks.decisions.get(id)
      const first = entered[0]
      if (
        entry.sleeve !== control.cohort ||
        closed.has(id) ||
        first === undefined ||
        exited.length === 0 ||
        decision === undefined ||
        before(decision, calendar.openAt) ||
        !before(decision, first.at)
      )
        return null
      closed.add(id)

      let pnl = 0n
      let units = 0n
      for (const fill of entered) {
        const recorded = clocks.available.get(fill.id)
        if (recorded == null || seen.has(fill.id) || fill.realizedMicros === null || !before(fill.at, calendar.closeAt))
          return null
        seen.add(fill.id)
        pnl += BigInt(fill.realizedMicros) - BigInt(fill.feeMicros)
        units += BigInt(fill.quantityAtoms) * BigInt(fill.priceAtoms)
      }
      for (const fill of exited) {
        const recorded = clocks.available.get(fill.id)
        if (recorded == null || seen.has(fill.id) || fill.realizedMicros === null || !before(fill.at, calendar.closeAt))
          return null
        seen.add(fill.id)
        pnl += BigInt(fill.realizedMicros) - BigInt(fill.feeMicros)
        units += BigInt(fill.quantityAtoms) * BigInt(fill.priceAtoms)
      }

      const decisionMs = Date.parse(decision)
      const matchedGates: V52ShadowGate[] = []
      if (decisionMs >= cutoffMs) matchedGates.push('PRE_CLOSE_240M_CUTOFF')
      if (!v52CandidateSet.has(symbol)) matchedGates.push('EXCLUDED_SYMBOL')

      const entryOrder = orders.find((o) => o.id === first.orderId)
      const entryLimitMicros =
        entry.planEntryLimitMicros !== null && entry.planEntryLimitMicros !== undefined
          ? BigInt(entry.planEntryLimitMicros)
          : entryOrder?.limitMicros !== null && entryOrder?.limitMicros !== undefined
            ? BigInt(entryOrder.limitMicros)
            : entry.referenceMicros !== null
              ? BigInt(entry.referenceMicros)
              : null
      const { stopMicros, targetMicros } = initialProtectiveTerms(orders, id, side)
      if (entryLimitMicros !== null && stopMicros !== null && targetMicros !== null) {
        const payoffs = evaluateModeledRewardRiskPayoffs({
          symbol,
          side,
          quantityAtoms: BigInt(entry.quantityAtoms),
          entryLimitMicros,
          stopMicros,
          targetMicros,
          feeAt: decision,
        })
        if (payoffs === null) {
          unpricedProtection++
        } else if (
          !evaluateModeledRewardRiskDeadZoneGate({
            modeledGainMicros: payoffs.modeledGainMicros,
            modeledLossMicros: payoffs.modeledLossMicros,
            executableStopModeledLossMicros: payoffs.executableStopModeledLossMicros,
            ...(alphaFilterPolicy.minimumModeledRewardRiskBps === undefined
              ? {}
              : { minimumModeledRewardRiskBps: alphaFilterPolicy.minimumModeledRewardRiskBps }),
            ...(alphaFilterPolicy.minimumTargetDistanceBps === undefined
              ? {}
              : { minimumTargetDistanceBps: alphaFilterPolicy.minimumTargetDistanceBps }),
            ...(alphaFilterPolicy.wideStopMinimumRewardRiskGate === undefined
              ? {}
              : { wideStopMinimumRewardRiskGate: alphaFilterPolicy.wideStopMinimumRewardRiskGate }),
            referencePriceMicros: entryLimitMicros,
            stopDistanceMicros: side === OrderSide.Buy ? entryLimitMicros - stopMicros : stopMicros - entryLimitMicros,
            targetDistanceMicros:
              side === OrderSide.Buy ? targetMicros - entryLimitMicros : entryLimitMicros - targetMicros,
            excludedMinInclusiveBps: alphaFilterPolicy.excludedModeledRewardRiskMinInclusiveBps,
            excludedMaxExclusiveBps: alphaFilterPolicy.excludedModeledRewardRiskMaxExclusiveBps,
          }).admitted
        ) {
          matchedGates.push('RR_EXCLUDED')
        }
      } else {
        unpricedProtection++
      }

      for (const gate of matchedGates) {
        const bucket = gateBuckets.get(gate)!
        bucket.count++
        bucket.pnl += pnl
        bucket.units += units
      }
      if (matchedGates.length > 0) {
        skippedCount++
        skippedPnl += pnl
        skippedUnits += units
      } else {
        morningRetainedEntries++
        morningRetainedPnl += pnl
        morningRetainedUnits += units
      }
      totalUnits += units
      grossPnl += pnl
      rows.push({
        id,
        symbol,
        side,
        decision,
        matchedGates,
        pnl: pnl.toString(),
        units: units.toString(),
      })
    }

    if (seen.size !== fills.length || !fills.every((f) => seen.has(f.id)) || unpricedProtection > 0) return null
    const controlNet = grossPnl - BigInt(session.postedFeeDebitMicros)
    const delta = -skippedPnl
    const shadowNet = controlNet + delta
    const shadowUnits = totalUnits - skippedUnits
    const stressedControl = controlNet - stress(totalUnits)
    const stressedShadow = shadowNet - stress(shadowUnits)

    return {
      date,
      accountHash: sha256(account),
      controlCohort: control.cohort,
      controlProtocol: control.strategyProtocol,
      open: calendar.openAt,
      nextOpen: clocks.nextOpen,
      policy: v52ShadowPolicy.hash,
      episodes: rows.length,
      unpricedProtection,
      evidenceHash: digest(rows.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))),
      paired: {
        skipped: skippedCount,
        controlMicros: controlNet.toString(),
        shadowMicros: shadowNet.toString(),
        deltaMicros: delta.toString(),
        stressedControlMicros: stressedControl.toString(),
        stressedShadowMicros: stressedShadow.toString(),
        stressedDeltaMicros: (stressedShadow - stressedControl).toString(),
        controlTurnoverMicros: (totalUnits / perMicro).toString(),
        shadowTurnoverMicros: (shadowUnits / perMicro).toString(),
        retainedBps: totalUnits === 0n ? null : Number((shadowUnits * 10_000n) / totalUnits),
      },
      byGate: gates.map((gate) => {
        const bucket = gateBuckets.get(gate)!
        const standaloneDelta = -bucket.pnl
        const standaloneStressedShadow = controlNet + standaloneDelta - stress(totalUnits - bucket.units)
        return {
          gate,
          count: bucket.count,
          pnlMicros: bucket.pnl.toString(),
          units: bucket.units.toString(),
          standaloneDeltaMicros: standaloneDelta.toString(),
          standaloneStressedDeltaMicros: (standaloneStressedShadow - stressedControl).toString(),
        }
      }),
      morningWindow: {
        retainedEntries: morningRetainedEntries,
        pnlMicros: morningRetainedPnl.toString(),
        stressedPnlMicros: (morningRetainedPnl - stress(morningRetainedUnits)).toString(),
      },
    }
  } catch {
    return null
  }
}

export type V52ShadowDay = NonNullable<ReturnType<typeof measureV52Shadow>>

export interface V52ShadowTrack {
  readonly observations: readonly V52ShadowDay[]
  readonly lastFrozenAt: string
  readonly sourceRevision: string
  readonly historyHash: string
}

const rolling = (observations: readonly V52ShadowDay[]) => {
  const pairs = observations.map((d) => d.paired)
  const add = (
    key:
      | 'controlMicros'
      | 'shadowMicros'
      | 'deltaMicros'
      | 'stressedControlMicros'
      | 'stressedShadowMicros'
      | 'stressedDeltaMicros'
      | 'controlTurnoverMicros'
      | 'shadowTurnoverMicros',
  ) => sum(pairs.map((p) => BigInt(p[key])))
  const delta = add('deltaMicros')
  const best = pairs.reduce((a, b) => (BigInt(b.deltaMicros) > a ? BigInt(b.deltaMicros) : a), 0n)
  const base = add('controlTurnoverMicros')
  const shadow = add('shadowTurnoverMicros')
  return {
    pairedSessions: pairs.length,
    changedSessions: pairs.filter((p) => p.skipped > 0).length,
    controlMicros: add('controlMicros').toString(),
    shadowMicros: add('shadowMicros').toString(),
    deltaMicros: delta.toString(),
    deltaExBestDayMicros: (delta - best).toString(),
    stressedControlMicros: add('stressedControlMicros').toString(),
    stressedShadowMicros: add('stressedShadowMicros').toString(),
    stressedDeltaMicros: add('stressedDeltaMicros').toString(),
    retainedBps: base === 0n ? null : Number((shadow * 10_000n) / base),
  }
}

export const learnV52Shadow = (
  previous: V52ShadowTrack | null,
  day: V52ShadowDay,
  frozenAt: string,
  sourceRevision: string,
) => {
  if (
    day.policy !== v52ShadowPolicy.hash ||
    day.unpricedProtection !== 0 ||
    day.open.slice(0, 10) !== day.date ||
    !before(day.open, frozenAt) ||
    !before(frozenAt, day.nextOpen)
  )
    return null
  const observations = previous?.observations ?? []
  const last = observations.at(-1)
  if (
    previous !== null &&
    (last === undefined ||
      last.accountHash !== day.accountHash ||
      !before(last.open, day.open) ||
      !before(last.open, previous.lastFrozenAt) ||
      observations.some((d) => d.policy !== day.policy) ||
      previous.historyHash !== digest(observations))
  )
    return null
  const missedOpen = last !== undefined && last.nextOpen !== day.open ? last.nextOpen : null
  const rotatedControlFrom =
    last !== undefined && last.controlProtocol !== day.controlProtocol ? last.controlCohort : null
  const resetHistory = missedOpen !== null || rotatedControlFrom !== null
  const updated = [...(resetHistory ? [] : observations), day].slice(-rule.historySessions)
  const track: V52ShadowTrack = {
    observations: updated,
    lastFrozenAt: frozenAt,
    sourceRevision,
    historyHash: digest(updated),
  }
  return {
    track,
    report: {
      mode: 'shadow' as const,
      session: day.date,
      frozenAt,
      sourceRevision,
      controlCohort: day.controlCohort,
      controlProtocol: day.controlProtocol,
      candidateSchemaVersion: rule.candidateSchemaVersion,
      candidateProtocol: rule.candidateProtocol,
      policyHash: v52ShadowPolicy.hash,
      evaluationScope: rule.evaluationScope,
      simulatesReplacementEntries: rule.simulatesReplacementEntries,
      simulatesStopCollarFills: rule.simulatesStopCollarFills,
      simulatesMultiSlotConcurrency: rule.simulatesMultiSlotConcurrency,
      historyHash: track.historyHash,
      missedOpen,
      rotatedControlFrom,
      archivedHistoryHash: resetHistory ? (previous?.historyHash ?? null) : null,
      episodes: day.episodes,
      unpricedProtection: day.unpricedProtection,
      evidenceHash: day.evidenceHash,
      paired: day.paired,
      byGate: day.byGate,
      morningWindow: day.morningWindow,
      rolling: rolling(updated),
    },
  }
}
