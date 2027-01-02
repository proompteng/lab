import { isDeepStrictEqual } from 'node:util'
import { Result, Schema } from 'effect'

import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { MacroContextSchema } from './v47-equity-policy'
import {
  hasEquityShortProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
  isJevProtocolV62OrNewer,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
} from './protocol-features'
import { isDormantV62XenonProtocol } from './protocol-schema'
import { validateInstalledSetupCandidateEntryInput } from './setup-candidate'
import { incumbentXenonPolicyDescriptor } from './setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { validateV59XenonEntryInput } from './v59-xenon-candidate-request'
import { CryptoFeeTierSchema } from '../broker/crypto-fees'
import { instrumentMarket, MarketKind } from '../instruments'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../internal-brand'
import { attachVerifiedFrozenCanonicalBytes, canonicalJsonWithHashV1Result } from '../hash'
import { SymbolSchema, UnsignedMicrosSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { ChartSourceSchema, decodeChartSource } from './chart-evidence'
import { JevContractError } from './contract'
import { jevEntryPriceAllowances } from './entry-economics'
import {
  hasPostStopCooldownProtocol,
  hasShortBidDepthGateProtocol,
  JevProtocolSchema,
  type JevProtocolMaterial,
} from './protocol'
import { TradeAnchoredProposalContextSchema } from './trade-anchored-entry'
import { WebullEntryContextSchema, verifyWebullEntryContext } from './webull-entry-context'
import { EquityShortEligibilitySchema, equityShortIsEligible } from '../execution/equity-short'
import { equityClockSession } from '../equity-hours'

const Price = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))
export const CandidateEntryInferenceInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.entry-inference-input.v8'),
  numericalState: Schema.Record(Schema.String, Schema.Json),
  chartSource: ChartSourceSchema,
  protocol: JevProtocolSchema,
  funding: Schema.Struct({
    bidMicros: Price,
    askMicros: Price,
    capitalMicros: Price,
    cryptoFeeTier: Schema.NullOr(CryptoFeeTierSchema),
    equityShortEligibility: Schema.optionalKey(EquityShortEligibilitySchema),
    accountId: Schema.optionalKey(Schema.NonEmptyString),
    displayedBidQuantityAtoms: Schema.optionalKey(UnsignedMicrosSchema),
    postStopCooldownSides: Schema.optionalKey(
      Schema.Array(Schema.Literals(['LONG', 'SHORT'])).check(Schema.isUnique()),
    ),
    tradeAnchoredContext: Schema.optionalKey(TradeAnchoredProposalContextSchema),
  }),
})
export enum EntryAblationSelection {
  LowestModeledLoss = 'LOWEST_MODELED_LOSS_THEN_SOURCE_ID',
}
export const AblationEntryInferenceInputSchema = Schema.Struct({
  ...CandidateEntryInferenceInputSchema.fields,
  schemaVersion: Schema.Literal('bayn.entry-ablation-input.v1'),
  selectionPolicy: Schema.Enum(EntryAblationSelection),
})
export const EntryInferenceInputSchema = Schema.Union([
  CandidateEntryInferenceInputSchema,
  AblationEntryInferenceInputSchema,
])
export type EntryInferenceInput = typeof EntryInferenceInputSchema.Type
export type EntryInferenceMaterial =
  | EntryInferenceInput
  | (Omit<typeof CandidateEntryInferenceInputSchema.Type, 'schemaVersion' | 'protocol'> & {
      readonly schemaVersion:
        | 'bayn.entry-inference-input.v1'
        | 'bayn.entry-inference-input.v2'
        | 'bayn.entry-inference-input.v3'
        | 'bayn.entry-inference-input.v4'
        | 'bayn.entry-inference-input.v5'
        | 'bayn.entry-inference-input.v6'
        | 'bayn.entry-inference-input.v7'
        | 'bayn.entry-inference-input.v8'
      readonly protocol: JevProtocolMaterial
    })
  | (Omit<typeof AblationEntryInferenceInputSchema.Type, 'protocol'> & {
      readonly protocol: JevProtocolMaterial
    })

const CompositeEntryContextSchema = Schema.Struct({
  macro: MacroContextSchema,
  candidate: Schema.Struct({
    priceWindow: Schema.Struct({
      expectedBarCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
    }),
  }),
})
const CandidateBarsSchema = Schema.Struct({ symbol: SymbolSchema, bars1m: ChartSourceSchema.fields.bars })
const SessionWindowEndSchema = Schema.Struct({ completedBarWindowEndsAt: UtcInstantSchema })
const SessionMetaSchema = Schema.Struct({ observedAt: UtcInstantSchema, feed: Schema.String })
const SessionObservedAtSchema = Schema.Struct({ observedAt: UtcInstantSchema })
const SessionOptionalObservedAtSchema = Schema.Struct({ observedAt: Schema.optionalKey(UtcInstantSchema) })
const EntryEconomicsSchema = Schema.NullOr(
  Schema.Struct({
    maximumEntryQuoteDriftBps: Schema.Finite,
    maximumEntryLimitSlippageBps: Schema.Finite,
  }),
)
const decodeCompositeEntryContext = Schema.decodeUnknownResult(CompositeEntryContextSchema)
const decodeCandidateBars = Schema.decodeUnknownResult(CandidateBarsSchema)
const decodeSessionWindowEnd = Schema.decodeUnknownResult(SessionWindowEndSchema)
const decodeSessionMeta = Schema.decodeUnknownResult(SessionMetaSchema)
const decodeSessionObservedAt = Schema.decodeUnknownResult(SessionObservedAtSchema)
const decodeSessionOptionalObservedAt = Schema.decodeUnknownResult(SessionOptionalObservedAtSchema)
const decodeWebullEntryContext = Schema.decodeUnknownResult(WebullEntryContextSchema, strictParseOptions)
const decodeEntryEconomics = Schema.decodeUnknownResult(EntryEconomicsSchema)

const verifyEntryEconomicsAllowances = (
  value: unknown,
  expectedQuoteDriftBps: number,
  expectedLimitSlippageBps: number,
) =>
  decodeEntryEconomics(value).pipe(
    Result.flatMap((economics) =>
      economics === null ||
      (economics.maximumEntryQuoteDriftBps === expectedQuoteDriftBps &&
        economics.maximumEntryLimitSlippageBps === expectedLimitSlippageBps)
        ? Result.succeed(economics)
        : Result.fail(new JevContractError({ message: 'Entry economics allowances differ from the native protocol' })),
    ),
  )

export const compositeEntryContext = (state: EntryInferenceMaterial['numericalState']) =>
  decodeCompositeEntryContext(state)

export const matchesEntryObservation = (input: EntryInferenceInput, observedAt: string) => {
  if (!isPaperXenonV60OrNewerProtocol(input.protocol) && !isDormantV62XenonProtocol(input.protocol)) return true
  const session = input.numericalState['session']
  return (
    typeof session === 'object' && session !== null && 'observedAt' in session && session['observedAt'] === observedAt
  )
}

const verifyEntryInferenceBindings = (
  value: EntryInferenceMaterial,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    if (isJevProtocolV62OrNewer(value.protocol) && !isDormantV62XenonProtocol(value.protocol)) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Xenon v62 entry inference requires trusted bayn.jev.protocol.v62 policy binding',
        }),
      )
    }
    const isV62 = isDormantV62XenonProtocol(value.protocol)
    const task = value.numericalState['task']
    if (
      value.numericalState['schemaVersion'] !== value.protocol.inputDefinition ||
      typeof task !== 'object' ||
      task === null ||
      !('decisionPurpose' in task) ||
      task['decisionPurpose'] !== 'ENTRY'
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Entry inference input violates its protocol task binding' }),
      )
    const source = yield* decodeChartSource(value.chartSource)
    if (usesXenonJevSystemOneFilter(value.protocol) || isV62) {
      if (instrumentMarket(source.symbol) !== MarketKind.Equity)
        return yield* Result.fail(new JevContractError({ message: 'Xenon v59 entry evidence requires a US equity' }))
      if (value.numericalState['setupCandidate'] !== undefined) {
        yield* validateInstalledSetupCandidateEntryInput(value, servingPolicy)
      } else {
        yield* validateV59XenonEntryInput(value, servingPolicy)
      }
    } else if (hasCompositeEntryProtocol(value.protocol)) {
      yield* compositeEntryContext(value.numericalState)
      if (instrumentMarket(source.symbol) !== MarketKind.Equity)
        return yield* Result.fail(new JevContractError({ message: 'Composite entry evidence requires a US equity' }))
    }
    const candidate = yield* decodeCandidateBars(value.numericalState['candidate'])
    const session = yield* decodeSessionWindowEnd(value.numericalState['session'])
    if (
      (value.funding.displayedBidQuantityAtoms !== undefined || value.funding.postStopCooldownSides !== undefined) &&
      !hasPostStopCooldownProtocol(value.protocol) &&
      !isV62
    )
      return yield* Result.fail(
        new JevContractError({
          message: 'Bid-depth and post-stop cooldown funding fields require a post-stop cooldown protocol',
        }),
      )
    if (value.funding.tradeAnchoredContext !== undefined) {
      const sessionMeta = yield* decodeSessionMeta(value.numericalState['session'])
      if (
        (!usesTimedAlphaFilter(value.protocol) && !usesXenonExecutionParityV2(value.protocol) && !isV62) ||
        instrumentMarket(source.symbol) !== MarketKind.Equity ||
        value.funding.tradeAnchoredContext.feed !== sessionMeta.feed ||
        value.funding.tradeAnchoredContext.observedAt !== sessionMeta.observedAt ||
        value.funding.tradeAnchoredContext.quote.bidPriceMicros !== value.funding.bidMicros ||
        value.funding.tradeAnchoredContext.quote.askPriceMicros !== value.funding.askMicros
      )
        return yield* Result.fail(
          new JevContractError({
            message:
              'Trade-anchored funding context requires a trade-anchored equity protocol matching the observed quote',
          }),
        )
    }
    if (value.funding.equityShortEligibility !== undefined) {
      const timing = yield* decodeSessionObservedAt(value.numericalState['session'])
      if (
        (!hasEquityShortProtocol(value.protocol) && !isV62) ||
        ((hasShortBidDepthGateProtocol(value.protocol) || isV62) &&
          value.funding.displayedBidQuantityAtoms === undefined) ||
        equityClockSession(timing.observedAt) !== 'regular' ||
        !equityShortIsEligible(
          value.funding.equityShortEligibility,
          value.funding.accountId ?? '',
          source.symbol,
          timing.observedAt,
        )
      )
        return yield* Result.fail(
          new JevContractError({ message: 'Short funding requires fresh eligible account-bound broker observations' }),
        )
    }
    if (
      candidate.symbol !== source.symbol ||
      session.completedBarWindowEndsAt !== source.windowEndAt ||
      !value.protocol.candidateSymbols.includes(source.symbol) ||
      BigInt(value.funding.bidMicros) > BigInt(value.funding.askMicros)
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Entry inference source, symbol, funding quote or native protocol differ' }),
      )
    if (!isDeepStrictEqual(candidate.bars1m, source.bars))
      return yield* Result.fail(
        new JevContractError({ message: 'Chart and numerical evidence must contain the same source bars' }),
      )
    if (value.protocol.inputDefinition === 'bayn.jev-entry-state.v24') {
      const context = yield* decodeWebullEntryContext(value.numericalState['webullContext'])
      const timing = yield* decodeSessionOptionalObservedAt(value.numericalState['session'])
      if (!verifyWebullEntryContext(context, candidate.symbol, source.windowEndAt, timing.observedAt))
        return yield* Result.fail(
          new JevContractError({
            message: 'Supplemental Webull context differs from the candidate or point-in-time source cut',
          }),
        )
    }
    if (hasRiskSymmetryProtocol(value.protocol) || isV62) {
      const allowances = jevEntryPriceAllowances(value.protocol, source.symbol)
      yield* verifyEntryEconomicsAllowances(
        value.numericalState['entryEconomics'],
        allowances.quoteDriftBps,
        allowances.limitSlippageBps,
      )
    } else if (
      value.protocol.schemaVersion === 'bayn.jev.protocol.v41' ||
      value.protocol.schemaVersion === 'bayn.jev.protocol.v40' ||
      value.protocol.schemaVersion === 'bayn.jev.protocol.v39'
    ) {
      yield* verifyEntryEconomicsAllowances(value.numericalState['entryEconomics'], 0, 0)
    }
  })

const encodeEntryInferenceSource = (value: EntryInferenceMaterial) =>
  Result.gen(function* () {
    const { body, hash: requestHash } = yield* canonicalJsonWithHashV1Result(value)
    if (Buffer.byteLength(body) > 128_000)
      return yield* Result.fail(
        new JevContractError({ message: 'Entry inference input exceeds the native transport budget' }),
      )
    return { body, requestHash }
  })

export const verifyEntryInferenceSource = (
  value: EntryInferenceMaterial,
  options?: { readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition> },
) =>
  Result.flatMap(verifyEntryInferenceBindings(value, options?.servingPolicy), () => encodeEntryInferenceSource(value))

const PreparedEntryInferenceInputTypeId: unique symbol = Symbol('PreparedEntryInferenceInput')

export interface PreparedEntryInferenceInput {
  readonly [PreparedEntryInferenceInputTypeId]: true
  readonly input: EntryInferenceInput
  readonly body: string
  readonly requestHash: string
}

export type PreparedEntryInferenceSource = Omit<PreparedEntryInferenceInput, 'body'>

// Authenticate prepared values at runtime so callers cannot forge skipped input verification.
const preparedEntryInferenceInputFlag = createInternalFlag('bayn.jev.preparedEntryInferenceInput')
const preparedEntryInferenceSourceFlag = createInternalFlag('bayn.jev.preparedEntryInferenceSource')
const preparedEntryInferenceByInputSlot = createInternalSlot<{
  readonly prepared: PreparedEntryInferenceInput
  readonly policyVersionHash: string
}>('bayn.jev.preparedEntryInferenceByInput')
const preparedEntryInferencePolicyHashSlot = createInternalSlot<string>('bayn.jev.preparedEntryInferencePolicyHash')

export const isPreparedEntryInferenceInput = (value: unknown): value is PreparedEntryInferenceInput =>
  preparedEntryInferenceInputFlag.has(value)

export const preparedEntryInferencePolicyHash = (value: unknown): string | undefined =>
  preparedEntryInferencePolicyHashSlot.get(value)

export const isPreparedEntryInferenceSource = (value: unknown): value is PreparedEntryInferenceSource =>
  preparedEntryInferenceSourceFlag.has(value)

export const preparedEntryInferenceSource = (prepared: PreparedEntryInferenceInput) => {
  if (!isPreparedEntryInferenceInput(prepared))
    return Result.fail(new JevContractError({ message: 'Entry inference source requires a prepared input' }))
  const source: PreparedEntryInferenceSource = {
    [PreparedEntryInferenceInputTypeId]: true,
    input: prepared.input,
    requestHash: prepared.requestHash,
  }
  preparedEntryInferenceSourceFlag.mark(source)
  return Result.succeed(Object.freeze(source))
}

const decodeEntryInferenceInput = Schema.decodeUnknownResult(EntryInferenceInputSchema, strictParseOptions)

export const prepareEntryInferenceInput = (
  input: unknown,
  options?: { readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition> },
) => {
  const servingPolicy = options?.servingPolicy
  const expectedPolicyHash = (servingPolicy ?? incumbentXenonPolicyDescriptor).policyVersionHash
  if (isFrozenEvidence(input)) {
    const existing = preparedEntryInferenceByInputSlot.get(input)
    if (
      existing !== undefined &&
      isPreparedEntryInferenceInput(existing.prepared) &&
      existing.prepared.input === input &&
      existing.policyVersionHash === expectedPolicyHash
    ) {
      return Result.succeed(existing.prepared)
    }
  }
  return Result.gen(function* () {
    const value = yield* decodeEntryInferenceInput(input)
    if (instrumentMarket(value.chartSource.symbol) === MarketKind.Equity && value.funding.cryptoFeeTier !== null)
      return yield* Result.fail(new JevContractError({ message: 'Equity funding cannot carry a crypto fee tier' }))
    const prepared = yield* encodeEntryInferenceSource(value)
    // `EntryInferenceInputSchema` is pure JSON (no transforms), so reparsing its canonical JSON
    // produces a detached clone structurally identical to the already-validated `value`.
    const detached = yield* Result.try({
      try: () => JSON.parse(prepared.body) as EntryInferenceInput,
      catch: (cause) => new JevContractError({ message: 'Entry inference input cannot be detached', cause }),
    })
    const sealed: PreparedEntryInferenceInput = {
      [PreparedEntryInferenceInputTypeId]: true,
      input: detached,
      ...prepared,
    }
    // Verify the detached graph once: the renderer can reuse this exact immutable input
    // at dispatch. No prepared capability is minted until every binding has passed.
    preparedEntryInferenceByInputSlot.attach(detached, { prepared: sealed, policyVersionHash: expectedPolicyHash })
    const frozenDetached = freezeEvidence(detached)
    attachVerifiedFrozenCanonicalBytes(frozenDetached, Buffer.from(prepared.body, 'utf8'), prepared.requestHash)
    yield* verifyEntryInferenceBindings(frozenDetached, servingPolicy)
    preparedEntryInferencePolicyHashSlot.attach(sealed, expectedPolicyHash)
    preparedEntryInferenceInputFlag.mark(sealed)
    preparedEntryInferenceSourceFlag.mark(sealed)
    return freezeEvidence(sealed)
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Entry inference input violates its source-bound contract', cause }),
    ),
  )
}
