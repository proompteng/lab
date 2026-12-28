import { describe, expect, test } from 'bun:test'

import {
  compositeLedgerGroups,
  executeCompositeLatencyInferenceGroup,
  executeInferenceGroup,
  inferenceExecutionWaves,
  ledgerGroups,
} from '@/tools/ci/test-ledger'

describe('ledger CI group orchestration', () => {
  test('retains every required integration file across the six ledger groups', () => {
    expect(Object.keys(ledgerGroups)).toEqual([
      'runtime',
      'backtest',
      'latency-non-trading',
      'latency-momentum-trading',
      'frozen-control',
      'inference',
    ])
    const allFiles = Object.values(ledgerGroups).flat()
    expect(new Set(allFiles).size).toBe(allFiles.length)
    expect(allFiles).toHaveLength(15)

    const scheduledInference = [
      ...inferenceExecutionWaves.serialPublic,
      ...inferenceExecutionWaves.concurrentTracks.flat(),
    ]
    expect(new Set(scheduledInference)).toEqual(new Set(ledgerGroups.inference))
    expect(scheduledInference).toHaveLength(ledgerGroups.inference.length)
  })

  test('runs public-schema inference tests before overlapping isolated tracks', async () => {
    const events: string[] = []
    let activeConcurrent = 0
    let maxConcurrent = 0
    const barrier = Promise.withResolvers<void>()

    const exitCode = await executeInferenceGroup(async (files) => {
      events.push(`start:${files[0]}`)
      if (files === inferenceExecutionWaves.serialPublic) {
        expect(activeConcurrent).toBe(0)
        events.push('end:serialPublic')
        return 0
      }
      activeConcurrent += 1
      maxConcurrent = Math.max(maxConcurrent, activeConcurrent)
      if (activeConcurrent === 2) barrier.resolve()
      await barrier.promise
      activeConcurrent -= 1
      events.push(`end:${files[0]}`)
      return 0
    })

    expect(exitCode).toBe(0)
    expect(maxConcurrent).toBe(2)
    expect(events.slice(0, 2)).toEqual([`start:${inferenceExecutionWaves.serialPublic[0]}`, 'end:serialPublic'])
  })

  test('fails closed on wave-1 failure and propagates failures from either concurrent track', async () => {
    const called: string[][] = []
    const serialFailure = await executeInferenceGroup(async (files) => {
      called.push([...files])
      return files === inferenceExecutionWaves.serialPublic ? 7 : 0
    })
    expect(serialFailure).toBe(7)
    expect(called).toHaveLength(1)

    const clonedFailure = await executeInferenceGroup(async (files) =>
      files === inferenceExecutionWaves.concurrentTracks[0] ? 3 : 0,
    )
    expect(clonedFailure).toBe(3)

    const isolatedFailure = await executeInferenceGroup(async (files) =>
      files === inferenceExecutionWaves.concurrentTracks[1] ? 5 : 0,
    )
    expect(isolatedFailure).toBe(5)
  })

  test('composite latency-non-trading-and-inference runs inference before latency-non-trading and fails closed', async () => {
    expect(compositeLedgerGroups['latency-non-trading-and-inference']).toEqual(['inference', 'latency-non-trading'])
    const combinedFiles = compositeLedgerGroups['latency-non-trading-and-inference'].flatMap(
      (name) => ledgerGroups[name],
    )
    expect(new Set(combinedFiles).size).toBe(combinedFiles.length)
    expect(combinedFiles).toHaveLength(ledgerGroups.inference.length + ledgerGroups['latency-non-trading'].length)

    const order: string[] = []
    expect(
      await executeCompositeLatencyInferenceGroup({
        runInference: async () => {
          order.push('inference')
          return 0
        },
        runLatencyNonTrading: async () => {
          order.push('latency-non-trading')
          return 0
        },
      }),
    ).toBe(0)
    expect(order).toEqual(['inference', 'latency-non-trading'])

    const stopOrder: string[] = []
    expect(
      await executeCompositeLatencyInferenceGroup({
        runInference: async () => {
          stopOrder.push('inference')
          return 9
        },
        runLatencyNonTrading: async () => {
          stopOrder.push('latency-non-trading')
          return 0
        },
      }),
    ).toBe(9)
    expect(stopOrder).toEqual(['inference'])

    expect(
      await executeCompositeLatencyInferenceGroup({
        runInference: async () => 0,
        runLatencyNonTrading: async () => 11,
      }),
    ).toBe(11)
  })
})
