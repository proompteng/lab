import assert from 'node:assert/strict'

import { test } from 'bun:test'
import { Result } from 'effect'
import { canonicalHashV1Result } from '../hash'

import { makeForwardPerformanceExecutionMeasurements } from './execution-quality'
import { executionQualityFixture, partialExecutionQualityFixture } from './execution-quality.test-support'
import { makeIntradayPerformanceFixture } from './intraday-cycle.test-support'
import { makeIntradayPerformanceVolumeEvidence } from './intraday-volume'
import { makeForwardPerformanceReport } from './report'

const measure = (input: ReturnType<typeof executionQualityFixture>) =>
  Result.getOrThrow(makeForwardPerformanceExecutionMeasurements(input))

test('preserves the synthetic complete report and evidence hashes across input order', () => {
  const input = executionQualityFixture(10)
  const report = Result.getOrThrow(makeForwardPerformanceReport(input, []))
  assert.equal(report.schemaVersion, 'bayn.forward-performance-report.v9')
  assert.equal(report.reportHash, '263073ed9761fee10456e325ecc2743c5a7c60f742ed2112987580e88d7e77ca')
  assert.equal(report.receipt.receiptHash, 'f4d8eead77745a0354ca0efdb6d6d3b737ac0013a1a1a83761f00a07300d0f26')
  assert.equal(
    Result.getOrThrow(canonicalHashV1Result(report.receipt)),
    'e0c14bb31545ab1b216e7cc0b14aa58ab06ba706f4e59fc3c45fc56536e17a9a',
  )
  assert.equal(report.receipt.executionQuality.status, 'MEASURED')
  assert.deepEqual(
    Result.getOrThrow(
      makeForwardPerformanceReport(
        {
          ...input,
          cycles: input.cycles.toReversed(),
          executionEvidence: input.executionEvidence.toReversed(),
          transactions: input.transactions.toReversed(),
        },
        [],
      ),
    ),
    report,
  )
})

test('a duplicate cycle identity matches if any occurrence is completed, in either order', () => {
  const input = executionQualityFixture(1)
  const cycle = input.cycles[0]
  assert(cycle !== undefined)
  const noTrade = { ...cycle, state: 'NO_TRADE' as const }
  const expected = measure(input)
  for (const cycles of [
    [cycle, noTrade],
    [noTrade, cycle],
    [cycle, cycle],
  ])
    assert.deepEqual(measure({ ...input, cycles }), expected)
})

test('missing, non-completed and non-exact cycle identities remain fail-closed', () => {
  const input = executionQualityFixture(1)
  const cycle = input.cycles[0]
  assert(cycle !== undefined)
  for (const cycles of [[], [{ ...cycle, state: 'NO_TRADE' as const }], [{ ...cycle, cycleId: `${cycle.cycleId}0` }]]) {
    const result = measure({ ...input, cycles })
    assert.equal(result.executionQuality.status, 'UNDETERMINED')
    assert.deepEqual(result.executionQuality.reasonCodes, ['FILL_IDENTITY_DRIFT'])
  }
})

test('completed identities are read once per cycle rather than once per execution', () => {
  const input = executionQualityFixture(100)
  let reads = 0
  const cycles = input.cycles.map((cycle) => ({
    ...cycle,
    get cycleId() {
      reads += 1
      return cycle.cycleId
    },
  }))
  assert.equal(measure({ ...input, cycles }).executionQuality.status, 'MEASURED')
  assert.equal(reads, cycles.length)
})

test('a later call observes changed cycle state instead of retaining a prior completion proof', () => {
  const input = executionQualityFixture(1)
  const cycle = input.cycles[0]
  assert(cycle !== undefined)
  const mutableCycle = { ...cycle }
  const current = { ...input, cycles: [mutableCycle] }
  assert.equal(measure(current).executionQuality.status, 'MEASURED')
  mutableCycle.state = 'NO_TRADE'
  assert.deepEqual(measure(current).executionQuality.reasonCodes, ['FILL_IDENTITY_DRIFT'])
})

test('execution evidence hash failures retain their exact error before reading cycle identities', () => {
  const input = executionQualityFixture(1)
  const result = makeForwardPerformanceReport(
    {
      ...input,
      account: { ...input.account, accountId: '\ud800' },
      get cycles(): typeof input.cycles {
        throw new Error('cycle identities must not be read after failed source hashing')
      },
    },
    [],
  )
  assert(Result.isFailure(result))
  assert.deepEqual(result.failure, {
    _tag: 'ForwardPerformanceDomainFailure',
    operation: 'hash-execution-evidence',
    cause: {
      _tag: 'CanonicalJsonFailure',
      path: '$.account.accountId',
      reason: 'invalid-unicode-surrogate',
      actualType: 'string',
    },
  })
})

test('partial executions retain exact opportunity costs and report hashes across volume order', () => {
  const input = partialExecutionQualityFixture(10)
  const original = structuredClone(input)
  const expected = measure(input)
  assert.equal(expected.executionQuality.status, 'MEASURED')
  assert.equal(expected.observedCapacity.status, 'MEASURED')
  assert.equal(expected.executionQuality.implementationShortfall?.opportunityShortfallMicros, '-30000000')
  assert.deepEqual(
    measure({
      ...input,
      executionEvidence: input.executionEvidence.toReversed(),
      marketVolumeEvidence: input.marketVolumeEvidence.toReversed(),
    }),
    expected,
  )
  assert.deepEqual(input, original)
})

test('partial executions reject missing, duplicate and mismatched market-volume identities', () => {
  const input = partialExecutionQualityFixture(2)
  const volume = input.marketVolumeEvidence[0]
  assert(volume !== undefined)
  for (const marketVolumeEvidence of [
    input.marketVolumeEvidence.slice(1),
    [...input.marketVolumeEvidence, volume],
    [volume, ...input.marketVolumeEvidence, volume],
    [{ ...volume, symbol: 'AAPL' }, ...input.marketVolumeEvidence.slice(1)],
  ]) {
    const measured = measure({ ...input, marketVolumeEvidence })
    assert.equal(measured.executionQuality.status, 'UNDETERMINED')
    assert.deepEqual(measured.executionQuality.reasonCodes, ['TERMINAL_PRICE_EVIDENCE_GAP'])
  }
})

test('partial execution volume matching is rebuilt for each measurement', () => {
  const input = partialExecutionQualityFixture(1)
  const volume = input.marketVolumeEvidence[0]
  assert(volume !== undefined)
  const volumes = [...input.marketVolumeEvidence]
  const current = { ...input, marketVolumeEvidence: volumes }
  assert.equal(measure(current).executionQuality.status, 'MEASURED')
  volumes.push(volume)
  assert.deepEqual(measure(current).executionQuality.reasonCodes, ['TERMINAL_PRICE_EVIDENCE_GAP'])
  volumes.pop()
  assert.equal(measure(current).executionQuality.status, 'MEASURED')
})

test('intraday market-volume evidence is read once, validated cleanly across stages, and rejects tampering and gaps', () => {
  const intraday = makeIntradayPerformanceFixture()
  const volume = Result.getOrThrow(
    makeIntradayPerformanceVolumeEvidence(intraday.request, intraday.archive, intraday.bars),
  )
  assert(volume !== undefined)
  const incompleteVolume = Result.getOrThrow(
    makeIntradayPerformanceVolumeEvidence(intraday.request, intraday.archive, intraday.bars.slice(1)),
  )
  assert(incompleteVolume !== undefined)

  const base = executionQualityFixture(1)
  const baseExecution = base.executionEvidence[0]
  const baseCycle = base.cycles[0]
  const baseTransaction = base.transactions[0]
  const baseFill = baseExecution?.fills[0]
  assert(
    baseExecution !== undefined &&
      baseExecution.intent !== undefined &&
      baseExecution.terminalOrder !== undefined &&
      baseCycle !== undefined &&
      baseTransaction !== undefined &&
      baseFill !== undefined,
  )
  const createdAt = '2026-09-11T14:05:00.000Z'
  const occurredAt = '2026-09-11T14:10:00.000Z'
  const observedAt = '2026-09-11T14:10:00.100Z'
  const terminalMaterial = {
    schemaVersion: 'bayn.forward-performance-terminal-reference-price.v1' as const,
    cycleId: volume.cycleId,
    symbol: volume.symbol,
    executionSessionDate: volume.executionSessionDate,
    priceMicros: volume.closePriceMicros,
    observedAt: volume.finalizedAt,
    sourceEvidenceHash: volume.contentHash,
  }
  const input: ReturnType<typeof executionQualityFixture> = {
    ...base,
    cycles: [{ ...baseCycle, cycleId: volume.cycleId, submissionOpenAt: createdAt, terminalAt: observedAt }],
    reconciliation: { ...base.reconciliation!, reconciledAt: '2026-09-11T21:00:00.000Z' },
    transactions: [{ ...baseTransaction, cycleId: volume.cycleId, symbol: volume.symbol, occurredAt }],
    executionEvidence: [
      {
        ...baseExecution,
        cycleId: volume.cycleId,
        symbol: volume.symbol,
        decisionCreatedAt: createdAt,
        plannedQuantityAtoms: '2000000000',
        intent: {
          ...baseExecution.intent,
          cycleId: volume.cycleId,
          symbol: volume.symbol,
          quantityAtoms: '2000000000',
          terminalOutcome: 'CANCELED',
          createdAt,
          updatedAt: observedAt,
        },
        terminalOrder: {
          ...baseExecution.terminalOrder,
          symbol: volume.symbol,
          quantityAtoms: '2000000000',
          status: 'CANCELED',
          occurredAt,
          observedAt,
        },
        fills: [
          {
            ...baseFill,
            symbol: volume.symbol,
            sourceTimestamp: '2026-09-11T14:10:00.000000000Z',
            occurredAt,
            observedAt,
          },
        ],
        terminalReferencePrice: {
          ...terminalMaterial,
          contentHash: Result.getOrThrow(canonicalHashV1Result(terminalMaterial)),
        },
      },
    ],
    marketVolumeEvidence: [volume],
  }

  let reads = 0
  const measured = measure({
    ...input,
    get marketVolumeEvidence() {
      reads += 1
      return [volume]
    },
  })
  assert.equal(reads, 1)
  assert.equal(measured.executionQuality.status, 'MEASURED')
  assert.equal(measured.observedCapacity.status, 'MEASURED')
  assert.equal(measured.observedCapacity.intradaySources?.length, 1)
  assert.equal(measured.observedCapacity.observations[0]?.intradaySource?.evidenceHash, volume.contentHash)

  // Missing-minute coverage gap preserves valid intradaySource while withholding MEASURED capacity.
  const incompleteTerminal = {
    ...terminalMaterial,
    sourceEvidenceHash: incompleteVolume.contentHash,
    priceMicros: incompleteVolume.closePriceMicros,
    observedAt: incompleteVolume.finalizedAt,
  }
  const incomplete = measure({
    ...input,
    executionEvidence: [
      {
        ...input.executionEvidence[0]!,
        terminalReferencePrice: {
          ...incompleteTerminal,
          contentHash: Result.getOrThrow(canonicalHashV1Result(incompleteTerminal)),
        },
      },
    ],
    marketVolumeEvidence: [incompleteVolume],
  })
  assert.equal(incomplete.executionQuality.status, 'MEASURED')
  assert.equal(incomplete.observedCapacity.status, 'UNDETERMINED')
  assert.deepEqual(incomplete.observedCapacity.reasonCodes, ['MARKET_VOLUME_EVIDENCE_GAP'])
  assert.equal(incomplete.observedCapacity.intradaySources?.length, 1)

  // Tampered intraday volume fails closed and is excluded from intradaySources.
  const tampered = { ...volume, barCount: volume.barCount - 1 }
  const rejected = measure({ ...input, marketVolumeEvidence: [tampered] })
  assert.equal(rejected.executionQuality.status, 'UNDETERMINED')
  assert.deepEqual(rejected.executionQuality.reasonCodes, ['TERMINAL_PRICE_EVIDENCE_GAP'])
  assert.equal(rejected.observedCapacity.intradaySources, undefined)

  // Unmatched extra valid intraday volume triggers identity drift while remaining in intradaySources.
  const extraMaterial = {
    ...volume,
    cycleId: 'a'.repeat(64),
    contentHash: undefined,
  }
  const { contentHash: _omitted, ...extraPayload } = extraMaterial
  const extraVolume = {
    ...extraPayload,
    contentHash: Result.getOrThrow(canonicalHashV1Result(extraPayload)),
  }
  const withExtra = measure({ ...input, marketVolumeEvidence: [extraVolume, volume] })
  assert.equal(withExtra.executionQuality.status, 'MEASURED')
  assert.equal(withExtra.observedCapacity.status, 'UNDETERMINED')
  assert.deepEqual(withExtra.observedCapacity.reasonCodes, ['MARKET_VOLUME_IDENTITY_DRIFT'])
  assert.equal(withExtra.observedCapacity.intradaySources?.length, 2)

  // NOT_ELIGIBLE preserves valid sorted intradaySources and ignores invalid entries.
  const emptyWithIntraday = measure({
    ...executionQualityFixture(0),
    marketVolumeEvidence: [extraVolume, tampered, volume],
  })
  assert.equal(emptyWithIntraday.executionQuality.status, 'NOT_ELIGIBLE')
  assert.equal(emptyWithIntraday.observedCapacity.status, 'NOT_ELIGIBLE')
  assert.deepEqual(
    emptyWithIntraday.observedCapacity.intradaySources?.map((item) => item.cycleId),
    [volume.cycleId, extraVolume.cycleId],
  )

  // Cross-call mutation of a volume object is never concealed by prior evaluation.
  const mutableVolume = structuredClone(volume)
  assert.equal(measure({ ...input, marketVolumeEvidence: [mutableVolume] }).executionQuality.status, 'MEASURED')
  ;(mutableVolume as { barCount: number }).barCount = 1
  assert.deepEqual(measure({ ...input, marketVolumeEvidence: [mutableVolume] }).executionQuality.reasonCodes, [
    'TERMINAL_PRICE_EVIDENCE_GAP',
  ])
})

test('daily volume canonical hash failures, JSON sort-key ordering, and calendar instant boundaries stay exact', () => {
  const partial = partialExecutionQualityFixture(1)
  const volume = partial.marketVolumeEvidence[0]
  assert(volume !== undefined)
  const surrogateFailure = makeForwardPerformanceExecutionMeasurements({
    ...partial,
    marketVolumeEvidence: [{ ...volume, calendarVersion: '\ud800' }],
  })
  assert(Result.isFailure(surrogateFailure))
  assert.deepEqual(surrogateFailure.failure, {
    _tag: 'CanonicalJsonFailure',
    path: '$.calendarVersion',
    reason: 'invalid-unicode-surrogate',
    actualType: 'string',
  })

  // Precomputed JSON.stringify sort keys must preserve exact order even when space (32) < quote (34).
  const base = executionQualityFixture(2)
  const [e0, e1] = base.executionEvidence
  assert(e0 !== undefined && e1 !== undefined)
  const ordered = measure({
    ...base,
    executionEvidence: [
      { ...e0, cycleId: 'a' },
      { ...e1, cycleId: 'a ' },
    ],
  })
  const reversed = measure({
    ...base,
    executionEvidence: [
      { ...e1, cycleId: 'a ' },
      { ...e0, cycleId: 'a' },
    ],
  })
  assert.deepEqual(reversed, ordered)

  // Calendar instant and leap-year validation matches DateTime boundaries exactly.
  const exec0 = base.executionEvidence[0]
  assert(exec0 !== undefined && exec0.intent !== undefined && exec0.terminalOrder !== undefined)
  for (const invalidInstant of [
    '2025-02-29T14:00:00.000Z',
    '1900-02-29T14:00:00.000Z',
    '2026-07-20T24:00:00.000Z',
    '2026-07-20T23:59:60.000Z',
  ]) {
    const failed = measure({
      ...base,
      executionEvidence: [
        { ...exec0, decisionCreatedAt: invalidInstant, intent: { ...exec0.intent, createdAt: invalidInstant } },
        ...base.executionEvidence.slice(1),
      ],
    })
    assert(failed.executionQuality.reasonCodes.includes('FILL_TIMESTAMP_GAP'))
  }
  const leapCreated = '2024-02-29T13:30:00.000Z'
  const leapOccurred = '2024-02-29T14:00:00.000Z'
  const leapObserved = '2024-02-29T14:00:00.100Z'
  const leapSingle = executionQualityFixture(1)
  const leapExec = leapSingle.executionEvidence[0]
  const leapTx = leapSingle.transactions[0]
  const leapFill = leapExec?.fills[0]
  assert(
    leapExec !== undefined &&
      leapExec.intent !== undefined &&
      leapExec.terminalOrder !== undefined &&
      leapTx !== undefined &&
      leapFill !== undefined,
  )
  const leapMeasured = measure({
    ...leapSingle,
    cycles: leapSingle.cycles.map((c) => ({ ...c, submissionOpenAt: leapCreated, terminalAt: leapObserved })),
    reconciliation: { ...leapSingle.reconciliation!, reconciledAt: leapObserved },
    transactions: [{ ...leapTx, occurredAt: leapOccurred }],
    executionEvidence: [
      {
        ...leapExec,
        decisionCreatedAt: leapCreated,
        intent: { ...leapExec.intent, createdAt: leapCreated, updatedAt: leapObserved },
        terminalOrder: { ...leapExec.terminalOrder, occurredAt: leapOccurred, observedAt: leapObserved },
        fills: [
          {
            ...leapFill,
            sourceTimestamp: '2024-02-29T14:00:00.000000000Z',
            occurredAt: leapOccurred,
            observedAt: leapObserved,
          },
        ],
      },
    ],
  })
  assert.equal(leapMeasured.executionQuality.status, 'MEASURED')
})

test('malformed non-string timestamps and ISO dates fail closed instead of throwing', () => {
  for (const makeBase of [() => executionQualityFixture(2), () => partialExecutionQualityFixture(2)]) {
    for (const mutate of [
      (input: ReturnType<typeof makeBase>, value: unknown) => {
        Reflect.set(input.executionEvidence[0]!, 'decisionCreatedAt', value)
      },
      (input: ReturnType<typeof makeBase>, value: unknown) => {
        Reflect.set(input.executionEvidence[0]!.fills[0]!, 'occurredAt', value)
      },
      (input: ReturnType<typeof makeBase>, value: unknown) => {
        Reflect.set(input.executionEvidence[0]!.fills[0]!, 'observedAt', value)
      },
    ]) {
      for (const invalidValue of [null, 123] as const) {
        const cloned = structuredClone(makeBase())
        mutate(cloned, invalidValue)
        const measured = measure(cloned)
        assert.equal(measured.executionQuality.status, 'UNDETERMINED')
        assert(measured.executionQuality.reasonCodes.includes('FILL_TIMESTAMP_GAP'))
      }

      // Undefined fields in hashed execution evidence fail closed with CanonicalHashFailure rather than throwing.
      const withUndefined = structuredClone(makeBase())
      mutate(withUndefined, undefined)
      const failed = makeForwardPerformanceExecutionMeasurements(withUndefined)
      assert(Result.isFailure(failed))
    }
  }

  // Non-string daily market-volume ISO dates, timestamps, and broker fee dates fail closed rather than throwing.
  for (const field of ['executionSessionDate', 'windowOpenedAt'] as const) {
    for (const invalidValue of [null, 20260720] as const) {
      const cloned = structuredClone(partialExecutionQualityFixture(2))
      Reflect.set(cloned.marketVolumeEvidence[0]!, field, invalidValue)
      const measured = measure(cloned)
      assert.equal(measured.executionQuality.status, 'UNDETERMINED')
      assert(measured.executionQuality.reasonCodes.includes('TERMINAL_PRICE_EVIDENCE_GAP'))
    }

    const withUndefined = structuredClone(partialExecutionQualityFixture(2))
    Reflect.set(withUndefined.marketVolumeEvidence[0]!, field, undefined)
    const failed = makeForwardPerformanceExecutionMeasurements(withUndefined)
    assert(Result.isFailure(failed))
  }

  for (const invalidValue of [null, 20260720] as const) {
    const withBadFeeDate = structuredClone(executionQualityFixture(2))
    const badFee = {
      activityId: 'fee-malformed-date',
      accountId: withBadFeeDate.account.accountId,
      date: '2026-07-20',
      netAmountMicros: '-100',
    }
    Reflect.set(badFee, 'date', invalidValue)
    const measured = measure({ ...withBadFeeDate, brokerFees: [badFee] })
    assert.equal(measured.executionQuality.status, 'UNDETERMINED')
    assert(measured.executionQuality.reasonCodes.includes('EXPLICIT_COST_EVIDENCE_GAP'))
  }
})
