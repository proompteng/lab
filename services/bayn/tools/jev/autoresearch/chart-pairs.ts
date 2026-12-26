import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '@/src/hash'
import { JevCandidatePlanStatus } from '@/src/jev/batch'
import { JevPurpose } from '@/src/jev/portfolio'
import { matchesQualifyingJevProtocolIdentity } from '@/src/jev/protocol'
import { JevStudyCycleSchema } from '@/src/jev/study-inventory'
import { reproduceJevTradingSignalBatchEvidence } from '@/src/jev/trading-signals'
import {
  buildV59ShadowCandidatePair,
  reverseV59ShadowChoiceOptions,
  type PreparedV59ShadowContextRequest,
} from '@/src/jev/v59-shadow-context'
import { xenonEntryOrdersWithFeatures } from '@/src/jev/xenon-signals'
import { IsoDateSchema, Sha256Schema, UtcInstantSchema, strictParseOptions } from '@/src/schemas'

const header = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-study-session.v1'),
  accountBindingHash: Sha256Schema,
  sessionDate: IsoDateSchema,
  asOf: UtcInstantSchema,
  cycles: Schema.Array(JevStudyCycleSchema),
})

export type ChartPairSessionHeader = typeof header.Type

const batch = Schema.Struct({
  batchId: Sha256Schema,
  cycleId: Sha256Schema,
  observationHash: Sha256Schema,
  observation: Schema.Unknown,
  plan: Schema.Unknown,
  result: Schema.Unknown,
  purpose: Schema.Enum(JevPurpose),
})

// Only the observation and request plan may influence these prompts. Recorded responses are deliberately excluded.
const wire = ({ wireBody, wireOrderHash }: PreparedV59ShadowContextRequest) => ({ wireBody, wireOrderHash })

export const chartPairSessionReader = (input: unknown) => {
  const scope = Schema.decodeUnknownSync(header, strictParseOptions)(input)
  const cycles = new Map(scope.cycles.map((cycle) => [cycle.cycleId, cycle.protocolHash]))
  if (cycles.size !== scope.cycles.length) throw new Error('Duplicate cycle in chart study')
  const seen = new Set<string>()
  const readBatch = (record: unknown) => {
    const row = Schema.decodeUnknownSync(batch, strictParseOptions)(record)
    const source = reproduceJevTradingSignalBatchEvidence(row.observation, row.plan)
    if (Result.isFailure(source)) throw new Error('Cannot reproduce chart study batch')
    const { observation, plan } = source.success
    const accountId = observation.portfolio.brokerState.account.accountId
    const binding = Result.getOrThrow(canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId }))
    const identity = cycles.get(row.cycleId)
    if (
      scope.accountBindingHash !== binding ||
      scope.sessionDate !== observation.snapshot.manifest.sessionDate ||
      identity === undefined ||
      !matchesQualifyingJevProtocolIdentity(observation.protocol, identity) ||
      plan.cycleId !== row.cycleId ||
      plan.batchId !== row.batchId ||
      plan.observationHash !== row.observationHash ||
      observation.portfolio.purpose !== row.purpose ||
      plan.observedAt > scope.asOf ||
      observation.protocol.schemaVersion !== 'bayn.jev.protocol.v59'
    )
      throw new Error('Invalid chart study scope')
    if (seen.has(plan.batchId)) throw new Error('Duplicate chart study batch')
    seen.add(plan.batchId)
    const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    if (row.purpose !== JevPurpose.Entry || requested.length === 0) return null
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    const items = requested.map(({ symbol, request }) => {
      const matches = contexts.filter((c) => c.order.symbol === symbol)
      const ctx = matches[0]
      if (ctx === undefined || matches.length !== 1) throw new Error('Missing or ambiguous chart context')
      const { control, candidate, diagnostics } = Result.getOrThrow(buildV59ShadowCandidatePair(observation, ctx))
      const reversed = Result.getOrThrow(reverseV59ShadowChoiceOptions(candidate.request))
      if (candidate.requestHash !== reversed.requestHash || candidate.wireOrderHash === reversed.wireOrderHash)
        throw new Error('Choice reversal must change only wire order')
      return {
        requestId: request.requestId,
        symbol,
        observedAt: plan.observedAt,
        ctx,
        control,
        candidate,
        reversed,
        diagnostics,
      }
    })
    return {
      batchId: plan.batchId,
      cycleId: plan.cycleId,
      observedAt: plan.observedAt,
      observation,
      plan,
      rawResult: row.result,
      items,
    }
  }
  return { scope, readBatch }
}

export type PreparedChartPairBatch = NonNullable<ReturnType<ReturnType<typeof chartPairSessionReader>['readBatch']>>
export type PreparedChartPairItem = PreparedChartPairBatch['items'][number]

export const chartPairStudy = (input: unknown) => {
  const { readBatch } = chartPairSessionReader(input)
  return (record: unknown) => {
    const prepared = readBatch(record)
    if (prepared === null) return []
    return prepared.items.map(({ requestId, observedAt, diagnostics, candidate, reversed }) => ({
      requestId,
      observedAt,
      diagnostics,
      forward: wire(candidate),
      reversed: wire(reversed),
    }))
  }
}

export type ChartPair = ReturnType<ReturnType<typeof chartPairStudy>>[number]
