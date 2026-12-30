import { Result } from 'effect'

import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import {
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  jevBehaviorHash,
  jevDocumentsByVersion,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
} from '@/src/jev/protocol'
import { resolveV59XenonAdmissionMode } from '@/src/jev/xenon-basket'
import { defaultXenonIntradayCorePolicy } from '@/src/strategy/xenon-intraday-core/policy'
import {
  afterDirectFees,
  isJevAuditSleeve,
  isXenonAuditSleeve,
  type XenonPolicy,
} from '@/tools/reports/live-profitability/evidence'
import { basketFamily, policyKey } from '@/tools/reports/live-profitability/fill-economics'
import { auditFeesUnverified, type AuditSession } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

const xenonPreNoonHoldMinutes = defaultXenonIntradayCorePolicy.preNoonHoldMinutes
const xenonF3W1bHoldMinutes = Math.min(90, xenonPreNoonHoldMinutes - 28)
const rollingXenonHoldMinutes = defaultXenonIntradayCorePolicy.p2MidHoldMinutes

const xenonWaveBaseHoldMinutes = (xenonTag: string): number | undefined => {
  switch (xenonTag) {
    case 'P2_MID_MEGA':
    case 'P2_MID_SEMI':
    case 'P2_MID_ETF':
      return rollingXenonHoldMinutes
    case 'F3_W1B_ETF':
      return xenonF3W1bHoldMinutes
    case 'F1_MEGA_HEDGE':
    case 'F1_DIR_ETF':
    case 'F1_DIR_SEMI':
    case 'F3_W1A_L':
    case 'F3_W1A_S':
      return xenonPreNoonHoldMinutes
    default:
      return undefined
  }
}

const effectiveXenonV60HoldMinutes = (
  xenonTag: string,
  effectiveMinute: number,
  totalMinutes: number,
): number | undefined => {
  const baseHold = xenonWaveBaseHoldMinutes(xenonTag)
  if (
    baseHold === undefined ||
    !Number.isInteger(effectiveMinute) ||
    !Number.isInteger(totalMinutes) ||
    totalMinutes <= 0 ||
    totalMinutes > 390 ||
    effectiveMinute < 0 ||
    effectiveMinute >= totalMinutes
  ) {
    return undefined
  }
  const flattenMinute = totalMinutes - defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes
  const p2ExitMinute = Math.min(defaultXenonIntradayCorePolicy.p2MidExitMinute, flattenMinute - 5)
  const exitMinute = xenonTag.startsWith('P2_') ? p2ExitMinute : flattenMinute - 1
  const hold = Math.min(baseHold, exitMinute - effectiveMinute)
  return hold > 0 ? hold : undefined
}

export const validXenonHoldMinutes = (
  cohort: JevProgram['cohort'],
  entry: Pick<AuditSession['entries'][number], 'holdMinutes' | 'xenonTag' | 'barCloseAt' | 'originatingMinute'>,
  calendar: AuditSession['calendar'],
): boolean => {
  if (entry.holdMinutes === null || !Number.isInteger(entry.holdMinutes) || entry.holdMinutes <= 0) return false
  if (cohort !== 'JEV_V60') return validXenonV58HoldMinutes(entry.holdMinutes, entry.xenonTag)
  if (entry.xenonTag === undefined) return validXenonV58HoldMinutes(entry.holdMinutes, undefined)
  const baseHold = xenonWaveBaseHoldMinutes(entry.xenonTag)
  if (baseHold === undefined) return false
  if (entry.holdMinutes === baseHold) return true
  if (entry.holdMinutes > baseHold || calendar === null || entry.barCloseAt === undefined) return false
  const openMs = Date.parse(calendar.openAt)
  const closeMs = Date.parse(calendar.closeAt)
  const barCloseMs = Date.parse(entry.barCloseAt)
  const totalMinutes = (closeMs - openMs) / 60_000
  const sourceMinute = (barCloseMs - openMs) / 60_000 - 1
  if (
    !Number.isInteger(totalMinutes) ||
    totalMinutes <= 0 ||
    totalMinutes > 390 ||
    !Number.isInteger(sourceMinute) ||
    sourceMinute < 0 ||
    sourceMinute >= totalMinutes
  ) {
    return false
  }
  if (
    entry.originatingMinute !== undefined &&
    (sourceMinute < entry.originatingMinute || sourceMinute > entry.originatingMinute + 2)
  ) {
    return false
  }
  const expectedHold = effectiveXenonV60HoldMinutes(entry.xenonTag, sourceMinute, totalMinutes)
  return expectedHold !== undefined && entry.holdMinutes === expectedHold
}

export const validXenonV58HoldMinutes = (holdMinutes: number | null, xenonTag?: string): boolean => {
  if (holdMinutes === null) return false
  if (xenonTag !== undefined) {
    switch (xenonTag) {
      case 'P2_MID_MEGA':
      case 'P2_MID_SEMI':
      case 'P2_MID_ETF':
        return holdMinutes === rollingXenonHoldMinutes
      case 'F3_W1B_ETF':
        return holdMinutes === xenonF3W1bHoldMinutes
      case 'F1_MEGA_HEDGE':
      case 'F1_DIR_ETF':
      case 'F1_DIR_SEMI':
      case 'F3_W1A_L':
      case 'F3_W1A_S':
        return holdMinutes === xenonPreNoonHoldMinutes
      default:
        return false
    }
  }
  return (
    holdMinutes === xenonPreNoonHoldMinutes ||
    holdMinutes === xenonF3W1bHoldMinutes ||
    holdMinutes === rollingXenonHoldMinutes
  )
}

const jevProgram = <V extends 49 | 50 | 51 | 52 | 53 | 54 | 55 | 56 | 57 | 58 | 59 | 60>(
  version: V,
  protocol = jevDocumentsByVersion[`bayn.jev.protocol.v${version}` as const],
) => {
  return {
    cohort: `JEV_V${version}` as const,
    label: `Jev v${version}` as const,
    protocol,
    strategyProtocol: Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash: jevBehaviorHash,
        parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
        parameterSchemaVersion: protocol.schemaVersion,
      }),
    ),
  }
}
export const originalV60 = jevProgram(60, candidateJevProtocolV60Document)
export const orderFlowV60 = jevProgram(60, candidateJevProtocolV60OrderFlowDocument)
export const jevPrograms = {
  JEV_V49: jevProgram(49),
  JEV_V50: jevProgram(50),
  JEV_V51: jevProgram(51),
  JEV_V52: jevProgram(52),
  JEV_V53: jevProgram(53),
  JEV_V54: jevProgram(54),
  JEV_V55: jevProgram(55),
  JEV_V56: jevProgram(56),
  JEV_V57: jevProgram(57),
  JEV_V58: jevProgram(58),
  JEV_V59: jevProgram(59),
  JEV_V60: originalV60,
}
export type JevProgram = (typeof jevPrograms)[keyof typeof jevPrograms]

// A schedule or basket change creates a separate cohort even when the strategy keeps its name.
export const morningV59 = jevProgram(59, retainedMorningV59Document)
const rollingV59Programs = [
  jevProgram(59, retainedRollingV59Document),
  jevProgram(59, retainedVetoV59Document),
  jevPrograms.JEV_V59,
]
const rollingV60Programs = [originalV60, orderFlowV60]
const rollingPrograms = [...rollingV59Programs, ...rollingV60Programs]
export const rollingXenonProgram = (hash: string | null) =>
  rollingPrograms.find((program) => program.strategyProtocol === hash)
export const xenonV59Protocols = [morningV59, ...rollingV59Programs].map((program) => program.strategyProtocol)
export const xenonV60Protocols = rollingV60Programs.map((program) => program.strategyProtocol)
export const xenonSystemOneProtocols = [...xenonV59Protocols, ...xenonV60Protocols]
export const xenonStrategyProtocols = [jevPrograms.JEV_V58.strategyProtocol, ...xenonSystemOneProtocols]

const programs = Object.values(jevPrograms)
const programsByHash = new Map(
  [...programs, morningV59, ...rollingPrograms].map((program) => [program.strategyProtocol, program]),
)
export const jevProgramForHash = (hash: string) => programsByHash.get(hash)

export const sessionProtocolHashes = (audit: AuditSession): readonly string[] =>
  audit.strategyProtocolHashes === undefined ? [] : [...audit.strategyProtocolHashes].sort()

export const sessionJevProgram = (audit: AuditSession, fallback: JevProgram): JevProgram => {
  const hashes = audit.strategyProtocolHashes
  return hashes !== undefined && hashes.length === 1 ? (jevProgramForHash(hashes[0]!) ?? fallback) : fallback
}

export interface JevCohortSelection {
  readonly program: JevProgram
  readonly mixedProtocols: boolean
  readonly singleProtocolHash: string | null
  readonly distinctProtocolHashes: readonly string[]
}

export const analyzeJevCohort = (
  audits: readonly AuditSession[],
  strategyProtocol?: string | null,
): JevCohortSelection | 'MIXED' | undefined => {
  const observedPrograms = programs.filter(({ cohort }) =>
    audits.some(
      (audit) =>
        audit.entries.some((entry) => entry.sleeve === cohort) || audit.bySleeve.some((row) => row.sleeve === cohort),
    ),
  )
  if (observedPrograms.length > 1) return 'MIXED' as const
  const observedJevSleeves = new Set<string>()
  for (const audit of audits) {
    for (const entry of audit.entries) if (isJevAuditSleeve(entry.sleeve)) observedJevSleeves.add(entry.sleeve)
    for (const row of audit.bySleeve) if (isJevAuditSleeve(row.sleeve)) observedJevSleeves.add(row.sleeve)
  }
  if (audits.length > 1 && observedJevSleeves.size > 1) return 'MIXED' as const
  const observed = observedPrograms.at(0)
  const bound = strategyProtocol == null ? undefined : jevProgramForHash(strategyProtocol)
  const allHashes = new Set<string>()
  const hashCohorts = new Set<string>()
  let hasIntraSessionMix = false
  let hasUnhashedJevSession = false
  let hasUnhashedTradingSession = false
  for (const audit of audits) {
    const hashes = sessionProtocolHashes(audit)
    if (hashes.length > 1) hasIntraSessionMix = true
    if (hashes.length > 0) {
      for (const hash of hashes) {
        allHashes.add(hash)
        const program = jevProgramForHash(hash)
        if (program !== undefined) hashCohorts.add(program.cohort)
      }
    } else {
      const hasJevSleeve =
        audit.entries.some((entry) => isJevAuditSleeve(entry.sleeve)) ||
        audit.bySleeve.some((row) => isJevAuditSleeve(row.sleeve))
      if (hasJevSleeve) hasUnhashedJevSession = true
      else if (audit.metrics.fills > 0 || audit.metrics.entries > 0 || audit.calendar !== null) {
        hasUnhashedTradingSession = true
      }
    }
  }
  if (hashCohorts.size > 1) return 'MIXED' as const
  if (hashCohorts.size === 1) {
    const [cohort] = hashCohorts
    if (observed !== undefined && observed.cohort !== cohort) return 'MIXED' as const
    for (const sleeve of observedJevSleeves) if (sleeve !== cohort) return 'MIXED' as const
  }
  if (allHashes.size === 0) {
    const resolved = observed === undefined || observed.cohort === bound?.cohort ? bound : observed
    return resolved === undefined
      ? undefined
      : { program: resolved, mixedProtocols: false, singleProtocolHash: null, distinctProtocolHashes: [] }
  }
  const distinctProtocolHashes = [...allHashes].sort()
  const mixedProtocols =
    hasIntraSessionMix || distinctProtocolHashes.length > 1 || hasUnhashedJevSession || hasUnhashedTradingSession
  if (hashCohorts.size === 0) {
    if (observed === undefined && bound === undefined) return undefined
    const resolved = observed === undefined || observed.cohort === bound?.cohort ? bound! : observed
    return {
      program: resolved,
      mixedProtocols,
      singleProtocolHash: mixedProtocols ? null : distinctProtocolHashes[0]!,
      distinctProtocolHashes,
    }
  }
  const [cohort] = hashCohorts
  if (!mixedProtocols) {
    const hash = distinctProtocolHashes[0]!
    return {
      program: jevProgramForHash(hash)!,
      mixedProtocols: false,
      singleProtocolHash: hash,
      distinctProtocolHashes,
    }
  }
  const program = bound?.cohort === cohort ? bound : jevPrograms[cohort as keyof typeof jevPrograms]
  return { program, mixedProtocols: true, singleProtocolHash: null, distinctProtocolHashes }
}

export interface JevProtocolCohortSummary {
  readonly cohort: JevProgram['cohort']
  readonly strategyProtocol: string | null
  readonly strategyProtocolHashes: readonly string[]
  readonly dates: readonly string[]
  readonly sessions: number
  readonly zeroFillSessions: number
  readonly settledSessions: number
  readonly settledNetMicros: string | null
  readonly fills: number
  readonly grossRealizedMicros: string | null
  readonly feesMicros: string | null
  readonly netRealizedMicros: string | null
  readonly tradedNotionalMicros: string
  readonly slippage: ReturnType<typeof jevSlippage>
}

export const summarizeJevProtocolCohorts = (
  audits: readonly AuditSession[],
  fallbackProgram: JevProgram,
  settledNetByDate: ReadonlyMap<string, bigint | null>,
): readonly JevProtocolCohortSummary[] => {
  const groups = new Map<
    string,
    {
      readonly strategyProtocol: string | null
      readonly strategyProtocolHashes: readonly string[]
      readonly audits: AuditSession[]
    }
  >()
  for (const audit of audits) {
    const hashes = sessionProtocolHashes(audit)
    const key = hashes.length === 1 ? hashes[0]! : hashes.length > 1 ? `MIXED:${hashes.join(',')}` : 'UNVERIFIED'
    const existing = groups.get(key)
    if (existing !== undefined) {
      existing.audits.push(audit)
    } else {
      groups.set(key, {
        strategyProtocol: hashes.length === 1 ? hashes[0]! : null,
        strategyProtocolHashes: hashes,
        audits: [audit],
      })
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const sorted = group.audits.toSorted((a, b) => a.date.localeCompare(b.date))
      return { key, ...group, audits: sorted, firstDate: sorted[0]?.date ?? '' }
    })
    .toSorted((a, b) => a.firstDate.localeCompare(b.firstDate) || a.key.localeCompare(b.key))
    .map((group) => {
      const cohortAudits = group.audits
      const dates = cohortAudits.map((audit) => audit.date)
      const zeroFillSessions = cohortAudits.filter((audit) => audit.metrics.fills === 0).length
      const fills = cohortAudits.reduce((sum, audit) => sum + audit.metrics.fills, 0)
      const tradedNotionalMicros = cohortAudits
        .reduce((sum, audit) => sum + BigInt(audit.metrics.tradedNotionalMicros), 0n)
        .toString()
      const settledValues = cohortAudits.flatMap((audit) => settledNetByDate.get(audit.date) ?? [])
      const settledSessions = settledValues.length
      const settledNetMicros =
        settledSessions === 0 ? null : settledValues.reduce((sum, value) => sum + value, 0n).toString()
      const allGrossKnown = cohortAudits.every(
        (audit) =>
          audit.metrics.realizedMicros !== null &&
          audit.evidence.missingFillEvents === 0 &&
          audit.evidence.unresolvedFills === 0,
      )
      const allFeesKnown = cohortAudits.every(
        (audit) =>
          !auditFeesUnverified(audit) && audit.evidence.missingFillEvents === 0 && audit.evidence.unresolvedFills === 0,
      )
      const allSettled = settledSessions === cohortAudits.length
      const grossRealizedMicros = allGrossKnown
        ? cohortAudits.reduce((sum, audit) => sum + BigInt(audit.metrics.realizedMicros!), 0n).toString()
        : null
      const feesMicros = allFeesKnown
        ? cohortAudits
            .reduce(
              (sum, audit) =>
                sum + BigInt(audit.metrics.directFeesMicros) + BigInt(audit.metrics.unallocatedPostedFeesMicros),
              0n,
            )
            .toString()
        : null
      const groupProgram =
        group.strategyProtocol !== null
          ? (jevProgramForHash(group.strategyProtocol) ?? fallbackProgram)
          : fallbackProgram
      const slippage =
        group.strategyProtocol !== null
          ? jevSlippage(cohortAudits, groupProgram)
          : { samples: 0, meanBps: null, medianBps: null }
      return {
        cohort: groupProgram.cohort,
        strategyProtocol: group.strategyProtocol,
        strategyProtocolHashes: group.strategyProtocolHashes,
        dates,
        sessions: cohortAudits.length,
        zeroFillSessions,
        settledSessions,
        settledNetMicros,
        fills,
        grossRealizedMicros,
        feesMicros,
        netRealizedMicros: allSettled ? settledNetMicros : null,
        tradedNotionalMicros,
        slippage,
      }
    })
}

// A retained receipt may predate both breakdowns. If present they must independently explain the ledger.
const matchesTrading = (
  { entries, metrics, xenonAttribution }: AuditSession,
  { protocol, cohort, strategyProtocol }: JevProgram,
) => {
  const matchesPolicy = (policy: XenonPolicy) =>
    policy.strategyProtocol === strategyProtocol &&
    (cohort === 'JEV_V60' || (policy.riskMultiplier === 1 && !policy.observedRanking))
  if (
    entries.some(
      ({ xenonTag, xenonPolicy }) =>
        xenonPolicy !== undefined &&
        (!matchesPolicy(xenonPolicy) ||
          xenonTag === undefined ||
          resolveV59XenonAdmissionMode({ protocol, tag: xenonTag }) !== xenonPolicy.admissionMode),
    )
  )
    return false

  const { byBasket, byPolicy } = xenonAttribution ?? {}
  if (byBasket === undefined || byPolicy === undefined) return byBasket === byPolicy
  type Contribution = Pick<
    (typeof byPolicy)[number],
    'entries' | 'fills' | 'directFeesMicros' | 'grossRealizedMicros' | 'afterDirectFeesMicros'
  >
  const reconciles = (total: Omit<Contribution, 'afterDirectFeesMicros'>, rows: readonly Contribution[]) =>
    total.entries === rows.reduce((n, row) => n + row.entries, 0) &&
    total.fills === rows.reduce((n, row) => n + row.fills, 0) &&
    BigInt(total.directFeesMicros) === rows.reduce((n, row) => n + BigInt(row.directFeesMicros), 0n) &&
    rows.every((row) => row.afterDirectFeesMicros === afterDirectFees(row.grossRealizedMicros, row.directFeesMicros)) &&
    (total.grossRealizedMicros === null ||
      (rows.every((row) => row.grossRealizedMicros !== null) &&
        BigInt(total.grossRealizedMicros) === rows.reduce((n, row) => n + BigInt(row.grossRealizedMicros!), 0n)))

  const baskets = Map.groupBy(byBasket, (row) => policyKey(row.policy))
  const attempts = Map.groupBy(entries, (entry) => policyKey(entry.xenonPolicy))
  for (const row of byPolicy) {
    const key = policyKey(row.policy)
    const legs = baskets.get(key) ?? []
    if (
      (row.policy !== null && !matchesPolicy(row.policy)) ||
      row.evaluations !== row.activeAdmitted + row.activeRejected ||
      row.entries !== (attempts.get(key)?.length ?? 0) ||
      !reconciles(row, legs) ||
      legs.some((leg) =>
        leg.tags.some(
          (tag) =>
            basketFamily[tag] !== leg.family ||
            (row.policy !== null && resolveV59XenonAdmissionMode({ protocol, tag }) !== row.policy.admissionMode),
        ),
      )
    )
      return false
    baskets.delete(key)
  }
  return baskets.size === 0 && reconciles({ ...metrics, grossRealizedMicros: metrics.realizedMicros }, byPolicy)
}

export const inJevScope = (audit: AuditSession, program: JevProgram) => {
  const { entries, bySleeve, bySymbol, metrics, strategyProtocolHashes, slippageGate: b0 } = audit
  const { protocol, cohort, strategyProtocol } = program
  const candidate = (symbol: string) => protocol.candidateSymbols.some((s) => symbol === s)
  return (
    (strategyProtocolHashes === undefined ||
      (strategyProtocolHashes.length === 1 && strategyProtocolHashes[0] === strategyProtocol)) &&
    matchesTrading(audit, program) &&
    b0.samples === 0 &&
    b0.unmatchedFilledEntries === 0 &&
    b0.unmeasuredRoundTrips === 0 &&
    (b0.roundTripBps?.length ?? 0) === 0 &&
    entries.length === metrics.entries &&
    new Set(entries.map((entry) => entry.id)).size === entries.length &&
    entries.every(
      (entry) =>
        entry.sleeve === cohort &&
        candidate(entry.symbol) &&
        (isXenonAuditSleeve(cohort)
          ? validXenonHoldMinutes(cohort, entry, audit.calendar)
          : entry.holdMinutes === protocol.maximumHoldingMinutes) &&
        BigInt(entry.filledQuantityAtoms) <= BigInt(entry.quantityAtoms),
    ) &&
    bySleeve.every(({ sleeve, fills, entries }) => sleeve === cohort || (fills === 0 && entries === 0)) &&
    bySleeve.reduce((n, row) => n + row.fills, 0) === metrics.fills &&
    bySleeve.reduce((n, row) => n + row.entries, 0) === metrics.entries &&
    bySymbol.every(({ symbol, fills, entries }) => (fills === 0 && entries === 0) || candidate(symbol)) &&
    bySymbol.reduce((n, row) => n + row.entries, 0) === metrics.entries &&
    bySymbol.reduce((n, row) => n + row.fills, 0) === metrics.fills
  )
}

export const measuredJevTrips = ({ entries, metrics }: AuditSession) => {
  const { samples, meanBps, medianBps } = metrics.roundTrip
  const filled = entries.filter((entry) => BigInt(entry.filledQuantityAtoms) > 0n).length
  return (
    metrics.unmeasuredRoundTrips === 0 &&
    samples === filled &&
    (samples === 0 ? metrics.fills === 0 : metrics.fills > 0 && meanBps !== null && medianBps !== null)
  )
}

export const jevSlippage = (audits: readonly AuditSession[], program: JevProgram) => {
  const measured = audits
    .filter((audit) => inJevScope(audit, program))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => row.metrics.roundTrip)
    .filter((row) => row.samples > 0)
  const samples = measured.reduce((n, row) => n + row.samples, 0)
  return {
    samples,
    meanBps:
      measured.length === 0 || measured.some((row) => row.meanBps === null)
        ? null
        : measured.reduce((sum, row) => sum + (row.samples / samples) * row.meanBps!, 0),
    medianBps: measured.length === 1 ? measured[0]!.medianBps : null,
  }
}
