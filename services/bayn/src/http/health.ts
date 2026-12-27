import type { RuntimeConfig } from '../config/model'
import { CycleOperationsCondition } from '../cycle/observability'
import { isReady, type RuntimeState } from '../runtime-state'

export type HttpResponseDecision =
  | {
      readonly _tag: 'Json'
      readonly body: unknown
      readonly status: number
      readonly headers?: Readonly<Record<string, string>>
    }
  | {
      readonly _tag: 'Text'
      readonly body: string
      readonly status: number
      readonly contentType: string
      readonly headers?: Readonly<Record<string, string>>
    }

export const jsonDecision = (
  body: unknown,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): HttpResponseDecision => ({ _tag: 'Json', body, status, ...(headers === undefined ? {} : { headers }) })

export const textDecision = (
  body: string,
  contentType: string,
  headers?: Readonly<Record<string, string>>,
): HttpResponseDecision => ({
  _tag: 'Text',
  body,
  status: 200,
  contentType,
  ...(headers === undefined ? {} : { headers }),
})

const appendFailure = (failures: readonly string[], name: string, failed: boolean): readonly string[] =>
  failed && !failures.includes(name) ? [...failures, name] : failures

export interface RuntimeHealthFreshnessInput {
  readonly nowMs: number
  readonly leaseMs: number
}

export const runtimeHealthFreshnessLeaseMs = (
  config: Pick<RuntimeConfig, 'healthIntervalMs' | 'operationTimeoutMs'>,
): number => {
  // A ready read-only status pass can legitimately spend one operation deadline
  // on its durable projection and another inside checkHealth before publishing a
  // new checkedAt. The schedule delay is measured between completed passes, so
  // the lease must cover that serialized interval + 2 operation deadlines.
  const leaseMs = config.healthIntervalMs + config.operationTimeoutMs * 2
  return Number.isSafeInteger(leaseMs) && leaseMs > 0 ? leaseMs : 0
}

export const runtimeHealthIsFresh = (state: RuntimeState, input: RuntimeHealthFreshnessInput): boolean => {
  if (
    !Number.isSafeInteger(input.nowMs) ||
    input.nowMs < 0 ||
    !Number.isSafeInteger(input.leaseMs) ||
    input.leaseMs <= 0
  ) {
    return false
  }
  const checkedAt = state.health.checkedAt
  if (checkedAt === null) return false
  const checkedAtMs = Date.parse(checkedAt)
  if (!Number.isFinite(checkedAtMs) || checkedAtMs > input.nowMs) return false
  return input.nowMs - checkedAtMs < input.leaseMs
}

export const runtimeReadyWithFreshness = (state: RuntimeState, freshness?: RuntimeHealthFreshnessInput): boolean =>
  isReady(state) && (freshness === undefined || runtimeHealthIsFresh(state, freshness))

export const statusReadinessResponseDecision = (
  state: RuntimeState,
  freshness: RuntimeHealthFreshnessInput,
): HttpResponseDecision => {
  const failedDependencies: string[] = (['postgresql', 'tigerBeetle', 'cycle'] as const).filter(
    (name) => state.health.dependencies[name].status !== 'AVAILABLE',
  )
  if (!runtimeHealthIsFresh(state, freshness)) failedDependencies.push('health')
  if (state.status !== 'READY' && state.status !== 'DEGRADED') failedDependencies.push('startup')
  const ready = failedDependencies.length === 0
  return jsonDecision(
    {
      ready,
      status: state.status,
      checkedAt: state.health.checkedAt,
      probeSequence: state.health.sequence,
      failedDependencies,
    },
    ready ? 200 : 503,
  )
}

export const readinessResponseDecision = (
  state: RuntimeState,
  freshness?: RuntimeHealthFreshnessInput,
): HttpResponseDecision => {
  const ready = runtimeReadyWithFreshness(state, freshness)
  const dependencyFailures = Object.entries(state.health.dependencies)
    .filter(([, dependency]) => dependency.status !== 'AVAILABLE')
    .map(([name]) => name)
  const brokerFailures = appendFailure(
    dependencyFailures,
    'broker',
    state.broker !== null && (state.broker.accountBound !== true || state.broker.readAvailable !== true),
  )
  const cycleFailures = appendFailure(
    brokerFailures,
    'cycle',
    state.cycle.condition === CycleOperationsCondition.Unknown ||
      state.cycle.condition === CycleOperationsCondition.Stalled ||
      state.cycle.condition === CycleOperationsCondition.Failed,
  )
  const cycleRunnerFailures = appendFailure(
    cycleFailures,
    'cycleRunner',
    state.autonomousCycleLoop.lastPass?.result === 'FAILURE',
  )
  const capitalActivationFailures = appendFailure(
    cycleRunnerFailures,
    'capitalActivation',
    state.capitalActivation?._tag === 'Pending',
  )
  const failedDependencies = appendFailure(
    capitalActivationFailures,
    'health',
    freshness !== undefined && !runtimeHealthIsFresh(state, freshness),
  )
  return jsonDecision(
    {
      ready,
      status: state.status,
      checkedAt: state.health.checkedAt,
      probeSequence: state.health.sequence,
      failedDependencies,
    },
    ready ? 200 : 503,
  )
}

export const fallbackResponseDecision = (method: string): HttpResponseDecision =>
  method === 'GET'
    ? jsonDecision({ error: 'not_found' }, 404)
    : jsonDecision({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
