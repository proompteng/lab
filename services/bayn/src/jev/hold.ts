import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { parseUtcMillis } from '../time'
import { JevContractError } from './contract'
import {
  JevPositionEvidenceSchema,
  JevExitReason,
  type JevExitEvidenceMaterial,
  evaluateLiveXenonWinnerHold,
  jevBrokerEvidenceFreshUntilMs,
  jevProtectiveStopCrossed,
  validateJevPositionEvidence,
  verifiedPositionQuote,
  xenonExitCheckpoint,
} from './exit'
import { JevObservationSchema } from './observation-contract'
import { jevProfitTargetCrossed } from './profit-target'
import { isShortExitPlan } from '../strategy/funded-exit-plan'

export const JevPositionHoldEvidenceSchema = Schema.Struct({
  ...JevPositionEvidenceSchema.fields,
  authorityGenerationHash: Sha256Schema,
  source: Schema.Struct({
    manifest: JevObservationSchema.fields.manifest,
    rows: JevObservationSchema.fields.rows,
  }),
  winnerHoldSource: Schema.optionalKey(
    Schema.Struct({
      manifest: JevObservationSchema.fields.manifest,
      rows: JevObservationSchema.fields.rows,
    }),
  ),
})

type JevPositionHoldEvidenceMaterial = Omit<typeof JevPositionHoldEvidenceSchema.Type, 'protocol'> &
  Pick<JevExitEvidenceMaterial, 'protocol'>

/** Pure reproduction preserves the decoded policy and evidence without supplying current defaults. */
export const deriveJevPositionHoldMaterial = <Evidence extends JevPositionHoldEvidenceMaterial>(evidence: Evidence) =>
  Result.gen(function* () {
    const { portfolio, position, entryPlan, now, exitAt } = yield* validateJevPositionEvidence(evidence)
    if (
      portfolio.be30Command !== undefined &&
      portfolio.be30Command.authorityGenerationHash !== evidence.authorityGenerationHash
    )
      return yield* Result.fail(new JevContractError({ message: 'BE30 protection belongs to a different generation' }))
    const exitAtMs = parseUtcMillis(exitAt)
    if (portfolio.exitRequestedAt !== null || exitAtMs === undefined)
      return yield* Result.fail(new JevContractError({ message: 'An exit request or due timed exit forbids a hold' }))
    const short = isShortExitPlan(entryPlan)
    const { bid, ask, quote, snapshot } = yield* verifiedPositionQuote(
      { ...evidence, symbol: position.symbol, ...(short ? { positionSide: 'SHORT' as const } : {}) },
      evidence.source,
    )
    const exitPrice = short ? ask : bid
    const checkpoint = xenonExitCheckpoint(
      evidence.protocol,
      entryPlan,
      snapshot.manifest.calendar,
      evidence.sessionDate,
      evidence.observedAt,
      portfolio,
    )
    if (
      jevProtectiveStopCrossed(exitPrice, entryPlan.levels, portfolio) ||
      checkpoint === JevExitReason.XenonUnmatchedOpening ||
      (yield* jevProfitTargetCrossed(portfolio, exitPrice, position.symbol))
    )
      return yield* Result.fail(new JevContractError({ message: 'An executable exit threshold forbids a hold' }))
    const winnerHoldActive = now >= exitAtMs || checkpoint === JevExitReason.XenonPhaseClose
    let holdLimitMs = exitAtMs
    if (winnerHoldActive) {
      if (evidence.winnerHoldSource === undefined)
        return yield* Result.fail(new JevContractError({ message: 'An exit request or due timed exit forbids a hold' }))
      const firstFill = portfolio.entryFills.find((fill) => fill.symbol === position.symbol) ?? portfolio.entryFills[0]
      if (firstFill === undefined)
        return yield* Result.fail(new JevContractError({ message: 'An exit request or due timed exit forbids a hold' }))
      const winnerHold = yield* evaluateLiveXenonWinnerHold(
        {
          protocol: evidence.protocol,
          sessionDate: evidence.sessionDate,
          observedAt: evidence.observedAt,
          position,
          entryPlan,
          firstFillOccurredAt: firstFill.occurredAt,
        },
        evidence.winnerHoldSource,
      )
      if (!winnerHold.extended || now >= winnerHold.flattenAtMs)
        return yield* Result.fail(new JevContractError({ message: 'An exit request or due timed exit forbids a hold' }))
      holdLimitMs = winnerHold.flattenAtMs
    } else if (evidence.winnerHoldSource !== undefined) {
      return yield* Result.fail(
        new JevContractError({ message: 'Winner hold evidence is only valid at a nominal timed exit checkpoint' }),
      )
    }
    const quoteEventMs = parseUtcMillis(quote.eventAt)
    if (quoteEventMs === undefined)
      return yield* Result.fail(new JevContractError({ message: 'Position quote has an invalid timestamp' }))
    return {
      schemaVersion: 'bayn.jev-position-hold.v1' as const,
      entryDecisionHash: portfolio.entryDecisionHash,
      validUntil: new Date(
        Math.min(
          holdLimitMs,
          jevBrokerEvidenceFreshUntilMs(portfolio.brokerState),
          quoteEventMs + evidence.protocol.maximumQuoteAgeMs,
        ),
      ).toISOString(),
      evidence,
    }
  })

/** Reproduce a strategy hold from the same owned position and executable quote required for an exit. */
export const decideJevPositionHold = (input: unknown) =>
  Schema.decodeUnknownResult(
    JevPositionHoldEvidenceSchema,
    strictParseOptions,
  )(input).pipe(
    Result.flatMap(deriveJevPositionHoldMaterial),
    Result.mapError((cause) => new JevContractError({ message: 'Position hold evidence does not reproduce', cause })),
  )

export const JevPositionHoldSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-position-hold.v1'),
  entryDecisionHash: Sha256Schema,
  validUntil: UtcInstantSchema,
  evidence: JevPositionHoldEvidenceSchema,
}).check(
  Schema.makeFilter(
    (hold) => {
      const reproduced = decideJevPositionHold(hold.evidence).pipe(Result.flatMap(canonicalHashV1Result))
      const supplied = canonicalHashV1Result(hold)
      return Result.isSuccess(reproduced) && Result.isSuccess(supplied) && reproduced.success === supplied.success
    },
    { expected: 'the exact position hold reproduced from retained causal position and quote evidence' },
  ),
)
export type JevPositionHold = typeof JevPositionHoldSchema.Type
