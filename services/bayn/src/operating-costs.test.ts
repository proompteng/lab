import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Result } from 'effect'

import { sha256, canonicalHashV1Result } from './hash'
import { parseInferenceCostArgs } from './inference-cost-command'

import { costReportFromEvidence, expenseSourceFixture } from './inference-expense.test-support'
import { readOperatingCostPacket } from './operating-cost-files'
import {
  makeOperatingCostReport,
  OperatingCostCategory,
  OperatingCostCoverage,
  reconcileOperatingCostEvidence,
  verifyOperatingCostReport,
  type OperatingCostEvidence,
} from './operating-costs'

const source = 'f'.repeat(64)
const creditSource = '8'.repeat(64)
const paymentSource = '7'.repeat(64)
const account = 'd'.repeat(64)
const verified = new Set([source, creditSource, paymentSource])
const inference = (missing = false) => {
  const row = expenseSourceFixture({ inputTokens: 100_000, missing })
  const request = row.request
  return Result.getOrThrow(
    costReportFromEvidence(
      {
        schemaVersion: 'bayn.inference-cost-evidence.v2',
        accountBindingHash: account,
        sessionDate: '1970-01-01',
        asOf: '1970-01-01T00:00:10.000Z',
        requests: [
          {
            requestId: row.requestId,
            cycleId: row.cycleId,
            authorityGenerationHash: row.authorityGenerationHash,
            request: row.request,
            receipt: row.receipt,
            resolution: row.resolution,
            handoff: row.handoff,
          },
        ],
      },
      {
        schemaVersion: 'bayn.inference-rate-card.v1',
        rates: [
          {
            provider: 'typesafe',
            model: request.request.model,
            currency: 'USD',
            source: 'synthetic tariff',
            effectiveFrom: '1970-01-01T00:00:00.000Z',
            effectiveUntil: '1970-01-02T00:00:00.000Z',
            inputMicrosPerMillionTokens: '42000',
            outputMicrosPerMillionTokens: '0',
          },
        ],
      },
    ),
  )
}

const evidence = (complete = false): OperatingCostEvidence => ({
  schemaVersion: 'bayn.operating-cost-evidence.v1',
  accountBindingHash: account,
  sessionDate: '1970-01-01',
  asOf: '1970-01-01T00:00:20.000Z',
  currency: 'USD',
  trading: { netPnlAfterExecutionFeesMicros: '1000000', sourceHash: source },
  coverage: Object.values(OperatingCostCategory).map((category) => ({
    category,
    status: complete ? OperatingCostCoverage.Complete : OperatingCostCoverage.Unknown,
    sourceHash: complete ? source : null,
  })),
  consumption: [],
  prepaidFunding: [],
})

const charge = (): OperatingCostEvidence['consumption'][number] => ({
  provider: 'synthetic-provider',
  documentId: 'a'.repeat(64),
  lineId: 'usage-line',
  sourceHash: source,
  category: OperatingCostCategory.Inference,
  serviceStartDate: '1970-01-01',
  serviceEndDateExclusive: '1970-01-02',
  grossAmountMicros: '5000',
  credits: [{ documentId: 'b'.repeat(64), sourceHash: creditSource, amountMicros: '1000' }],
  allocations: [
    { accountBindingHash: account, sessionDate: '1970-01-01', amountMicros: '2000', sourceHash: source },
    { accountBindingHash: 'e'.repeat(64), sessionDate: '1970-01-01', amountMicros: '2000', sourceHash: source },
  ],
  unallocatedMicros: '0',
})

const topup = (): OperatingCostEvidence['prepaidFunding'][number] => ({
  provider: 'synthetic-provider',
  documentId: 'c'.repeat(64),
  invoiceSourceHash: source,
  issuedOn: '1970-01-01',
  creditAmountMicros: '5000000',
  payment: { paidOn: '1970-01-01', paidMicros: '5000000', receiptSourceHash: paymentSource },
})

describe('document-bound external operating costs', () => {
  test('payment receipts are distinct from all prepaid invoices regardless of import order or provider', () => {
    const additionalSource = '6'.repeat(64)
    const sources = new Set([...verified, additionalSource])
    const paid = topup()
    if (paid.payment === null) throw new Error('Expected a synthetic payment')
    const selfReceipt = { ...paid, payment: { ...paid.payment, receiptSourceHash: source } }
    expect(
      Result.isFailure(makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding: [selfReceipt] }, sources)),
    ).toBe(true)
    for (const provider of ['synthetic-provider', 'another-provider']) {
      const other = {
        ...paid,
        provider,
        documentId: '5'.repeat(64),
        invoiceSourceHash: additionalSource,
        payment: null,
      }
      const reused = { ...paid, payment: { ...paid.payment, receiptSourceHash: additionalSource } }
      for (const prepaidFunding of [
        [reused, other],
        [other, reused],
      ])
        expect(Result.isFailure(makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding }, sources))).toBe(
          true,
        )
      const distinct = Result.getOrThrow(
        makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding: [paid, other] }, sources),
      )
      expect(distinct.prepaidFunding.providerReceiptedPaymentsMicros).toBe('5000000')
    }
  })

  test('payment evidence cannot also reduce costs as a credit or become a consumption invoice', () => {
    const consumptionSource = '6'.repeat(64)
    const sources = new Set([...verified, consumptionSource])
    const paid = topup()
    const line = { ...charge(), sourceHash: consumptionSource }
    expect(
      Result.isSuccess(
        makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding: [paid], consumption: [line] }, sources),
      ),
    ).toBe(true)
    for (const provider of ['synthetic-provider', 'another-provider']) {
      const creditReuse = {
        ...line,
        provider,
        credits: [{ documentId: 'b'.repeat(64), sourceHash: paymentSource, amountMicros: '1000' }],
      }
      const invoiceReuse = { ...line, provider, sourceHash: paymentSource }
      for (const consumption of [[creditReuse], [invoiceReuse]])
        expect(
          Result.isFailure(
            makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding: [paid], consumption }, sources),
          ),
        ).toBe(true)
    }
  })

  test('artifact ownership cannot be changed by relabeling the provider', () => {
    const secondSource = '6'.repeat(64)
    const sources = new Set([...verified, secondSource])
    const first = charge()
    const second = { ...first, provider: 'another-provider', documentId: '5'.repeat(64), sourceHash: secondSource }
    expect(
      Result.isFailure(makeOperatingCostReport(inference(), { ...evidence(), consumption: [first, second] }, sources)),
    ).toBe(true)
    const paid = topup()
    const otherPaid = {
      ...paid,
      provider: 'another-provider',
      documentId: '4'.repeat(64),
      invoiceSourceHash: secondSource,
    }
    expect(
      Result.isFailure(
        makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding: [paid, otherPaid] }, sources),
      ),
    ).toBe(true)
    const duplicatedInvoice = {
      ...first,
      provider: 'another-provider',
      documentId: '3'.repeat(64),
      credits: [],
      grossAmountMicros: '4000',
    }
    expect(
      Result.isFailure(
        makeOperatingCostReport(inference(), { ...evidence(), consumption: [first, duplicatedInvoice] }, sources),
      ),
    ).toBe(true)
  })

  test('rejects invoice artifacts reused as credit evidence regardless of import order', () => {
    const line = charge()
    const reused = { ...line, credits: [{ documentId: 'b'.repeat(64), sourceHash: source, amountMicros: '1000' }] }
    expect(
      Result.isFailure(makeOperatingCostReport(inference(), { ...evidence(), consumption: [reused] }, verified)),
    ).toBe(true)
    const futureInvoice = {
      ...line,
      documentId: '6'.repeat(64),
      sourceHash: creditSource,
      credits: [],
      grossAmountMicros: '4000',
    }
    for (const consumption of [
      [line, futureInvoice],
      [futureInvoice, line],
    ])
      expect(Result.isFailure(makeOperatingCostReport(inference(), { ...evidence(), consumption }, verified))).toBe(
        true,
      )
  })

  test('rejects reused payment or credit artifacts under different normalized document identities', () => {
    const additionalSource = '6'.repeat(64)
    const sources = new Set([...verified, additionalSource])
    const funding = {
      ...topup(),
      documentId: '5'.repeat(64),
      invoiceSourceHash: additionalSource,
    }
    expect(
      Result.isFailure(
        makeOperatingCostReport(inference(), { ...evidence(), prepaidFunding: [topup(), funding] }, sources),
      ),
    ).toBe(true)
    const first = charge()
    const second = {
      ...first,
      documentId: '4'.repeat(64),
      sourceHash: additionalSource,
      credits: [{ ...first.credits[0], documentId: '3'.repeat(64), sourceHash: creditSource, amountMicros: '1000' }],
    }
    expect(
      Result.isFailure(makeOperatingCostReport(inference(), { ...evidence(), consumption: [first, second] }, sources)),
    ).toBe(true)
  })

  test('does not expense prepaid credits or double-count the matching invoice and receipt', () => {
    const input = { ...evidence(), prepaidFunding: [topup(), topup()] }
    const report = Result.getOrThrow(makeOperatingCostReport(inference(), input, verified))
    expect(report.prepaidFunding.uniqueInvoices).toBe(1)
    expect(report.prepaidFunding.providerReceiptedPaymentsMicros).toBe('5000000')
    expect(report.knownInvoicedOperatingCostMicros).toBe('0')
    expect(report.knownInferenceTariffCostMicros).toBe('4200')
    expect(report.netPnlAfterKnownInferenceTariffMicros).toBe('995800')
    expect(report.prepaidFunding.balanceMicros).toBeNull()
    expect(report.invoiceReconciled).toBe(false)
    expect(report.totalOperatingCostMicros).toBeNull()
    expect(report.netEconomicPnlMicros).toBeNull()
    expect(report.qualificationInferenceCostMicros).toBeNull()
    expect(report.qualificationPremiumMicros).toBeNull()
    expect(report.qualificationPnlMicros).toBeNull()
  })

  test('reconciles credits and all allocation shares, replacing rather than adding the tariff estimate', () => {
    const line = charge()
    const report = Result.getOrThrow(
      makeOperatingCostReport(inference(), { ...evidence(true), consumption: [line, line] }, verified),
    )
    expect(report.knownInvoicedOperatingCostMicros).toBe('2000')
    expect(report.totalOperatingCostMicros).toBe('2000')
    expect(report.netEconomicPnlMicros).toBe('998000')
    expect(report.invoiceReconciled).toBe(true)
    expect(report.qualificationInferenceCostMicros).toBe('4200')
    expect(report.qualificationPremiumMicros).toBe('2200')
    expect(report.qualificationPnlMicros).toBe('995800')
    expect(report.importedUnallocatedCostMicros).toBe('0')
    const { reportHash, ...material } = report
    expect(reportHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
  })

  test('applies the qualification maximum once and keeps unresolved tariff coverage explicit', () => {
    const base = charge()
    const line = {
      ...base,
      grossAmountMicros: '9000',
      credits: [],
      allocations: [
        {
          ...base.allocations[0],
          accountBindingHash: account,
          sessionDate: '1970-01-01',
          amountMicros: '9000',
          sourceHash: source,
        },
      ],
    }
    const input = { ...evidence(true), consumption: [line] }
    const report = Result.getOrThrow(makeOperatingCostReport(inference(), input, verified))
    expect(report.qualificationInferenceCostMicros).toBe('9000')
    expect(report.netEconomicPnlMicros).toBe('991000')
    expect(report.qualificationPremiumMicros).toBe('0')
    expect(report.qualificationPnlMicros).toBe('991000')
    const missing = Result.getOrThrow(makeOperatingCostReport(inference(true), input, verified))
    expect(missing.invoiceReconciled).toBe(true)
    expect(missing.unknownInferenceUsageCount).toBe(1)
    expect(missing.qualificationInferenceCostMicros).toBeNull()
    expect(missing.qualificationPremiumMicros).toBeNull()
    expect(missing.qualificationPnlMicros).toBeNull()
  })

  test.each([
    { tradingMicros: '0', actualMicros: '-2000', qualificationMicros: '-4200' },
    { tradingMicros: '1000', actualMicros: '-1000', qualificationMicros: '-3200' },
    { tradingMicros: '3000', actualMicros: '1000', qualificationMicros: '-1200' },
  ])('retains all costs when session trading P&L is $tradingMicros micros', (expected) => {
    const report = Result.getOrThrow(
      makeOperatingCostReport(
        inference(),
        {
          ...evidence(true),
          trading: { netPnlAfterExecutionFeesMicros: expected.tradingMicros, sourceHash: source },
          consumption: [charge()],
        },
        verified,
      ),
    )
    expect(report.schemaVersion).toBe('bayn.operating-cost-report.v2')
    expect(report.netEconomicPnlMicros).toBe(expected.actualMicros)
    expect(report.qualificationPnlMicros).toBe(expected.qualificationMicros)
  })

  test.each(Object.values(OperatingCostCategory))(
    'missing %s costs cannot produce qualification profit',
    (category) => {
      const report = Result.getOrThrow(
        makeOperatingCostReport(
          inference(),
          {
            ...evidence(true),
            coverage: evidence(true).coverage.map((row) =>
              row.category === category ? { ...row, status: OperatingCostCoverage.Unknown, sourceHash: null } : row,
            ),
            consumption: [charge()],
          },
          verified,
        ),
      )
      expect(report.netEconomicPnlMicros).toBeNull()
      expect(report.qualificationPnlMicros).toBeNull()
    },
  )

  test('requires explicit evidence for every zero/complete category and all referenced artifacts', () => {
    for (const input of [
      { ...evidence(true), coverage: evidence(true).coverage.slice(1) },
      { ...evidence(true), coverage: evidence(true).coverage.map((c) => ({ ...c, sourceHash: null })) },
      { ...evidence(), accountBindingHash: 'a'.repeat(64) },
      { ...evidence(), asOf: '1970-01-01T00:00:01.000Z' },
    ])
      expect(Result.isFailure(makeOperatingCostReport(inference(), input, verified))).toBe(true)
    expect(Result.isFailure(makeOperatingCostReport(inference(), evidence(), new Set()))).toBe(true)
  })

  test('rejects conflicting duplicates, over-allocation, repeated credits, and unsupported full coverage', () => {
    const line = charge()
    const cases = [
      { ...evidence(), consumption: [line, { ...line, grossAmountMicros: '7000' }] },
      { ...evidence(), consumption: [{ ...line, unallocatedMicros: '1' }] },
      { ...evidence(), consumption: [{ ...line, credits: [...line.credits, ...line.credits] }] },
      { ...evidence(true), consumption: [{ ...line, allocations: [line.allocations[0]], unallocatedMicros: '2000' }] },
      { ...evidence(), consumption: [{ ...line, allocations: [...line.allocations, line.allocations[0]] }] },
      { ...evidence(), prepaidFunding: [topup(), { ...topup(), creditAmountMicros: '6000000' }] },
      { ...evidence(), prepaidFunding: [topup()], consumption: [{ ...line, documentId: topup().documentId }] },
      { ...evidence(), prepaidFunding: [topup(), { ...topup(), documentId: '9'.repeat(64) }] },
    ]
    for (const input of cases)
      expect(Result.isFailure(makeOperatingCostReport(inference(), input, verified))).toBe(true)
  })

  test('supports explicit expense packets without silently accepting malformed extra flags', () => {
    const args = ['--evidence', 'evidence.json', '--rate-card', 'rates.json', '--expenses', 'expenses.json']
    expect(Result.getOrThrow(parseInferenceCostArgs(args))).toMatchObject({
      _tag: 'Evidence',
      expensesPath: 'expenses.json',
    })
    for (const invalid of [
      args.slice(0, -1),
      [...args, '--help'],
      [...args.slice(0, -1), '--help'],
      [...args.slice(0, 4), '--other', 'x'],
    ])
      expect(Result.isFailure(parseInferenceCostArgs(invalid))).toBe(true)
  })

  test('verifies original artifact bytes and detects changed files before any economic report', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-expense-test-' })
        const text = 'synthetic reviewed financial evidence'
        const digest = sha256(text)
        const input = {
          ...evidence(true),
          trading: { netPnlAfterExecutionFeesMicros: '1000000', sourceHash: digest },
          coverage: evidence(true).coverage.map((c) => ({ ...c, sourceHash: digest })),
        }
        yield* fs.writeFileString(`${root}/source.txt`, text)
        yield* fs.writeFileString(
          `${root}/packet.json`,
          JSON.stringify({ evidence: input, artifacts: [{ sha256: digest, path: 'source.txt' }] }),
        )
        const packet = yield* readOperatingCostPacket(`${root}/packet.json`)
        expect(packet.verifiedSourceHashes.has(digest)).toBe(true)
        yield* fs.writeFileString(`${root}/source.txt`, 'changed')
        const changed = yield* Effect.result(readOperatingCostPacket(`${root}/packet.json`))
        expect(Result.isFailure(changed)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
  })

  test('retains filesystem and schema causes behind the bounded packet error', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-expense-cause-' })
        const missing = yield* Effect.result(readOperatingCostPacket(`${root}/missing.json`))
        if (Result.isSuccess(missing)) throw new Error('Missing packet unexpectedly loaded')
        expect(missing.failure.message).toBe('Operating-cost packet could not be read or decoded')
        expect(missing.failure).toHaveProperty('cause')
        yield* fs.writeFileString(`${root}/malformed.json`, '{invalid')
        const malformed = yield* Effect.result(readOperatingCostPacket(`${root}/malformed.json`))
        if (Result.isSuccess(malformed)) throw new Error('Malformed packet unexpectedly loaded')
        expect(malformed.failure.message).toBe(missing.failure.message)
        expect(malformed.failure).toHaveProperty('cause')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
  })

  test('verifies operating-cost reports and standalone evidence reconciliation against tampered totals', () => {
    const completeReport = Result.getOrThrow(
      makeOperatingCostReport(inference(), { ...evidence(true), consumption: [charge()] }, verified),
    )
    const verifiedComplete = Result.getOrThrow(verifyOperatingCostReport(completeReport))
    expect(verifiedComplete.completeForQualification).toBe(true)
    expect(verifiedComplete.actualInferenceMicros).toBe(2000n)
    expect(verifiedComplete.sharedOperatingMicros).toBe(0n)

    const incompleteReport = Result.getOrThrow(makeOperatingCostReport(inference(), evidence(false), verified))
    const verifiedIncomplete = Result.getOrThrow(verifyOperatingCostReport(incompleteReport))
    expect(verifiedIncomplete.completeForQualification).toBe(false)
    expect(verifiedIncomplete.allComplete).toBe(false)

    const { reportHash: _hash, ...material } = completeReport
    const tamperedMaterial = { ...material, totalOperatingCostMicros: '0' }
    const rehashedTampered = {
      ...tamperedMaterial,
      reportHash: Result.getOrThrow(canonicalHashV1Result(tamperedMaterial)),
    }
    const prematureMaterial = { ...material, asOf: '2026-09-03T23:59:59Z' }
    const rehashedPremature = {
      ...prematureMaterial,
      reportHash: Result.getOrThrow(canonicalHashV1Result(prematureMaterial)),
    }
    const orphanTradingMaterial = { ...material, tradingSourceHash: null }
    const rehashedOrphanTrading = {
      ...orphanTradingMaterial,
      reportHash: Result.getOrThrow(canonicalHashV1Result(orphanTradingMaterial)),
    }
    expect(Result.isFailure(verifyOperatingCostReport({ ...completeReport, totalOperatingCostMicros: '0' }))).toBe(true)
    expect(Result.isFailure(verifyOperatingCostReport(rehashedTampered))).toBe(true)
    expect(Result.isFailure(verifyOperatingCostReport(rehashedPremature))).toBe(true)
    expect(Result.isFailure(verifyOperatingCostReport(rehashedOrphanTrading))).toBe(true)

    const reconciledEvidence = Result.getOrThrow(
      reconcileOperatingCostEvidence({ ...evidence(true), consumption: [charge()] }),
    )
    expect(reconciledEvidence.allComplete).toBe(true)
    expect(reconciledEvidence.actualInferenceMicros).toBe(2000n)
    expect(reconciledEvidence.sharedOperatingMicros).toBe(0n)
    expect(
      Result.isFailure(
        reconcileOperatingCostEvidence({
          ...evidence(true),
          consumption: [{ ...charge(), allocations: [], unallocatedMicros: '0' }],
        }),
      ),
    ).toBe(true)
  })
})
