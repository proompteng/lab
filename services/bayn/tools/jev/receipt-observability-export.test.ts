import { NodeFileSystem } from '@effect/platform-node'
import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Sink, Stdio } from 'effect'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import {
  extractJevReceiptObservabilityRow,
  legacyReceiptTsvColumns,
  observabilityTsvColumns,
  readJevReceiptObservability,
  renderJevReceiptObservabilityJson,
  renderJevReceiptObservabilityTsv,
  runJevReceiptObservabilityExport,
} from '@/tools/jev/receipt-observability-export'

const proposalId = 'a'.repeat(64)
const shortProposalId = 'b'.repeat(64)

const makeRequestPayload = (overrides?: {
  readonly displayedBidQuantityAtoms?: string
  readonly includeTradeAnchored?: boolean
  readonly includeMacro?: boolean
}) => ({
  schemaVersion: 'bayn.jev-evaluation-request.v3',
  requestId: '1'.repeat(64),
  cycleId: '2'.repeat(64),
  symbol: 'MSFT',
  observedAt: '2026-12-18T14:40:03.000Z',
  request: {
    protocol: { schemaVersion: 'bayn.jev.protocol.v53' },
    funding: {
      bidMicros: '451000000',
      askMicros: '451100000',
      capitalMicros: '92905770000',
      ...(overrides?.displayedBidQuantityAtoms === undefined
        ? {}
        : { displayedBidQuantityAtoms: overrides.displayedBidQuantityAtoms }),
      ...(overrides?.includeTradeAnchored === true
        ? {
            tradeAnchoredContext: {
              feed: 'iex',
              freshTrade: { priceMicros: '451050000' },
            },
          }
        : {}),
    },
    numericalState: {
      session: { feed: 'iex', observedAt: '2026-12-18T14:40:03.000Z' },
      candidate: { quote: { ageMs: 250 } },
      ...(overrides?.includeMacro === true
        ? {
            macro: {
              long: { regime: 'MILD_HEADWIND', multiplierBps: 7500 },
              short: { regime: 'MILD_TAILWIND', multiplierBps: 10000 },
            },
          }
        : {}),
    },
  },
})

const makeReceiptPayload = (includeComposite: boolean) => ({
  schemaVersion: 'bayn.jev-evaluation-receipt.v3',
  requestId: '1'.repeat(64),
  startedAt: '2026-12-18T14:40:03.100Z',
  completedAt: '2026-12-18T14:40:04.200Z',
  outcome: {
    status: 'COMPLETED',
    completion: {
      completedAt: '2026-12-18T14:40:04.200Z',
      handoff: {
        disposition: {
          status: 'READY',
          evaluation: {
            proposals: [
              { proposalId, source: { setup: 'SUPPORT_RECOVERY' } },
              { proposalId: shortProposalId, positionSide: 'SHORT', source: { setup: 'RESISTANCE_REJECTION' } },
            ],
          },
          jevRequest: {
            state: includeComposite
              ? {
                  schemaVersion: 'bayn.jev-proposal-evidence.v3',
                  proposals: {
                    [proposalId]: {
                      stopBeyondStructure: true,
                      stopTouchedSinceStructure: false,
                      deterministicTargetObstruction: 'ABSENT',
                    },
                    [shortProposalId]: {
                      stopBeyondStructure: false,
                      stopTouchedSinceStructure: true,
                      deterministicTargetObstruction: 'PRESENT',
                    },
                  },
                }
              : { schemaVersion: 'bayn.jev-proposal-evidence.v2' },
          },
        },
      },
      jev: {
        status: 'RECEIVED',
        inference: {
          startedAt: '2026-12-18T14:40:03.200Z',
          completedAt: '2026-12-18T14:40:04.100Z',
          response: {
            model: 'jev-1.14.0',
            answers: { equity_support_recovery_confirmed: { type: 'noul', noul: 0.72 } },
          },
        },
      },
    },
  },
})

describe('Jev receipt observability exporter', () => {
  test('extracts displayed bid depth, spread, trade anchor, macro context, and CompositeGateEvidence strictly causally', () => {
    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeRequestPayload({
        displayedBidQuantityAtoms: '125000000000',
        includeTradeAnchored: true,
        includeMacro: true,
      }),
      receiptPayload: makeReceiptPayload(true),
      observationQuotes: [
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:02.000Z', bid_size: 40, ask_size: 80 },
        // Future quote must be excluded from causal ask/bid depth lookup.
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:05.000Z', bid_size: 999, ask_size: 999 },
      ],
      preMarketBars: [
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 1,
          event_at: '2026-12-18T14:28:00.000Z',
          open: 449,
          high: 452,
          low: 448.5,
          close: 450,
          volume: 1000,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 1,
          event_at: '2026-12-18T14:29:00.000Z',
          open: 450,
          high: 453,
          low: 449.5,
          close: 451,
          volume: 2000,
        },
        // Must be excluded: RTH bar, post-open timestamp, and non-final bar.
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'regular',
          is_final: 1,
          event_at: '2026-12-18T14:30:00.000Z',
          open: 451,
          high: 460,
          low: 440,
          close: 455,
          volume: 99999,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 1,
          event_at: '2026-12-18T14:31:00.000Z',
          open: 451,
          high: 470,
          low: 430,
          close: 465,
          volume: 99999,
        },
        {
          symbol: 'MSFT',
          feed: 'sip',
          market_session: 'pre',
          is_final: 0,
          event_at: '2026-12-18T14:27:00.000Z',
          open: 400,
          high: 500,
          low: 400,
          close: 450,
          volume: 50000,
        },
      ],
      priorRegularCloseMicros: '446000000',
      regularOpenAt: '2026-12-18T14:30:00.000Z',
    })

    expect(row.protocolSchemaVersion).toBe('bayn.jev.protocol.v53')
    expect(row.spreadBps).toBeCloseTo(2.217049, 5)
    expect(row.displayedBidQuantityAtoms).toBe('125000000000')
    expect(row.displayedBidShares).toBe(125)
    expect(row.displayedAskShares).toBe(80)
    expect(row.quoteAgeMs).toBe(250)
    expect(row.quoteFeed).toBe('iex')
    expect(row.tradeAnchoredPriceMicros).toBe('451050000')
    expect(row.compositeEvidenceVersion).toBe('bayn.jev-proposal-evidence.v3')
    expect(row.proposalGateEvidence).toEqual([
      {
        proposalId,
        setup: 'SUPPORT_RECOVERY',
        positionSide: 'LONG',
        stopBeyondStructure: true,
        stopTouchedSinceStructure: false,
        deterministicTargetObstruction: 'ABSENT',
      },
      {
        proposalId: shortProposalId,
        setup: 'RESISTANCE_REJECTION',
        positionSide: 'SHORT',
        stopBeyondStructure: false,
        stopTouchedSinceStructure: true,
        deterministicTargetObstruction: 'PRESENT',
      },
    ])
    expect(row.allProposalsStopBeyondStructure).toBe(false)
    expect(row.anyProposalStopTouchedSinceStructure).toBe(true)
    expect(row.anyProposalDeterministicTargetObstructed).toBe(true)
    expect(row.macroLongRegime).toBe('MILD_HEADWIND')
    expect(row.macroLongMultiplierBps).toBe(7500)
    expect(row.macroShortRegime).toBe('MILD_TAILWIND')
    expect(row.macroShortMultiplierBps).toBe(10000)
    expect(row.preMarket).toEqual({
      feed: 'sip',
      barCount: 2,
      openMicros: '449000000',
      highMicros: '453000000',
      lowMicros: '448500000',
      lastCloseMicros: '451000000',
      rangeBps: 99.778271,
      volume: 3000,
      gapFromPriorCloseBps: 112.107623,
    })
  })

  test('falls back to causal observation quote bid depth and returns honest nulls when CompositeGateEvidence or pre-market bars are absent', () => {
    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeRequestPayload(),
      receiptPayload: makeReceiptPayload(false),
      observationQuotes: [
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:02.500Z', bid_size: 42, ask_size: 65 },
        { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:09.000Z', bid_size: 500, ask_size: 500 },
      ],
    })

    expect(row.displayedBidQuantityAtoms).toBe('42000000000')
    expect(row.displayedBidShares).toBe(42)
    expect(row.displayedAskShares).toBe(65)
    expect(row.compositeEvidenceVersion).toBeNull()
    expect(row.proposalGateEvidence).toEqual([])
    expect(row.allProposalsStopBeyondStructure).toBeNull()
    expect(row.anyProposalStopTouchedSinceStructure).toBeNull()
    expect(row.anyProposalDeterministicTargetObstructed).toBeNull()
    expect(row.preMarket.barCount).toBe(0)
    expect(row.preMarket.rangeBps).toBeNull()
    expect(row.preMarket.gapFromPriorCloseBps).toBeNull()
  })

  test('TSV preserves the exact 14 legacy jev_completed_receipts columns first and CLI fixture mode works offline', async () => {
    const row = extractJevReceiptObservabilityRow({
      requestPayload: makeRequestPayload({ displayedBidQuantityAtoms: '50000000000' }),
      receiptPayload: makeReceiptPayload(true),
    })
    const tsv = renderJevReceiptObservabilityTsv([row])
    const [header, body] = tsv.split('\n')
    expect(header?.split('\t').slice(0, 14)).toEqual([...legacyReceiptTsvColumns])
    expect(header?.split('\t')).toEqual([...observabilityTsvColumns])
    expect(body?.split('\t')).toHaveLength(observabilityTsvColumns.length)
    expect(JSON.parse(renderJevReceiptObservabilityJson([row]))).toMatchObject({
      schemaVersion: 'bayn.jev-receipt-observability-export.v1',
      rowCount: 1,
    })

    const dir = await mkdtemp(join(tmpdir(), 'bayn-jev-obs-export-'))
    try {
      const fixturePath = join(dir, 'fixture.json')
      await writeFile(
        fixturePath,
        JSON.stringify({
          rows: [
            {
              requestPayload: makeRequestPayload({ displayedBidQuantityAtoms: '50000000000' }),
              receiptPayload: makeReceiptPayload(true),
            },
          ],
        }),
      )
      const output: string[] = []
      const layer = Layer.mergeAll(
        NodeFileSystem.layer,
        Stdio.layerTest({
          stdout: () =>
            Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => void output.push(String(chunk)))),
        }),
      )
      await Effect.runPromise(
        runJevReceiptObservabilityExport(['--fixture', fixturePath, '--format', 'tsv']).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- CLI fixture test
          Effect.provide(layer),
        ),
      )
      expect(output.join('').replace(/\n$/, '')).toBe(tsv)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('readJevReceiptObservability queries inside REPEATABLE READ READ ONLY transaction', async () => {
    const queries: string[] = []
    const sql = postgresQueryFixture(
      Object.assign(
        (parts: TemplateStringsArray) => {
          const statement = parts.join('?').trimStart()
          queries.push(statement)
          if (statement.startsWith('SET ')) return Effect.succeed([])
          return Effect.succeed([
            {
              requestPayload: makeRequestPayload({ displayedBidQuantityAtoms: '75000000000' }),
              receiptPayload: makeReceiptPayload(true),
              observationQuotes: [
                { symbol: 'MSFT', feed: 'iex', event_at: '2026-12-18T14:40:02.000Z', bid_size: 75, ask_size: 90 },
              ],
              preMarketBars: [],
            },
          ])
        },
        { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
      ),
    )
    const rows = await Effect.runPromise(readJevReceiptObservability(sql, 'paper-account', '2026-12-18'))
    expect(queries[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    expect(queries[3]).toContain("obs.observed_at = (req.payload->>'observedAt')::timestamptz")
    expect(queries[3]).toContain("obs.payload->>'authorityGenerationHash' = req.authority_generation_hash")
    expect(queries[3]).toContain("obs.payload->'manifest'->>'observedAt' = req.payload->>'observedAt'")
    expect(queries[3]).toContain("obs.payload->'manifest'->>'snapshotId' = req.snapshot_id")
    expect(queries[3]).toContain("obs.payload->'manifest'->'candidateSymbols' ? req.symbol")
    expect(queries[3]).toContain('candidateExclusions')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.displayedBidShares).toBe(75)
    expect(rows[0]?.compositeEvidenceVersion).toBe('bayn.jev-proposal-evidence.v3')
  })
})
