import { Result } from 'effect'

import type { Be30Command } from '../execution/be30'
import { verifyReplayReplacement } from '../intraday-replay/be30-broker'
import { orderObservation } from '../broker/observations'
import { canonicalHashV1Result } from '../hash'
import { simulatedReplayBrokerOrderId, type ReplayBrokerOrder } from '../intraday-replay/broker'
import { SystemAssessmentError } from './economics'

type Ownership = {
  readonly intentId: string
  readonly decisionId: string
  readonly authorityGenerationHash: string
}

const fail = (message: string) => Result.fail(new SystemAssessmentError({ message }))

const replayOrderReceipt = (
  entry: ReplayBrokerOrder,
  plan: Ownership,
  replaced?: { command: Be30Command; successorId: string },
) =>
  Result.gen(function* () {
    const contentHash = yield* Result.mapError(
      canonicalHashV1Result(entry.order),
      (cause) => new SystemAssessmentError({ message: 'Replay broker order could not be hashed', cause }),
    )
    const event = yield* Result.mapError(
      orderObservation(
        entry.order,
        { requestId: 'replay', status: 200, contentHash, observedAt: entry.order.observedAt },
        plan.intentId,
        replaced?.successorId,
      ),
      (cause) => new SystemAssessmentError({ message: 'Replay broker order failed domain normalization', cause }),
    )
    if (event._tag !== 'Order') return yield* fail('Replay broker order normalization returned an unexpected event')
    return {
      intentId: plan.intentId,
      decisionId: plan.decisionId,
      authorityGenerationHash: plan.authorityGenerationHash,
      order: event.order,
      ...(replaced === undefined ? {} : { be30: replaced.command }),
    }
  })

export const replayOrderReceipts = (
  rootEntry: ReplayBrokerOrder,
  childEntries: readonly ReplayBrokerOrder[],
  plan: Ownership,
  runId: string,
  policy: string,
) =>
  Result.gen(function* () {
    const rootReceipt = yield* replayOrderReceipt(rootEntry, plan)
    const successor = childEntries.find((row) => row.be30 !== undefined)
    const amendment = successor?.be30
    if (amendment !== undefined) {
      if (amendment.intentId !== plan.intentId || amendment.authorityGenerationHash !== plan.authorityGenerationHash)
        return yield* fail('BE30 replacement belongs to another intent or authority generation')
      yield* verifyReplayReplacement(rootEntry.order, childEntries).pipe(
        Result.mapError((message) => new SystemAssessmentError({ message })),
      )
    }
    const childReceipts: Result.Result.Success<ReturnType<typeof replayOrderReceipt>>[] = []
    for (const childEntry of childEntries) {
      const expectedChildClientOrderIds = [
        `${rootEntry.order.clientOrderId}-profit`,
        `${rootEntry.order.clientOrderId}-stop`,
      ]
      if (
        childEntry === successor
          ? childEntry.order.createdAt !== childEntry.order.submittedAt ||
            childEntry.order.clientOrderId !== amendment?.replacementClientOrderId
          : childEntry.requestHash !== rootEntry.requestHash ||
            childEntry.order.createdAt !== rootEntry.order.createdAt ||
            childEntry.order.submittedAt !== rootEntry.order.submittedAt ||
            !expectedChildClientOrderIds.includes(childEntry.order.clientOrderId)
      )
        return yield* fail(`${policy} protective child order differs from its parent request, clock or naming`)
      const expectedChildBrokerOrderId = yield* Result.mapError(
        simulatedReplayBrokerOrderId(runId, childEntry.order.clientOrderId),
        (cause) => new SystemAssessmentError({ message: `${policy} protective child order identity failed`, cause }),
      )
      if (childEntry.order.brokerOrderId !== expectedChildBrokerOrderId)
        return yield* fail(`${policy} protective child broker order identity does not reproduce`)
      const replaced =
        successor !== undefined &&
        amendment !== undefined &&
        childEntry.order.brokerOrderId === successor.order.replaces
          ? { command: amendment, successorId: successor.order.brokerOrderId }
          : undefined
      childReceipts.push(yield* replayOrderReceipt(childEntry, plan, replaced))
    }
    return { rootReceipt, childReceipts }
  })
