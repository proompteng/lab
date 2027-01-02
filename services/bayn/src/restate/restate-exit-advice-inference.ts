import * as restate from '@restatedev/restate-sdk'
import { Result, Schema } from 'effect'

import { exitAdviceCompletedEventId } from '../execution/events'
import {
  ExitAdviceInferenceCompletionSchema,
  ExitAdviceStepDispatchSchema,
  type ExitAdviceInferenceCompletion,
  type ExitAdviceStepDispatch,
} from '../jev/exit-advice'
import { Sha256Schema, SourceRevisionSchema, strictParseOptions } from '../schemas'
import { executionServiceName } from './execution-service-names'
import { brokerObservationJsonSerde } from './restate-broker-observations'
import type { ExecutionControllerConfig } from './restate-execution-controller'

export const ExitAdviceInferenceDispatchSchema = Schema.Struct({
  ...ExitAdviceStepDispatchSchema.fields,
  schemaVersion: Schema.Literal('bayn.exit-advice-dispatch.v1'),
  controllerKey: Sha256Schema,
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sourceRevision: SourceRevisionSchema,
})
export type ExitAdviceInferenceDispatch = typeof ExitAdviceInferenceDispatchSchema.Type

export interface ExitAdviceInferenceRuntime {
  readonly executeExitAdvice: (
    command: ExitAdviceInferenceDispatch,
    signal: AbortSignal,
  ) => Promise<ExitAdviceInferenceCompletion | null>
}

export const exitAdviceDispatchIdempotencyKey = (epoch: number, requestId: string): string =>
  `bayn-exit-advice-${epoch}-${requestId}`

export const exitAdviceCompletionWakeIdempotencyKey = (epoch: number, requestId: string): string =>
  `bayn-exit-advice-completion-${epoch}-${requestId}`

export const dispatchExitAdviceInference = (
  ctx: restate.Context,
  servicePrefix: string | undefined,
  input: {
    readonly controllerKey: string
    readonly epoch: number
    readonly sequence: number
    readonly sourceRevision: string
    readonly dispatch: ExitAdviceStepDispatch
  },
) =>
  ctx.genericSend({
    service: executionServiceName('exitAdviceInference', servicePrefix),
    method: 'evaluate',
    parameter: {
      ...input.dispatch,
      schemaVersion: 'bayn.exit-advice-dispatch.v1',
      controllerKey: input.controllerKey,
      epoch: input.epoch,
      sequence: input.sequence,
      sourceRevision: input.sourceRevision,
    },
    inputSerde: brokerObservationJsonSerde,
    idempotencyKey: exitAdviceDispatchIdempotencyKey(input.epoch, input.dispatch.requestId),
  })

/**
 * Stateless service owning Jev MANAGE HTTP inference and outcome recording.
 * Runs completely off the exclusive BaynExecutionController account lock and wakes
 * the owning controller with an epoch- and sequence-fenced completion hint.
 */
export const makeBaynExitAdviceInference = (
  config: ExecutionControllerConfig,
  runtime: ExitAdviceInferenceRuntime,
  hooks: readonly restate.HooksProvider[] = [],
) =>
  restate.service({
    name: executionServiceName('exitAdviceInference', config.servicePrefix),
    handlers: {
      evaluate: restate.handlers.handler(
        {
          ingressPrivate: true,
          idempotencyRetention: { days: 1 },
          journalRetention: 0,
        },
        async (ctx: restate.Context, candidate: unknown): Promise<void> => {
          const request = Schema.decodeUnknownResult(ExitAdviceInferenceDispatchSchema, strictParseOptions)(candidate)
          if (Result.isFailure(request)) throw new restate.TerminalError('exit advice dispatch failed validation')
          const command = request.success
          if (command.controllerKey !== config.controllerKey)
            throw new restate.TerminalError('exit advice dispatch differs from its immutable account deployment')
          // Restate can route an in-flight dispatch from a departing revision to the newly registered revision.
          if (command.sourceRevision !== config.sourceRevision) return

          // Durable one-spend ownership is enforced atomically in PostgreSQL by store.claimExecution
          // before any Jev HTTP call; maxRetryAttempts: 0 suppresses handler-error retries while
          // ambiguous recordOutcome conflicts reconcile committed outcomes and unrecorded claims fail closed.
          const raw = await ctx.run(
            'execute claimed Bayn exit advice inference',
            () => runtime.executeExitAdvice(command, ctx.request().attemptCompletedSignal),
            { maxRetryAttempts: 0 },
          )
          const decoded = Schema.decodeUnknownResult(ExitAdviceInferenceCompletionSchema, strictParseOptions)(raw)
          if (
            Result.isFailure(decoded) ||
            decoded.success.requestId !== command.requestId ||
            decoded.success.cycleId !== command.cycleId ||
            decoded.success.authorityGenerationHash !== command.authorityGenerationHash ||
            decoded.success.symbol !== command.symbol
          ) {
            throw new restate.TerminalError('exit advice completion does not match its durable claim')
          }
          const completion = decoded.success
          if (completion.status !== 'Completed' || completion.action !== 'EXIT') return
          ctx.genericSend({
            service: executionServiceName('controller', config.servicePrefix),
            method: 'wake',
            key: command.controllerKey,
            parameter: {
              schemaVersion: 'bayn.execution-wakeup.v1',
              _tag: 'ExitAdviceCompleted',
              sourceRevision: command.sourceRevision,
              eventId: exitAdviceCompletedEventId(command.requestId, completion.action, completion.completedAt),
              epoch: command.epoch,
              sequence: command.sequence,
              requestId: command.requestId,
              cycleId: completion.cycleId,
              authorityGenerationHash: completion.authorityGenerationHash,
              symbol: completion.symbol,
              action: completion.action,
              expiresAt: completion.expiresAt,
              completedAt: completion.completedAt,
            },
            inputSerde: brokerObservationJsonSerde,
            idempotencyKey: exitAdviceCompletionWakeIdempotencyKey(command.epoch, command.requestId),
          })
        },
      ),
    },
    options: {
      ingressPrivate: true,
      hooks: [...hooks],
      inactivityTimeout: config.operationTimeoutMs * 2 + 30_000,
      abortTimeout: 30_000,
      retryPolicy: { initialInterval: 50, maxInterval: 1_000 },
    },
  })
