import { v7PaperLimits, v8PaperLimits } from '../risk/paper-limits'
import type { RecordedProtectedEntryTarget } from '../strategy/runtime-decision'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'
import { canSelectXenonTripleRisk, xenonBaselineRiskSelection, xenonTripleRiskSelection } from './protocol-schema'
import { v56PortfolioRiskPolicy, v60PortfolioRiskPolicy } from './v47-equity-policy'
import { v62PortfolioRiskPolicyForRiskScale } from './v62-risk-policy'

export const committedTripleRisk = (decision: RecordedProtectedEntryTarget): boolean =>
  decision.schemaVersion === 'bayn.jev-entry-target.v7' &&
  'featureFlags' in decision &&
  decision.featureFlags?.xenonTripleRisk === true &&
  (canSelectXenonTripleRisk(decision.evidence.observation.protocol) ||
    isJevProtocolV62OrNewer(decision.evidence.observation.protocol))

export const cappedMicros = (approved: bigint, upper: bigint): bigint => (approved < upper ? approved : upper)

export const xenonPaperEntryLimits = (equityMicros: bigint, tripleRisk: boolean, protocol?: ProtocolVersionInput) => {
  const isV62 = protocol !== undefined && isJevProtocolV62OrNewer(protocol)
  const portfolio = isV62
    ? v62PortfolioRiskPolicyForRiskScale(tripleRisk)
    : tripleRisk
      ? v60PortfolioRiskPolicy
      : v56PortfolioRiskPolicy
  const limits = tripleRisk ? v8PaperLimits : v7PaperLimits
  const sizing = tripleRisk ? xenonTripleRiskSelection : xenonBaselineRiskSelection
  const weightLimit = (bps: number) => (equityMicros > 0n ? (equityMicros * BigInt(bps)) / 10_000n : 0n)
  return {
    ...limits,
    maxOrderRiskMicros: weightLimit(sizing.entryRiskBudgetBps),
    maxSymbolExposureMicros: cappedMicros(
      limits.maxSymbolExposureMicros,
      weightLimit(portfolio.maxPerPositionWeightBps),
    ),
    maxGrossExposureMicros: cappedMicros(
      limits.maxGrossExposureMicros,
      weightLimit(portfolio.maxPortfolioGrossWeightBps),
    ),
    maxNetExposureMicros: cappedMicros(
      limits.maxNetExposureMicros,
      weightLimit(portfolio.maxPortfolioNetDirectionalWeightBps),
    ),
  }
}
