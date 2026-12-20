import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Result, Schema } from 'effect'

import {
  computeCausalSessionVwapFromHistory,
  renderAnnotatedChart,
  type AnnotatedChartOverlay,
} from '@/src/jev/annotated-chart-renderer'
import type { VisualBar } from '@/src/jev/chart-evidence'
import { jevEndpoint } from '@/src/jev/contract'
import {
  extractDeterministicStructuralCandidates,
  type ClosedMinuteBarMicros,
  type StructuralDirection,
  type StructuralSetupKind,
} from '@/src/jev/structural-candidates'
import {
  buildV55SingleStageRequest,
  evaluateAllChoiceOrderInvariance,
  lintV55JevRequest,
  reverseV55ChoiceOptions,
  V55_JEV_MODEL,
  V55JevResponseSchema,
  type PreparedV55JevRequest,
  type V55JaggednessLintIssue,
  type V55JevRequest,
} from '@/src/jev/v55-single-stage-questions'
import { strictParseOptions } from '@/src/schemas'

export const PROMO_COST_NANO_USD_PER_TOKEN = 21n // $0.021 / Mtok
export const STANDARD_COST_NANO_USD_PER_TOKEN = 42n // $0.042 / Mtok
export const MAX_ALLOWED_CONFIRM_SPEND_USD = 2.0
export const IMAGE_TOKENS_PER_640X384_PNG = 768

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const BPS_SCALE = 10_000n
const PIVOT_TOUCH_TOLERANCE_BPS = 10n

export interface HistoricalReceiptSource {
  readonly setup?: string
  readonly supportBarId?: string
  readonly resistanceBarId?: string
  readonly firstBarId?: string
  readonly lastBarId?: string
}

export interface HistoricalReceiptRecord {
  readonly rid: string
  readonly sym: string
  readonly obs: string
  readonly proto: string | null
  readonly proposalId: string
  readonly setup: string
  readonly side: string
  readonly source?: HistoricalReceiptSource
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
  readonly barsTsvPaths: readonly string[]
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

export type ProbeSkipReason =
  | 'UNSUPPORTED_SETUP_OR_GEOMETRY'
  | 'MISSING_HISTORICAL_BARS'
  | 'UNVERIFIED_STRUCTURAL_ANCHOR'

export type AnchorVerificationSource = 'RECEIPT_SOURCE_BAR_ID' | 'DETERMINISTIC_STRUCTURAL_CANDIDATE'

export interface ProbeRequestBundle {
  readonly rid: string
  readonly proposalId: string
  readonly symbol: string
  readonly protocol: string
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly chartSource: 'REAL_BARS_TSV'
  readonly anchorVerificationSource: AnchorVerificationSource
  readonly anchorStartIndex: number
  readonly anchorEndIndex: number
  readonly sessionBarCount: number
  readonly visibleBarCount: number
  readonly sessionVwapUsd: number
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
  readonly barsTsvPaths: readonly string[]
  readonly totalReceiptsRead: number
  readonly supportedReceiptsFound: number
  readonly verifiedReceiptsFound: number
  readonly skippedReceipts: {
    readonly unsupportedSetupOrGeometry: number
    readonly missingHistoricalBars: number
    readonly unverifiedStructuralAnchor: number
  }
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
    readonly passedPairs: number
    readonly evaluatedQuestions: number
    readonly passedQuestions: number
    readonly maxObservedDrift: number | null
    readonly perQuestionMaxDrift: Readonly<Record<string, number>>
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
  const barsTsvPaths: string[] = []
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
      for (const part of next.split(',')) {
        const trimmed = part.trim()
        if (trimmed.length > 0) barsTsvPaths.push(trimmed)
      }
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
    barsTsvPaths,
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
  readonly id: string
  readonly tsMs: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

const loadBarsBySymbol = (tsvPaths: readonly string[]): ReadonlyMap<string, readonly TsvBarRow[]> => {
  const map = new Map<string, Map<number, TsvBarRow>>()
  for (const tsvPath of tsvPaths) {
    const raw = readFileSync(tsvPath, 'utf8')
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
      let byTs = map.get(sym)
      if (byTs === undefined) {
        byTs = new Map<number, TsvBarRow>()
        map.set(sym, byTs)
      }
      byTs.set(tsMs, {
        id: `bar_${new Date(tsMs).toISOString()}`,
        tsMs,
        open,
        high,
        low,
        close,
        volume,
      })
    }
  }
  const result = new Map<string, readonly TsvBarRow[]>()
  for (const [sym, byTs] of map.entries()) {
    const list = [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs)
    result.set(sym, list)
  }
  return result
}

const priceToMicrosBigInt = (price: number): bigint => BigInt(Math.max(1, Math.round(price * 1_000_000)))
const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)

const tsvRowToClosedMicros = (row: TsvBarRow): ClosedMinuteBarMicros => {
  const openMicros = priceToMicrosBigInt(row.open)
  const closeMicros = priceToMicrosBigInt(row.close)
  const rawHigh = priceToMicrosBigInt(row.high)
  const rawLow = priceToMicrosBigInt(row.low)
  const maxOc = openMicros >= closeMicros ? openMicros : closeMicros
  const minOc = openMicros <= closeMicros ? openMicros : closeMicros
  return {
    id: row.id,
    barStartMs: row.tsMs,
    barEndMs: row.tsMs + MINUTE_MS,
    openMicros,
    highMicros: rawHigh >= maxOc ? rawHigh : maxOc,
    lowMicros: rawLow <= minOc ? rawLow : minOc,
    closeMicros,
    volume: BigInt(Math.max(0, Math.round(row.volume))),
  }
}

interface CausalObservedChartWindow {
  readonly windowEndMs: number
  readonly sessionBars: readonly TsvBarRow[]
  readonly windowRows: readonly TsvBarRow[]
  readonly visualBars: readonly VisualBar[]
  readonly sessionClosedMicros: readonly ClosedMinuteBarMicros[]
  readonly windowClosedMicros: readonly ClosedMinuteBarMicros[]
  /** True cumulative session VWAP series computed from session open BEFORE slicing the trailing 60-bar window. */
  readonly sessionVwapSeries: readonly number[]
  readonly latestSessionVwapUsd: number
}

/**
 * Looks up observed causal bars for `(symbol, obsIso)` strictly enforcing `bar_end <= windowEndMs`.
 * Computes true cumulative session VWAP across ALL causal bars from the current session's open
 * BEFORE slicing the trailing 60-minute visible window. Never fabricates bars.
 */
const lookupCausalSessionAndWindowBars = (
  barsMap: ReadonlyMap<string, readonly TsvBarRow[]>,
  symbol: string,
  obsIso: string,
): CausalObservedChartWindow | null => {
  const list = barsMap.get(symbol)
  if (list === undefined || list.length < 5) return null
  const obsMs = Date.parse(obsIso)
  if (!Number.isFinite(obsMs)) return null
  const windowEndMs = Math.floor(obsMs / MINUTE_MS) * MINUTE_MS
  const obsUtcDay = Math.floor(windowEndMs / DAY_MS)

  // Binary search rightmost closed bar strictly satisfying bar_end <= windowEndMs
  let lo = 0
  let hi = list.length - 1
  let rightIdx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const row = list[mid]
    if (row === undefined) break
    if (row.tsMs + MINUTE_MS <= windowEndMs) {
      rightIdx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (rightIdx < 4) return null

  // Collect ALL causal bars belonging to the current UTC trading session up to rightIdx
  let sessionFirstIdx = rightIdx
  while (sessionFirstIdx > 0) {
    const prev = list[sessionFirstIdx - 1]
    if (prev === undefined || Math.floor(prev.tsMs / DAY_MS) !== obsUtcDay) break
    sessionFirstIdx -= 1
  }
  const sessionBars = list.slice(sessionFirstIdx, rightIdx + 1)
  if (sessionBars.length < 5) return null

  // Visible chart window: trailing bars within the 120-minute chart span (up to 60 bars)
  const cutoffStartMs = windowEndMs - 120 * MINUTE_MS
  const windowRows: TsvBarRow[] = []
  const visualBars: VisualBar[] = []
  const visibleStart = Math.max(0, sessionBars.length - 60)
  for (let i = visibleStart; i < sessionBars.length; i++) {
    const row = sessionBars[i]
    if (row === undefined || row.tsMs < cutoffStartMs) continue
    const minuteBeforeWindowEnd = Math.round((windowEndMs - row.tsMs) / MINUTE_MS)
    if (minuteBeforeWindowEnd < 1 || minuteBeforeWindowEnd > 120) continue
    const prev = visualBars.at(-1)
    if (prev !== undefined && minuteBeforeWindowEnd >= prev.minuteBeforeWindowEnd) continue
    windowRows.push(row)
    visualBars.push({
      minuteBeforeWindowEnd,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
    })
  }
  if (visualBars.length < 5) return null

  // Compute full-session cumulative VWAP from sessionBars[0] BEFORE slicing to visualBars.length
  const sessionVwapSeries = computeCausalSessionVwapFromHistory(sessionBars, visualBars.length)
  const latestSessionVwapUsd = sessionVwapSeries.at(-1)
  if (sessionVwapSeries.length !== visualBars.length || latestSessionVwapUsd === undefined) return null

  const sessionClosedMicros = sessionBars.map(tsvRowToClosedMicros)
  const windowClosedMicros = windowRows.map(tsvRowToClosedMicros)

  return {
    windowEndMs,
    sessionBars,
    windowRows,
    visualBars,
    sessionClosedMicros,
    windowClosedMicros,
    sessionVwapSeries,
    latestSessionVwapUsd,
  }
}

interface VerifiedStructuralAnchor {
  readonly source: AnchorVerificationSource
  readonly startIndex: number
  readonly endIndex: number
  readonly pivotIndex: number
  readonly structureLowUsd: number
  readonly structureHighUsd: number
  readonly pivotTouchCount: number
}

const countObservedPivotTouches = (
  bars: readonly ClosedMinuteBarMicros[],
  levelMicros: bigint,
  side: 'LOW' | 'HIGH',
): number => {
  let count = 0
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    const v = side === 'LOW' ? bar.lowMicros : bar.highMicros
    if (absBigInt(v - levelMicros) * BPS_SCALE <= levelMicros * PIVOT_TOUCH_TOLERANCE_BPS) count += 1
  }
  return Math.max(1, count)
}

/**
 * Resolves and verifies the receipt's structural anchor strictly from observed causal bars:
 * 1. If `rec.source` provides bar IDs, resolves their exact indices inside the observed window
 *    and verifies stop-beyond-structure geometry.
 * 2. Only when `rec.source` is absent, runs `extractDeterministicStructuralCandidates` on the
 *    observed full-session bars and requires an exact `(setup, direction)` match.
 * 3. Fails closed (`null`) if neither yields a verified anchor — NEVER guesses 72% or an arbitrary span.
 */
const resolveVerifiedStructuralAnchor = (
  rec: HistoricalReceiptRecord,
  setup: StructuralSetupKind,
  direction: StructuralDirection,
  observed: CausalObservedChartWindow,
  entryMicros: bigint,
  stopMicros: bigint,
): VerifiedStructuralAnchor | null => {
  const { windowClosedMicros, windowRows, sessionClosedMicros, windowEndMs } = observed
  const src = rec.source

  if (src !== undefined) {
    if (setup === 'SUPPORT_RECOVERY') {
      if (src.supportBarId === undefined) return null
      const idx = windowClosedMicros.findIndex((b) => b.id === src.supportBarId)
      const anchor = idx >= 0 ? windowClosedMicros[idx] : undefined
      const anchorRow = idx >= 0 ? windowRows[idx] : undefined
      if (anchor === undefined || anchorRow === undefined) return null
      if (stopMicros >= anchor.lowMicros) return null
      return {
        source: 'RECEIPT_SOURCE_BAR_ID',
        startIndex: idx,
        endIndex: idx,
        pivotIndex: idx,
        structureLowUsd: anchorRow.low,
        structureHighUsd: anchorRow.high,
        pivotTouchCount: countObservedPivotTouches(windowClosedMicros, anchor.lowMicros, 'LOW'),
      }
    }

    if (setup === 'RESISTANCE_REJECTION') {
      if (src.resistanceBarId === undefined) return null
      const idx = windowClosedMicros.findIndex((b) => b.id === src.resistanceBarId)
      const anchor = idx >= 0 ? windowClosedMicros[idx] : undefined
      const anchorRow = idx >= 0 ? windowRows[idx] : undefined
      if (anchor === undefined || anchorRow === undefined) return null
      if (stopMicros <= anchor.highMicros) return null
      return {
        source: 'RECEIPT_SOURCE_BAR_ID',
        startIndex: idx,
        endIndex: idx,
        pivotIndex: idx,
        structureLowUsd: anchorRow.low,
        structureHighUsd: anchorRow.high,
        pivotTouchCount: countObservedPivotTouches(windowClosedMicros, anchor.highMicros, 'HIGH'),
      }
    }

    // BASE_BREAKOUT
    if (src.firstBarId === undefined || src.lastBarId === undefined) return null
    const startIdx = windowClosedMicros.findIndex((b) => b.id === src.firstBarId)
    const endIdx = windowClosedMicros.findIndex((b) => b.id === src.lastBarId)
    if (startIdx < 0 || endIdx <= startIdx || endIdx >= windowClosedMicros.length - 1) return null
    let lowMicros = windowClosedMicros[startIdx]!.lowMicros
    let highMicros = windowClosedMicros[startIdx]!.highMicros
    let lowUsd = windowRows[startIdx]!.low
    let highUsd = windowRows[startIdx]!.high
    for (let i = startIdx + 1; i <= endIdx; i++) {
      const b = windowClosedMicros[i]!
      const r = windowRows[i]!
      if (b.lowMicros < lowMicros) {
        lowMicros = b.lowMicros
        lowUsd = r.low
      }
      if (b.highMicros > highMicros) {
        highMicros = b.highMicros
        highUsd = r.high
      }
    }
    if (stopMicros >= lowMicros) return null
    return {
      source: 'RECEIPT_SOURCE_BAR_ID',
      startIndex: startIdx,
      endIndex: endIdx,
      pivotIndex: endIdx,
      structureLowUsd: lowUsd,
      structureHighUsd: highUsd,
      pivotTouchCount: endIdx - startIdx + 1,
    }
  }

  // Only when rec.source is absent: derive verified anchor via deterministic structural candidate extraction
  const extracted = extractDeterministicStructuralCandidates({
    symbol: rec.sym,
    decisionTimeMs: windowEndMs,
    bars: sessionClosedMicros,
    longReferencePriceMicros: entryMicros,
    shortReferencePriceMicros: entryMicros,
    allowShort: true,
  })
  if (Result.isFailure(extracted)) return null
  const match = extracted.success.candidates.find((c) => c.setup === setup && c.direction === direction)
  if (match === undefined) return null
  const startIdx = windowClosedMicros.findIndex((b) => b.id === match.anchorStartBarId)
  const endIdx = windowClosedMicros.findIndex((b) => b.id === match.anchorEndBarId)
  if (startIdx < 0 || endIdx < startIdx) return null
  if (direction === 'LONG' && stopMicros >= match.structureLowMicros) return null
  if (direction === 'SHORT' && stopMicros <= match.structureHighMicros) return null
  return {
    source: 'DETERMINISTIC_STRUCTURAL_CANDIDATE',
    startIndex: startIdx,
    endIndex: endIdx,
    pivotIndex: endIdx,
    structureLowUsd: Number(match.structureLowMicros) / 1e6,
    structureHighUsd: Number(match.structureHighMicros) / 1e6,
    pivotTouchCount: match.metrics.pivotTouchCount,
  }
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

const isReceiptGeometryEligible = (rec: HistoricalReceiptRecord, symbolSet: ReadonlySet<string> | null): boolean => {
  if (!isSupportedSetup(rec.setup)) return false
  if (rec.side !== 'LONG' && rec.side !== 'SHORT') return false
  if (symbolSet !== null && !symbolSet.has(rec.sym)) return false
  const entry = rec.side === 'LONG' ? rec.max_entry : rec.min_entry
  if (entry === null || !Number.isFinite(entry) || entry <= 0) return false
  if (!Number.isFinite(rec.stop) || !Number.isFinite(rec.target) || rec.stop <= 0 || rec.target <= 0) return false
  if (rec.side === 'LONG' && !(rec.stop < entry && entry < rec.target)) return false
  if (rec.side === 'SHORT' && !(rec.target < entry && entry < rec.stop)) return false
  return true
}

/**
 * Deterministic stratified sampling across `(setup, symbol)` buckets while retaining all symbols (including MU).
 */
export const stratifyVerifiedItems = <T extends { readonly setup: StructuralSetupKind; readonly symbol: string }>(
  items: readonly T[],
  limit: number,
): readonly T[] => {
  if (items.length <= limit) return items

  const buckets = new Map<string, T[]>()
  for (const item of items) {
    const key = `${item.setup}:${item.symbol}`
    let list = buckets.get(key)
    if (list === undefined) {
      list = []
      buckets.set(key, list)
    }
    list.push(item)
  }

  const orderedKeys = [...buckets.keys()].sort()
  const cursors = new Map<string, number>(orderedKeys.map((k) => [k, 0]))
  const sampled: T[] = []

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

interface VerifiedReceiptCandidate {
  readonly rec: HistoricalReceiptRecord
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly symbol: string
  readonly entryPrice: number
  readonly observed: CausalObservedChartWindow
  readonly anchor: VerifiedStructuralAnchor
}

const buildBundleFromVerifiedCandidate = (
  verified: VerifiedReceiptCandidate,
  includeReversedChoice: boolean,
): Result.Result<ProbeRequestBundle, Error> => {
  const { rec, setup, direction, entryPrice, observed, anchor } = verified
  const overlay: AnnotatedChartOverlay = {
    referencePrice: entryPrice,
    vwapSeries: observed.sessionVwapSeries,
    proposal: {
      setup,
      direction,
      stopPrice: rec.stop,
      targetPrice: rec.target,
      structureStartIndex: anchor.startIndex,
      structureEndIndex: anchor.endIndex,
      structureLow: anchor.structureLowUsd,
      structureHigh: anchor.structureHighUsd,
      pivotIndex: anchor.pivotIndex,
    },
  }

  const renderedResult = renderAnnotatedChart(observed.visualBars, overlay)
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

  const stopDistanceBps = (stopDistMicros * BPS_SCALE) / entryMicros
  const targetDistanceBps = (targetDistMicros * BPS_SCALE) / entryMicros
  const rewardRiskBps = (targetDistMicros * BPS_SCALE) / stopDistMicros

  const latestBar = observed.visualBars.at(-1)!
  const latestCloseVsStructure: 'ABOVE' | 'BELOW' | 'INSIDE' =
    latestBar.close > anchor.structureHighUsd ? 'ABOVE' : latestBar.close < anchor.structureLowUsd ? 'BELOW' : 'INSIDE'
  const latestCloseVsVwap: 'ABOVE' | 'BELOW' | 'AT' =
    latestBar.close > observed.latestSessionVwapUsd
      ? 'ABOVE'
      : latestBar.close < observed.latestSessionVwapUsd
        ? 'BELOW'
        : 'AT'

  const forwardRes = buildV55SingleStageRequest({
    symbol: rec.sym,
    candidates: [
      {
        setup,
        direction,
        latestCloseVsStructure,
        latestCloseVsVwap,
        stopDistanceBps,
        targetDistanceBps,
        rewardRiskBps,
        pivotTouchCount: anchor.pivotTouchCount,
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
    setup,
    direction,
    chartSource: 'REAL_BARS_TSV',
    anchorVerificationSource: anchor.source,
    anchorStartIndex: anchor.startIndex,
    anchorEndIndex: anchor.endIndex,
    sessionBarCount: observed.sessionBars.length,
    visibleBarCount: observed.visualBars.length,
    sessionVwapUsd: observed.latestSessionVwapUsd,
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
  if (options.barsTsvPaths.length === 0) {
    throw new Error(
      '--bars-tsv <bars-tsv-path> is required: probe refuses to fabricate synthetic candles from bracket prices',
    )
  }

  const rawJsonl = readFileSync(options.inputPath, 'utf8')
  const allReceipts = parseHistoricalReceiptsJsonl(rawJsonl)
  const barsMap = loadBarsBySymbol(options.barsTsvPaths)
  const symbolSet = options.symbols === undefined ? null : new Set(options.symbols)

  let unsupportedSetupOrGeometry = 0
  let missingHistoricalBars = 0
  let unverifiedStructuralAnchor = 0
  const verifiedCandidates: VerifiedReceiptCandidate[] = []

  for (const rec of allReceipts) {
    if (!isReceiptGeometryEligible(rec, symbolSet)) {
      unsupportedSetupOrGeometry += 1
      continue
    }
    const setup = rec.setup as StructuralSetupKind
    const direction: StructuralDirection = rec.side === 'SHORT' ? 'SHORT' : 'LONG'
    const entryPrice = direction === 'LONG' ? rec.max_entry! : rec.min_entry!
    const observed = lookupCausalSessionAndWindowBars(barsMap, rec.sym, rec.obs)
    if (observed === null) {
      missingHistoricalBars += 1
      continue
    }
    const entryMicros = priceToMicrosBigInt(entryPrice)
    const stopMicros = priceToMicrosBigInt(rec.stop)
    const anchor = resolveVerifiedStructuralAnchor(rec, setup, direction, observed, entryMicros, stopMicros)
    if (anchor === null) {
      unverifiedStructuralAnchor += 1
      continue
    }
    verifiedCandidates.push({
      rec,
      setup,
      direction,
      symbol: rec.sym,
      entryPrice,
      observed,
      anchor,
    })
  }

  if (verifiedCandidates.length === 0) {
    throw new Error(
      `No receipts could be verified against observed historical bars (missingHistoricalBars=${missingHistoricalBars}, unverifiedStructuralAnchor=${unverifiedStructuralAnchor})`,
    )
  }

  const sampled = stratifyVerifiedItems(verifiedCandidates, options.limit)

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

  for (const verified of sampled) {
    const built = buildBundleFromVerifiedCandidate(verified, options.includeReversedChoice)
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
  let evaluatedQuestions = 0
  let passedQuestions = 0
  let maxObservedDrift: number | null = null
  const perQuestionMaxDrift: Record<string, number> = {}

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
        const allDrift = evaluateAllChoiceOrderInvariance(bundle.forward.request, fwdResp, revResp)
        if (Result.isFailure(allDrift)) {
          throw new Error(allDrift.failure.message)
        }
        const report = allDrift.success
        evaluatedPairs += 1
        if (report.allPassed) passedPairs += 1
        evaluatedQuestions += report.questionCount
        passedQuestions += report.passedCount
        if (maxObservedDrift === null || report.maxAbsDrift > maxObservedDrift) {
          maxObservedDrift = report.maxAbsDrift
        }
        for (const qReport of report.perQuestion) {
          const prevMax = perQuestionMaxDrift[qReport.questionName]
          if (prevMax === undefined || qReport.maxAbsDrift > prevMax) {
            perQuestionMaxDrift[qReport.questionName] = qReport.maxAbsDrift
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
    barsTsvPaths: options.barsTsvPaths,
    totalReceiptsRead: allReceipts.length,
    supportedReceiptsFound,
    verifiedReceiptsFound: verifiedCandidates.length,
    skippedReceipts: {
      unsupportedSetupOrGeometry,
      missingHistoricalBars,
      unverifiedStructuralAnchor,
    },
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
      passedPairs,
      evaluatedQuestions,
      passedQuestions,
      maxObservedDrift,
      perQuestionMaxDrift,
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
            anchorVerificationSource: b.anchorVerificationSource,
            anchorStartIndex: b.anchorStartIndex,
            anchorEndIndex: b.anchorEndIndex,
            sessionBarCount: b.sessionBarCount,
            visibleBarCount: b.visibleBarCount,
            sessionVwapUsd: b.sessionVwapUsd,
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
  'Usage: bun tools/jev/jev116-reanchor-probe.ts --input <jevcal_props.jsonl> --bars-tsv <bars.tsv> [options]',
  '',
  'Options:',
  '  --input <path>                 Path to historical JSONL receipts (required)',
  '  --bars-tsv <path[,path...]>    Observed 1-minute bars TSV path(s) (required; refuses synthetic fabrication)',
  '  --limit <1..10000>             Stratified sample cap over verified receipts (default: 150)',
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
