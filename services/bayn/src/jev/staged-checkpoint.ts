import { Result, Schema } from 'effect'

import { hasBoxChartProtocol, hasEquityShortProtocol, usesXenonJevSystemOneFilter } from './protocol-features'
import { canonicalHashV1Result } from '../hash'
import { strictParseOptions } from '../schemas'
import { makeNativeChartEvidence } from './chart-evidence'
import { JevContractError } from './contract'
import { decodeChartStageResponse, validChartStageUsage } from './chart-stage-contract'
import { decodeJevEvaluationRequest, type JevEvaluationRequest } from './evidence'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import * as chartStages from './staged-chart-questions'
import { hasFeasibleEntrySource } from './entry-inference'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { StagedCheckpointSchema, stageResponseIdentity, type ChartCheckpointCodecs } from './staged-checkpoint-schema'

export {
  BaseStartEvidenceSchema,
  BaseStartSkipReasonSchema,
  StageTerminalOutcomeSchema,
  StagedCheckpointSchema,
  StagedDispatchClaimSchema,
  StagedSkipReceiptSchema,
  StagedTerminalReceiptSchema,
  VisualStageFailureSchema,
  VisualStageSchema,
  makeStagedDispatchClaim,
  makeStagedSkipReceipt,
  makeStagedTerminalReceipt,
  stageResponseIdentity,
  type BaseStartEvidence,
  type ChartCheckpointCodecs,
  type ChartStageCodecs,
  type StagedCheckpoint,
  type StagedDispatchClaim,
  type StagedTerminalReceipt,
} from './staged-checkpoint-schema'

const invalid = (message: string) => Result.fail(new JevContractError({ message }))

// Decode the whole journal, including every row, before deriving expense cuts.
// A missing claim or terminal is uncertainty, never evidence of non-dispatch.
export const decodeStagedCheckpoint = (
  requestInput: unknown,
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  decodeJevEvaluationRequest(requestInput, servingPolicy).pipe(
    Result.flatMap((request) => decodeStagedCheckpointForRequest(request, input, chartStages)),
  )

export const decodeStagedCheckpointForRequest = (
  request: Omit<JevEvaluationRequest, 'request'> & { readonly request: EntryInferenceMaterial },
  input: unknown,
  stages: ChartCheckpointCodecs,
) =>
  Result.gen(function* () {
    const checkpoint = yield* Schema.decodeUnknownResult(StagedCheckpointSchema, strictParseOptions)(input)
    for (const rows of [checkpoint.claims, checkpoint.terminals, checkpoint.skips])
      if (new Set(rows.map((row) => row.stage)).size !== rows.length)
        return yield* invalid('Duplicate staged journal row')
    if (usesXenonJevSystemOneFilter(request.request.protocol)) {
      if (checkpoint.claims.length !== 0 || checkpoint.terminals.length !== 0 || checkpoint.skips.length !== 0)
        return yield* invalid('Xenon v59 single-stage checkpoints must not contain Stage-1 visual calls')
      return checkpoint
    }
    if (
      hasBoxChartProtocol(request.request.protocol) &&
      (checkpoint.claims.some((claim) => claim.stage !== 'CHART') ||
        checkpoint.terminals.some((terminal) => terminal.stage !== 'CHART') ||
        checkpoint.skips.length !== 0)
    )
      return yield* invalid('Box checkpoints contain only the original CHART call')
    const chart = yield* makeNativeChartEvidence(request.request.chartSource)
    const chartSource = { chart, protocol: request.request.protocol, funding: request.request.funding }
    const initial = yield* stages.makeInitialChartStageRequest(chartSource)
    const chartTerminal = checkpoint.terminals.find((row) => row.stage === 'CHART')
    // Claims and terminals must reproduce the same selected request within this decode.
    // Keep the derivation local: every new decode still validates the full source graph.
    let selectedBase: ReturnType<NonNullable<ChartCheckpointCodecs['makeSelectedBaseStartStageRequest']>> | undefined
    const selectedBaseRequest = () => {
      if (chartTerminal?.outcome.status !== 'RECEIVED')
        return invalid('Base start requires a received chart predecessor')
      if (stages.makeSelectedBaseStartStageRequest === undefined)
        return invalid('Box charts cannot admit a second visual stage')
      return (selectedBase ??= stages.makeSelectedBaseStartStageRequest(
        chartSource,
        stageResponseIdentity(chartTerminal.outcome.inference),
      ))
    }
    for (const claim of checkpoint.claims) {
      const { claimHash, ...material } = claim
      if (
        claim.requestId !== request.requestId ||
        claimHash !== (yield* canonicalHashV1Result(material)) ||
        claim.expiresAt !== request.expiresAt ||
        claim.claimedAt < request.observedAt ||
        claim.claimedAt >= request.expiresAt
      )
        return yield* invalid('Staged dispatch identity or original deadline differs')
      if (claim.stage === 'CHART') {
        if (
          claim.predecessorHash !== null ||
          claim.selectedEnd !== null ||
          claim.providerRequestHash !== initial.requestHash
        )
          return yield* invalid('Initial chart claim differs from its source')
      } else {
        if (
          chartTerminal?.outcome.status !== 'RECEIVED' ||
          claim.predecessorHash !== chartTerminal.terminalHash ||
          claim.claimedAt < chartTerminal.recordedAt
        )
          return yield* invalid('Base start claim has no preceding committed chart response')
        const next = yield* selectedBaseRequest()
        if (
          next.status !== 'PREPARED' ||
          claim.providerRequestHash !== next.requestHash ||
          claim.selectedEnd !== next.selectedEnd
        )
          return yield* invalid('Base start claim changes its selected end or provider request')
      }
    }
    for (const terminal of checkpoint.terminals) {
      const { terminalHash, ...material } = terminal
      const claim = checkpoint.claims.find((row) => row.stage === terminal.stage)
      if (
        claim === undefined ||
        terminal.requestId !== request.requestId ||
        terminal.claimHash !== claim.claimHash ||
        terminalHash !== (yield* canonicalHashV1Result(material)) ||
        terminal.recordedAt < claim.claimedAt
      )
        return yield* invalid('Stage terminal has no exact immutable dispatch claim')
      if (terminal.outcome.status === 'NOT_DISPATCHED') {
        const proof = terminal.outcome
        if (
          !hasEquityShortProtocol(request.request.protocol) ||
          terminal.stage !== 'CHART' ||
          proof.checkedAt < claim.claimedAt ||
          proof.checkedAt > terminal.recordedAt ||
          proof.checkedAt < proof.deadlineAt ||
          proof.deadlineAt < request.observedAt ||
          proof.deadlineAt > request.expiresAt ||
          (proof.reason === 'ORIGINAL_EXPIRY'
            ? proof.deadlineAt !== request.expiresAt
            : proof.deadlineAt >= request.expiresAt)
        )
          return yield* invalid('Stage non-dispatch does not prove a source-bound expired deadline')
      } else if (terminal.outcome.status === 'RECEIVED') {
        const inference = terminal.outcome.inference
        const prepared =
          terminal.stage === 'CHART'
            ? initial
            : chartTerminal?.outcome.status === 'RECEIVED'
              ? yield* selectedBaseRequest()
              : null
        if (
          prepared === null ||
          !('request' in prepared) ||
          inference.requestHash !== claim.providerRequestHash ||
          inference.responseHash !== (yield* canonicalHashV1Result(inference.response)) ||
          inference.startedAt < claim.claimedAt ||
          inference.startedAt >= request.expiresAt ||
          inference.completedAt < inference.startedAt ||
          inference.completedAt > terminal.recordedAt ||
          Result.isFailure(decodeChartStageResponse(prepared.request, inference.response))
        )
          return yield* invalid('Stage terminal response does not reproduce its source-bound call')
      } else if (terminal.outcome.failure.usage !== null && !validChartStageUsage(terminal.outcome.failure.usage))
        return yield* invalid('Stage failure metering is invalid')
    }
    for (const skip of checkpoint.skips) {
      const { skipHash, ...material } = skip
      if (
        skip.requestId !== request.requestId ||
        skipHash !== (yield* canonicalHashV1Result(material)) ||
        skip.recordedAt < request.observedAt ||
        checkpoint.claims.some((row) => row.stage === 'BASE_START')
      )
        return yield* invalid('Base start skip conflicts with dispatched evidence')
      if (skip.reason === 'SOURCE_INFEASIBLE') {
        if (
          skip.predecessorHash !== null ||
          checkpoint.claims.length !== 0 ||
          (yield* hasFeasibleEntrySource(request.request, chart))
        )
          return yield* invalid('Source infeasible skip does not reproduce')
      } else {
        if (
          chartTerminal === undefined ||
          skip.predecessorHash !== chartTerminal.terminalHash ||
          skip.recordedAt < chartTerminal.recordedAt
        )
          return yield* invalid('Base start skip lacks exact predecessor evidence')
        if (chartTerminal.outcome.status !== 'RECEIVED') {
          if (skip.reason !== 'CHART_FAILED') return yield* invalid('Failed chart has a contradictory base start skip')
        } else {
          const next = yield* selectedBaseRequest()
          if (next.status !== 'NOT_REQUESTED' || next.reason !== skip.reason)
            return yield* invalid('Base start skip changes the source-selected eligibility')
        }
      }
    }
    return checkpoint
  })
