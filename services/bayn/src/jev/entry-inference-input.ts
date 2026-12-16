import { Result, Schema } from 'effect'

import { MacroContextSchema } from './v47-equity-policy'
import {
  hasEquityShortProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
  usesTimedAlphaFilter,
} from './protocol-features'
import { CryptoFeeTierSchema } from '../broker/crypto-fees'
import { instrumentMarket, MarketKind } from '../instruments'
import { freezeEvidence } from '../immutable-evidence'
import { canonicalHashV1Result, canonicalJsonWithHashV1Result } from '../hash'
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

export const compositeEntryContext = (state: EntryInferenceMaterial['numericalState']) =>
  Schema.decodeUnknownResult(
    Schema.Struct({
      macro: MacroContextSchema,
      candidate: Schema.Struct({
        priceWindow: Schema.Struct({
          expectedBarCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
        }),
      }),
    }),
  )(state)

export const verifyEntryInferenceSource = (value: EntryInferenceMaterial) =>
  Result.gen(function* () {
    yield* Schema.decodeUnknownResult(
      Schema.Struct({
        schemaVersion: Schema.Literal(value.protocol.inputDefinition),
        task: Schema.Struct({ decisionPurpose: Schema.Literal('ENTRY') }),
      }),
    )(value.numericalState)
    const source = yield* decodeChartSource(value.chartSource)
    if (hasCompositeEntryProtocol(value.protocol)) {
      yield* compositeEntryContext(value.numericalState)
      if (instrumentMarket(source.symbol) !== MarketKind.Equity)
        return yield* Result.fail(new JevContractError({ message: 'Composite entry evidence requires a US equity' }))
    }
    const candidate = yield* Schema.decodeUnknownResult(
      Schema.Struct({ symbol: SymbolSchema, bars1m: ChartSourceSchema.fields.bars }),
    )(value.numericalState['candidate'])
    const session = yield* Schema.decodeUnknownResult(Schema.Struct({ completedBarWindowEndsAt: UtcInstantSchema }))(
      value.numericalState['session'],
    )
    if (
      (value.funding.displayedBidQuantityAtoms !== undefined || value.funding.postStopCooldownSides !== undefined) &&
      !hasPostStopCooldownProtocol(value.protocol)
    )
      return yield* Result.fail(
        new JevContractError({
          message: 'Bid-depth and post-stop cooldown funding fields require a post-stop cooldown protocol',
        }),
      )
    if (value.funding.tradeAnchoredContext !== undefined) {
      const sessionMeta = yield* Schema.decodeUnknownResult(
        Schema.Struct({ observedAt: UtcInstantSchema, feed: Schema.String }),
      )(value.numericalState['session'])
      if (
        !usesTimedAlphaFilter(value.protocol) ||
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
      const timing = yield* Schema.decodeUnknownResult(Schema.Struct({ observedAt: UtcInstantSchema }))(
        value.numericalState['session'],
      )
      if (
        !hasEquityShortProtocol(value.protocol) ||
        (hasShortBidDepthGateProtocol(value.protocol) && value.funding.displayedBidQuantityAtoms === undefined) ||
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
    const barsHash = yield* canonicalHashV1Result(source.bars)
    if ((yield* canonicalHashV1Result(candidate.bars1m)) !== barsHash)
      return yield* Result.fail(
        new JevContractError({ message: 'Chart and numerical evidence must contain the same source bars' }),
      )
    if (value.protocol.inputDefinition === 'bayn.jev-entry-state.v24') {
      const context = yield* Schema.decodeUnknownResult(
        WebullEntryContextSchema,
        strictParseOptions,
      )(value.numericalState['webullContext'])
      const timing = yield* Schema.decodeUnknownResult(
        Schema.Struct({ observedAt: Schema.optionalKey(UtcInstantSchema) }),
      )(value.numericalState['session'])
      if (!verifyWebullEntryContext(context, candidate.symbol, source.windowEndAt, timing.observedAt))
        return yield* Result.fail(
          new JevContractError({
            message: 'Supplemental Webull context differs from the candidate or point-in-time source cut',
          }),
        )
    }
    if (hasRiskSymmetryProtocol(value.protocol)) {
      const allowances = jevEntryPriceAllowances(value.protocol, source.symbol)
      yield* Schema.decodeUnknownResult(
        Schema.NullOr(
          Schema.Struct({
            maximumEntryQuoteDriftBps: Schema.Literal(allowances.quoteDriftBps),
            maximumEntryLimitSlippageBps: Schema.Literal(allowances.limitSlippageBps),
          }),
        ),
      )(value.numericalState['entryEconomics'])
    } else if (
      value.protocol.schemaVersion === 'bayn.jev.protocol.v41' ||
      value.protocol.schemaVersion === 'bayn.jev.protocol.v40' ||
      value.protocol.schemaVersion === 'bayn.jev.protocol.v39'
    ) {
      yield* Schema.decodeUnknownResult(
        Schema.NullOr(
          Schema.Struct({
            maximumEntryQuoteDriftBps: Schema.Literal(0),
            maximumEntryLimitSlippageBps: Schema.Literal(0),
          }),
        ),
      )(value.numericalState['entryEconomics'])
    }
    const { body, hash: requestHash } = yield* canonicalJsonWithHashV1Result(value)
    if (Buffer.byteLength(body) > 128_000)
      return yield* Result.fail(
        new JevContractError({ message: 'Entry inference input exceeds the native transport budget' }),
      )
    return { body, requestHash }
  })

const PreparedEntryInferenceInputTypeId: unique symbol = Symbol('PreparedEntryInferenceInput')

export interface PreparedEntryInferenceInput {
  readonly [PreparedEntryInferenceInputTypeId]: true
  readonly input: EntryInferenceInput
  readonly body: string
  readonly requestHash: string
}

export type PreparedEntryInferenceSource = Omit<PreparedEntryInferenceInput, 'body'>

// Authenticate prepared values at runtime so callers cannot forge skipped input verification.
const preparedEntryInferenceInputs = new WeakSet<object>()
const preparedEntryInferenceSources = new WeakSet<object>()

export const isPreparedEntryInferenceInput = (value: unknown): value is PreparedEntryInferenceInput =>
  typeof value === 'object' && value !== null && preparedEntryInferenceInputs.has(value)

export const isPreparedEntryInferenceSource = (value: unknown): value is PreparedEntryInferenceSource =>
  typeof value === 'object' && value !== null && preparedEntryInferenceSources.has(value)

export const preparedEntryInferenceSource = (prepared: PreparedEntryInferenceInput) => {
  if (!isPreparedEntryInferenceInput(prepared))
    return Result.fail(new JevContractError({ message: 'Entry inference source requires a prepared input' }))
  const source = Object.freeze({
    [PreparedEntryInferenceInputTypeId]: true,
    input: prepared.input,
    requestHash: prepared.requestHash,
  } satisfies PreparedEntryInferenceSource)
  preparedEntryInferenceSources.add(source)
  return Result.succeed(source)
}

export const prepareEntryInferenceInput = (input: unknown) =>
  Result.gen(function* () {
    const value = yield* Schema.decodeUnknownResult(EntryInferenceInputSchema, strictParseOptions)(input)
    if (instrumentMarket(value.chartSource.symbol) === MarketKind.Equity && value.funding.cryptoFeeTier !== null)
      return yield* Result.fail(new JevContractError({ message: 'Equity funding cannot carry a crypto fee tier' }))
    const prepared = yield* verifyEntryInferenceSource(value)
    const detached = yield* Schema.decodeUnknownResult(Schema.fromJsonString(EntryInferenceInputSchema))(prepared.body)
    const sealed = freezeEvidence({
      [PreparedEntryInferenceInputTypeId]: true,
      input: detached,
      ...prepared,
    } satisfies PreparedEntryInferenceInput)
    preparedEntryInferenceInputs.add(sealed)
    preparedEntryInferenceSources.add(sealed)
    return sealed
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Entry inference input violates its source-bound contract', cause }),
    ),
  )
