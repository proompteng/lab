import { isDeepStrictEqual } from 'node:util'

import { Result, Schema } from 'effect'

import { canonicalHashV1Result, stableU128, stableU64 } from './hash'
import {
  InferenceCostError,
  HistoricalInferenceCostLineSchema,
  StagedInferenceCostLineSchema,
  CheckpointInferenceCostLineSchema,
  ThreeStageInferenceCostLineSchema,
  UndispatchedInferenceCostLineSchema,
  HistoricalInferenceRateSchema,
  InferenceStage,
  inferenceStageKey,
  priceInferenceUsage,
  InferenceCostRequestSchema,
  InferenceRateSchema,
  InferenceUsageStatus,
  makeInferenceCostReport,
  decodeInferenceCostEvidence,
  decodeInferenceCostRequest,
  type DecodedInferenceCostEvidence,
  type DecodedInferenceCostRequest,
  type InferenceCostEvidence,
} from './inference-costs'
import { JevRequestSchema } from './jev/contract'
import type { LedgerAccountRecord, LedgerTransferRecord } from './ledger-plan/model'
import { transferMetadataMatches } from './ledger-plan/verification'
import {
  IsoDateSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  strictParseOptions,
} from './schemas'

export const inferenceExpenseLedger = 7_002
export const inferenceExpenseSchemaVersion = 1
export const inferenceExpenseBatchSize = 64
export const inferenceExpenseCoverageFrom = '2026-10-05'

/** A frozen list-price assumption, never an invoice or a negotiated account tariff. */
export const inferenceExpenseRateCard = {
  schemaVersion: 'bayn.inference-rate-card.v1',
  rates: [
    {
      provider: 'typesafe',
      model: 'jev-1.16.0',
      currency: 'USD',
      source:
        'TypeSafe Jev 1.16 introductory rate through December 31 UTC, https://docs.typesafe.ai/models, verified 2026-12-19.',
      effectiveFrom: '2026-12-16T00:00:00.000Z',
      effectiveUntil: '2027-01-01T00:00:00.000Z',
      inputMicrosPerMillionTokens: '21000',
      outputMicrosPerMillionTokens: '0',
    },
    {
      provider: 'typesafe',
      model: 'jev-1.16.0',
      currency: 'USD',
      source:
        'TypeSafe Jev 1.16 standard rate from January 1 UTC, https://docs.typesafe.ai/models, verified 2026-12-19.',
      effectiveFrom: '2027-01-01T00:00:00.000Z',
      effectiveUntil: '9999-12-31T23:59:59.999Z',
      inputMicrosPerMillionTokens: '42000',
      outputMicrosPerMillionTokens: '0',
    },
    {
      provider: 'typesafe',
      model: 'jev-1.14.0',
      currency: 'USD',
      source:
        'Published https://docs.typesafe.ai/models, verified 2026-11-06. Assumed list price, not invoice-reconciled. Frozen quotes retain their original rates.',
      effectiveFrom: '2026-10-14T00:00:00.000Z',
      effectiveUntil: '9999-12-31T23:59:59.999Z',
      inputMicrosPerMillionTokens: '42000',
      outputMicrosPerMillionTokens: '0',
    },
    {
      provider: 'typesafe',
      model: 'jev-1.13.0',
      currency: 'USD',
      source:
        'Published https://docs.typesafe.ai/models, verified 2026-10-07 UTC. Assumed list price for metered consumption since 2026-10-05; not invoice-reconciled. Freeze each quote; later tariff revisions apply only to new quotes.',
      effectiveFrom: '2026-10-05T00:00:00.000Z',
      effectiveUntil: '9999-12-31T23:59:59.999Z',
      inputMicrosPerMillionTokens: '42000',
      outputMicrosPerMillionTokens: '0',
    },
    {
      provider: 'openai',
      model: 'gpt-6-luna',
      currency: 'USD',
      source:
        'OpenAI Decisions API standard list price with 30-minute cache writes, https://developers.openai.com/api/docs/pricing, verified 2026-10-25 UTC; not invoice-reconciled.',
      effectiveFrom: '2026-10-22T00:00:00.000Z',
      effectiveUntil: '9999-12-31T23:59:59.999Z',
      inputMicrosPerMillionTokens: '100000',
      cachedInputMicrosPerMillionTokens: '10000',
      cacheWriteInputMicrosPerMillionTokens: '125000',
      outputMicrosPerMillionTokens: '0',
    },
  ],
} as const

export const InferenceExpenseSourceSchema = Schema.Struct({
  accountId: StrictNonEmptyStringSchema,
  sessionDate: IsoDateSchema,
  asOf: UtcInstantSchema,
  ...InferenceCostRequestSchema.fields,
})
export type InferenceExpenseSource = typeof InferenceExpenseSourceSchema.Type

export const InferenceExpenseQuoteSchema = Schema.Union([
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.inference-expense-quote.v5'),
    accountBindingHash: Sha256Schema,
    sessionDate: IsoDateSchema,
    line: UndispatchedInferenceCostLineSchema,
    rate: Schema.NullOr(InferenceRateSchema),
    quoteHash: Sha256Schema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.inference-expense-quote.v4'),
    accountBindingHash: Sha256Schema,
    sessionDate: IsoDateSchema,
    line: ThreeStageInferenceCostLineSchema,
    rate: Schema.NullOr(InferenceRateSchema),
    quoteHash: Sha256Schema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.inference-expense-quote.v3'),
    accountBindingHash: Sha256Schema,
    sessionDate: IsoDateSchema,
    line: CheckpointInferenceCostLineSchema,
    rate: Schema.NullOr(InferenceRateSchema),
    quoteHash: Sha256Schema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.inference-expense-quote.v1'),
    accountBindingHash: Sha256Schema,
    sessionDate: IsoDateSchema,
    line: HistoricalInferenceCostLineSchema,
    rate: Schema.NullOr(HistoricalInferenceRateSchema),
    quoteHash: Sha256Schema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.inference-expense-quote.v2'),
    accountBindingHash: Sha256Schema,
    sessionDate: IsoDateSchema,
    line: StagedInferenceCostLineSchema,
    rate: Schema.NullOr(InferenceRateSchema),
    quoteHash: Sha256Schema,
  }),
])
export type InferenceExpenseQuote = typeof InferenceExpenseQuoteSchema.Type

const parseExpenseQuote = Schema.decodeUnknownResult(InferenceExpenseQuoteSchema, strictParseOptions)

export interface InferenceExpenseRecord {
  readonly quote: InferenceExpenseQuote
  readonly verifiedAt: string | null
}

export interface InferenceExpenseSnapshot {
  readonly evidence: Pick<InferenceCostEvidence, 'accountBindingHash' | 'sessionDate' | 'asOf'>
  readonly quotes: readonly InferenceExpenseRecord[]
}

export enum InferenceExpenseCoverageIssue {
  MissingQuote = 'MISSING_FROZEN_QUOTE',
  UnverifiedLedger = 'UNVERIFIED_LEDGER',
  UnknownUsage = 'UNKNOWN_USAGE',
  UnpricedUsage = 'UNPRICED_USAGE',
}

export type InferenceExpenseRequestCoverage = Pick<
  InferenceExpenseQuote['line'],
  'requestId' | 'model' | 'purpose' | 'usageStatus' | 'receiptHash' | 'resolutionHash'
> & { readonly stage: InferenceStage; readonly issues: readonly InferenceExpenseCoverageIssue[] }

type ExpenseRate = typeof InferenceRateSchema.Type

type ExpenseRateCard = {
  readonly schemaVersion: 'bayn.inference-rate-card.v1'
  readonly rates: readonly ExpenseRate[]
}

const expenseSourceEvidence = (source: InferenceExpenseSource) =>
  Result.gen(function* () {
    const accountBindingHash = yield* canonicalHashV1Result({
      schemaVersion: 'bayn.inference-cost-account.v1',
      accountId: source.accountId,
    })
    return yield* decodeInferenceCostEvidence({
      schemaVersion:
        source.stagedCheckpoint !== undefined
          ? 'bayn.inference-cost-evidence.v4'
          : source.chartCheckpoint === undefined
            ? 'bayn.inference-cost-evidence.v2'
            : 'bayn.inference-cost-evidence.v3',
      accountBindingHash,
      sessionDate: source.sessionDate,
      asOf: source.asOf,
      requests: [
        {
          requestId: source.requestId,
          cycleId: source.cycleId,
          authorityGenerationHash: source.authorityGenerationHash,
          request: source.request,
          receipt: source.receipt,
          resolution: source.resolution,
          handoff: source.handoff,
          ...(source.chartCheckpoint === undefined ? {} : { chartCheckpoint: source.chartCheckpoint }),
          ...(source.stagedCheckpoint === undefined ? {} : { stagedCheckpoint: source.stagedCheckpoint }),
        },
      ],
    })
  })

const quotesFromEvidence = (evidence: DecodedInferenceCostEvidence, rateCard: ExpenseRateCard) =>
  Result.gen(function* () {
    const report = yield* makeInferenceCostReport(evidence, rateCard)
    const sources = new Map(evidence.requests.map((source) => [source.requestId, source]))
    return yield* Result.all(
      report.requests
        .filter((line) => {
          const source = sources.get(line.requestId)
          if (source?.stagedCheckpoint !== undefined)
            return (
              source.resolution !== null ||
              'notDispatchedByTerminalHash' in line ||
              ('stageClaimHash' in line && (line.stageClaimHash !== null || line.stageSkipHash !== null))
            )
          return (
            source?.chartCheckpoint === undefined ||
            source.resolution !== null ||
            ('stage' in line && line.stage === InferenceStage.Chart)
          )
        })
        .map((line) =>
          Result.gen(function* () {
            let rate: ExpenseRate | null = null
            for (const candidate of rateCard.rates)
              if ((yield* canonicalHashV1Result(candidate)) === line.rateHash) rate = candidate
            const material = {
              schemaVersion:
                'notDispatchedByTerminalHash' in line
                  ? 'bayn.inference-expense-quote.v5'
                  : 'stageClaimHash' in line
                    ? 'bayn.inference-expense-quote.v4'
                    : 'chartClaimHash' in line
                      ? 'bayn.inference-expense-quote.v3'
                      : 'stage' in line
                        ? 'bayn.inference-expense-quote.v2'
                        : 'bayn.inference-expense-quote.v1',
              accountBindingHash: evidence.accountBindingHash,
              sessionDate: evidence.sessionDate,
              line,
              rate,
            }
            return yield* parseExpenseQuote({ ...material, quoteHash: yield* canonicalHashV1Result(material) })
          }),
        ),
    )
  })

export const makeInferenceExpenseQuotes = (
  source: InferenceExpenseSource,
  rateCard: ExpenseRateCard,
): Result.Result<readonly InferenceExpenseQuote[], InferenceCostError> =>
  expenseSourceEvidence(source).pipe(
    Result.flatMap((evidence) => quotesFromEvidence(evidence, rateCard)),
    Result.mapError((cause) =>
      cause instanceof InferenceCostError
        ? cause
        : new InferenceCostError({ message: 'Inference expense quotes cannot be constructed', cause }),
    ),
  )

const selectExpenseQuote = (quotes: readonly InferenceExpenseQuote[], stage?: InferenceStage) => {
  const selected =
    stage === undefined
      ? quotes.length === 1
        ? quotes[0]
        : undefined
      : quotes.find((quote) => 'stage' in quote.line && quote.line.stage === stage)
  return selected === undefined
    ? Result.fail(
        new InferenceCostError({ message: 'A provider stage is required for a sequential inference expense' }),
      )
    : Result.succeed(selected)
}

export const makeInferenceExpenseQuote = (
  source: InferenceExpenseSource,
  rateCard: ExpenseRateCard,
  stage?: InferenceStage,
) => makeInferenceExpenseQuotes(source, rateCard).pipe(Result.flatMap((quotes) => selectExpenseQuote(quotes, stage)))

export const decodeInferenceExpenseQuote = (input: unknown) => decodeQuoteWithRateHasher(input, canonicalHashV1Result)

export const makeInferenceExpenseQuoteDecoder = () => {
  // Keep one private snapshot per provider. Callers can mutate both inputs and returned quotes.
  const rates = new Map<ExpenseRate['provider'], { readonly rate: ExpenseRate; readonly hash: string }>()
  const hashRate = (rate: ExpenseRate) => {
    const previous = rates.get(rate.provider)
    if (previous !== undefined && isDeepStrictEqual(rate, previous.rate)) return Result.succeed(previous.hash)
    const hash = canonicalHashV1Result(rate)
    if (Result.isSuccess(hash)) rates.set(rate.provider, { rate: { ...rate }, hash: hash.success })
    return hash
  }
  return (input: unknown) => decodeQuoteWithRateHasher(input, hashRate)
}

const decodeQuoteWithRateHasher = (
  input: unknown,
  hashRate: (rate: ExpenseRate) => ReturnType<typeof canonicalHashV1Result>,
): Result.Result<InferenceExpenseQuote, InferenceCostError> =>
  Result.gen(function* () {
    const quote = yield* parseExpenseQuote(input).pipe(
      Result.mapError(() => new InferenceCostError({ message: 'Frozen inference expense quote is malformed' })),
    )
    const { quoteHash, ...material } = quote
    const expected = yield* canonicalHashV1Result(material).pipe(
      Result.mapError(() => new InferenceCostError({ message: 'Frozen inference expense quote cannot be hashed' })),
    )
    if (quoteHash !== expected)
      return yield* Result.fail(new InferenceCostError({ message: 'Frozen inference expense quote hash differs' }))
    const line = quote.line
    const undispatchedProof = 'notDispatchedByTerminalHash' in line
    if (
      quote.schemaVersion === 'bayn.inference-expense-quote.v5' &&
      (!undispatchedProof ||
        line.usageStatus !== InferenceUsageStatus.NotDispatched ||
        line.receiptHash !== null ||
        line.resolutionHash !== null ||
        line.handoffHash !== null ||
        line.stageSkipHash !== null ||
        (line.stage === InferenceStage.Chart
          ? line.stageClaimHash === null || line.stageTerminalHash !== line.notDispatchedByTerminalHash
          : line.stage !== InferenceStage.Jev || line.stageClaimHash !== null || line.stageTerminalHash !== null))
    )
      return yield* Result.fail(new InferenceCostError({ message: 'Undispatched expense lacks its exact stage proof' }))
    if (
      'stageClaimHash' in line &&
      ((line.stageClaimHash !== null &&
        line.usageStatus === InferenceUsageStatus.NotDispatched &&
        !undispatchedProof) ||
        (line.stageTerminalHash !== null && line.stageClaimHash === null) ||
        (line.stageSkipHash !== null &&
          (line.stage !== InferenceStage.BaseStart ||
            line.stageClaimHash !== null ||
            line.stageTerminalHash !== null ||
            line.usageStatus !== InferenceUsageStatus.NotDispatched)) ||
        (line.stage === InferenceStage.Jev &&
          (line.stageClaimHash !== null || line.stageTerminalHash !== null || line.stageSkipHash !== null)))
    )
      return yield* Result.fail(
        new InferenceCostError({ message: 'Staged expense identity contradicts its dispatch disposition' }),
      )
    if ('chartClaimHash' in line && line.usageStatus === InferenceUsageStatus.NotDispatched)
      return yield* Result.fail(
        new InferenceCostError({ message: 'A dispatch checkpoint cannot prove no provider call' }),
      )
    if ('stage' in line) {
      if (
        line.usageStatus === InferenceUsageStatus.Unknown
          ? line.cachedInputTokens !== null || line.cacheWriteInputTokens !== null
          : line.cachedInputTokens === null || line.cacheWriteInputTokens === null
      )
        return yield* Result.fail(
          new InferenceCostError({ message: 'Stage cache metering must agree with usage coverage' }),
        )
      if (
        line.usageStatus === InferenceUsageStatus.NotDispatched &&
        (line.cachedInputTokens !== '0' || line.cacheWriteInputTokens !== '0')
      )
        return yield* Result.fail(
          new InferenceCostError({ message: 'Undispatched inference cannot consume cache tokens' }),
        )
      if (
        quote.rate !== null &&
        quote.rate.provider !== (Schema.is(JevRequestSchema.fields.model)(line.model) ? 'typesafe' : 'openai')
      )
        return yield* Result.fail(new InferenceCostError({ message: 'Stage tariff belongs to another provider' }))
    }
    if (line.usageStatus === InferenceUsageStatus.Unknown) {
      if (
        line.inputTokens !== null ||
        line.outputTokens !== null ||
        line.estimatedCostPicoUsd !== null ||
        line.rateHash !== null ||
        quote.rate !== null
      )
        return yield* Result.fail(
          new InferenceCostError({ message: 'Unknown inference usage cannot carry a priced expense' }),
        )
    } else if (line.usageStatus === InferenceUsageStatus.NotDispatched) {
      if (
        (line.receiptHash === null &&
          !('handoffHash' in line && line.handoffHash !== null) &&
          !('chartTerminalHash' in line && line.chartTerminalHash !== null) &&
          !undispatchedProof &&
          !('stageSkipHash' in line && line.stageSkipHash !== null)) ||
        line.inputTokens !== '0' ||
        line.outputTokens !== '0' ||
        line.estimatedCostPicoUsd !== '0' ||
        line.rateHash !== null ||
        quote.rate !== null
      )
        return yield* Result.fail(
          new InferenceCostError({
            message: 'Undispatched inference expense requires a receipt, zero usage and cost, and no tariff',
          }),
        )
    } else {
      if (
        (line.receiptHash === null &&
          !('handoffHash' in line && line.handoffHash !== null) &&
          !('chartTerminalHash' in line && line.chartTerminalHash !== null) &&
          !('stageTerminalHash' in line && line.stageTerminalHash !== null)) ||
        line.inputTokens === null ||
        line.outputTokens === null
      )
        return yield* Result.fail(new InferenceCostError({ message: 'Metered inference expense has incomplete usage' }))
      if (line.estimatedCostPicoUsd === null) {
        if (line.rateHash !== null || quote.rate !== null)
          return yield* Result.fail(
            new InferenceCostError({ message: 'Unpriced inference expense cannot carry a tariff' }),
          )
      } else {
        if (quote.rate === null || line.rateHash === null || quote.rate.model !== line.model)
          return yield* Result.fail(
            new InferenceCostError({ message: 'Priced inference expense has no matching tariff' }),
          )
        const rateHash = yield* hashRate(quote.rate).pipe(
          Result.mapError(() => new InferenceCostError({ message: 'Frozen inference rate cannot be hashed' })),
        )
        const cost = yield* priceInferenceUsage(
          {
            inputTokens: BigInt(line.inputTokens),
            outputTokens: BigInt(line.outputTokens),
            cachedInputTokens:
              'cachedInputTokens' in line && line.cachedInputTokens !== null ? BigInt(line.cachedInputTokens) : 0n,
            cacheWriteInputTokens:
              'cacheWriteInputTokens' in line && line.cacheWriteInputTokens !== null
                ? BigInt(line.cacheWriteInputTokens)
                : 0n,
          },
          quote.rate,
        )
        if (rateHash !== line.rateHash || cost.toString() !== line.estimatedCostPicoUsd || cost >= 2n ** 128n)
          return yield* Result.fail(
            new InferenceCostError({ message: 'Frozen inference expense price differs from its usage and tariff' }),
          )
      }
    }
    return quote
  })

const verifyQuoteFromEvidence = (evidence: DecodedInferenceCostEvidence, valid: InferenceExpenseQuote) =>
  Result.gen(function* () {
    const quotes = yield* quotesFromEvidence(evidence, {
      schemaVersion: 'bayn.inference-rate-card.v1',
      rates: valid.rate === null ? [] : [valid.rate],
    })
    const expected = yield* selectExpenseQuote(quotes, 'stage' in valid.line ? valid.line.stage : undefined)
    if (expected.quoteHash !== valid.quoteHash)
      return yield* Result.fail(
        new InferenceCostError({ message: 'Frozen inference expense differs from the immutable request evidence' }),
      )
    return valid
  })

type QuoteSourcePrefix = Pick<
  InferenceExpenseSource,
  'receipt' | 'handoff' | 'resolution' | 'chartCheckpoint' | 'stagedCheckpoint'
>

const quoteSourcePrefix = (
  source: QuoteSourcePrefix,
  quote: InferenceExpenseQuote,
): Result.Result<QuoteSourcePrefix, InferenceCostError> =>
  Result.gen(function* () {
    const line = quote.line
    if ('stageClaimHash' in line) {
      const checkpoint = source.stagedCheckpoint
      if (checkpoint === undefined)
        return yield* Result.fail(new InferenceCostError({ message: 'Staged expense has no versioned source journal' }))
      if ('notDispatchedByTerminalHash' in line) {
        const terminal = checkpoint.terminals.find(
          (item) =>
            item.stage === 'CHART' &&
            item.terminalHash === line.notDispatchedByTerminalHash &&
            item.outcome.status === 'NOT_DISPATCHED',
        )
        const claim = checkpoint.claims.find((item) => item.stage === 'CHART')
        if (terminal === undefined || claim === undefined || source.receipt !== null || source.handoff !== null)
          return yield* Result.fail(
            new InferenceCostError({ message: 'Undispatched expense differs from its immutable pre-dispatch proof' }),
          )
        return {
          receipt: null,
          handoff: null,
          resolution: null,
          stagedCheckpoint: { claims: [claim], terminals: [terminal], skips: [] },
        }
      }
      if (line.stage === InferenceStage.Jev || (line.stageClaimHash === null && line.stageSkipHash === null))
        return {
          receipt:
            line.receiptHash !== null ||
            (line.handoffHash !== null &&
              (line.stage !== InferenceStage.Jev || line.usageStatus === InferenceUsageStatus.NotDispatched))
              ? source.receipt
              : null,
          handoff: line.handoffHash !== null ? source.handoff : null,
          resolution: source.resolution,
          // A retained Jev gap can precede a late positive chart non-dispatch proof.
          // The complete current graph was verified above; reproduce only the older quote's cut.
          stagedCheckpoint:
            line.stage === InferenceStage.Jev &&
            checkpoint.terminals.some(
              (terminal) => terminal.stage === InferenceStage.Chart && terminal.outcome.status === 'NOT_DISPATCHED',
            )
              ? {
                  ...checkpoint,
                  terminals: checkpoint.terminals.filter(
                    (terminal) =>
                      terminal.stage !== InferenceStage.Chart || terminal.outcome.status !== 'NOT_DISPATCHED',
                  ),
                }
              : checkpoint,
        }
      const claim = checkpoint.claims.find((item) => item.stage === line.stage)
      const terminal = checkpoint.terminals.find((item) => item.stage === line.stage)
      const skip = checkpoint.skips.find((item) => item.stage === line.stage)
      if (
        (line.stageClaimHash !== null && claim?.claimHash !== line.stageClaimHash) ||
        (line.stageTerminalHash !== null && terminal?.terminalHash !== line.stageTerminalHash) ||
        (line.stageSkipHash !== null && skip?.skipHash !== line.stageSkipHash)
      )
        return yield* Result.fail(
          new InferenceCostError({ message: 'Staged expense differs from its immutable checkpoint identity' }),
        )
      return {
        receipt: null,
        handoff: null,
        resolution: null,
        stagedCheckpoint: {
          claims: checkpoint.claims.filter(
            (item) =>
              item.stage === line.stage ||
              (line.stage === InferenceStage.BaseStart && item.stage === InferenceStage.Chart),
          ),
          terminals: checkpoint.terminals.filter(
            (item) =>
              (item.stage === line.stage && item.terminalHash === line.stageTerminalHash) ||
              (line.stage === InferenceStage.BaseStart && item.stage === InferenceStage.Chart),
          ),
          skips: checkpoint.skips.filter((item) => item.stage === line.stage && item.skipHash === line.stageSkipHash),
        },
      }
    }
    const staged = 'stage' in line
    const checkpoint = 'chartClaimHash' in line ? source.chartCheckpoint : undefined
    if (
      'chartClaimHash' in line &&
      (checkpoint === undefined ||
        checkpoint.claim.claimHash !== line.chartClaimHash ||
        (line.chartTerminalHash !== null && checkpoint.terminal?.terminalHash !== line.chartTerminalHash))
    )
      return yield* Result.fail(
        new InferenceCostError({ message: 'Frozen chart expense differs from its checkpoint identity' }),
      )
    const independentHandoff =
      staged &&
      line.handoffHash !== null &&
      (line.stage === InferenceStage.Chart || line.usageStatus === InferenceUsageStatus.NotDispatched)
    return {
      receipt: line.receiptHash !== null || independentHandoff ? source.receipt : null,
      handoff: staged && line.handoffHash !== null ? source.handoff : null,
      resolution: checkpoint === undefined ? source.resolution : null,
      ...(checkpoint === undefined
        ? {}
        : {
            chartCheckpoint:
              'chartTerminalHash' in line && line.chartTerminalHash === null && checkpoint.terminal !== null
                ? { ...checkpoint, terminal: null }
                : checkpoint,
          }),
    }
  })

const sameQuoteSourcePrefix = (source: QuoteSourcePrefix, prefix: QuoteSourcePrefix) =>
  prefix.receipt === source.receipt &&
  prefix.handoff === source.handoff &&
  prefix.resolution === source.resolution &&
  prefix.stagedCheckpoint === source.stagedCheckpoint &&
  prefix.chartCheckpoint === source.chartCheckpoint

const decodeQuoteSourcePrefix = (source: DecodedInferenceCostRequest, prefix: QuoteSourcePrefix, asOf: string) =>
  decodeInferenceCostRequest(
    {
      requestId: source.requestId,
      cycleId: source.cycleId,
      authorityGenerationHash: source.authorityGenerationHash,
      request: source.request,
      ...prefix,
    },
    asOf,
  )

export const verifyInferenceExpenseQuote = (source: InferenceExpenseSource, quote: InferenceExpenseQuote) =>
  Result.gen(function* () {
    const valid = yield* decodeInferenceExpenseQuote(quote)
    // Validate the complete graph before projecting an older immutable quote cut.
    const evidence = yield* expenseSourceEvidence(source)
    return yield* verifyQuoteFromSourceEvidence(evidence, valid)
  })

const verifyQuoteFromSourceEvidence = (evidence: DecodedInferenceCostEvidence, valid: InferenceExpenseQuote) =>
  Result.gen(function* () {
    const current = evidence.requests[0]
    if (current === undefined) return yield* Result.fail(new InferenceCostError({ message: 'Missing expense source' }))
    const prefix = yield* quoteSourcePrefix(current, valid)
    const prepared = sameQuoteSourcePrefix(current, prefix)
      ? current
      : yield* decodeQuoteSourcePrefix(current, prefix, evidence.asOf)
    return yield* verifyQuoteFromEvidence({ ...evidence, requests: [prepared] }, valid)
  })

/** Reuse only identical complete source cuts within this bounded pending read. */
export const verifyPendingInferenceExpenses = (
  rows: readonly { readonly quoteHash: string; readonly payload: unknown; readonly source: InferenceExpenseSource }[],
) =>
  Result.gen(function* () {
    if (rows.length > inferenceExpenseBatchSize)
      return yield* Result.fail(
        new InferenceCostError({ message: 'Pending inference expenses exceed the bounded batch size' }),
      )
    const sources = new Map<string, { readonly hash: string; readonly evidence: DecodedInferenceCostEvidence }>()
    const verified: InferenceExpenseQuote[] = []
    for (const row of rows) {
      const valid = yield* decodeInferenceExpenseQuote(row.payload)
      if (valid.quoteHash !== row.quoteHash)
        return yield* Result.fail(
          new InferenceCostError({ message: 'Pending inference expense quote identity differs' }),
        )
      const hash = yield* canonicalHashV1Result(row.source).pipe(
        Result.mapError(
          (cause) => new InferenceCostError({ message: 'Pending inference expense source cannot be hashed', cause }),
        ),
      )
      let source = sources.get(row.source.requestId)
      if (source !== undefined && source.hash !== hash)
        return yield* Result.fail(new InferenceCostError({ message: 'Pending inference expense source cuts conflict' }))
      if (source === undefined) {
        source = { hash, evidence: yield* expenseSourceEvidence(row.source) }
        sources.set(row.source.requestId, source)
      }
      verified.push(yield* verifyQuoteFromSourceEvidence(source.evidence, valid))
    }
    return verified
  })

export const verifyInferenceExpenseCoverage = (
  evidence: DecodedInferenceCostEvidence,
  accountId: string,
  frozen: readonly { readonly quote: InferenceExpenseQuote; readonly verifiedAt: string | null }[],
  authorityGenerationHash?: string,
) =>
  Result.gen(function* () {
    const binding = yield* canonicalHashV1Result({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }).pipe(
      Result.mapError(() => new InferenceCostError({ message: 'Inference expense coverage account cannot be hashed' })),
    )
    if (evidence.accountBindingHash !== binding)
      return yield* Result.fail(
        new InferenceCostError({ message: 'Inference expense coverage account differs from the request cut' }),
      )
    const original = yield* makeInferenceCostReport(evidence, {
      schemaVersion: 'bayn.inference-rate-card.v1',
      rates: [],
    })
    const sources = new Map(evidence.requests.map((request) => [request.requestId, request]))
    const selectedRequestIds = new Set(
      evidence.requests
        .filter(
          (request) =>
            authorityGenerationHash === undefined || request.authorityGenerationHash === authorityGenerationHash,
        )
        .map((request) => request.requestId),
    )
    const byRequest = new Map<string, typeof frozen>()
    const prefixes = new Map<string, DecodedInferenceCostRequest>()
    for (const row of frozen) {
      const quote = row.quote
      const source = sources.get(quote.line.requestId)
      if (
        source === undefined ||
        quote.accountBindingHash !== evidence.accountBindingHash ||
        quote.sessionDate !== evidence.sessionDate
      )
        return yield* Result.fail(
          new InferenceCostError({ message: 'Frozen inference expense is outside the complete request cut' }),
        )
      const valid = yield* decodeInferenceExpenseQuote(quote)
      const prefix = yield* quoteSourcePrefix(source, valid)
      let prepared = source
      if (!sameQuoteSourcePrefix(source, prefix)) {
        // A frozen pending charge can bind an earlier source prefix. Reproduce each such prefix once.
        const key = JSON.stringify([
          source.requestId,
          prefix.receipt !== null,
          prefix.handoff !== null,
          prefix.resolution !== null,
          prefix.chartCheckpoint?.claim.claimHash ?? null,
          prefix.chartCheckpoint?.terminal?.terminalHash ?? null,
          prefix.stagedCheckpoint === undefined ? null : yield* canonicalHashV1Result(prefix.stagedCheckpoint),
        ])
        const existing = prefixes.get(key)
        if (existing !== undefined) prepared = existing
        else {
          prepared = yield* decodeQuoteSourcePrefix(source, prefix, evidence.asOf)
          prefixes.set(key, prepared)
        }
      }
      yield* verifyQuoteFromEvidence({ ...evidence, requests: [prepared] }, valid)
      const prior = byRequest.get(inferenceStageKey(quote.line)) ?? []
      byRequest.set(inferenceStageKey(quote.line), [...prior, row])
    }
    let missingQuoteCount = 0
    let unverifiedRequestCount = 0
    let gapRequestCount = 0
    let knownEstimatedCostPicoUsd = 0n
    const matchedQuoteHashes: string[] = []
    const requestsWithCoverageIssues: InferenceExpenseRequestCoverage[] = []
    for (const line of original.requests) {
      const issues: InferenceExpenseCoverageIssue[] = []
      const matches = (byRequest.get(inferenceStageKey(line)) ?? []).filter(
        (row) =>
          row.quote.line.receiptHash === line.receiptHash &&
          ('handoffHash' in row.quote.line ? row.quote.line.handoffHash : null) ===
            ('handoffHash' in line ? line.handoffHash : null) &&
          ('chartClaimHash' in row.quote.line ? row.quote.line.chartClaimHash : null) ===
            ('chartClaimHash' in line ? line.chartClaimHash : null) &&
          ('chartTerminalHash' in row.quote.line ? row.quote.line.chartTerminalHash : null) ===
            ('chartTerminalHash' in line ? line.chartTerminalHash : null) &&
          ('stageClaimHash' in row.quote.line ? row.quote.line.stageClaimHash : null) ===
            ('stageClaimHash' in line ? line.stageClaimHash : null) &&
          ('stageTerminalHash' in row.quote.line ? row.quote.line.stageTerminalHash : null) ===
            ('stageTerminalHash' in line ? line.stageTerminalHash : null) &&
          ('stageSkipHash' in row.quote.line ? row.quote.line.stageSkipHash : null) ===
            ('stageSkipHash' in line ? line.stageSkipHash : null) &&
          ('notDispatchedByTerminalHash' in row.quote.line ? row.quote.line.notDispatchedByTerminalHash : null) ===
            ('notDispatchedByTerminalHash' in line ? line.notDispatchedByTerminalHash : null),
      )
      if (matches.length > 1)
        return yield* Result.fail(
          new InferenceCostError({ message: 'Inference expense request has conflicting frozen coverage' }),
        )
      if (!selectedRequestIds.has(line.requestId)) continue
      if (matches.length === 0) {
        missingQuoteCount++
        issues.push(InferenceExpenseCoverageIssue.MissingQuote)
      } else {
        const current = matches[0]
        if (current === undefined)
          return yield* Result.fail(
            new InferenceCostError({ message: 'Inference expense request has conflicting frozen coverage' }),
          )
        matchedQuoteHashes.push(current.quote.quoteHash)
        if (current.quote.line.estimatedCostPicoUsd !== null)
          knownEstimatedCostPicoUsd += BigInt(current.quote.line.estimatedCostPicoUsd)
        if (current.verifiedAt === null) {
          unverifiedRequestCount++
          issues.push(InferenceExpenseCoverageIssue.UnverifiedLedger)
        }
        if (current.quote.line.estimatedCostPicoUsd === null) {
          gapRequestCount++
          issues.push(
            current.quote.line.usageStatus === InferenceUsageStatus.Unknown
              ? InferenceExpenseCoverageIssue.UnknownUsage
              : InferenceExpenseCoverageIssue.UnpricedUsage,
          )
        }
      }
      if (issues.length > 0)
        requestsWithCoverageIssues.push({
          requestId: line.requestId,
          stage: 'stage' in line ? line.stage : InferenceStage.Jev,
          model: line.model,
          purpose: line.purpose,
          usageStatus: line.usageStatus,
          receiptHash: line.receiptHash,
          resolutionHash: line.resolutionHash,
          issues,
        })
    }
    return {
      sourceAsOf: evidence.asOf,
      claimedRequestCount: selectedRequestIds.size,
      missingQuoteCount,
      unverifiedRequestCount,
      gapRequestCount,
      knownEstimatedCostPicoUsd: knownEstimatedCostPicoUsd.toString(),
      matchedQuoteHashes: matchedQuoteHashes.sort(),
      requestsWithCoverageIssues,
      completeMeteredCoverage: missingQuoteCount === 0 && unverifiedRequestCount === 0 && gapRequestCount === 0,
    }
  })

export const inferenceExpenseScope = (accountBindingHash: string, sessionDate: string) =>
  `bayn.inference-expense.session.v1:${accountBindingHash}:${sessionDate}`

export interface InferenceExpensePlan {
  readonly accounts: readonly LedgerAccountRecord[]
  readonly transfers: readonly LedgerTransferRecord[]
}

interface InferenceExpenseScopePosting {
  readonly accounts: readonly [LedgerAccountRecord, LedgerAccountRecord]
  readonly expenseId: bigint
  readonly clearingId: bigint
  readonly scopeUserData64: bigint
}

const inferenceExpenseScopePosting = (scope: string): InferenceExpenseScopePosting => {
  const userData128 = stableU128(scope)
  const userData64 = stableU64(scope)
  const account = (code: number): LedgerAccountRecord => ({
    id: stableU128(`${scope}:account:${code}`),
    debits_pending: 0n,
    debits_posted: 0n,
    credits_pending: 0n,
    credits_posted: 0n,
    user_data_128: userData128,
    user_data_64: userData64,
    user_data_32: inferenceExpenseSchemaVersion,
    reserved: 0,
    ledger: inferenceExpenseLedger,
    code,
    flags: 1 << 3,
    timestamp: 0n,
  })
  const expense = account(510)
  const clearing = account(230)
  return {
    accounts: [expense, clearing],
    expenseId: expense.id,
    clearingId: clearing.id,
    scopeUserData64: userData64,
  }
}

const inferenceExpenseTransferFromScope = (
  scopePosting: InferenceExpenseScopePosting,
  transferIdentity: string,
  evidenceHash: string,
  amount: bigint,
): LedgerTransferRecord | undefined =>
  amount === 0n
    ? undefined
    : {
        id: stableU128(transferIdentity),
        debit_account_id: scopePosting.expenseId,
        credit_account_id: scopePosting.clearingId,
        amount,
        pending_id: 0n,
        user_data_128: stableU128(evidenceHash),
        user_data_64: scopePosting.scopeUserData64,
        user_data_32: inferenceExpenseSchemaVersion,
        timeout: 0,
        ledger: inferenceExpenseLedger,
        code: 1,
        flags: 0,
        timestamp: 0n,
      }

export const inferenceExpensePosting = (
  scope: string,
  transferIdentity: string,
  evidenceHash: string,
  amount: bigint,
): InferenceExpensePlan => {
  const scopePosting = inferenceExpenseScopePosting(scope)
  const transfer = inferenceExpenseTransferFromScope(scopePosting, transferIdentity, evidenceHash, amount)
  return {
    accounts: [...scopePosting.accounts],
    transfers: transfer === undefined ? [] : [transfer],
  }
}

export const buildInferenceExpensePlan = (
  quotes: readonly InferenceExpenseQuote[],
): Result.Result<InferenceExpensePlan, InferenceCostError> =>
  Result.gen(function* () {
    const decodeQuote = makeInferenceExpenseQuoteDecoder()
    const scopePostings = new Map<string, InferenceExpenseScopePosting>()
    const accounts = new Map<bigint, LedgerAccountRecord>()
    const transfers = new Map<bigint, LedgerTransferRecord>()
    const pricedRequests = new Map<string, string>()
    for (const input of quotes) {
      const quote = yield* decodeQuote(input)
      const amount = quote.line.estimatedCostPicoUsd
      if (amount === null) continue
      const requestKey = `${quote.accountBindingHash}:${inferenceStageKey(quote.line)}`
      const previousQuote = pricedRequests.get(requestKey)
      if (previousQuote !== undefined && previousQuote !== quote.quoteHash)
        return yield* Result.fail(
          new InferenceCostError({ message: 'Conflicting inference expense quotes share a request identity' }),
        )
      pricedRequests.set(requestKey, quote.quoteHash)
      const scope = inferenceExpenseScope(quote.accountBindingHash, quote.sessionDate)
      let scopePosting = scopePostings.get(scope)
      if (scopePosting === undefined) {
        scopePosting = inferenceExpenseScopePosting(scope)
        scopePostings.set(scope, scopePosting)
        for (const account of scopePosting.accounts) accounts.set(account.id, account)
      }
      const transfer = inferenceExpenseTransferFromScope(
        scopePosting,
        'stage' in quote.line && quote.line.stage === InferenceStage.Chart
          ? `bayn.inference-expense.transfer.v2:${quote.accountBindingHash}:${quote.line.requestId}:CHART`
          : 'stage' in quote.line && quote.line.stage === InferenceStage.BaseStart
            ? `bayn.inference-expense.transfer.v3:${quote.accountBindingHash}:${quote.line.requestId}:BASE_START`
            : `bayn.inference-expense.transfer.v1:${quote.accountBindingHash}:${quote.line.requestId}`,
        quote.quoteHash,
        BigInt(amount),
      )
      if (transfer === undefined) continue
      const previous = transfers.get(transfer.id)
      if (previous !== undefined && !transferMetadataMatches(previous, transfer))
        return yield* Result.fail(
          new InferenceCostError({ message: 'Conflicting inference expense quotes share a request identity' }),
        )
      transfers.set(transfer.id, transfer)
    }
    return { accounts: [...accounts.values()], transfers: [...transfers.values()] }
  })
