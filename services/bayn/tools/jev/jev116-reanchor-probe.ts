import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Result } from 'effect'

import { renderAnnotatedChart, type AnnotatedChartOverlay } from '@/src/jev/annotated-chart-renderer'
import type { VisualBar } from '@/src/jev/chart-evidence'
import { jevEndpoint } from '@/src/jev/contract'
import type { StructuralDirection, StructuralSetupKind } from '@/src/jev/structural-candidates'
import {
  buildV55SingleStageRequest,
  evaluateChoiceOrderInvariance,
  lintV55JevRequest,
  reverseV55ChoiceOptions,
  V55_JEV_MODEL,
  V55JevResponseSchema,
  type PreparedV55JevRequest,
  type V55JaggednessLintIssue,
  type V55JevRequest,
} from '@/src/jev/v55-single-stage-questions'
import { strictParseOptions } from '@/src/schemas'
import { Schema } from 'effect'

export const PROMO_COST_NANO_USD_PER_TOKEN = 21n // $0.021 / Mtok
export const STANDARD_COST_NANO_USD_PER_TOKEN = 42n // $0.042 / Mtok
export const MAX_ALLOWED_CONFIRM_SPEND_USD = 2.0
export const IMAGE_TOKENS_PER_640X384_PNG = 768

export interface HistoricalReceiptRecord {
  readonly rid: string
  readonly sym: string
  readonly obs: string
  readonly proto: string | null
  readonly proposalId: string
  readonly setup: string
  readonly side: string
  readonly stop: number
  readonly target: number
  readonly max_entry: number | null
  readonly min_entry: number | null
  readonly funding?: {
    readonly acquisitionCostMicros?: string
    readonly estimatedStopNetMicros?: string
    readonly estimatedTargetNetMicros?: string
    readonly estimatedStopPnlMicros?: string
    readonly estimatedTargetPnlMicros?: string
  }
  readonly facts?: {
    readonly microstructureBuckets?: {
      readonly structureLocation?: string
    }
  }
}

export interface ProbeCliOptions {
  readonly inputPath: string
  readonly barsTsvPath?: string
  readonly outPath?: string
  readonly limit: number
  readonly symbols?: readonly string[]
  readonly includeReversedChoice: boolean
  readonly dryRun: boolean
  readonly execute: boolean
  readonly confirmSpendUsd?: number
  readonly help: boolean
}

export interface TokenAndCostEstimate {
  readonly textBytes: number
  readonly imageCount: number
  readonly textTokensEstimate: number
  readonly imageTokensEstimate: number
  readonly totalInputTokensEstimate: number
  readonly promoCostNanoUsd: bigint
  readonly standardCostNanoUsd: bigint
  readonly promoCostUsd: number
  readonly standardCostUsd: number
}

export interface ProbeRequestBundle {
  readonly rid: string
  readonly proposalId: string
  readonly symbol: string
  readonly protocol: string
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly chartSource: 'REAL_BARS_TSV' | 'RECEIPT_GEOMETRY_SYNTHETIC'
  readonly pngBytes: number
  readonly pngHash: string
  readonly forward: PreparedV55JevRequest
  readonly reversed: PreparedV55JevRequest | null
  readonly forwardLintIssues: readonly V55JaggednessLintIssue[]
  readonly reversedLintIssues: readonly V55JaggednessLintIssue[]
  readonly forwardCost: TokenAndCostEstimate
  readonly reversedCost: TokenAndCostEstimate | null
}

export interface ProbeExecutionSummary {
  readonly mode: 'DRY_RUN' | 'EXECUTED'
  readonly model: typeof V55_JEV_MODEL
  readonly inputPath: string
  readonly totalReceiptsRead: number
  readonly supportedReceiptsFound: number
  readonly sampledReceipts: number
  readonly uniqueSymbols: readonly string[]
  readonly includesMu: boolean
  readonly setupCounts: Readonly<Record<StructuralSetupKind, number>>
  readonly includeReversedChoice: boolean
  readonly totalRequestsPrepared: number
  readonly totalLintIssues: number
  readonly totalPngBytes: number
  readonly meanPngBytes: number
  readonly totalInputTokensEstimate: number
  readonly totalPromoCostUsd: number
  readonly totalStandardCostUsd: number
  readonly confirmSpendUsd: number | null
  readonly liveHttpCallsExecuted: number
  readonly choiceOrderDriftSummary: {
    readonly evaluatedPairs: number
    readonly maxObservedDrift: number | null
    readonly passedPairs: number
  }
}

export type ProbeFetchFn = (
  url: string,
  init: {
    readonly method: 'POST'
    readonly headers: Readonly<Record<string, string>>
    readonly body: string
  },
) => Promise<{ readonly ok: boolean; readonly status: number; readonly json: () => Promise<unknown> }>

const SUPPORTED_SETUPS = new Set<StructuralSetupKind>(['SUPPORT_RECOVERY', 'BASE_BREAKOUT', 'RESISTANCE_REJECTION'])

const isSupportedSetup = (value: string): value is StructuralSetupKind =>
  SUPPORTED_SETUPS.has(value as StructuralSetupKind)

export const parseProbeCliArgs = (argv: readonly string[]): ProbeCliOptions => {
  let inputPath = ''
  let barsTsvPath: string | undefined
  let outPath: string | undefined
  let limit = 150
  let symbols: string[] | undefined
  let includeReversedChoice = true
  let explicitDryRun = false
  let execute = false
  let confirmSpendUsd: number | undefined
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--dry-run') {
      explicitDryRun = true
    } else if (arg === '--execute') {
      execute = true
    } else if (arg === '--no-reversed-choice') {
      includeReversedChoice = false
    } else if (arg === '--input') {
      const next = argv[++i]
      if (next === undefined || next.startsWith('--')) throw new Error('--input requires a file path')
      inputPath = next
    } else if (arg === '--bars-tsv') {
      const next = argv[++i]
      if (next === undefined || next.startsWith('--')) throw new Error('--bars-tsv requires a file path')
      barsTsvPath = next
    } else if (arg === '--out') {
      const next = argv[++i]
      if (next === undefined || next.startsWith('--')) throw new Error('--out requires an output file path')
      outPath = next
    } else if (arg === '--limit') {
      const next = argv[++i]
      const parsed = Number(next)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000) {
        throw new Error('--limit must be an integer between 1 and 10000')
      }
      limit = parsed
    } else if (arg === '--symbols') {
      const next = argv[++i]
      if (next === undefined || next.trim().length === 0) throw new Error('--symbols requires comma-separated symbols')
      symbols = next
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s.length > 0)
    } else if (arg === '--confirm-spend-usd') {
      const next = argv[++i]
      const parsed = Number(next)
      if (next === undefined || !Number.isFinite(parsed)) {
        throw new Error('--confirm-spend-usd requires a finite USD amount')
      }
      confirmSpendUsd = parsed
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }

  if (explicitDryRun && execute) {
    throw new Error('Cannot pass both --dry-run and --execute')
  }

  const dryRun = !execute
  return {
    inputPath,
    ...(barsTsvPath === undefined ? {} : { barsTsvPath }),
    ...(outPath === undefined ? {} : { outPath }),
    limit,
    ...(symbols === undefined ? {} : { symbols }),
    includeReversedChoice,
    dryRun,
    execute,
    ...(confirmSpendUsd === undefined ? {} : { confirmSpendUsd }),
    help,
  }
}

/**
 * Hard fail-closed spend guard.
 * Defaults to DRY_RUN and refuses any live HTTP call unless:
 * 1. `--execute` is explicitly set (and `--dry-run` is false),
 * 2. `--confirm-spend-usd` is explicitly set with `0 < value <= 2.00`,
 * 3. Conservative estimated spend (at standard $0.042/Mtok rate) <= `--confirm-spend-usd`,
 * 4. Non-empty `TYPESAFE_API_KEY` is provided.
 */
export const validateExecutionGuard = (input: {
  readonly dryRun: boolean
  readonly execute: boolean
  readonly confirmSpendUsd: number | undefined
  readonly estimatedStandardCostUsd: number
  readonly apiKey: string | undefined
}): Result.Result<{ readonly mode: 'DRY_RUN' | 'EXECUTE' }, Error> => {
  if (input.dryRun && !input.execute) {
    return Result.succeed({ mode: 'DRY_RUN' })
  }
  if (input.dryRun && input.execute) {
    return Result.fail(new Error('Refusing execution: --dry-run and --execute are mutually exclusive'))
  }
  if (input.confirmSpendUsd === undefined || !Number.isFinite(input.confirmSpendUsd) || input.confirmSpendUsd <= 0) {
    return Result.fail(
      new Error('Refusing live TypeSafe HTTP spend: explicit --confirm-spend-usd > 0 and <= 2.00 is required'),
    )
  }
  if (input.confirmSpendUsd > MAX_ALLOWED_CONFIRM_SPEND_USD) {
    return Result.fail(
      new Error(
        `Refusing live TypeSafe HTTP spend: --confirm-spend-usd (${input.confirmSpendUsd.toFixed(2)}) exceeds hard cap $${MAX_ALLOWED_CONFIRM_SPEND_USD.toFixed(2)}`,
      ),
    )
  }
  if (input.estimatedStandardCostUsd > input.confirmSpendUsd) {
    return Result.fail(
      new Error(
        `Refusing live TypeSafe HTTP spend: conservative standard-rate estimate ($${input.estimatedStandardCostUsd.toFixed(6)}) exceeds --confirm-spend-usd ($${input.confirmSpendUsd.toFixed(2)})`,
      ),
    )
  }
  if (input.apiKey === undefined || input.apiKey.trim().length === 0) {
    return Result.fail(new Error('Refusing live TypeSafe HTTP spend: TYPESAFE_API_KEY environment variable is missing'))
  }
  return Result.succeed({ mode: 'EXECUTE' })
}

export const estimateV55RequestTokensAndCost = (request: V55JevRequest): TokenAndCostEstimate => {
  const imageCount = Object.keys(request.assets).length
  const textPayload = JSON.stringify({
    model: request.model,
    state: request.state,
    questions: request.questions,
  })
  const textBytes = Buffer.byteLength(textPayload, 'utf8')
  const textTokensEstimate = Math.ceil(textBytes / 3.5)
  const imageTokensEstimate = imageCount * IMAGE_TOKENS_PER_640X384_PNG
  const totalInputTokensEstimate = textTokensEstimate + imageTokensEstimate
  const promoCostNanoUsd = BigInt(totalInputTokensEstimate) * PROMO_COST_NANO_USD_PER_TOKEN
  const standardCostNanoUsd = BigInt(totalInputTokensEstimate) * STANDARD_COST_NANO_USD_PER_TOKEN
  return {
    textBytes,
    imageCount,
    textTokensEstimate,
    imageTokensEstimate,
    totalInputTokensEstimate,
    promoCostNanoUsd,
    standardCostNanoUsd,
    promoCostUsd: Number(promoCostNanoUsd) / 1e9,
    standardCostUsd: Number(standardCostNanoUsd) / 1e9,
  }
}

interface TsvBarRow {
  readonly tsMs: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

const loadBarsBySymbol = (tsvPath: string): ReadonlyMap<string, readonly TsvBarRow[]> => {
  const raw = readFileSync(tsvPath, 'utf8')
  const map = new Map<string, TsvBarRow[]>()
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    const cols = line.split('\t')
    if (cols.length < 7) continue
    const sym = cols[0]
    const tsStr = cols[1]
    if (sym === undefined || tsStr === undefined) continue
    const tsMs = Date.parse(tsStr)
    const open = Number(cols[2])
    const high = Number(cols[3])
    const low = Number(cols[4])
    const close = Number(cols[5])
    const volume = Number(cols[6])
    if (
      !Number.isFinite(tsMs) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      !Number.isFinite(volume) ||
      open <= 0 ||
      low <= 0 ||
      high < Math.max(open, close, low) ||
      low > Math.min(open, close) ||
      volume < 0
    ) {
      continue
    }
    let list = map.get(sym)
    if (list === undefined) {
      list = []
      map.set(sym, list)
    }
    list.push({ tsMs, open, high, low, close, volume })
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.tsMs - b.tsMs)
  }
  return map
}

const lookupCausalVisualBars = (
  barsMap: ReadonlyMap<string, readonly TsvBarRow[]> | null,
  symbol: string,
  obsIso: string,
): readonly VisualBar[] | null => {
  if (barsMap === null) return null
  const list = barsMap.get(symbol)
  if (list === undefined || list.length < 5) return null
  const obsMs = Date.parse(obsIso)
  if (!Number.isFinite(obsMs)) return null
  const windowEndMs = Math.floor(obsMs / 60_000) * 60_000
  const cutoffStartMs = windowEndMs - 60 * 60_000

  // Binary search rightmost bar strictly before windowEndMs (bar_end = tsMs + 60_000 <= windowEndMs)
  let lo = 0
  let hi = list.length - 1
  let rightIdx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const row = list[mid]
    if (row === undefined) break
    if (row.tsMs + 60_000 <= windowEndMs) {
      rightIdx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (rightIdx < 4) return null

  const selected: VisualBar[] = []
  for (let i = Math.max(0, rightIdx - 59); i <= rightIdx; i++) {
    const row = list[i]
    if (row === undefined || row.tsMs < cutoffStartMs) continue
    const minuteBeforeWindowEnd = Math.round((windowEndMs - row.tsMs) / 60_000)
    if (minuteBeforeWindowEnd < 1 || minuteBeforeWindowEnd > 120) continue
    const prev = selected.at(-1)
    if (prev !== undefined && minuteBeforeWindowEnd >= prev.minuteBeforeWindowEnd) continue
    selected.push({
      minuteBeforeWindowEnd,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
    })
  }
  return selected.length >= 5 ? selected : null
}

/**
 * Deterministic fallback 60-bar visual trajectory anchored strictly to a receipt's exact entry/stop/target
 * prices when a historical bar TSV is not supplied.
 */
const synthesizeReceiptVisualBars = (
  entryPrice: number,
  stopPrice: number,
  targetPrice: number,
  direction: StructuralDirection,
): readonly VisualBar[] => {
  const span = Math.max(Math.abs(targetPrice - stopPrice), entryPrice * 0.002)
  const stepAmp = span * 0.12
  const bars: VisualBar[] = []
  for (let idx = 0; idx < 60; idx++) {
    const progress = idx / 59
    const wave = Math.sin(idx * 0.45) * stepAmp
    let center: number
    if (direction === 'LONG') {
      const anchorLow = stopPrice + span * 0.06
      center =
        idx < 42 ? anchorLow + (entryPrice - anchorLow) * (idx / 42) + wave : entryPrice + (progress - 0.7) * stepAmp
    } else {
      const anchorHigh = stopPrice - span * 0.06
      center =
        idx < 42 ? anchorHigh - (anchorHigh - entryPrice) * (idx / 42) + wave : entryPrice - (progress - 0.7) * stepAmp
    }
    const clampedCenter = Math.max(entryPrice * 0.5, center)
    const body = stepAmp * 0.35
    const bullish = idx % 2 === 0 ? direction === 'LONG' : direction === 'SHORT'
    const open = bullish ? clampedCenter - body * 0.5 : clampedCenter + body * 0.5
    const close = bullish ? clampedCenter + body * 0.5 : clampedCenter - body * 0.5
    const high = Math.max(open, close) + stepAmp * 0.25
    const low = Math.max(0.01, Math.min(open, close) - stepAmp * 0.25)
    bars.push({
      minuteBeforeWindowEnd: 60 - idx,
      open,
      high,
      low,
      close,
      volume: 10_000 + ((idx * 1_733) % 8_500),
    })
  }
  return bars
}

export const parseHistoricalReceiptsJsonl = (content: string): readonly HistoricalReceiptRecord[] => {
  const records: HistoricalReceiptRecord[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null) continue
    records.push(parsed as HistoricalReceiptRecord)
  }
  return records
}

/**
 * Deterministic stratified sampling across setups while retaining all symbols (including MU).
 */
export const stratifyHistoricalReceipts = (
  records: readonly HistoricalReceiptRecord[],
  limit: number,
  symbolsFilter?: readonly string[],
): readonly HistoricalReceiptRecord[] => {
  const symbolSet = symbolsFilter === undefined ? null : new Set(symbolsFilter)
  const eligible = records.filter((rec) => {
    if (!isSupportedSetup(rec.setup)) return false
    if (rec.side !== 'LONG' && rec.side !== 'SHORT') return false
    if (symbolSet !== null && !symbolSet.has(rec.sym)) return false
    const entry = rec.side === 'LONG' ? rec.max_entry : rec.min_entry
    if (entry === null || !Number.isFinite(entry) || entry <= 0) return false
    if (!Number.isFinite(rec.stop) || !Number.isFinite(rec.target) || rec.stop <= 0 || rec.target <= 0) return false
    if (rec.side === 'LONG' && !(rec.stop < entry && entry < rec.target)) return false
    if (rec.side === 'SHORT' && !(rec.target < entry && entry < rec.stop)) return false
    return true
  })

  if (eligible.length <= limit) return eligible

  const buckets = new Map<string, HistoricalReceiptRecord[]>()
  for (const rec of eligible) {
    const key = `${rec.setup}:${rec.sym}`
    let list = buckets.get(key)
    if (list === undefined) {
      list = []
      buckets.set(key, list)
    }
    list.push(rec)
  }

  const orderedKeys = [...buckets.keys()].sort()
  const cursors = new Map<string, number>(orderedKeys.map((k) => [k, 0]))
  const sampled: HistoricalReceiptRecord[] = []

  while (sampled.length < limit) {
    let addedAny = false
    for (const key of orderedKeys) {
      if (sampled.length >= limit) break
      const list = buckets.get(key)
      const cursor = cursors.get(key) ?? 0
      if (list === undefined || cursor >= list.length) continue
      const item = list[cursor]
      if (item !== undefined) {
        sampled.push(item)
        cursors.set(key, cursor + 1)
        addedAny = true
      }
    }
    if (!addedAny) break
  }

  return sampled
}

const priceToMicrosBigInt = (price: number): bigint => BigInt(Math.max(1, Math.round(price * 1_000_000)))

export const buildProbeBundleFromReceipt = (
  rec: HistoricalReceiptRecord,
  barsMap: ReadonlyMap<string, readonly TsvBarRow[]> | null,
  includeReversedChoice: boolean,
): Result.Result<ProbeRequestBundle, Error> => {
  if (!isSupportedSetup(rec.setup)) {
    return Result.fail(new Error(`Unsupported setup: ${rec.setup}`))
  }
  const direction: StructuralDirection = rec.side === 'SHORT' ? 'SHORT' : 'LONG'
  const entryPrice = direction === 'LONG' ? rec.max_entry : rec.min_entry
  if (entryPrice === null || !Number.isFinite(entryPrice) || entryPrice <= 0) {
    return Result.fail(new Error(`Missing executable entry price on receipt ${rec.rid}`))
  }

  const realBars = lookupCausalVisualBars(barsMap, rec.sym, rec.obs)
  const chartSource = realBars !== null ? 'REAL_BARS_TSV' : 'RECEIPT_GEOMETRY_SYNTHETIC'
  const bars = realBars ?? synthesizeReceiptVisualBars(entryPrice, rec.stop, rec.target, direction)

  const anchorEndIndex = Math.max(0, Math.min(bars.length - 2, Math.floor(bars.length * 0.72)))
  const anchorStartIndex = rec.setup === 'BASE_BREAKOUT' ? Math.max(0, anchorEndIndex - 4) : anchorEndIndex
  const overlay: AnnotatedChartOverlay = {
    referencePrice: entryPrice,
    proposal: {
      setup: rec.setup,
      direction,
      stopPrice: rec.stop,
      targetPrice: rec.target,
      structureStartIndex: anchorStartIndex,
      structureEndIndex: anchorEndIndex,
      pivotIndex: anchorEndIndex,
    },
  }

  const renderedResult = renderAnnotatedChart(bars, overlay)
  if (Result.isFailure(renderedResult)) {
    return Result.fail(new Error(renderedResult.failure.message))
  }
  const rendered = renderedResult.success

  const entryMicros = priceToMicrosBigInt(entryPrice)
  const stopMicros = priceToMicrosBigInt(rec.stop)
  const targetMicros = priceToMicrosBigInt(rec.target)
  const stopDistMicros = direction === 'LONG' ? entryMicros - stopMicros : stopMicros - entryMicros
  const targetDistMicros = direction === 'LONG' ? targetMicros - entryMicros : entryMicros - targetMicros
  if (stopDistMicros <= 0n || targetDistMicros <= 0n) {
    return Result.fail(new Error(`Invalid bracket orientation on receipt ${rec.rid}`))
  }

  const stopDistanceBps = (stopDistMicros * 10_000n) / entryMicros
  const targetDistanceBps = (targetDistMicros * 10_000n) / entryMicros
  const rewardRiskBps = (targetDistMicros * 10_000n) / stopDistMicros

  const rawLoc = rec.facts?.microstructureBuckets?.structureLocation
  const latestCloseVsStructure: 'ABOVE' | 'BELOW' | 'INSIDE' =
    rawLoc === 'ABOVE' || rawLoc === 'BELOW' || rawLoc === 'INSIDE' ? rawLoc : direction === 'LONG' ? 'ABOVE' : 'BELOW'

  const latestBar = bars.at(-1)!
  const vwapSeries = bars.reduce((acc, b) => acc + ((b.high + b.low + b.close) / 3) * Math.max(1, b.volume), 0)
  const totalVol = bars.reduce((acc, b) => acc + Math.max(1, b.volume), 0)
  const vwap = totalVol > 0 ? vwapSeries / totalVol : latestBar.close
  const latestCloseVsVwap: 'ABOVE' | 'BELOW' | 'AT' =
    latestBar.close > vwap ? 'ABOVE' : latestBar.close < vwap ? 'BELOW' : 'AT'

  const forwardRes = buildV55SingleStageRequest({
    symbol: rec.sym,
    candidates: [
      {
        setup: rec.setup,
        direction,
        latestCloseVsStructure,
        latestCloseVsVwap,
        stopDistanceBps,
        targetDistanceBps,
        rewardRiskBps,
        pivotTouchCount: rec.setup === 'BASE_BREAKOUT' ? 4 : 2,
        pngBase64: rendered.dataBase64,
      },
    ],
  })
  if (Result.isFailure(forwardRes)) {
    return Result.fail(new Error(forwardRes.failure.message))
  }
  const forward = forwardRes.success
  const forwardLintIssues = lintV55JevRequest(forward.request)
  const forwardCost = estimateV55RequestTokensAndCost(forward.request)

  let reversed: PreparedV55JevRequest | null = null
  let reversedLintIssues: readonly V55JaggednessLintIssue[] = []
  let reversedCost: TokenAndCostEstimate | null = null
  if (includeReversedChoice) {
    const revRes = reverseV55ChoiceOptions(forward.request)
    if (Result.isFailure(revRes)) {
      return Result.fail(new Error(revRes.failure.message))
    }
    reversed = revRes.success
    reversedLintIssues = lintV55JevRequest(reversed.request)
    reversedCost = estimateV55RequestTokensAndCost(reversed.request)
  }

  return Result.succeed({
    rid: rec.rid,
    proposalId: rec.proposalId,
    symbol: rec.sym,
    protocol: rec.proto ?? 'unknown',
    setup: rec.setup,
    direction,
    chartSource,
    pngBytes: rendered.byteLength,
    pngHash: rendered.pngHash,
    forward,
    reversed,
    forwardLintIssues,
    reversedLintIssues,
    forwardCost,
    reversedCost,
  })
}

export const runReanchorProbe = async (
  options: ProbeCliOptions,
  env: { readonly apiKey?: string; readonly fetchImpl?: ProbeFetchFn } = {},
): Promise<{
  readonly summary: ProbeExecutionSummary
  readonly bundles: readonly ProbeRequestBundle[]
}> => {
  if (options.inputPath.trim().length === 0) {
    throw new Error('--input <jsonl-path> is required')
  }
  const rawJsonl = readFileSync(options.inputPath, 'utf8')
  const allReceipts = parseHistoricalReceiptsJsonl(rawJsonl)
  const barsMap = options.barsTsvPath !== undefined ? loadBarsBySymbol(options.barsTsvPath) : null
  const sampled = stratifyHistoricalReceipts(allReceipts, options.limit, options.symbols)

  const bundles: ProbeRequestBundle[] = []
  const setupCounts: Record<StructuralSetupKind, number> = {
    SUPPORT_RECOVERY: 0,
    BASE_BREAKOUT: 0,
    RESISTANCE_REJECTION: 0,
  }
  const uniqueSymbolSet = new Set<string>()
  let totalLintIssues = 0
  let totalPngBytes = 0
  let totalInputTokensEstimate = 0
  let totalPromoCostNanoUsd = 0n
  let totalStandardCostNanoUsd = 0n
  let totalRequestsPrepared = 0

  for (const rec of sampled) {
    const built = buildProbeBundleFromReceipt(rec, barsMap, options.includeReversedChoice)
    if (Result.isFailure(built)) {
      throw built.failure
    }
    const bundle = built.success
    bundles.push(bundle)
    setupCounts[bundle.setup] += 1
    uniqueSymbolSet.add(bundle.symbol)
    totalLintIssues += bundle.forwardLintIssues.length + bundle.reversedLintIssues.length
    totalPngBytes += bundle.pngBytes
    totalRequestsPrepared += bundle.reversed !== null ? 2 : 1
    totalInputTokensEstimate +=
      bundle.forwardCost.totalInputTokensEstimate + (bundle.reversedCost?.totalInputTokensEstimate ?? 0)
    totalPromoCostNanoUsd += bundle.forwardCost.promoCostNanoUsd + (bundle.reversedCost?.promoCostNanoUsd ?? 0n)
    totalStandardCostNanoUsd +=
      bundle.forwardCost.standardCostNanoUsd + (bundle.reversedCost?.standardCostNanoUsd ?? 0n)
  }

  if (totalLintIssues > 0) {
    throw new Error(`Jaggedness lint failed with ${totalLintIssues} issue(s); refusing to proceed`)
  }

  const totalPromoCostUsd = Number(totalPromoCostNanoUsd) / 1e9
  const totalStandardCostUsd = Number(totalStandardCostNanoUsd) / 1e9

  const guard = validateExecutionGuard({
    dryRun: options.dryRun,
    execute: options.execute,
    confirmSpendUsd: options.confirmSpendUsd,
    estimatedStandardCostUsd: totalStandardCostUsd,
    apiKey: env.apiKey,
  })
  if (Result.isFailure(guard)) {
    throw guard.failure
  }

  let liveHttpCallsExecuted = 0
  let evaluatedPairs = 0
  let passedPairs = 0
  let maxObservedDrift: number | null = null

  if (guard.success.mode === 'EXECUTE') {
    const fetchFn: ProbeFetchFn =
      env.fetchImpl ??
      (async (url, init) => {
        const res = await fetch(url, init)
        return { ok: res.ok, status: res.status, json: () => res.json() }
      })
    const authHeader = `Bearer ${env.apiKey ?? ''}`
    const decodeResponse = Schema.decodeUnknownResult(V55JevResponseSchema, strictParseOptions)

    const dispatch = async (prepared: PreparedV55JevRequest) => {
      liveHttpCallsExecuted += 1
      const response = await fetchFn(jevEndpoint, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'TypeSafe-Danger-Zone-Images': 'true',
        },
        body: prepared.wireBody,
      })
      if (!response.ok) {
        throw new Error(`TypeSafe HTTP call failed with status ${response.status}`)
      }
      const rawBody = await response.json()
      const decoded = decodeResponse(rawBody)
      if (Result.isFailure(decoded)) {
        throw new Error('TypeSafe response failed v55 schema validation')
      }
      return decoded.success
    }

    for (const bundle of bundles) {
      const fwdResp = await dispatch(bundle.forward)
      if (bundle.reversed !== null) {
        const revResp = await dispatch(bundle.reversed)
        const drift = evaluateChoiceOrderInvariance(fwdResp, revResp)
        if (Result.isSuccess(drift)) {
          evaluatedPairs += 1
          if (drift.success.passed) passedPairs += 1
          if (maxObservedDrift === null || drift.success.maxAbsDrift > maxObservedDrift) {
            maxObservedDrift = drift.success.maxAbsDrift
          }
        }
      }
    }
  }

  const uniqueSymbols = [...uniqueSymbolSet].sort()
  const supportedReceiptsFound = allReceipts.filter((r) => isSupportedSetup(r.setup)).length
  const summary: ProbeExecutionSummary = {
    mode: guard.success.mode === 'EXECUTE' ? 'EXECUTED' : 'DRY_RUN',
    model: V55_JEV_MODEL,
    inputPath: options.inputPath,
    totalReceiptsRead: allReceipts.length,
    supportedReceiptsFound,
    sampledReceipts: bundles.length,
    uniqueSymbols,
    includesMu: uniqueSymbolSet.has('MU'),
    setupCounts,
    includeReversedChoice: options.includeReversedChoice,
    totalRequestsPrepared,
    totalLintIssues,
    totalPngBytes,
    meanPngBytes: bundles.length > 0 ? Math.round(totalPngBytes / bundles.length) : 0,
    totalInputTokensEstimate,
    totalPromoCostUsd,
    totalStandardCostUsd,
    confirmSpendUsd: options.confirmSpendUsd ?? null,
    liveHttpCallsExecuted,
    choiceOrderDriftSummary: {
      evaluatedPairs,
      maxObservedDrift,
      passedPairs,
    },
  }

  if (options.outPath !== undefined) {
    mkdirSync(dirname(options.outPath), { recursive: true })
    writeFileSync(
      options.outPath,
      JSON.stringify(
        {
          summary,
          sampleRequests: bundles.slice(0, 5).map((b) => ({
            rid: b.rid,
            proposalId: b.proposalId,
            symbol: b.symbol,
            setup: b.setup,
            direction: b.direction,
            chartSource: b.chartSource,
            pngBytes: b.pngBytes,
            pngHash: b.pngHash,
            forwardWireOrderHash: b.forward.wireOrderHash,
            reversedWireOrderHash: b.reversed?.wireOrderHash ?? null,
            forwardQuestionCount: b.forward.questionCount,
            forwardCost: {
              ...b.forwardCost,
              promoCostNanoUsd: b.forwardCost.promoCostNanoUsd.toString(),
              standardCostNanoUsd: b.forwardCost.standardCostNanoUsd.toString(),
            },
          })),
        },
        null,
        2,
      ),
    )
  }

  return { summary, bundles }
}

export const PROBE_USAGE = [
  'Usage: bun tools/jev/jev116-reanchor-probe.ts --input <jevcal_props.jsonl> [options]',
  '',
  'Options:',
  '  --input <path>                 Path to historical JSONL receipts (required)',
  '  --bars-tsv <path>              Optional 1-minute bars TSV to render real historical candles',
  '  --limit <1..10000>             Stratified sample cap (default: 150)',
  '  --symbols <SYM1,SYM2>          Optional comma-separated symbol subset (default: all symbols including MU)',
  '  --no-reversed-choice           Skip reversed-Choice order-invariance probe requests',
  '  --out <path>                   Optional JSON output report path (keep outside repo checkout)',
  '  --dry-run                      Default safe mode: zero HTTP calls, prints lint + token/USD estimates',
  '  --execute                      Opt-in live HTTP execution (requires --confirm-spend-usd <= 2.00 + TYPESAFE_API_KEY)',
  '  --confirm-spend-usd <amount>   Hard USD spend confirmation ceiling (must be > 0 and <= 2.00)',
  '  --help                         Show this usage message',
].join('\n')

if (import.meta.main) {
  const options = parseProbeCliArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${PROBE_USAGE}\n`)
  } else {
    const apiKey = process.env['TYPESAFE_API_KEY']
    const result = await runReanchorProbe(options, apiKey === undefined ? {} : { apiKey })
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`)
  }
}
