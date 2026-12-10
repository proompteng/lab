import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { MutationOperation, type PartialMutationEvidence } from '../../../broker/alpaca-mutations/model'
import type { Order } from '../../../broker/alpaca/model'
import type { ExecutionBuild } from '../../../build'
import {
  decideCancelFirst,
  decideMutationOutcome,
  decideMutationOutcomeWrite,
  decodeOutcomeInput,
  mutationOutcomeOperation,
  outcomeStoreOperation,
} from '../decisions'
import type {
  MutationEvent,
  MutationIntentWrite,
  MutationOutcomeDefinition,
  MutationOutcomeInput,
  MutationStoreError,
  OutcomeStoreOperation,
} from '../model'
import { decodeIntentIds, decodeOutcomeIntentSnapshot } from '../rows'
import type { MutationEventPostgres } from './events'
import { fromDecision } from './shared'
import { retainMutationOrder } from './order-evidence'
import type { WriterFenceError, WriterFenceService } from '../../writer-fence'

import type { SubmissionDenialReason } from '../../submission-denial'

export interface MutationOutcomePostgres {
  readonly appendOutcome: (
    definition: MutationOutcomeDefinition,
    intentId: string,
    requestHash: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
    brokerOrderId?: string,
    denialReason?: SubmissionDenialReason,
    order?: Order,
  ) => Effect.Effect<MutationEvent, MutationStoreError | SqlError | WriterFenceError>
}

export const makeMutationOutcomePostgres = (
  sql: PgClient.PgClient,
  fence: WriterFenceService,
  events: MutationEventPostgres,
  executionBuild?: ExecutionBuild,
): MutationOutcomePostgres => {
  const readOutcomeIntentSnapshot = (operation: OutcomeStoreOperation, intentId: string) =>
    sql<{ state: string; terminal_outcome: string | null }>`
      SELECT state, terminal_outcome
      FROM intents
      WHERE intent_id = ${intentId}
      FOR UPDATE
    `.pipe(Effect.flatMap((rows) => fromDecision(() => decodeOutcomeIntentSnapshot(operation, rows))))

  const writeIntentState = (
    operation: OutcomeStoreOperation,
    input: MutationOutcomeInput,
    write: MutationIntentWrite,
  ) =>
    sql<{ intent_id: string }>`
      UPDATE intents
      SET
        state = ${write.to},
        terminal_outcome = ${write.terminalOutcome},
        state_version = state_version + 1,
        updated_at = GREATEST(${input.occurredAt}::timestamptz, updated_at + interval '1 microsecond')
      WHERE intent_id = ${input.intentId} AND state = ${write.from}
      RETURNING intent_id
    `.pipe(
      Effect.flatMap((rows) =>
        fromDecision(() =>
          Result.flatMap(
            decodeIntentIds(operation, 'mutation outcome transition result failed decoding', rows),
            (intentIds) => decideMutationOutcomeWrite(operation, intentIds),
          ),
        ),
      ),
    )

  const outcomeTransaction = (
    operation: OutcomeStoreOperation,
    input: MutationOutcomeInput,
    definition: MutationOutcomeDefinition,
    order?: Order,
  ) => {
    const mutationOperation = mutationOutcomeOperation(definition)
    return Effect.gen(function* () {
      const previous = yield* events.readLatest(input.intentId, mutationOperation)
      const currentIntent = yield* readOutcomeIntentSnapshot(operation, input.intentId)
      const decision = yield* fromDecision(() => decideMutationOutcome(input, definition, previous, currentIntent))
      if (order !== undefined) yield* retainMutationOrder(sql, fence, operation, input, order)
      if (decision._tag === 'ReplayMutation') return decision.event

      if (decision.cancelFirst._tag === 'RequireNoDurableCancellation') {
        const cancellation = yield* events.readLatest(input.intentId, MutationOperation.Cancel)
        yield* fromDecision(() => decideCancelFirst(decision.cancelFirst, cancellation))
      }
      yield* events.appendEvent(operation, decision.event, false, decision.executionBuildAttribution)
      for (const write of decision.intentWrites) yield* writeIntentState(operation, input, write)
      return decision.event
    })
  }

  const appendOutcome = (
    definition: MutationOutcomeDefinition,
    intentId: string,
    requestHash: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
    brokerOrderId?: string,
    denialReason?: SubmissionDenialReason,
    order?: Order,
  ) => {
    const operation = outcomeStoreOperation(definition)
    return fromDecision(() =>
      Result.map(
        decodeOutcomeInput(operation, {
          intentId,
          requestHash,
          occurredAt,
          ...(evidence === undefined ? {} : { evidence }),
          ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
          ...(denialReason === undefined ? {} : { denialReason }),
          ...(executionBuild === undefined ? {} : { executionBuild }),
        }),
        (input) => ({ definition, input }),
      ),
    ).pipe(
      Effect.flatMap(({ definition, input }) =>
        fence.transaction(outcomeTransaction(operation, input, definition, order)),
      ),
    )
  }

  return { appendOutcome }
}
