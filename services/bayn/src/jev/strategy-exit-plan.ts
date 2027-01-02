import { Schema } from 'effect'

import { PositiveIntegerSchema, Sha256Schema, StrictNonEmptyStringSchema, SymbolSchema, UtcInstantSchema } from '../schemas'
import { XENON_ORDER_TAGS } from '../strategy/xenon-intraday-core/signals'
import { parseUtcMillis } from '../time'
import { EntryProposalSchema, type EntryProposal } from './entry-proposals'
import { JevSetupProposalBindingSchema } from './setup-binding'

const Price = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))

export const XenonEntrySourceSchema = Schema.Struct({
  setup: Schema.Literal('XENON_V2D'),
  tag: Schema.Literals(XENON_ORDER_TAGS),
  targetBasis: Schema.Literal('PROTECTIVE_BRACKET'),
})

export const InstalledSetupEntrySourceSchema = Schema.Struct({
  setup: Schema.Literal('INSTALLED_SETUP'),
  setupId: StrictNonEmptyStringSchema,
  setupFamily: StrictNonEmptyStringSchema,
  setupVersionHash: Sha256Schema,
  policyVersionHash: Sha256Schema,
  tag: StrictNonEmptyStringSchema,
  targetBasis: Schema.Literal('PROTECTIVE_BRACKET'),
  meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})

export const JevStrategyExitPlanSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-strategy-exit-plan.v4'),
  rule: Schema.Literal('source-anchored-complete-plan'),
  proposalId: Sha256Schema,
  source: Schema.Union([EntryProposalSchema.fields.source, XenonEntrySourceSchema, InstalledSetupEntrySourceSchema]),
  symbol: SymbolSchema,
  sourceStartAt: UtcInstantSchema,
  sourceEndAt: UtcInstantSchema,
  maximumHoldingMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  maximumEntryPriceMicros: Price,
  stopPriceMicros: Price,
  stopLimitPriceMicros: Price,
  profitLimitPriceMicros: Price,
}).check(
  Schema.makeFilter((plan) => {
    const sourceStartMs = parseUtcMillis(plan.sourceStartAt)
    const sourceEndMs = parseUtcMillis(plan.sourceEndAt)
    return BigInt(plan.stopLimitPriceMicros) <= BigInt(plan.stopPriceMicros) &&
      BigInt(plan.stopPriceMicros) < BigInt(plan.maximumEntryPriceMicros) &&
      BigInt(plan.maximumEntryPriceMicros) < BigInt(plan.profitLimitPriceMicros) &&
      sourceStartMs !== undefined &&
      sourceEndMs !== undefined &&
      sourceStartMs < sourceEndMs
      ? []
      : [{ path: [], issue: 'model exit prices and their pre-entry source window must be ordered' }]
  }),
)
export type JevStrategyExitPlan = typeof JevStrategyExitPlanSchema.Type

export const JevFundedExitPlanSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-funded-exit-plan.v4'),
  levels: JevStrategyExitPlanSchema,
  maximumQuantityAtoms: Price,
  acquisitionCostMicros: Price,
  estimatedStopNetMicros: Price,
  estimatedTargetNetMicros: Price,
  setupBinding: Schema.optionalKey(JevSetupProposalBindingSchema),
}).check(
  Schema.makeFilter((plan) =>
    BigInt(plan.acquisitionCostMicros) > BigInt(plan.estimatedStopNetMicros) &&
    BigInt(plan.estimatedTargetNetMicros) > BigInt(plan.acquisitionCostMicros)
      ? []
      : [
          {
            path: [],
            issue: 'the funded model plan must cover execution fees and preserve ordered loss and profit estimates',
          },
        ],
  ),
)
export type JevFundedExitPlan = typeof JevFundedExitPlanSchema.Type

export const entryProposalExitPlan = (proposal: EntryProposal): JevFundedExitPlan => ({
  schemaVersion: 'bayn.jev-funded-exit-plan.v4',
  levels: {
    schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
    rule: 'source-anchored-complete-plan',
    proposalId: proposal.proposalId,
    source: proposal.source,
    symbol: proposal.symbol,
    sourceStartAt: proposal.sourceStartAt,
    sourceEndAt: proposal.sourceEndAt,
    maximumHoldingMinutes: proposal.maximumHoldingMinutes,
    maximumEntryPriceMicros: proposal.maximumEntryPriceMicros,
    stopPriceMicros: proposal.stopPriceMicros,
    stopLimitPriceMicros: proposal.stopLimitPriceMicros,
    profitLimitPriceMicros: proposal.profitLimitPriceMicros,
  },
  maximumQuantityAtoms: proposal.funding.maximumQuantityAtoms,
  acquisitionCostMicros: proposal.funding.acquisitionCostMicros,
  estimatedStopNetMicros: proposal.funding.estimatedStopNetMicros,
  estimatedTargetNetMicros: proposal.funding.estimatedTargetNetMicros,
})
