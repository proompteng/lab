import { types } from 'node:util'
import { Result, Schema } from 'effect'

import { decodeAndInternFrozenOrders } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { deriveTargetPlannerHashes, parseTargetPlannerFacts } from './facts'
import {
  TargetPlannerInputSchema,
  decodePlannerInputFailure,
  type TargetPlannerFailure,
  type TargetPlannerInput,
} from './model'
import { computeTargetPlan, finalizeTargetPlan } from './planning'
import type { TargetPlanResult } from './result'

export * from './entry-sizing-control'
export * from './fresh-anchor-control'
export * from './model'
export { decodeTargetPlanResult, TargetPlanResultSchema } from './result'
export type {
  BlockedTargetPlanResult,
  NoTradeTargetPlanResult,
  PlannedTargetPlanResult,
  TargetPlanResult,
} from './result'

const decodeTargetPlannerInputResult = Schema.decodeUnknownResult(TargetPlannerInputSchema, strictParseOptions)

const isPlainDataRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (Object.getOwnPropertySymbols(value).length !== 0) return false
  const names = Object.getOwnPropertyNames(value)
  for (let index = 0; index < names.length; index++) {
    const desc = Object.getOwnPropertyDescriptor(value, names[index]!)
    if (desc === undefined || desc.enumerable !== true || !('value' in desc)) return false
  }
  return true
}

const decodePlannerInputWithInternedOrders = (
  input: unknown,
): Result.Result<TargetPlannerInput, Schema.SchemaError> => {
  if (isPlainDataRecord(input)) {
    const rawBrokerState = input['brokerState']
    if (isPlainDataRecord(rawBrokerState)) {
      const rawOrders = rawBrokerState['orders']
      if (Array.isArray(rawOrders) && !types.isProxy(rawOrders) && rawOrders.length > 0) {
        const verifiedOrders = decodeAndInternFrozenOrders(rawOrders)
        if (Result.isSuccess(verifiedOrders)) {
          const decoded = decodeTargetPlannerInputResult({
            ...input,
            brokerState: { ...rawBrokerState, orders: [] },
          })
          if (Result.isSuccess(decoded)) {
            return Result.succeed({
              ...decoded.success,
              brokerState: {
                ...decoded.success.brokerState,
                orders: verifiedOrders.success,
              },
            })
          }
          return decoded
        }
      }
    }
  }
  return decodeTargetPlannerInputResult(input)
}

export const planTargets = (input: unknown): Result.Result<TargetPlanResult, TargetPlannerFailure> => {
  const decoded = Result.mapError(decodePlannerInputWithInternedOrders(input), (cause) =>
    decodePlannerInputFailure({
      reason: 'contract',
      message: 'target-planner input failed its durable contract',
      facts: {},
      cause,
    }),
  )
  return Result.flatMap(decoded, (value) =>
    Result.flatMap(deriveTargetPlannerHashes(value), (hashes) =>
      Result.flatMap(computeTargetPlan(parseTargetPlannerFacts(value, hashes)), finalizeTargetPlan),
    ),
  )
}
