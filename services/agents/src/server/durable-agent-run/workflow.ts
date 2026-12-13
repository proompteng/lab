import * as restate from '@restatedev/restate-sdk'

import {
  AGENT_RUN_EXECUTION_INPUT_JSON_SCHEMA,
  AGENT_RUN_EXECUTION_RESULT_JSON_SCHEMA,
  AGENT_RUN_EXECUTION_WORKFLOW_NAME,
  AGENT_RUN_RECONCILE_RESULT_JSON_SCHEMA,
  AGENT_RUN_WAKE_SIGNAL_INPUT_JSON_SCHEMA,
  AGENT_RUN_WAKE_SIGNAL_RESULT_JSON_SCHEMA,
  AgentRunAmbiguousStartError,
  AgentRunContractValidationError,
  AgentRunTerminalError,
  agentRunLaunchIdempotencyKey,
  agentRunReconcileStepKey,
  agentRunWakePromiseName,
  clampAgentRunWaitDelayMs,
  parseAgentRunExecutionInput,
  parseAgentRunExecutionResult,
  parseAgentRunReconcileResult,
  parseAgentRunWakeSignalInput,
  resolveAgentRunExecutionConfig,
  sanitizeTerminalMessage,
  validateAgentRunUid,
  validateWorkflowKeyMatchesInput,
  type AgentRunExecutionDependencies,
  type AgentRunExecutionInput,
  type AgentRunExecutionResult,
  type AgentRunReconcileOperation,
  type AgentRunReconcileRequest,
  type AgentRunReconcileResult,
  type AgentRunWakeSignalInput,
  type AgentRunWakeSignalResult,
  type AgentRunWakeSource,
  type ResolvedAgentRunExecutionConfig,
} from './contract'

export const WAIT_EPOCH_STATE_KEY = 'waitEpoch' as const
export const FINISHED_WAIT_EPOCH = -1 as const
const WAKE_SIGNAL_VALUE = 1 as const

type AgentRunWorkflowState = {
  readonly [WAIT_EPOCH_STATE_KEY]: number
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const createValidatedJsonSerde = <T>(options: {
  readonly jsonSchema: object
  readonly parse: (value: unknown) => T
  readonly allowEmptyInput?: boolean
}): restate.Serde<T> => ({
  contentType: 'application/json',
  jsonSchema: options.jsonSchema,
  serialize: (value: T): Uint8Array => {
    const validated = options.parse(value)
    return textEncoder.encode(JSON.stringify(validated))
  },
  deserialize: (data: Uint8Array): T => {
    if (data.length === 0) {
      if (options.allowEmptyInput) {
        return options.parse(undefined)
      }
      throw new AgentRunContractValidationError('Expected non-empty JSON payload', {
        errorCode: 400,
        reason: 'EmptyPayload',
      })
    }
    const decoded: unknown = JSON.parse(textDecoder.decode(data))
    return options.parse(decoded)
  },
})

const parseWakeSignalValue = (raw: unknown): number => {
  if (raw !== WAKE_SIGNAL_VALUE) {
    throw new AgentRunContractValidationError('AgentRun wake signal value must equal 1', {
      errorCode: 500,
      reason: 'InvalidWakeValue',
    })
  }
  return WAKE_SIGNAL_VALUE
}

const parseWaitEpochState = (raw: unknown): number => {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < FINISHED_WAIT_EPOCH) {
    throw new AgentRunContractValidationError('AgentRun wait epoch state must be an integer >= -1', {
      errorCode: 500,
      reason: 'InvalidWaitEpochState',
    })
  }
  return raw
}

const parseWakeSignalResult = (raw: unknown): AgentRunWakeSignalResult => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new AgentRunContractValidationError('AgentRun wake result must be a plain object', {
      errorCode: 500,
      reason: 'InvalidWakeResult',
    })
  }
  const record = raw as Record<string, unknown>
  if (record.woken === true) {
    if (typeof record.epoch !== 'number' || !Number.isInteger(record.epoch) || record.epoch < 0) {
      throw new AgentRunContractValidationError('AgentRun wake result epoch must be a non-negative integer', {
        errorCode: 500,
        reason: 'InvalidWakeResult',
      })
    }
    return { woken: true, epoch: record.epoch }
  }
  if (
    record.woken === false &&
    (record.reason === 'not_started' || record.reason === 'finished' || record.reason === 'already_woken')
  ) {
    if (
      record.epoch !== undefined &&
      (typeof record.epoch !== 'number' || !Number.isInteger(record.epoch) || record.epoch < 0)
    ) {
      throw new AgentRunContractValidationError('AgentRun wake result epoch must be a non-negative integer', {
        errorCode: 500,
        reason: 'InvalidWakeResult',
      })
    }
    return {
      woken: false,
      reason: record.reason,
      ...(record.epoch === undefined ? {} : { epoch: record.epoch }),
    }
  }
  throw new AgentRunContractValidationError('AgentRun wake result is invalid', {
    errorCode: 500,
    reason: 'InvalidWakeResult',
  })
}

const executionInputSerde = createValidatedJsonSerde<AgentRunExecutionInput>({
  jsonSchema: AGENT_RUN_EXECUTION_INPUT_JSON_SCHEMA,
  parse: parseAgentRunExecutionInput,
})

const executionResultSerde = createValidatedJsonSerde<AgentRunExecutionResult>({
  jsonSchema: AGENT_RUN_EXECUTION_RESULT_JSON_SCHEMA,
  parse: parseAgentRunExecutionResult,
})

const reconcileResultSerde = createValidatedJsonSerde<AgentRunReconcileResult>({
  jsonSchema: AGENT_RUN_RECONCILE_RESULT_JSON_SCHEMA,
  parse: parseAgentRunReconcileResult,
})

const wakeSignalInputSerde = createValidatedJsonSerde<AgentRunWakeSignalInput>({
  jsonSchema: AGENT_RUN_WAKE_SIGNAL_INPUT_JSON_SCHEMA,
  parse: parseAgentRunWakeSignalInput,
  allowEmptyInput: true,
})

const wakeSignalResultSerde = createValidatedJsonSerde<AgentRunWakeSignalResult>({
  jsonSchema: AGENT_RUN_WAKE_SIGNAL_RESULT_JSON_SCHEMA,
  parse: parseWakeSignalResult,
})

const wakeSignalValueSerde = createValidatedJsonSerde<number>({
  jsonSchema: { const: WAKE_SIGNAL_VALUE },
  parse: parseWakeSignalValue,
})

const waitEpochStateSerde = createValidatedJsonSerde<number>({
  jsonSchema: { type: 'integer', minimum: FINISHED_WAIT_EPOCH },
  parse: parseWaitEpochState,
})

const toDurationMillis = (duration: restate.Duration | number): number => {
  if (typeof duration === 'number') return duration
  return (
    (duration.milliseconds ?? 0) +
    (duration.seconds ?? 0) * 1_000 +
    (duration.minutes ?? 0) * 60_000 +
    (duration.hours ?? 0) * 3_600_000 +
    (duration.days ?? 0) * 86_400_000
  )
}

const toTerminalError = (error: unknown): restate.TerminalError | undefined => {
  if (error instanceof restate.TerminalError) return error
  if (error instanceof AgentRunContractValidationError) {
    return new restate.TerminalError(error.message, {
      errorCode: error.errorCode,
      metadata: { reason: error.reason },
    })
  }
  if (error instanceof AgentRunTerminalError) {
    return new restate.TerminalError(sanitizeTerminalMessage(error.message, 'AgentRun execution failed terminally'), {
      errorCode: error.errorCode,
      ...(error.reason === undefined ? {} : { metadata: { reason: error.reason } }),
    })
  }
  return undefined
}

const parseValidatedRunIdentity = (workflowKey: unknown, rawInput: unknown): AgentRunExecutionInput => {
  try {
    validateAgentRunUid(workflowKey, 'AgentRunExecution workflow key')
    const input = parseAgentRunExecutionInput(rawInput)
    validateWorkflowKeyMatchesInput(workflowKey, input)
    return input
  } catch (error) {
    throw (
      toTerminalError(error) ??
      new restate.TerminalError('AgentRunExecution identity validation failed', { errorCode: 400 })
    )
  }
}

const parseDecisionOrTerminal = (candidate: unknown): AgentRunReconcileResult => {
  try {
    return parseAgentRunReconcileResult(candidate)
  } catch (error) {
    throw (
      toTerminalError(error) ??
      new restate.TerminalError('AgentRun reconciler returned an invalid result', { errorCode: 500 })
    )
  }
}

const executeReconcileStep = async (
  reconcile: AgentRunReconcileOperation,
  request: AgentRunReconcileRequest,
  config: ResolvedAgentRunExecutionConfig,
): Promise<AgentRunReconcileResult> => {
  let rawResult: unknown
  try {
    rawResult = await reconcile(request)
  } catch (error) {
    if (error instanceof AgentRunAmbiguousStartError) {
      return {
        outcome: 'wait',
        delayMs: clampAgentRunWaitDelayMs(error.retryAfterMs ?? config.ambiguousStartDelayMs, config),
        reason: error.reason,
        ambiguousStart: true,
      }
    }
    const terminalError = toTerminalError(error)
    if (terminalError !== undefined) {
      throw terminalError
    }
    if (error instanceof restate.PauseError) {
      throw error
    }
    if (error instanceof restate.RetryableError) {
      const requestedMs = error.retryAfter === undefined ? undefined : toDurationMillis(error.retryAfter)
      if (requestedMs !== undefined) {
        const clampedMs = Math.min(
          config.maxWaitDelayMs,
          Math.max(
            config.reconcileRetryPolicy.initialRetryIntervalMs,
            Math.trunc(Number.isFinite(requestedMs) ? requestedMs : 0),
          ),
        )
        if (clampedMs !== requestedMs) {
          throw new restate.RetryableError(
            sanitizeTerminalMessage(error.message, 'AgentRun reconcile retryable error'),
            {
              errorCode: error.code,
              retryAfter: clampedMs,
              cause: error,
            },
          )
        }
      }
      throw error
    }
    throw error
  }

  return parseDecisionOrTerminal(rawResult)
}

const raceRestatePromises = <const T extends readonly restate.RestatePromise<unknown>[]>(
  promises: T,
): Promise<Awaited<T[number]>> =>
  promises.every((promise) => restate.isRestatePromise(promise))
    ? restate.RestatePromise.race(promises)
    : Promise.race(promises)

const reconcileRunName = (step: number): string => `reconcile:${step}`
const sleepTimerName = (step: number): string => `wait:${step}`
const signalDebounceTimerName = (step: number): string => `signal-debounce:${step}`

/**
 * Factory creating the provider-neutral Restate workflow (`AgentRunExecution`) for durable AgentRun execution.
 *
 * - Workflow key: immutable Kubernetes AgentRun UID (`metadata.uid`).
 * - Workflow input: strictly `{ namespace, name, uid }` strings.
 * - One typed `ctx.run` side effect per logical reconcile step.
 * - Durable timer wait raced against a wake signal (`wake` shared handler) with a server-ordered
 *   `SetState` + `PeekPromise` barrier to avoid lost wakeups while coalescing noisy event bursts.
 */
export const createAgentRunExecution = (deps: AgentRunExecutionDependencies) => {
  if (typeof deps?.reconcile !== 'function') {
    throw new AgentRunContractValidationError('createAgentRunExecution requires a reconcile function', {
      errorCode: 400,
      reason: 'InvalidConfiguration',
    })
  }

  const config = resolveAgentRunExecutionConfig(deps.options)

  const reconcileRunOptions: restate.RunOptions<AgentRunReconcileResult> = {
    serde: reconcileResultSerde,
    initialRetryInterval: config.reconcileRetryPolicy.initialRetryIntervalMs,
    maxRetryInterval: config.reconcileRetryPolicy.maxRetryIntervalMs,
    retryIntervalFactor: config.reconcileRetryPolicy.retryIntervalFactor,
    ...(config.reconcileRetryPolicy.maxRetryAttempts === undefined
      ? {}
      : { maxRetryAttempts: config.reconcileRetryPolicy.maxRetryAttempts }),
    ...(config.reconcileRetryPolicy.maxRetryDurationMs === undefined
      ? {}
      : { maxRetryDuration: config.reconcileRetryPolicy.maxRetryDurationMs }),
  }

  const workflowOptions: restate.WorkflowOptions = {
    enableLazyState: false,
    inactivityTimeout: config.inactivityTimeoutMs,
    abortTimeout: config.abortTimeoutMs,
    workflowRetention: config.workflowRetentionMs,
    retryPolicy: {
      initialInterval: config.reconcileRetryPolicy.initialRetryIntervalMs,
      maxInterval: config.reconcileRetryPolicy.maxRetryIntervalMs,
      exponentiationFactor: config.reconcileRetryPolicy.retryIntervalFactor,
    },
    asTerminalError: toTerminalError,
    ...(config.ingressPrivate === undefined ? {} : { ingressPrivate: config.ingressPrivate }),
    ...(config.hooks.length > 0 ? { hooks: [...config.hooks] } : {}),
  }

  return restate.workflow({
    name: AGENT_RUN_EXECUTION_WORKFLOW_NAME,
    options: workflowOptions,
    handlers: {
      run: restate.handlers.workflow.workflow(
        {
          input: executionInputSerde,
          output: executionResultSerde,
          enableLazyState: false,
        },
        async (
          ctx: restate.WorkflowContext<AgentRunWorkflowState>,
          rawInput: AgentRunExecutionInput,
        ): Promise<AgentRunExecutionResult> => {
          const run = parseValidatedRunIdentity(ctx.key, rawInput)
          const launchIdempotencyKey = agentRunLaunchIdempotencyKey(run.uid)

          let previousStartAmbiguous = false
          let wakeSource: AgentRunWakeSource = 'initial'
          let consecutiveSignalWakes = 0

          try {
            for (let step = 0; step < config.maxReconcileSteps; step += 1) {
              const wakeName = agentRunWakePromiseName(step)
              ctx.set(WAIT_EPOCH_STATE_KEY, step, waitEpochStateSerde)
              // Server-ordered commit barrier: guarantees waitEpoch = step is visible to shared
              // `wake` handlers before `reconcile` reads external cluster state.
              const preExistingWake = await ctx.promise<number>(wakeName, wakeSignalValueSerde).peek()

              const stepKey = agentRunReconcileStepKey(run.uid, step)
              const decision = await ctx.run<AgentRunReconcileResult>(
                reconcileRunName(step),
                () =>
                  executeReconcileStep(
                    deps.reconcile,
                    {
                      run,
                      step,
                      idempotencyKey: launchIdempotencyKey,
                      stepKey,
                      previousStartAmbiguous,
                      wakeSource,
                      signal: ctx.request().attemptCompletedSignal,
                    },
                    config,
                  ),
                reconcileRunOptions,
              )

              const validated = parseDecisionOrTerminal(decision)

              if (validated.outcome === 'completed') {
                ctx.set(WAIT_EPOCH_STATE_KEY, FINISHED_WAIT_EPOCH, waitEpochStateSerde)
                return {
                  outcome: 'completed',
                  run,
                  phase: validated.phase,
                  steps: step + 1,
                  ...(validated.reason === undefined ? {} : { reason: validated.reason }),
                }
              }

              if (validated.outcome === 'stopped') {
                ctx.set(WAIT_EPOCH_STATE_KEY, FINISHED_WAIT_EPOCH, waitEpochStateSerde)
                return {
                  outcome: 'stopped',
                  run,
                  reason: validated.reason,
                  steps: step + 1,
                }
              }

              if (step + 1 >= config.maxReconcileSteps) {
                ctx.set(WAIT_EPOCH_STATE_KEY, FINISHED_WAIT_EPOCH, waitEpochStateSerde)
                throw new restate.TerminalError(
                  `AgentRunExecution exceeded maximum reconcile steps (${config.maxReconcileSteps})`,
                  { errorCode: 500, metadata: { reason: 'MaxReconcileStepsExceeded' } },
                )
              }

              previousStartAmbiguous = validated.ambiguousStart === true
              const boundedDelayMs = clampAgentRunWaitDelayMs(validated.delayMs, config)

              let nextWakeSource: AgentRunWakeSource
              if (preExistingWake !== undefined) {
                nextWakeSource = 'signal'
              } else {
                const wakePromise = ctx.promise<number>(wakeName, wakeSignalValueSerde).get()
                const sleepPromise = ctx.sleep(boundedDelayMs, sleepTimerName(step))
                await raceRestatePromises([wakePromise, sleepPromise])
                // RestatePromise.race does not append a winner-selection journal entry; on replay
                // both GetPromise and Sleep can already be completed in StartMessage. PeekPromise is
                // journaled, so reading it after the race keeps wakeSource and debounce 100% deterministic.
                const postRaceWake = await ctx.promise<number>(wakeName, wakeSignalValueSerde).peek()
                nextWakeSource = postRaceWake !== undefined ? 'signal' : 'timer'
              }

              if (nextWakeSource === 'signal') {
                consecutiveSignalWakes += 1
                if (consecutiveSignalWakes >= 2 && config.signalDebounceMs > 0) {
                  const debounceMs = Math.min(
                    boundedDelayMs,
                    config.maxSignalDebounceMs,
                    config.signalDebounceMs * 2 ** Math.min(consecutiveSignalWakes - 2, 10),
                  )
                  if (debounceMs > 0) {
                    await ctx.sleep(debounceMs, signalDebounceTimerName(step))
                  }
                }
              } else {
                consecutiveSignalWakes = 0
              }

              wakeSource = nextWakeSource
            }

            ctx.set(WAIT_EPOCH_STATE_KEY, FINISHED_WAIT_EPOCH, waitEpochStateSerde)
            throw new restate.TerminalError(
              `AgentRunExecution exceeded maximum reconcile steps (${config.maxReconcileSteps})`,
              { errorCode: 500, metadata: { reason: 'MaxReconcileStepsExceeded' } },
            )
          } catch (error) {
            if (error instanceof restate.TerminalError) {
              ctx.set(WAIT_EPOCH_STATE_KEY, FINISHED_WAIT_EPOCH, waitEpochStateSerde)
            }
            throw error
          }
        },
      ),

      wake: restate.handlers.workflow.shared(
        {
          accept: '*/*',
          input: wakeSignalInputSerde,
          output: wakeSignalResultSerde,
          enableLazyState: false,
        },
        async (
          ctx: restate.WorkflowSharedContext<AgentRunWorkflowState>,
          rawInput?: AgentRunWakeSignalInput,
        ): Promise<AgentRunWakeSignalResult> => {
          let key: string
          try {
            key = validateAgentRunUid(ctx.key, 'AgentRunExecution workflow key')
            const input = parseAgentRunWakeSignalInput(rawInput)
            if (input.uid !== undefined && input.uid !== key) {
              throw new AgentRunContractValidationError('AgentRunExecution wake input.uid must equal workflow key', {
                errorCode: 400,
                reason: 'WorkflowKeyMismatch',
              })
            }
          } catch (error) {
            throw (
              toTerminalError(error) ??
              new restate.TerminalError('AgentRunExecution wake signal validation failed', { errorCode: 400 })
            )
          }

          const rawEpoch = await ctx.get<unknown>(WAIT_EPOCH_STATE_KEY, waitEpochStateSerde)
          if (rawEpoch === null) {
            return { woken: false, reason: 'not_started' }
          }
          const epoch = parseWaitEpochState(rawEpoch)
          if (epoch < 0) {
            return { woken: false, reason: 'finished' }
          }

          const wakePromise = ctx.promise<number>(agentRunWakePromiseName(epoch), wakeSignalValueSerde)
          if ((await wakePromise.peek()) !== undefined) {
            return { woken: false, reason: 'already_woken', epoch }
          }

          try {
            await wakePromise.resolve(WAKE_SIGNAL_VALUE)
            return { woken: true, epoch }
          } catch (error) {
            if (error instanceof restate.CancelledError) {
              throw error
            }
            if (error instanceof restate.TerminalError) {
              return { woken: false, reason: 'already_woken', epoch }
            }
            throw error
          }
        },
      ),
    },
  })
}

export type AgentRunExecutionWorkflow = ReturnType<typeof createAgentRunExecution>

export * from './contract'
