import { pureEtfEntryCollarBps } from '../strategy/intraday-alpha/policy'
import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../hash'

import { BrokerEnvironment } from '../broker/identity'
import { BrokerMode, PolicySchema, V8LeveragedPaperRiskPolicySchema, executionRiskPolicySchemaVersion } from '../risk'
import { strictParseOptions } from '../schemas'
import { OrderType, TimeInForce } from './contracts'
import {
  jevProtocolDescriptor,
  jevProtocolExecutionRiskEnvelope,
  type JevExecutionRiskEnvelope,
} from '../jev/protocol-registry'
import { OperationalError, operationalError } from '../errors'
import { strategyTradingProtocol, type StrategyRuntime } from '../strategy'

const dollarsToMicros = (dollars: bigint): string => (dollars * 1_000_000n).toString()

const observeRiskLimits = {
  maxOrderNotionalMicros: dollarsToMicros(40_000n),
  maxSymbolExposureMicros: dollarsToMicros(40_000n),
  maxGrossExposureMicros: dollarsToMicros(100_000n),
  maxNetExposureMicros: dollarsToMicros(100_000n),
  maxDailyTradedNotionalMicros: dollarsToMicros(200_000n),
  maxDailyLossMicros: dollarsToMicros(5_000n),
  maxDrawdownMicros: dollarsToMicros(5_000n),
  maxIntentAgeMs: 300_000,
  maxBrokerStateAgeMs: 300_000,
  maxMarketDataAgeMs: 300_000,
  maxAdverseSlippageBps: 10,
  decisionTtlMs: 300_000,
} as const

const executionRiskLimits = (brokerEnvironment: BrokerEnvironment) => ({
  ...observeRiskLimits,
  maxGrossExposureMicros:
    brokerEnvironment === BrokerEnvironment.Sandbox
      ? dollarsToMicros(180_000n)
      : observeRiskLimits.maxGrossExposureMicros,
  maxDailyTradedNotionalMicros:
    brokerEnvironment === BrokerEnvironment.Sandbox ? null : observeRiskLimits.maxDailyTradedNotionalMicros,
  maxDrawdownMicros:
    brokerEnvironment === BrokerEnvironment.Sandbox ? dollarsToMicros(10_000n) : observeRiskLimits.maxDrawdownMicros,
})

export const makeExecutionRiskPolicy = (
  accountId: string,
  allowedSymbols: readonly string[],
  brokerEnvironment: BrokerEnvironment = BrokerEnvironment.Live,
  pureEtf = false,
) =>
  Schema.decodeUnknownResult(
    PolicySchema,
    strictParseOptions,
  )({
    schemaVersion:
      brokerEnvironment === BrokerEnvironment.Sandbox
        ? 'bayn.execution-risk-policy.v6'
        : executionRiskPolicySchemaVersion,
    accountId,
    brokerMode: BrokerMode.Execution,
    allowedSymbols: [...allowedSymbols].sort(),
    allowedOrderTypes: [OrderType.Limit, OrderType.StopLimit],
    allowedTimeInForce: [TimeInForce.Day, TimeInForce.GoodUntilCanceled, TimeInForce.ImmediateOrCancel],
    maxOpenOrders: allowedSymbols.length,
    ...executionRiskLimits(brokerEnvironment),
    ...(pureEtf
      ? {
          maxAdverseSlippageBps: pureEtfEntryCollarBps,
          ...(brokerEnvironment === BrokerEnvironment.Sandbox
            ? {
                maxOrderNotionalMicros: dollarsToMicros(117_000n),
                maxSymbolExposureMicros: dollarsToMicros(117_000n),
              }
            : {}),
        }
      : {}),
  })

/** Historical grants and evaluation evidence must still reproduce the exact former paper policies. */
const retainedUncappedPaperRiskPolicy = (accountId: string, allowedSymbols: readonly string[]) =>
  Schema.decodeUnknownResult(
    PolicySchema,
    strictParseOptions,
  )({
    schemaVersion: 'bayn.execution-risk-policy.v5',
    accountId,
    brokerMode: BrokerMode.Execution,
    allowedSymbols: [...allowedSymbols].sort(),
    allowedOrderTypes: [OrderType.Limit, OrderType.StopLimit],
    allowedTimeInForce: [TimeInForce.Day, TimeInForce.GoodUntilCanceled, TimeInForce.ImmediateOrCancel],
    maxOpenOrders: allowedSymbols.length,
    ...observeRiskLimits,
    maxDailyTradedNotionalMicros: null,
    maxDrawdownMicros: dollarsToMicros(10_000n),
  })

const retainedPaperRiskPolicy = (accountId: string, allowedSymbols: readonly string[]) =>
  Result.map(makeExecutionRiskPolicy(accountId, allowedSymbols), (policy) => ({
    ...policy,
    schemaVersion: executionRiskPolicySchemaVersion,
    maxDailyTradedNotionalMicros: dollarsToMicros(1_000_000n),
    maxDrawdownMicros: dollarsToMicros(10_000n),
  }))

/** Certified Wave 5 leveraged paper policy (`V7_2.5X_CAPPED`, `#17494`). Sandbox only. */
export const makeV7PaperExecutionRiskPolicy = (accountId: string, allowedSymbols: readonly string[]) =>
  Schema.decodeUnknownResult(
    PolicySchema,
    strictParseOptions,
  )({
    schemaVersion: 'bayn.execution-risk-policy.v7',
    accountId,
    brokerMode: BrokerMode.Execution,
    allowedSymbols: [...allowedSymbols].sort(),
    allowedOrderTypes: [OrderType.Limit, OrderType.StopLimit],
    allowedTimeInForce: [TimeInForce.Day, TimeInForce.GoodUntilCanceled, TimeInForce.ImmediateOrCancel],
    maxOpenOrders: allowedSymbols.length,
    ...observeRiskLimits,
    maxOrderNotionalMicros: dollarsToMicros(139_358n),
    maxSymbolExposureMicros: dollarsToMicros(139_358n),
    maxGrossExposureMicros: dollarsToMicros(232_264n),
    maxNetExposureMicros: dollarsToMicros(154_873n),
    maxDailyTradedNotionalMicros: null,
    maxDailyLossMicros: dollarsToMicros(4_000n),
    maxDrawdownMicros: dollarsToMicros(10_000n),
    maxAdverseSlippageBps: pureEtfEntryCollarBps,
  })

/** Approved 3× leveraged paper policy (`V8_3X_PAPER`, Sandbox only). */
export const makeV8PaperExecutionRiskPolicy = (accountId: string, allowedSymbols: readonly string[]) =>
  Schema.decodeUnknownResult(
    V8LeveragedPaperRiskPolicySchema,
    strictParseOptions,
  )({
    schemaVersion: 'bayn.execution-risk-policy.v8',
    accountId,
    brokerMode: BrokerMode.Execution,
    allowedSymbols: [...allowedSymbols].sort(),
    allowedOrderTypes: [OrderType.Limit, OrderType.StopLimit],
    allowedTimeInForce: [TimeInForce.Day, TimeInForce.GoodUntilCanceled, TimeInForce.ImmediateOrCancel],
    maxOpenOrders: allowedSymbols.length,
    ...observeRiskLimits,
    maxOrderNotionalMicros: dollarsToMicros(139_358n),
    maxSymbolExposureMicros: dollarsToMicros(139_358n),
    maxGrossExposureMicros: dollarsToMicros(278_717n),
    maxNetExposureMicros: dollarsToMicros(278_717n),
    maxDailyTradedNotionalMicros: null,
    maxDailyLossMicros: dollarsToMicros(12_000n),
    // Official peakEquityQuery $100,080.975 - last settled equity $93,514.66 = $6,566.315 incurred
    // + 3 * $3,433.685 remaining headroom = $16,867.37 (not a peak reset).
    maxDrawdownMicros: '16867370000',
    maxAdverseSlippageBps: pureEtfEntryCollarBps,
  })

export const makeBuildContractRiskPolicy = (symbols: readonly string[], protocol: { readonly schemaVersion: string }) =>
  jevProtocolExecutionRiskEnvelope(protocol) === 'v8'
    ? makeV8PaperExecutionRiskPolicy('build-contract', symbols)
    : makeV7PaperExecutionRiskPolicy('build-contract', symbols)

export const approvedExecutionRiskPolicyHashes = (
  accountId: string,
  allowedSymbols: readonly string[],
  protocol?: { readonly schemaVersion: string },
): Result.Result<string[], OperationalError> => {
  const descriptor = protocol === undefined ? undefined : jevProtocolDescriptor(protocol)
  const envelope = descriptor?.executionRiskEnvelope ?? 'standard'
  if (envelope === 'v8') {
    if (descriptor?.sandboxOnly !== true)
      return Result.fail(
        operationalError({
          component: 'strategy',
          operation: 'risk-policy',
          message: 'V8 paper execution risk policy requires a sandbox-only protocol',
        }),
      )
    return Result.all([
      Result.flatMap(makeV8PaperExecutionRiskPolicy(accountId, allowedSymbols), canonicalHashV1Result),
    ]).pipe(
      Result.mapError((cause) =>
        operationalError({
          component: 'strategy',
          operation: 'risk-policy',
          message: 'source-controlled execution risk policy is invalid',
          cause,
        }),
      ),
    )
  }
  const policies = [
    ...(descriptor?.capabilities.xenon === true
      ? []
      : [
          makeExecutionRiskPolicy(accountId, allowedSymbols, BrokerEnvironment.Live),
          makeExecutionRiskPolicy(accountId, allowedSymbols, BrokerEnvironment.Live, true),
        ]),
    makeExecutionRiskPolicy(accountId, allowedSymbols, BrokerEnvironment.Sandbox),
    makeExecutionRiskPolicy(accountId, allowedSymbols, BrokerEnvironment.Sandbox, true),
    makeV7PaperExecutionRiskPolicy(accountId, allowedSymbols),
    retainedUncappedPaperRiskPolicy(accountId, allowedSymbols),
    retainedPaperRiskPolicy(accountId, allowedSymbols),
  ]
  return Result.all(policies.map((policy) => Result.flatMap(policy, canonicalHashV1Result))).pipe(
    Result.mapError((cause) =>
      operationalError({
        component: 'strategy',
        operation: 'risk-policy',
        message: 'source-controlled execution risk policy is invalid',
        cause,
      }),
    ),
  )
}

export const resolveExecutionRiskPolicy = (
  accountId: string,
  symbols: readonly string[],
  brokerEnvironment: BrokerEnvironment = BrokerEnvironment.Live,
  riskPolicyHash?: string,
  pureEtf = false,
  sandboxEnvelope: JevExecutionRiskEnvelope = 'standard',
) =>
  Result.gen(function* () {
    if (sandboxEnvelope === 'v8') {
      if (brokerEnvironment === BrokerEnvironment.Sandbox) {
        const v8Policy = yield* makeV8PaperExecutionRiskPolicy(accountId, symbols)
        if (riskPolicyHash === undefined || riskPolicyHash === (yield* canonicalHashV1Result(v8Policy))) return v8Policy
      }
      return yield* Result.fail(
        operationalError({
          component: 'strategy',
          operation: 'risk-policy',
          message: 'bound execution risk policy is not approved for this broker environment',
        }),
      )
    }
    const leveragedV7 = sandboxEnvelope === 'v7'
    if (brokerEnvironment === BrokerEnvironment.Sandbox && (leveragedV7 || riskPolicyHash !== undefined)) {
      const v7Policy = yield* makeV7PaperExecutionRiskPolicy(accountId, symbols)
      if ((leveragedV7 && riskPolicyHash === undefined) || riskPolicyHash === (yield* canonicalHashV1Result(v7Policy)))
        return v7Policy
    }
    if (pureEtf || riskPolicyHash !== undefined) {
      const etfPolicy = yield* makeExecutionRiskPolicy(accountId, symbols, brokerEnvironment, true)
      if (riskPolicyHash === undefined || riskPolicyHash === (yield* canonicalHashV1Result(etfPolicy))) return etfPolicy
    }
    const retainedPolicy = yield* makeExecutionRiskPolicy(accountId, symbols)
    if (riskPolicyHash === undefined || riskPolicyHash === (yield* canonicalHashV1Result(retainedPolicy)))
      return retainedPolicy
    if (brokerEnvironment === BrokerEnvironment.Sandbox) {
      const paperPolicy = yield* makeExecutionRiskPolicy(accountId, symbols, BrokerEnvironment.Sandbox)
      if (riskPolicyHash === (yield* canonicalHashV1Result(paperPolicy))) return paperPolicy
      const v5PaperPolicy = yield* retainedUncappedPaperRiskPolicy(accountId, symbols)
      if (riskPolicyHash === (yield* canonicalHashV1Result(v5PaperPolicy))) return v5PaperPolicy
      const historicalPaperPolicy = yield* retainedPaperRiskPolicy(accountId, symbols)
      if (riskPolicyHash === (yield* canonicalHashV1Result(historicalPaperPolicy))) return historicalPaperPolicy
    }
    return yield* Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'risk-policy',
        message: 'bound execution risk policy is not approved for this broker environment',
      }),
    )
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof OperationalError
        ? cause
        : operationalError({
            component: 'strategy',
            operation: 'risk-policy',
            message: 'source-controlled execution risk policy is invalid',
            cause,
          }),
    ),
  )

export const strategyExecutionRiskPolicy = (
  accountId: string,
  strategy: StrategyRuntime,
  brokerEnvironment: BrokerEnvironment = BrokerEnvironment.Live,
  riskPolicyHash?: string,
) => {
  const schemaVersion = strategy.definition.parameters.schemaVersion
  const descriptor = jevProtocolDescriptor({ schemaVersion })
  const envelope = descriptor?.executionRiskEnvelope ?? 'standard'
  if (envelope === 'v8' && descriptor?.sandboxOnly !== true)
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'risk-policy',
        message: 'V8 paper execution risk policy requires a sandbox-only protocol',
      }),
    )
  if (descriptor?.capabilities.xenon === true && brokerEnvironment !== BrokerEnvironment.Sandbox)
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'risk-policy',
        message: 'Xenon v2d requires the sandbox broker environment',
      }),
    )
  return resolveExecutionRiskPolicy(
    accountId,
    strategyTradingProtocol(strategy).universe,
    brokerEnvironment,
    riskPolicyHash,
    schemaVersion === 'bayn.intraday-alpha-policy.v3' ||
      (descriptor !== undefined && descriptor.maximumPositions === 4 && !descriptor.capabilities.xenon),
    envelope,
  )
}
