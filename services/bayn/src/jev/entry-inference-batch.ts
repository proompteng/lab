import { JevEvaluationStore, type JevDispatch } from './evaluation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { Cause, Clock, Deferred, Effect, Exit, Redacted, Result, Schema, Semaphore } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import { JevClient, type JevError } from './client'
import { decodeJevResponse, isVerifiedJevResponse, JevFailure, JevResponseSchema } from './contract'
import {
  deriveEntryHandoffDisposition,
  EntryInferenceError,
  EntryInferenceJournal,
  type CurrentEntryHandoff,
  type EntryHandoff,
  type EntryInferenceClaim,
  type EntryInferenceCompletion,
  type EntryStageTransition,
} from './entry-inference'
import { logCommittedEntryHandoff } from './entry-inference-diagnostics'
import {
  attachTransitionVerifiedRequest,
  authenticateEntryInferenceCompletion,
  authenticateXenonV59EntryHandoff,
} from './entry-inference-evidence'
import { makeStagedTerminalReceipt, type StagedDispatchClaim, type StagedTerminalReceipt } from './staged-checkpoint'

type PreparedEntry = Effect.Success<JevDispatch['consume']>
type Work = PreparedEntry & {
  terminal: StagedTerminalReceipt | null
  terminalCommitted: boolean
  completion: EntryInferenceCompletion | null
}

export interface EntryInferenceEvaluationOptions {
  /**
   * Internal execution budget for an enclosing unbound entry admission.
   * This is deliberately not part of the persisted request or claim contract.
   */
  readonly admissionDeadlineAt?: number
  /**
   * Optional cap on simultaneous provider network calls (`client.evaluate`).
   * Intentionally NEVER applied to the outer Stage-1 worker loop or `flushGate` barrier
   * so deferred non-READY handoffs can never deadlock waiting on queued workers.
   */
  readonly maxConcurrentProviderDispatches?: number
}

const effectiveDeadlineAt = (requestExpiresAt: string, admissionDeadlineAt?: number) => {
  const expiresAtMs = parseUtcMillis(requestExpiresAt)
  if (expiresAtMs === undefined) return Number.NaN
  return Math.min(expiresAtMs, admissionDeadlineAt ?? expiresAtMs)
}

const decodeRejectedResponseUsage = Schema.decodeUnknownResult(
  Schema.Struct({ model: JevResponseSchema.fields.model, usage: JevResponseSchema.fields.usage }),
)

const parallel = <A, B, E, R>(values: readonly A[], run: (value: A) => Effect.Effect<B, E, R>) =>
  Effect.gen(function* () {
    // Settle the bounded provider calls before propagating an error, retaining every paid response.
    const exits = yield* Effect.forEach(values, (value) => Effect.exit(run(value)), {
      concurrency: Math.max(1, values.length),
    })
    const results: B[] = []
    for (const exit of exits) {
      if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause)
      results.push(exit.value)
    }
    return results
  })

const visual = (
  work: Work,
  claim: StagedDispatchClaim,
  request: NonNullable<PreparedEntry['visualRequest']>,
  options: EntryInferenceEvaluationOptions,
  providerPermit: Semaphore.Semaphore | null,
) =>
  Effect.gen(function* () {
    const checkedAt = yield* Clock.currentTimeMillis
    const expires = parseUtcMillis(work.claim.expiresAt)
    const claimedAtMs = parseUtcMillis(claim.claimedAt)
    const deadlineAt = effectiveDeadlineAt(work.claim.expiresAt, options.admissionDeadlineAt)
    if (expires === undefined || !Number.isFinite(deadlineAt) || claimedAtMs === undefined || checkedAt < claimedAtMs)
      return yield* new EntryInferenceError({
        category: 'DEADLINE',
        message: 'Entry inference clock regressed after admission',
      })
    const notDispatched = (at: number) =>
      Effect.gen(function* () {
        const terminal = yield* Effect.fromResult(
          makeStagedTerminalReceipt({
            schemaVersion: 'bayn.staged-terminal-receipt.v2',
            stage: claim.stage,
            requestId: claim.requestId,
            claimHash: claim.claimHash,
            recordedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
            outcome: {
              status: 'NOT_DISPATCHED',
              reason: deadlineAt < expires ? 'ADMISSION_EXPIRY' : 'ORIGINAL_EXPIRY',
              deadlineAt: utcInstantFromEpochMillis(deadlineAt),
              checkedAt: utcInstantFromEpochMillis(at),
            },
          }),
        )
        work.terminal = terminal
        return terminal
      })
    let outcome: Extract<
      StagedTerminalReceipt,
      { readonly schemaVersion: 'bayn.staged-terminal-receipt.v1' }
    >['outcome']
    if (checkedAt >= deadlineAt) return yield* notDispatched(checkedAt)
    const client = yield* JevClient
    const runVisualCall = () =>
      Effect.gen(function* () {
        // Re-read the clock immediately before every provider dispatch. The store
        // admission or semaphore wait may have yielded long enough to cross the enclosing lease.
        const dispatchAt = yield* Clock.currentTimeMillis
        if (dispatchAt >= deadlineAt) return { skippedAt: dispatchAt } as const
        const response = yield* client.evaluate(request.request, deadlineAt - dispatchAt).pipe(
          Effect.timeoutOrElse({
            duration: deadlineAt - dispatchAt,
            orElse: () =>
              Effect.fail(
                new EntryInferenceError({
                  category: 'DEADLINE',
                  message:
                    deadlineAt < expires
                      ? 'Entry admission expired during visual inference'
                      : 'Original evidence window expired during visual inference',
                }),
              ),
          }),
          Effect.result,
        )
        return { dispatchAt, response } as const
      })
    const visualAttempt =
      providerPermit === null ? yield* runVisualCall() : yield* providerPermit.withPermit(runVisualCall())
    if ('skippedAt' in visualAttempt) return yield* notDispatched(visualAttempt.skippedAt)
    const { dispatchAt, response } = visualAttempt
    const returnedAt = yield* Clock.currentTimeMillis
    if (Result.isFailure(response)) {
      const failure = response.failure
      outcome = {
        status: 'FAILED',
        failure:
          failure instanceof EntryInferenceError
            ? { category: 'DEADLINE', httpStatus: null, responseHash: null, usage: null }
            : {
                category:
                  failure.failure === JevFailure.Timeout
                    ? 'DEADLINE'
                    : failure.failure === JevFailure.NotDispatched
                      ? 'REQUEST'
                      : failure.failure,
                httpStatus: failure.status ?? null,
                ...(failure.requestHash === request.requestHash && failure.providerDiagnostics !== undefined
                  ? { providerDiagnostics: failure.providerDiagnostics }
                  : {}),
                responseHash: failure.requestHash === request.requestHash ? (failure.responseHash ?? null) : null,
                usage:
                  failure.requestHash === request.requestHash && failure.rejectedResponse !== undefined
                    ? (() => {
                        const decoded = decodeRejectedResponseUsage(Redacted.value(failure.rejectedResponse))
                        return Result.isSuccess(decoded) ? decoded.success.usage : null
                      })()
                    : null,
              },
      }
    } else {
      const received = response.success
      const responseHash = yield* Effect.fromResult(canonicalHashV1Result(received.response))
      const receivedStartedAtMs = parseUtcMillis(received.startedAt)
      const receivedCompletedAtMs = parseUtcMillis(received.completedAt)
      if (
        received.requestHash !== request.requestHash ||
        received.responseHash !== responseHash ||
        receivedStartedAtMs === undefined ||
        receivedCompletedAtMs === undefined ||
        receivedStartedAtMs < dispatchAt ||
        received.completedAt < received.startedAt ||
        receivedCompletedAtMs > returnedAt
      )
        return yield* new EntryInferenceError({
          category: 'INPUT',
          message: 'Visual response does not match its dispatch claim',
        })
      else if (returnedAt >= deadlineAt)
        outcome = {
          status: 'FAILED',
          failure: {
            category: 'DEADLINE',
            httpStatus: null,
            responseHash: received.responseHash,
            usage: received.response.usage,
          },
        }
      else outcome = { status: 'RECEIVED', inference: received }
    }
    const terminal = yield* Effect.fromResult(
      makeStagedTerminalReceipt({
        schemaVersion: 'bayn.staged-terminal-receipt.v1',
        stage: claim.stage,
        requestId: claim.requestId,
        claimHash: claim.claimHash,
        recordedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
        outcome,
      }),
    )
    work.terminal = terminal
    return terminal
  })

const handoff = (
  work: Work,
  terminal: Extract<StagedTerminalReceipt, { readonly schemaVersion: 'bayn.staged-terminal-receipt.v1' }> | null,
) =>
  Effect.gen(function* () {
    const singleStagePrepared = work.xenonPrepared ?? work.installedSetupPrepared
    if (singleStagePrepared !== null) {
      const material = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: work.claim.requestId,
        inputHash: work.prepared.requestHash,
        visualRequestHash: singleStagePrepared.chartHash,
        recordedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
        disposition: {
          status: 'READY' as const,
          jevRequest: singleStagePrepared.jevRequest,
          jevRequestHash: singleStagePrepared.jevRequestHash,
        },
      }
      const sealed = { ...material, handoffHash: yield* Effect.fromResult(canonicalHashV1Result(material)) }
      return authenticateXenonV59EntryHandoff(work.claim, work.prepared.requestHash, sealed, work.claim.servingPolicy)
    }
    let disposition: CurrentEntryHandoff['disposition']
    if (terminal === null) disposition = { status: 'SOURCE_INFEASIBLE' }
    else if (terminal.outcome.status === 'FAILED')
      disposition = { status: 'VISUAL_FAILED', failure: terminal.outcome.failure }
    else {
      const derived = deriveEntryHandoffDisposition(
        { input: work.prepared.input, chart: work.chart!, visualRequest: work.visualRequest! },
        terminal.outcome.inference,
      )
      disposition = Result.isSuccess(derived)
        ? derived.success
        : {
            status: 'PREPARATION_FAILED',
            visual: terminal.outcome.inference,
            reason: 'DERIVATION_CONTRACT',
          }
    }
    const material = {
      schemaVersion: 'bayn.entry-handoff.v5' as const,
      requestId: work.claim.requestId,
      inputHash: work.prepared.requestHash,
      visualRequestHash: work.visualRequest!.requestHash,
      recordedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
      disposition,
    }
    return { ...material, handoffHash: yield* Effect.fromResult(canonicalHashV1Result(material)) }
  })

export const evaluateClaimedEntryInferences = (
  dispatches: readonly JevDispatch[],
  options: EntryInferenceEvaluationOptions = {},
) =>
  Effect.gen(function* () {
    if (
      options.maxConcurrentProviderDispatches !== undefined &&
      (!Number.isInteger(options.maxConcurrentProviderDispatches) || options.maxConcurrentProviderDispatches <= 0)
    ) {
      return yield* new EntryInferenceError({
        category: 'INPUT',
        message: 'maxConcurrentProviderDispatches must be a positive integer',
      })
    }
    const providerPermit =
      options.maxConcurrentProviderDispatches === undefined
        ? null
        : yield* Semaphore.make(options.maxConcurrentProviderDispatches)
    const journal = yield* EntryInferenceJournal
    const work: Work[] = yield* Effect.forEach(dispatches, (dispatch) =>
      Effect.map(dispatch.consume, (prepared) => ({
        ...prepared,
        completion: null,
        terminal: null,
        terminalCommitted: false,
      })),
    )
    const workByRequestId = new Map(work.map((entry) => [entry.claim.requestId, entry]))
    const commit = (transitions: readonly EntryStageTransition[]) =>
      Effect.gen(function* () {
        if (transitions.length === 0) return
        const admissions = yield* journal.recordTransitions(transitions)
        const admissionsByRequestId = new Map(admissions.map((entry) => [entry.requestId, entry]))
        // Record every durably committed terminal BEFORE checking dispatchAllowed so onExit
        // never attempts to double-commit terminals from an already-committed batch.
        for (const transition of transitions) {
          if (transition.terminal !== null) {
            const owner = workByRequestId.get(transition.terminal.requestId)
            if (owner !== undefined) owner.terminalCommitted = true
          }
        }
        for (const transition of transitions) {
          const requestId =
            transition.terminal === null ? transition.successor.handoff.requestId : transition.terminal.requestId
          if (admissionsByRequestId.get(requestId)?.dispatchAllowed !== true)
            return yield* new EntryInferenceError({
              category: 'EXISTING_HANDOFF',
              message: 'An existing stage admission cannot be dispatched again',
            })
        }
        // Only newly admitted, durably committed handoffs are logged. Replays retain
        // the existing refusal above; handoffHash permits downstream deduplication.
        for (const transition of transitions) {
          if (transition.successor.kind !== 'HANDOFF') continue
          const committed = transition.successor.handoff
          const owner = workByRequestId.get(committed.requestId)
          if (owner !== undefined)
            yield* logCommittedEntryHandoff(owner.request.cycleId, committed, owner.sourceFeasibility)
        }
      })
    const pending: {
      readonly transition: EntryStageTransition
      readonly completed: Deferred.Deferred<void, Effect.Error<ReturnType<typeof commit>>>
    }[] = []
    const commitReady = (transition: EntryStageTransition) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const completed = yield* Deferred.make<void, Effect.Error<ReturnType<typeof commit>>>()
          pending.push({ transition, completed })
          if (pending.length === 1) {
            // Coalesce ready charts for one round trip; later charts can commit independently of this batch.
            yield* Effect.yieldNow
            const ready = pending.splice(0)
            const result = yield* Effect.exit(commit(ready.map((entry) => entry.transition)))
            yield* Effect.forEach(ready, (entry) => Deferred.done(entry.completed, result), { discard: true })
          }
          yield* Deferred.await(completed)
        }),
      )
    const deferredNonReady: {
      readonly transition: EntryStageTransition
      readonly completed: Deferred.Deferred<void, Effect.Error<ReturnType<typeof commit>>>
    }[] = []
    const flushGate = yield* Deferred.make<void>()
    let remainingStage1 = work.length
    let activeReadyCommits = 0
    let nonReadyFlushing = false
    const maybeOpenFlushGate = () => {
      if (remainingStage1 === 0 && activeReadyCommits === 0) Deferred.doneUnsafe(flushGate, Exit.void)
    }
    const commitDeferredNonReady = (transition: EntryStageTransition, markStage1Done: () => void) =>
      Effect.gen(function* () {
        const completed = yield* Deferred.make<void, Effect.Error<ReturnType<typeof commit>>>()
        const queued = { transition, completed }
        deferredNonReady.push(queued)
        markStage1Done()
        // Wait until all Stage-1 derivations and active READY commits finish so
        // non-READY transitions coalesce into one journal tx without delaying Stage-2.
        yield* Deferred.await(flushGate).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              const index = deferredNonReady.indexOf(queued)
              if (index >= 0) deferredNonReady.splice(index, 1)
            }),
          ),
        )
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (!nonReadyFlushing) {
              nonReadyFlushing = true
              const batch = deferredNonReady.splice(0)
              if (batch.length > 0) {
                const result = yield* Effect.exit(commit(batch.map((entry) => entry.transition)))
                yield* Effect.forEach(batch, (entry) => Deferred.done(entry.completed, result), { discard: true })
              }
            }
            yield* Deferred.await(completed)
          }),
        )
      })
    return yield* Effect.gen(function* () {
      yield* parallel(work, (entry) =>
        Effect.gen(function* () {
          let stage1Marked = false
          const markStage1Done = () => {
            if (stage1Marked) return
            stage1Marked = true
            remainingStage1--
            maybeOpenFlushGate()
          }
          const ready = yield* Effect.gen(function* () {
            const terminal =
              entry.visualClaim === null || entry.visualRequest === null
                ? null
                : yield* visual(entry, entry.visualClaim, entry.visualRequest, options, providerPermit)
            if (terminal?.schemaVersion === 'bayn.staged-terminal-receipt.v2') {
              const committed = yield* journal.recordTransitions([{ terminal, successor: { kind: 'NONE' } }])
              if (committed.length !== 1 || committed[0]?.requestId !== terminal.requestId)
                return yield* new EntryInferenceError({
                  category: 'INPUT',
                  message: 'Visual non-dispatch terminal was not durably acknowledged',
                })
              entry.terminalCommitted = true
              return yield* new EntryInferenceError({
                category: 'DEADLINE',
                message:
                  terminal.outcome.reason === 'ADMISSION_EXPIRY'
                    ? 'Entry admission expired before visual dispatch'
                    : 'Original evidence window expired before visual dispatch',
              })
            }
            return { terminal, handoff: yield* handoff(entry, terminal) }
          }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Effect.sync(markStage1Done) : Effect.void)))
          const transition: EntryStageTransition = attachTransitionVerifiedRequest(
            {
              terminal: ready.terminal,
              successor: { kind: 'HANDOFF', handoff: ready.handoff },
            },
            entry.request,
          )
          if (ready.handoff.disposition.status === 'READY') {
            yield* Effect.acquireUseRelease(
              Effect.sync(() => {
                activeReadyCommits++
                markStage1Done()
              }),
              () => commitReady(transition),
              () =>
                Effect.sync(() => {
                  activeReadyCommits--
                  maybeOpenFlushGate()
                }),
            )
          } else {
            yield* commitDeferredNonReady(transition, markStage1Done)
          }
          const completed = yield* evaluateHandedOffEntry(entry.claim, ready.handoff, options, providerPermit)
          entry.completion = authenticateEntryInferenceCompletion(
            {
              requestId: entry.claim.requestId,
              observedAt: entry.claim.observedAt,
              expiresAt: entry.claim.expiresAt,
              inputHash: entry.prepared.requestHash,
            },
            completed,
            entry.claim.servingPolicy,
          )
        }),
      )
      return yield* Effect.forEach(work, (entry) =>
        entry.completion === null
          ? Effect.fail(
              new EntryInferenceError({
                category: 'INPUT',
                message: 'Committed handoffs do not cover the admitted batch',
              }),
            )
          : Effect.succeed(entry.completion),
      )
    }).pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void
        const uncommitted = work.flatMap((entry) =>
          entry.terminal === null || entry.terminalCommitted ? [] : [entry.terminal],
        )
        return Effect.gen(function* () {
          // Independent evidence sinks must both be attempted, even when the
          // terminal journal is unavailable. Retain every failure in the cause.
          const terminalExit = yield* Effect.exit(
            uncommitted.length > 0
              ? journal.recordTransitions(
                  uncommitted.map((terminal) => ({ terminal, successor: { kind: 'NONE' as const } })),
                )
              : Effect.void,
          )
          const receiptsExit = yield* Effect.gen(function* () {
            const records = yield* Effect.forEach(
              work.filter((entry) => entry.completion !== null),
              (entry) =>
                Effect.gen(function* () {
                  const completion = entry.completion
                  if (completion === null)
                    return yield* new EntryInferenceError({
                      category: 'INPUT',
                      message: 'Retained completion disappeared',
                    })
                  const receipt = yield* Effect.fromResult(
                    makeJevEvaluationReceipt(
                      entry.request,
                      {
                        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
                        requestId: entry.request.requestId,
                        startedAt: entry.claim.claimedAt,
                        completedAt: completion.completedAt,
                        outcome: { status: JevOutcome.Completed, completion },
                      },
                      entry.claim.servingPolicy,
                    ),
                  )
                  return { request: entry.request, receipt }
                }),
            )
            if (records.length > 0) yield* (yield* JevEvaluationStore).recordAll(records)
          }).pipe(Effect.exit)
          if (Exit.isFailure(terminalExit) && Exit.isFailure(receiptsExit))
            return yield* Effect.failCause(Cause.combine(terminalExit.cause, receiptsExit.cause))
          if (Exit.isFailure(terminalExit)) return yield* Effect.failCause(terminalExit.cause)
          if (Exit.isFailure(receiptsExit)) return yield* Effect.failCause(receiptsExit.cause)
        })
      }),
    )
  })

const rejectedJevUsage = (error: JevError, expectedRequestHash: string) => {
  if (
    error.requestHash !== expectedRequestHash ||
    error.rejectedResponse === undefined ||
    error.responseHash === undefined
  )
    return null
  const raw = Redacted.value(error.rejectedResponse)
  const hash = canonicalHashV1Result(raw)
  const metering = decodeRejectedResponseUsage(raw)
  return Result.isSuccess(hash) && hash.success === error.responseHash && Result.isSuccess(metering)
    ? metering.success.usage
    : null
}

const evaluateHandedOffEntry = (
  claim: EntryInferenceClaim,
  handoff: EntryHandoff,
  options: EntryInferenceEvaluationOptions,
  providerPermit: Semaphore.Semaphore | null,
) =>
  Effect.gen(function* () {
    const expires = parseUtcMillis(claim.expiresAt)
    const deadlineAt = effectiveDeadlineAt(claim.expiresAt, options.admissionDeadlineAt)
    const omitJev = claim.input.schemaVersion === 'bayn.entry-ablation-input.v1'
    const disposition = handoff.disposition
    const completed = (jev: EntryInferenceCompletion['jev']) =>
      Effect.map(
        Clock.currentTimeMillis,
        (at): EntryInferenceCompletion => ({ handoff, completedAt: utcInstantFromEpochMillis(at), jev }),
      )
    if (disposition.status !== 'READY') return yield* completed({ status: 'NOT_REQUESTED' })
    const jevNow = yield* Clock.currentTimeMillis
    const recordedAtMs = parseUtcMillis(handoff.recordedAt)
    if (expires === undefined || !Number.isFinite(deadlineAt) || recordedAtMs === undefined || jevNow < recordedAtMs)
      return yield* new EntryInferenceError({
        category: 'DEADLINE',
        message: 'Entry inference clock regressed after the committed provider handoff',
      })
    if (omitJev) return yield* completed({ status: 'OMITTED_BY_POLICY' })
    if (jevNow >= expires) return yield* completed({ status: 'NOT_DISPATCHED' })
    if (jevNow >= deadlineAt)
      return yield* new EntryInferenceError({
        category: 'DEADLINE',
        message: 'Entry admission expired before Jev dispatch',
      })
    const client = yield* JevClient
    const runJevCall = () =>
      Effect.gen(function* () {
        // Re-read the clock immediately before every provider dispatch. The
        // handoff commit or semaphore wait may have crossed the enclosing lease.
        const dispatchAt = yield* Clock.currentTimeMillis
        if (dispatchAt >= expires) return { status: 'NOT_DISPATCHED' as const }
        if (dispatchAt >= deadlineAt)
          return yield* new EntryInferenceError({
            category: 'DEADLINE',
            message: 'Entry admission expired before Jev dispatch',
          })
        const inference = yield* client.evaluate(disposition.jevRequest, deadlineAt - dispatchAt).pipe(
          Effect.timeoutOrElse({
            duration: deadlineAt - dispatchAt,
            orElse: () =>
              Effect.fail(
                new EntryInferenceError({
                  category: 'DEADLINE',
                  message:
                    deadlineAt < expires
                      ? 'Entry admission expired during Jev inference'
                      : 'Original evidence window expired during Jev inference',
                }),
              ),
          }),
          Effect.result,
        )
        return { status: 'ATTEMPTED' as const, dispatchAt, inference }
      })
    const jevAttempt = providerPermit === null ? yield* runJevCall() : yield* providerPermit.withPermit(runJevCall())
    if (jevAttempt.status === 'NOT_DISPATCHED') return yield* completed({ status: 'NOT_DISPATCHED' })
    const { dispatchAt, inference } = jevAttempt
    if (Result.isFailure(inference)) {
      const failure = inference.failure
      return yield* completed({
        status: 'FAILED',
        failure: failure instanceof EntryInferenceError ? JevFailure.Timeout : failure.failure,
        httpStatus: failure instanceof EntryInferenceError ? null : (failure.status ?? null),
        responseHash: failure instanceof EntryInferenceError ? null : (failure.responseHash ?? null),
        usage: failure instanceof EntryInferenceError ? null : rejectedJevUsage(failure, disposition.jevRequestHash),
        ...(failure instanceof EntryInferenceError ||
        failure.requestHash !== disposition.jevRequestHash ||
        failure.providerDiagnostics === undefined
          ? {}
          : { providerDiagnostics: failure.providerDiagnostics }),
      })
    }
    const received = inference.success
    const bound = received.requestHash === disposition.jevRequestHash
    const alreadyVerified =
      bound && isVerifiedJevResponse(disposition.jevRequestHash, received.responseHash, received.response)
    const responseHash = alreadyVerified
      ? Result.succeed(received.responseHash)
      : canonicalHashV1Result(received.response)
    const returnedAt = yield* Clock.currentTimeMillis
    const receivedStartedAtMs = parseUtcMillis(received.startedAt)
    const receivedCompletedAtMs = parseUtcMillis(received.completedAt)
    if (
      !bound ||
      Result.isFailure(responseHash) ||
      responseHash.success !== received.responseHash ||
      (!alreadyVerified && Result.isFailure(decodeJevResponse(disposition.jevRequest, received.response))) ||
      receivedStartedAtMs === undefined ||
      receivedCompletedAtMs === undefined ||
      receivedStartedAtMs < dispatchAt ||
      received.completedAt < received.startedAt ||
      receivedCompletedAtMs > returnedAt
    )
      return yield* completed({
        status: 'FAILED',
        failure: JevFailure.Response,
        httpStatus: 200,
        responseHash: Result.isSuccess(responseHash) ? responseHash.success : null,
        usage: bound ? received.response.usage : null,
      })
    if (returnedAt >= deadlineAt)
      return yield* completed({
        status: 'FAILED',
        failure: JevFailure.Timeout,
        httpStatus: 200,
        responseHash: received.responseHash,
        usage: received.response.usage,
      })
    return yield* completed({ status: 'RECEIVED', inference: received })
  })
