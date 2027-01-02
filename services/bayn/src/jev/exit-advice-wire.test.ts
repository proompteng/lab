import { describe, expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Redacted, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { canonicalHashV1Result, sha256 } from '../hash'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { ShortEntrySetup } from './short-entry'
import { JevClient, JevClientLive } from './client'
import { jevEndpoint, jevModel } from './contract'
import {
  buildJevExitAdviceQuestions,
  buildJevExitAdviceRequest,
  JEV_EXIT_ADVICE_CHART_ASSET_PREFIX,
  JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
  lintJevExitAdviceRequest,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
  validateJevExitAdviceRequest,
} from './exit-advice'
import { nativeJevFixture } from './native.test-support'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  decodeJevProtocol,
} from './protocol'
import { activeStrategyBehaviorHash, activeStrategyName } from '../strategy'
import { SINGLE_STAGE_MAX_STATE_BYTES } from './single-stage-kernel'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const ASSET_KEY_PATTERN = /^bayn_chart_image_[0-9a-f]{64}$/
const ASSET_KEY_GLOBAL_PATTERN = /bayn_chart_image_[0-9a-f]{64}/g
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))

const makeQuote = (symbol: string, bidPrice: number, askPrice: number, eventAt: string): IntradayQuote => ({
  provider: 'alpaca',
  universeId: 'test',
  universeSymbolHash: '0'.repeat(64),
  feed: 'iex',
  marketSession: 'regular',
  delayClass: 'real_time_exchange_only',
  symbol,
  eventAt,
  ingestedAt: eventAt,
  sourceTopic: 'quotes',
  sourcePartition: 0,
  sourceOffset: '1',
  schemaVersion: 1,
  bidPrice,
  bidSize: 300,
  askPrice,
  askSize: 300,
})

const makeBars = (symbol: string, startIso: string, closes: readonly number[]): IntradayBar[] => {
  const startMs = Date.parse(startIso)
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    const high = Math.max(open, close) + 0.01
    const low = Math.min(open, close) - 0.01
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt: new Date(startMs + idx * 60_000).toISOString(),
      ingestedAt: new Date(startMs + (idx + 1) * 60_000).toISOString(),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high,
      low,
      close,
      volume: 1000,
      vwap: (high + low + close) / 3,
      tradeCount: '10',
    }
  })
}

const buildScenarioFacts = (side: 'LONG' | 'SHORT', barCount = 16) => {
  const at = '2026-09-04T14:47:10.000Z'
  const fillAt = '2026-09-04T14:31:00.000Z'
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const baseSymbol = native.portfolio.entryFills[0]!.symbol
  const basePlan = native.portfolio.exitPolicy.plans[baseSymbol]!
  const basePos = native.portfolio.brokerState.positions.find((p) => p.symbol === baseSymbol)!
  const entryMicros = BigInt(basePos.averageEntryPriceMicros)
  const entryPrice = Number(entryMicros) / 1_000_000
  const absQtyAtoms =
    BigInt(basePos.quantityAtoms) < 0n ? -BigInt(basePos.quantityAtoms) : BigInt(basePos.quantityAtoms)
  const qtyAtoms = side === 'SHORT' ? -absQtyAtoms : absQtyAtoms
  const stopPriceMicros =
    side === 'SHORT' ? ((entryMicros * 10_150n) / 10_000n).toString() : ((entryMicros * 9_850n) / 10_000n).toString()
  const stopLimitPriceMicros =
    side === 'SHORT' ? ((entryMicros * 10_170n) / 10_000n).toString() : ((entryMicros * 9_830n) / 10_000n).toString()
  const profitLimitPriceMicros =
    side === 'SHORT' ? ((entryMicros * 9_000n) / 10_000n).toString() : ((entryMicros * 11_000n) / 10_000n).toString()

  const makeUpdatedExitPlan = (): FundedEntryExitPlan => {
    if (side === 'SHORT') {
      if (isShortExitPlan(basePlan)) {
        return {
          ...basePlan,
          levels: {
            ...basePlan.levels,
            stopPriceMicros,
            stopLimitPriceMicros,
            profitLimitPriceMicros,
          },
        } as FundedEntryExitPlan
      }
      return {
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
        collateralMicros: ((absQtyAtoms * entryMicros * 3n) / (2n * 1_000_000_000n)).toString(),
        maximumQuantityAtoms: absQtyAtoms.toString(),
        saleNetProceedsMicros: ((absQtyAtoms * entryMicros) / 1_000_000_000n).toString(),
        estimatedStopPnlMicros: '-100000000',
        estimatedTargetPnlMicros: '1000000000',
        levels: {
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
          positionSide: 'SHORT',
          rule: 'source-anchored-complete-plan',
          proposalId: '0'.repeat(64),
          sourceStartAt: basePlan.levels.sourceStartAt,
          sourceEndAt: basePlan.levels.sourceEndAt,
          symbol: baseSymbol,
          stopPriceMicros,
          stopLimitPriceMicros,
          profitLimitPriceMicros,
          minimumEntryPriceMicros: entryMicros.toString(),
          maximumHoldingMinutes: 104,
          source: {
            setup: ShortEntrySetup.ResistanceRejection,
            resistanceBarId: 'bar-1',
            supportBarId: 'bar-2',
            targetBasis: 'OBSERVED_SUPPORT',
          },
        },
      }
    }
    if (isShortExitPlan(basePlan)) {
      throw new Error('Expected LONG base exit plan from fixture')
    }
    return {
      ...basePlan,
      levels: {
        ...basePlan.levels,
        stopPriceMicros,
        stopLimitPriceMicros,
        profitLimitPriceMicros,
      },
    } as FundedEntryExitPlan
  }
  const exitPlan = makeUpdatedExitPlan()
  const portfolio = {
    ...native.portfolio,
    brokerState: {
      ...native.portfolio.brokerState,
      positions: [
        {
          ...basePos,
          quantityAtoms: qtyAtoms.toString(),
        },
      ],
    },
    exitPolicy: {
      ...native.portfolio.exitPolicy,
      plans: { [baseSymbol]: exitPlan },
    },
  }
  const short = isShortExitPlan(exitPlan)
  expect(short).toBe(side === 'SHORT')

  const closes = Array.from({ length: barCount }, (_, i) =>
    short ? entryPrice * (1 + (i + 1) * 0.0003) : entryPrice * (1 - (i + 1) * 0.0003),
  )
  const lastClose = closes.at(-1) ?? (short ? entryPrice * 1.003 : entryPrice * 0.997)
  const quote = makeQuote(baseSymbol, lastClose - 0.01, lastClose + 0.01, at)
  const contextSnapshot = {
    bars: makeBars(baseSymbol, fillAt, closes),
    quotes: [quote],
    trades: [],
    latestQuotes: { [baseSymbol]: quote },
    manifest: {
      rangeEndAt: '2026-09-04T14:47:00.000Z',
      snapshotId: 'b'.repeat(64),
    },
  } as unknown as StrategyMarketSnapshot
  return Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio,
      exitPlan,
      protocol: v60,
      symbol: baseSymbol,
      observedAt: at,
      exitAt: '2026-09-04T17:00:00.000Z',
      quote,
    }),
  ).withMarketContext(contextSnapshot)
}

const captureManageWire = async (requestInput: unknown) => {
  let capturedUrl = ''
  let capturedHeaders: { contentEncoding?: string; contentType?: string; images?: string } = {}
  let capturedRawJson = ''
  let capturedCompressed = false

  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      capturedUrl = url.toString()
      capturedHeaders = {
        contentEncoding: request.headers['content-encoding'],
        contentType: request.headers['content-type'],
        images: request.headers['typesafe-danger-zone-images'],
      }
      if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array body')
      capturedCompressed = request.headers['content-encoding'] === 'zstd'
      const bytes = capturedCompressed ? zstdDecompressSync(request.body.body) : request.body.body
      capturedRawJson = Buffer.from(bytes).toString('utf8')
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ error: 'recording transport' }), { status: 400 }),
      )
    }),
  )

  const result = await Effect.runPromise(
    JevClient.pipe(
      Effect.flatMap((client) => client.evaluate(requestInput, 1000)),
      Effect.provide(JevClientLive(Redacted.make('test-key'), 1000)),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.result,
    ),
  )

  const parsed = JSON.parse(capturedRawJson) as Record<string, unknown>
  return {
    result,
    url: capturedUrl,
    headers: capturedHeaders,
    compressed: capturedCompressed,
    rawJson: capturedRawJson,
    body: parsed,
  }
}

const countTokenOccurrences = (value: unknown, pattern: RegExp): number => {
  if (typeof value === 'string') return (value.match(pattern) ?? []).length
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countTokenOccurrences(item, pattern), 0)
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).reduce(
      (sum, [key, child]) => sum + countTokenOccurrences(key, pattern) + countTokenOccurrences(child, pattern),
      0,
    )
  }
  return 0
}

describe('Jev MANAGE HTTP wire boundary', () => {
  test.each(['LONG', 'SHORT'] as const)(
    '%s chart request serializes exactly one verified PNG handle matching asset, digest, header, and questions',
    async (side) => {
      const facts = buildScenarioFacts(side, 16)
      expect(facts.positionSide).toBe(side)
      expect(facts.hasChart).toBe(true)

      const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
      const wire = await captureManageWire(built.request)

      expect(wire.url).toBe(jevEndpoint)
      expect(wire.headers.images).toBe('true')
      expect(wire.headers.contentType).toBe('application/json')
      expect(wire.body['model']).toBe(jevModel)
      expect(Result.getOrThrow(canonicalHashV1Result(wire.body))).toBe(built.requestHash)

      const state = wire.body['state'] as Record<string, unknown>
      expect(state['task']).toEqual({ decisionPurpose: 'MANAGE' })
      expect(state['position']).toMatchObject({ side })
      expect(state['legend']).toBeDefined()
      expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThanOrEqual(SINGLE_STAGE_MAX_STATE_BYTES)

      const assets = wire.body['assets'] as Record<string, { type: string; format: string; data_base64: string }>
      expect(assets).toBeDefined()
      const assetEntries = Object.entries(assets)
      expect(assetEntries).toHaveLength(1)
      const [assetKey, asset] = assetEntries[0]!
      expect(assetKey).toMatch(ASSET_KEY_PATTERN)
      expect(asset.type).toBe('image')
      expect(asset.format).toBe('png')

      const pngBytes = Buffer.from(asset.data_base64, 'base64')
      expect(pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
      const digest = sha256(pngBytes)
      expect(assetKey).toBe(`${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${digest}`)

      expect(state['chart']).toBe(assetKey)
      const exactKeyPattern = new RegExp(assetKey, 'g')
      const questions = wire.body['questions']
      expect(countTokenOccurrences({ state, questions }, exactKeyPattern)).toBe(1)
      expect(countTokenOccurrences({ state, questions }, ASSET_KEY_GLOBAL_PATTERN)).toBe(1)
      expect(questions).toEqual(buildJevExitAdviceQuestions(side))

      expect(state['schemaVersion']).toBe('bayn.jev-exit-advice-state.v2')
      expect(JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION).toBe('bayn.jev-exit-advice-state.v2')
    },
  )

  test('no-chart request omits image header, asset, and legend with zero asset handles', async () => {
    const facts = { ...buildScenarioFacts('SHORT', 16), hasChart: false }
    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    const wire = await captureManageWire(built.request)

    expect(wire.url).toBe(jevEndpoint)
    expect(wire.headers.images).toBeUndefined()
    expect(wire.body['assets']).toBeUndefined()

    const state = wire.body['state'] as Record<string, unknown>
    expect(state['schemaVersion']).toBe('bayn.jev-exit-advice-state.v2')
    expect(state['task']).toEqual({ decisionPurpose: 'MANAGE' })
    expect(state['chart']).toBe('UNAVAILABLE')
    expect(state['legend']).toBeUndefined()
    expect('legend' in state).toBe(false)
    expect(countTokenOccurrences(wire.body, ASSET_KEY_GLOBAL_PATTERN)).toBe(0)
    expect(wire.body['questions']).toEqual(buildJevExitAdviceQuestions('SHORT'))
  })

  test('rejects unused, extra, empty, switched, corrupted, duplicated, and altered chart assets', () => {
    const facts = buildScenarioFacts('SHORT', 16)
    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    const base = structuredClone(built.request) as {
      model: string
      state: Record<string, unknown>
      questions: Record<string, unknown>
      assets: Record<string, { type: string; format: string; data_base64: string }>
    }
    const [assetKey, asset] = Object.entries(base.assets)[0]!
    const validPng = Buffer.from(asset.data_base64, 'base64')
    const otherPng = Buffer.concat([validPng, Buffer.from([0])])
    const otherKey = `${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${sha256(otherPng)}`

    const expectRejected = (label: string, candidate: unknown, expectedCode?: string) => {
      const issues = lintJevExitAdviceRequest(candidate)
      expect(issues.length, label).toBeGreaterThan(0)
      if (expectedCode !== undefined) {
        expect(
          issues.some((i) => i.code === expectedCode),
          `${label}: expected code ${expectedCode}, got ${JSON.stringify(issues)}`,
        ).toBe(true)
      }
      expect(Result.isFailure(validateJevExitAdviceRequest(candidate)), `${label}: validate`).toBe(true)
    }

    // Valid baseline passes
    expect(lintJevExitAdviceRequest(base)).toEqual([])
    expect(Result.isSuccess(validateJevExitAdviceRequest(base))).toBe(true)

    // Unused asset with AVAILABLE / UNAVAILABLE
    expectRejected('unused asset AVAILABLE', { ...base, state: { ...base.state, chart: 'AVAILABLE' } }, 'assets')
    expectRejected('unused asset UNAVAILABLE', { ...base, state: { ...base.state, chart: 'UNAVAILABLE' } }, 'assets')

    // Extra asset and empty assets object
    expectRejected(
      'extra asset',
      {
        ...base,
        assets: {
          ...base.assets,
          [otherKey]: { type: 'image', format: 'png', data_base64: otherPng.toString('base64') },
        },
      },
      'assets',
    )
    expectRejected('empty assets', { ...base, assets: {} }, 'assets')

    // Switched asset (state.chart points to otherKey while assets holds assetKey; or bytes hash differs)
    expectRejected('switched state.chart key', { ...base, state: { ...base.state, chart: otherKey } }, 'assets')
    expectRejected(
      'switched PNG bytes',
      {
        ...base,
        assets: { [assetKey]: { type: 'image', format: 'png', data_base64: otherPng.toString('base64') } },
      },
      'assets',
    )

    // Corrupted asset (invalid base64, non-PNG magic bytes, truncated PNG)
    expectRejected(
      'invalid base64',
      { ...base, assets: { [assetKey]: { type: 'image', format: 'png', data_base64: '!!!not-base64!!!' } } },
      'assets',
    )
    const nonPng = Buffer.from('not-a-png-file-at-all')
    const nonPngKey = `${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${sha256(nonPng)}`
    expectRejected(
      'non-PNG magic bytes',
      {
        ...base,
        state: { ...base.state, chart: nonPngKey },
        assets: { [nonPngKey]: { type: 'image', format: 'png', data_base64: nonPng.toString('base64') } },
      },
      'assets',
    )
    const truncated = validPng.subarray(0, 4)
    const truncatedKey = `${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${sha256(truncated)}`
    expectRejected(
      'truncated PNG',
      {
        ...base,
        state: { ...base.state, chart: truncatedKey },
        assets: { [truncatedKey]: { type: 'image', format: 'png', data_base64: truncated.toString('base64') } },
      },
      'assets',
    )

    // Duplicate handle in another state field or in a question
    expectRejected('duplicate handle in state', { ...base, state: { ...base.state, extraRef: assetKey } }, 'assets')
    const firstQuestionKey = Object.keys(base.questions)[0]!
    const firstQuestion = base.questions[firstQuestionKey] as Record<string, unknown>
    expectRejected(
      'duplicate handle in question',
      {
        ...base,
        questions: {
          ...base.questions,
          [firstQuestionKey]: { ...firstQuestion, text: `${String(firstQuestion['text'])} ${assetKey}` },
        },
      },
      'assets',
    )

    // Altered handle at $.state.chart fails both hash/numeric_state lint and asset match
    const alteredHandle = `${assetKey.slice(0, -1)}${assetKey.endsWith('0') ? '1' : '0'}`
    expectRejected('altered chart handle', { ...base, state: { ...base.state, chart: alteredHandle } }, 'hash')

    // General single-stage lint remains active on non-chart fields
    expectRejected('hash in other state field', { ...base, state: { ...base.state, note: 'a'.repeat(64) } }, 'hash')
    expectRejected(
      'numeric string in other state field',
      { ...base, state: { ...base.state, note: '12345' } },
      'numeric_state',
    )

    // makeJevExitAdviceEvaluationRequest fails closed on tampered MANAGE request
    const tampered = { ...base, state: { ...base.state, chart: 'AVAILABLE' } }
    const evalResult = makeJevExitAdviceEvaluationRequest({
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      snapshotId: 'c'.repeat(64),
      symbol: facts.symbol,
      observedAt: '2026-09-04T14:47:10.000Z',
      expiresAt: '2026-09-04T14:47:40.000Z',
      requestHash: Result.getOrThrow(canonicalHashV1Result(tampered)),
      request: tampered as unknown as typeof built.request,
    })
    expect(Result.isFailure(evalResult)).toBe(true)
  })

  test('sealed serving identity and ENTRY protocol remain unchanged', () => {
    // Matches argocd/applications/bayn/alpaca-sealedsecret.yaml mandate identity
    expect(activeStrategyName).toBe('jev')
    expect(activeStrategyBehaviorHash).toBe('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67')
    expect(candidateJevProtocolV60OrderFlowIdentity.schemaVersion).toBe('bayn.jev.protocol.v60')
    expect(candidateJevProtocolV60OrderFlowIdentity.parameterHash).toBe(
      '50138e53385cebdbadb8c0f20bac8f2611ef1255a6275f42500f15eacd204825',
    )
    expect(candidateJevProtocolV60OrderFlowIdentity.protocolHash).toBe(
      'd1a99ff4ca0bc68559b28197e59d17a96127c3ac6a9b17ada781cd490c41f95a',
    )
  })
})
