import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { compareCodePoint } from '../../../src/compare'
import {
  defaultIntersessionLiquidityReversalPolicy,
  evaluateIntersessionExit,
  intersessionLiquidityReversalIdentity,
  planIntersessionReversalEntries,
  type CompletedSessionBarSummary,
  type IntersessionCandidateObservation,
  type IntersessionLiquidityReversalPolicy,
  type IntersessionMinuteBar,
} from '../../../src/strategy/intersession-liquidity-reversal'
import { Result } from 'effect'

export const EQUITY_USD = 92_905.77
export const META_MASK_BEFORE_DATE = '2022-06-09'
export const TIGHT9_SYMBOLS: readonly string[] = Object.freeze([
  'QQQ',
  'IWM',
  'SMH',
  'NVDA',
  'NFLX',
  'AAPL',
  'INTC',
  'AMZN',
  'MSFT',
])

const BAYN17_SYMBOLS = defaultIntersessionLiquidityReversalPolicy.candidateSymbols
const ALL_LOAD_SYMBOLS = new Set<string>([...BAYN17_SYMBOLS, 'SPY'])

export interface ExchangeCalendarEntry {
  readonly date: string
  readonly open: string
  readonly close: string
}

export interface SessionBounds {
  readonly date: string
  readonly openEpochSec: number
  readonly closeEpochSec: number
  readonly sessionMinutes: number
}

interface ManifestFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

interface ManifestJson {
  readonly files: readonly ManifestFile[]
}

const nyOffsetFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

const nyWallClockToEpochSec = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): number => {
  const approxUtcMs = Date.UTC(year, month - 1, day, hour, minute, second)
  const readOffsetSec = (utcMs: number): number => {
    const parts = nyOffsetFormatter.formatToParts(new Date(utcMs))
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0')
    const rawHour = get('hour')
    const adjHour = rawHour === 24 ? 0 : rawHour
    const asUtcMs = Date.UTC(get('year'), get('month') - 1, get('day'), adjHour, get('minute'), get('second'))
    return (asUtcMs - utcMs) / 1000
  }
  const off1 = readOffsetSec(approxUtcMs)
  const candidateMs = approxUtcMs - off1 * 1000
  const off2 = readOffsetSec(candidateMs)
  return Math.round((approxUtcMs - off2 * 1000) / 1000)
}

export const parseSessionBounds = (entry: ExchangeCalendarEntry): SessionBounds => {
  const [yStr, mStr, dStr] = entry.date.split('-')
  const [ohStr, omStr] = entry.open.split(':')
  const [chStr, cmStr] = entry.close.split(':')
  const y = Number(yStr)
  const m = Number(mStr)
  const d = Number(dStr)
  const oh = Number(ohStr)
  const om = Number(omStr)
  const ch = Number(chStr)
  const cm = Number(cmStr)
  const openEpochSec = nyWallClockToEpochSec(y, m, d, oh, om, 0)
  const closeEpochSec = nyWallClockToEpochSec(y, m, d, ch, cm, 0)
  return {
    date: entry.date,
    openEpochSec,
    closeEpochSec,
    sessionMinutes: Math.round((closeEpochSec - openEpochSec) / 60),
  }
}

export const parseCalendarFile = (raw: unknown): readonly ExchangeCalendarEntry[] => {
  if (Array.isArray(raw)) {
    return raw as readonly ExchangeCalendarEntry[]
  }
  if (typeof raw === 'object' && raw !== null && 'response' in raw) {
    const resp = (raw as { readonly response: unknown }).response
    if (Array.isArray(resp)) return resp as readonly ExchangeCalendarEntry[]
  }
  throw new Error('Unrecognized exchange calendar JSON format')
}

export const parseUtcIsoToEpochSec = (ts: string): number => {
  // Expected format: YYYY-MM-DDTHH:MM:SSZ (fast zero-allocation parse)
  if (ts.length >= 19 && ts[4] === '-' && ts[7] === '-' && ts[10] === 'T' && ts[13] === ':' && ts[16] === ':') {
    const y = Number(ts.slice(0, 4))
    const mo = Number(ts.slice(5, 7))
    const da = Number(ts.slice(8, 10))
    const hh = Number(ts.slice(11, 13))
    const mm = Number(ts.slice(14, 16))
    const ss = Number(ts.slice(17, 19))
    if (
      Number.isInteger(y) &&
      Number.isInteger(mo) &&
      Number.isInteger(da) &&
      Number.isInteger(hh) &&
      Number.isInteger(mm) &&
      Number.isInteger(ss)
    ) {
      return Math.floor(Date.UTC(y, mo - 1, da, hh, mm, ss) / 1000)
    }
  }
  return Math.floor(Date.parse(ts) / 1000)
}

/**
 * Effective-dated US equity regulatory fees (SEC Section 31 + FINRA TAF + CAT),
 * aligned with `services/bayn/src/strategy/execution-model/fees.ts`.
 */
export const computeEffectiveDatedRegulatoryFeeUsd = (
  sellNotionalUsd: number,
  sellShares: number,
  totalShares: number,
  dateStr: string,
): number => {
  let secBps = 0.2062
  if (dateStr < '2023-02-27') secBps = 0.229
  else if (dateStr < '2024-05-22') secBps = 0.08
  else if (dateStr < '2025-05-14') secBps = 0.278
  else if (dateStr < '2026-07-01') secBps = 0.0

  const sec = sellNotionalUsd * secBps * 1e-4
  const tafRate = dateStr >= '2026-10-01' && dateStr < '2027-01-01' ? 0.0 : 0.000166
  const taf = Math.min(8.3, sellShares * tafRate)
  const cat = dateStr >= '2024-01-01' ? totalShares * 0.000035 : 0.0
  return sec + taf + cat
}

export const sha256File = async (filePath: string): Promise<string> =>
  await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectPromise)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })

export const verifyManifest = async (vaultDir: string): Promise<{ readonly verified: number; readonly total: number }> => {
  const manifestPath = join(vaultDir, 'MANIFEST.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing MANIFEST.json in ${vaultDir}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ManifestJson
  let verified = 0
  for (const file of manifest.files) {
    const fullPath = join(vaultDir, file.path)
    if (!existsSync(fullPath)) {
      throw new Error(`Missing vault file: ${fullPath}`)
    }
    const digest = await sha256File(fullPath)
    if (digest !== file.sha256) {
      throw new Error(`SHA-256 mismatch for ${fullPath}: got ${digest}, expected ${file.sha256}`)
    }
    verified += 1
  }
  return { verified, total: manifest.files.length }
}

/**
 * Streams a `.tsv.gz` file line-by-line via `gzip -dc` (handles concatenated/trailing-byte archives).
 */
const forEachGzipLine = async (
  filePath: string,
  hasHeader: boolean,
  onLine: (line: string) => void,
): Promise<void> => {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn('gzip', ['-dc', filePath], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', rejectPromise)
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let skippedHeader = !hasHeader
    rl.on('line', (line: string) => {
      if (!skippedHeader) {
        skippedHeader = true
        return
      }
      if (line.length > 0) onLine(line)
    })
    rl.on('error', rejectPromise)
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`gzip -dc ${filePath} exited with ${String(code)}: ${stderr}`))
      } else {
        resolvePromise()
      }
    })
  })
}

const forEachPlainLine = async (filePath: string, hasHeader: boolean, onLine: (line: string) => void): Promise<void> => {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath, { encoding: 'utf8' })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    let skippedHeader = !hasHeader
    rl.on('line', (line: string) => {
      if (!skippedHeader) {
        skippedHeader = true
        return
      }
      if (line.length > 0) onLine(line)
    })
    rl.on('error', rejectPromise)
    stream.on('error', rejectPromise)
    rl.on('close', () => resolvePromise())
  })
}

export interface CompactSessionBars {
  readonly nBars: number
  readonly opens: Float64Array
  readonly highs: Float64Array
  readonly lows: Float64Array
  readonly closes: Float64Array
  readonly volumes: Float64Array
  readonly valid: Uint8Array
}

const makeCompactSessionBars = (nBars: number): CompactSessionBars => ({
  nBars,
  opens: new Float64Array(nBars).fill(Number.NaN),
  highs: new Float64Array(nBars).fill(Number.NaN),
  lows: new Float64Array(nBars).fill(Number.NaN),
  closes: new Float64Array(nBars).fill(Number.NaN),
  volumes: new Float64Array(nBars).fill(Number.NaN),
  valid: new Uint8Array(nBars),
})

export const isMaskedSymbolDate = (symbol: string, date: string): boolean =>
  symbol === 'META' && date < META_MASK_BEFORE_DATE

export const shouldReplaceIexBar = (existingPrio: number, incomingPrio: number): boolean => incomingPrio > existingPrio

export const iexUniversePriority = (universeId: string): number =>
  universeId === 'torghut-core-equity-v3' ? 2 : universeId === 'torghut-core-equity-v2' ? 1 : 0

export interface LoadedPanel {
  readonly dates: readonly string[]
  readonly bounds: readonly SessionBounds[]
  readonly barMinutes: number
  readonly barsByDaySym: Map<string, CompactSessionBars>
}

const barKey = (dayIdx: number, sym: string): string => `${String(dayIdx)}|${sym}`

const loadSipPanel = async (
  filePath: string,
  hasHeader: boolean,
  calendarBounds: readonly SessionBounds[],
  barMinutes: number,
): Promise<LoadedPanel> => {
  const dateToIdx = new Map<string, number>()
  for (let i = 0; i < calendarBounds.length; i++) {
    const b = calendarBounds[i]
    if (b !== undefined) dateToIdx.set(b.date, i)
  }
  const barsByDaySym = new Map<string, CompactSessionBars>()
  const barSec = barMinutes * 60

  await forEachGzipLine(filePath, hasHeader, (line) => {
    const p = line.split('\t')
    const sym = p[0]
    const ts = p[1]
    if (sym === undefined || ts === undefined || !ALL_LOAD_SYMBOLS.has(sym)) return
    const date = ts.slice(0, 10)
    if (isMaskedSymbolDate(sym, date)) return
    const di = dateToIdx.get(date)
    if (di === undefined) return
    const b = calendarBounds[di]
    if (b === undefined) return
    const epoch = parseUtcIsoToEpochSec(ts)
    if (epoch < b.openEpochSec || epoch >= b.closeEpochSec) return
    const offset = epoch - b.openEpochSec
    if (offset % barSec !== 0) return
    const slot = offset / barSec
    const nBars = Math.round(b.sessionMinutes / barMinutes)
    if (slot < 0 || slot >= nBars) return
    const k = barKey(di, sym)
    let bucket = barsByDaySym.get(k)
    if (bucket === undefined) {
      bucket = makeCompactSessionBars(nBars)
      barsByDaySym.set(k, bucket)
    }
    bucket.opens[slot] = Number(p[2])
    bucket.highs[slot] = Number(p[3])
    bucket.lows[slot] = Number(p[4])
    bucket.closes[slot] = Number(p[5])
    bucket.volumes[slot] = Number(p[6])
    bucket.valid[slot] = 1
  })

  return {
    dates: calendarBounds.map((b) => b.date),
    bounds: calendarBounds,
    barMinutes,
    barsByDaySym,
  }
}

const loadIexPanel = async (
  filePath: string,
  calMap: ReadonlyMap<string, ExchangeCalendarEntry>,
): Promise<LoadedPanel> => {
  const rawByDateSym = new Map<string, Map<number, { prio: number; o: number; h: number; l: number; c: number; v: number }>>()
  const boundsByDate = new Map<string, SessionBounds>()
  const datesSet = new Set<string>()

  const getBounds = (date: string): SessionBounds => {
    const existing = boundsByDate.get(date)
    if (existing !== undefined) return existing
    const cal = calMap.get(date)
    const entry: ExchangeCalendarEntry =
      cal ?? (date === '2026-11-27' ? { date, open: '09:30', close: '13:00' } : { date, open: '09:30', close: '16:00' })
    const b = parseSessionBounds(entry)
    boundsByDate.set(date, b)
    return b
  }

  await forEachGzipLine(filePath, true, (line) => {
    const p = line.split('\t')
    if (p[2] !== 'regular') return
    const sym = p[3]
    const ts = p[4]
    if (sym === undefined || ts === undefined || !ALL_LOAD_SYMBOLS.has(sym)) return
    const date = ts.slice(0, 10)
    const b = getBounds(date)
    const epoch = parseUtcIsoToEpochSec(ts)
    if (epoch < b.openEpochSec || epoch >= b.closeEpochSec) return
    const mi = Math.floor((epoch - b.openEpochSec) / 60)
    if (mi < 0 || mi >= b.sessionMinutes) return
    const prio = iexUniversePriority(p[0] ?? '')
    const dk = `${date}|${sym}`
    let symMap = rawByDateSym.get(dk)
    if (symMap === undefined) {
      symMap = new Map()
      rawByDateSym.set(dk, symMap)
    }
    const prev = symMap.get(mi)
    if (prev === undefined || shouldReplaceIexBar(prev.prio, prio)) {
      symMap.set(mi, {
        prio,
        o: Number(p[5]),
        h: Number(p[6]),
        l: Number(p[7]),
        c: Number(p[8]),
        v: Number(p[9]),
      })
    }
    datesSet.add(date)
  })

  // Keep only sessions with authoritative 09:30 ET bar for QQQ (drops partial 2026-08-24)
  const dates = [...datesSet].sort(compareCodePoint).filter((d) => rawByDateSym.get(`${d}|QQQ`)?.has(0) === true)
  const bounds = dates.map((d) => getBounds(d))
  const barsByDaySym = new Map<string, CompactSessionBars>()

  for (let di = 0; di < dates.length; di++) {
    const d = dates[di]
    const b = bounds[di]
    if (d === undefined || b === undefined) continue
    for (const sym of ALL_LOAD_SYMBOLS) {
      const symMap = rawByDateSym.get(`${d}|${sym}`)
      if (symMap === undefined) continue
      const bucket = makeCompactSessionBars(b.sessionMinutes)
      for (const [mi, row] of symMap.entries()) {
        bucket.opens[mi] = row.o
        bucket.highs[mi] = row.h
        bucket.lows[mi] = row.l
        bucket.closes[mi] = row.c
        bucket.volumes[mi] = row.v
        bucket.valid[mi] = 1
      }
      barsByDaySym.set(barKey(di, sym), bucket)
    }
  }

  return { dates, bounds, barMinutes: 1, barsByDaySym }
}

interface QuoteObs {
  readonly bid: number
  readonly ask: number
  readonly medSpreadBps: number
}

const loadQuotes1m = async (
  filePath: string,
  boundsByDate: ReadonlyMap<string, SessionBounds>,
): Promise<Map<string, QuoteObs>> => {
  const out = new Map<string, QuoteObs>()
  await forEachGzipLine(filePath, true, (line) => {
    const p = line.split('\t')
    const sym = p[0]
    const ts = p[1]
    if (sym === undefined || ts === undefined || !ALL_LOAD_SYMBOLS.has(sym)) return
    const date = ts.slice(0, 10)
    const b = boundsByDate.get(date)
    if (b === undefined) return
    const epoch = parseUtcIsoToEpochSec(ts)
    if (epoch < b.openEpochSec || epoch >= b.closeEpochSec) return
    const mi = Math.floor((epoch - b.openEpochSec) / 60)
    if (mi !== 4 && mi !== 5 && mi !== b.sessionMinutes - 6 && mi !== b.sessionMinutes - 5) return
    const bid = Number(p[3])
    const ask = Number(p[4])
    const medSpreadBps = Number(p[7])
    if (Number.isFinite(bid) && Number.isFinite(ask) && Number.isFinite(medSpreadBps)) {
      out.set(`${sym}|${date}|${String(mi)}`, { bid, ask, medSpreadBps })
    }
  })
  return out
}

interface Hft5sQuote {
  readonly bid: number
  readonly ask: number
  readonly bidSz: number
  readonly askSz: number
  readonly medSpreadBps: number
}

interface Hft5sTrade {
  readonly vwap: number
}

const loadHft5s = async (
  quotesPath: string,
  tradesPath: string,
  boundsByDate: ReadonlyMap<string, SessionBounds>,
): Promise<{ readonly quotes: Map<string, Hft5sQuote>; readonly trades: Map<string, Hft5sTrade> }> => {
  const quotes = new Map<string, Hft5sQuote>()
  const trades = new Map<string, Hft5sTrade>()

  await forEachGzipLine(quotesPath, true, (line) => {
    const p = line.split('\t')
    const sym = p[0]
    const ts = p[1]
    if (sym === undefined || ts === undefined || !ALL_LOAD_SYMBOLS.has(sym)) return
    const date = ts.slice(0, 10)
    const b = boundsByDate.get(date)
    if (b === undefined) return
    const epoch = parseUtcIsoToEpochSec(ts)
    if (epoch < b.openEpochSec || epoch >= b.closeEpochSec) return
    const sec = epoch - b.openEpochSec
    const flatSec = (b.sessionMinutes - 5) * 60
    if ((sec >= 280 && sec <= 315) || (sec >= flatSec - 15 && sec <= flatSec + 15)) {
      const bid = Number(p[5])
      const ask = Number(p[6])
      const bidSz = Number(p[7])
      const askSz = Number(p[8])
      const medSpreadBps = Number(p[12])
      if (Number.isFinite(bid) && Number.isFinite(ask) && Number.isFinite(medSpreadBps)) {
        quotes.set(`${sym}|${date}|${String(sec)}`, { bid, ask, bidSz, askSz, medSpreadBps })
      }
    }
  })

  await forEachGzipLine(tradesPath, true, (line) => {
    const p = line.split('\t')
    const sym = p[0]
    const ts = p[1]
    if (sym === undefined || ts === undefined || !ALL_LOAD_SYMBOLS.has(sym)) return
    const date = ts.slice(0, 10)
    const b = boundsByDate.get(date)
    if (b === undefined) return
    const epoch = parseUtcIsoToEpochSec(ts)
    if (epoch < b.openEpochSec || epoch >= b.closeEpochSec) return
    const sec = epoch - b.openEpochSec
    const flatSec = (b.sessionMinutes - 5) * 60
    if ((sec >= 280 && sec <= 315) || (sec >= flatSec - 15 && sec <= flatSec + 15)) {
      const vwap = Number(p[8])
      if (Number.isFinite(vwap) && vwap > 0) {
        trades.set(`${sym}|${date}|${String(sec)}`, { vwap })
      }
    }
  })

  return { quotes, trades }
}

const sessionSummaryFromCompact = (date: string, b: CompactSessionBars): CompletedSessionBarSummary | null => {
  if (b.valid[0] !== 1) return null
  const open = b.opens[0] ?? Number.NaN
  if (!Number.isFinite(open) || open <= 0) return null
  let high = Number.NEGATIVE_INFINITY
  let low = Number.POSITIVE_INFINITY
  let close = Number.NaN
  for (let i = 0; i < b.nBars; i++) {
    if (b.valid[i] !== 1) continue
    const h = b.highs[i] ?? Number.NaN
    const l = b.lows[i] ?? Number.NaN
    const c = b.closes[i] ?? Number.NaN
    if (Number.isFinite(h) && h > high) high = h
    if (Number.isFinite(l) && l < low) low = l
    if (Number.isFinite(c) && c > 0) close = c
  }
  if (!Number.isFinite(close) || !Number.isFinite(high) || !Number.isFinite(low) || high < low) return null
  return { sessionDate: date, open, high, low, close }
}

const toMinuteBarSlice = (b: CompactSessionBars): IntersessionMinuteBar[] => {
  const out: IntersessionMinuteBar[] = new Array(b.nBars)
  for (let i = 0; i < b.nBars; i++) {
    out[i] = {
      open: b.opens[i] ?? Number.NaN,
      high: b.highs[i] ?? Number.NaN,
      low: b.lows[i] ?? Number.NaN,
      close: b.closes[i] ?? Number.NaN,
    }
  }
  return out
}

const priorWindowDollarVolume = (b: CompactSessionBars, entryBar: number): number | null => {
  if (entryBar <= 0) return null
  let sumVol = 0
  for (let i = 0; i < entryBar; i++) {
    if (b.valid[i] !== 1) continue
    const v = b.volumes[i] ?? Number.NaN
    if (Number.isFinite(v) && v > 0) sumVol += v
  }
  const refClose = b.closes[entryBar - 1] ?? Number.NaN
  if (sumVol <= 0 || !Number.isFinite(refClose) || refClose <= 0) return null
  return sumVol * refClose
}

// Deterministic xoshiro128**-style Mulberry32 PRNG for reproducible bootstrap
const makeMulberry32 = (seed: number) => {
  let state = seed >>> 0
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const normCdf = (x: number): number => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const d = 0.3989422804014327 * Math.exp(-0.5 * x * x)
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return x >= 0 ? 1 - p : p
}

// Rational approximation for inverse standard normal (Peter Acklam)
export const normInvCdf = (p: number): number => {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239]
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572]
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416]
  const plow = 0.02425
  const phigh = 1 - plow
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    )
  }
  if (p <= phigh) {
    const q = p - 0.5
    const r = q * q
    return (
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    )
  }
  const q = Math.sqrt(-2 * Math.log(1 - p))
  return -(
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  )
}

const mean = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0
  let s = 0
  for (const x of xs) s += x
  return s / xs.length
}

const stdSample = (xs: readonly number[]): number => {
  if (xs.length < 2) return 0
  const m = mean(xs)
  let s = 0
  for (const x of xs) {
    const d = x - m
    s += d * d
  }
  return Math.sqrt(s / (xs.length - 1))
}

const roundTo = (x: number, digits: number): number => {
  if (!Number.isFinite(x)) return 0
  const scale = 10 ** digits
  return Math.round(x * scale) / scale
}

const maxDrawdown = (xs: readonly number[]): number => {
  let eq = 0
  let peak = 0
  let dd = 0
  for (const x of xs) {
    eq += x
    if (eq > peak) peak = eq
    if (peak - eq > dd) dd = peak - eq
  }
  return dd
}

export const computeBlockBootstrap = (
  returns: readonly number[],
  blockSize = 10,
  iterations = 5000,
  seed = 42,
): { readonly pPositive: number; readonly ci95LowUsd: number; readonly ci95HighUsd: number } => {
  const n = returns.length
  if (n < blockSize) return { pPositive: 0, ci95LowUsd: 0, ci95HighUsd: 0 }
  const rng = makeMulberry32(seed)
  const nBlocks = Math.ceil(n / blockSize)
  const maxStart = n - blockSize + 1
  const means = new Float64Array(iterations)
  let posCount = 0
  for (let b = 0; b < iterations; b++) {
    let sum = 0
    let count = 0
    for (let j = 0; j < nBlocks && count < n; j++) {
      const start = Math.floor(rng() * maxStart)
      for (let k = 0; k < blockSize && count < n; k++) {
        sum += returns[start + k] ?? 0
        count += 1
      }
    }
    const m = sum / n
    means[b] = m
    if (m > 0) posCount += 1
  }
  const sorted = Array.from(means).sort((a, b) => a - b)
  return {
    pPositive: roundTo(posCount / iterations, 4),
    ci95LowUsd: roundTo(sorted[Math.floor(0.025 * (iterations - 1))] ?? 0, 2),
    ci95HighUsd: roundTo(sorted[Math.floor(0.975 * (iterations - 1))] ?? 0, 2),
  }
}

export const computeDeflatedSharpe = (
  returns: readonly number[],
  nTrials = 75,
): { readonly sharpeAnnualized: number; readonly dsr: number; readonly skewness: number; readonly kurtosis: number } => {
  const n = returns.length
  const mu = mean(returns)
  const sd = stdSample(returns)
  if (n < 5 || sd <= 0) return { sharpeAnnualized: 0, dsr: 0, skewness: 0, kurtosis: 0 }
  const srD = mu / sd
  let m3 = 0
  let m4 = 0
  for (const x of returns) {
    const z = (x - mu) / sd
    m3 += z ** 3
    m4 += z ** 4
  }
  const skew = m3 / n
  const kurt = m4 / n
  const emc = 0.5772156649
  const srStar =
    Math.sqrt(1 / (n - 1)) * ((1 - emc) * normInvCdf(1 - 1 / nTrials) + emc * normInvCdf(1 - 1 / (nTrials * Math.E)))
  const denom = Math.sqrt(Math.max(1e-12, (1 - skew * srD + ((kurt - 1) / 4) * srD * srD) / (n - 1)))
  return {
    sharpeAnnualized: roundTo(srD * Math.sqrt(252), 4),
    dsr: roundTo(normCdf((srD - srStar) / denom), 4),
    skewness: roundTo(skew, 4),
    kurtosis: roundTo(kurt, 2),
  }
}

const pearsonCorr = (xs: readonly number[], ys: readonly number[]): number => {
  const n = Math.min(xs.length, ys.length)
  if (n < 2) return 0
  const mx = mean(xs.slice(0, n))
  const my = mean(ys.slice(0, n))
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - mx
    const dy = (ys[i] ?? 0) - my
    sxy += dx * dy
    sxx += dx * dx
    syy += dy * dy
  }
  const den = Math.sqrt(sxx * syy)
  return den > 0 ? sxy / den : 0
}

export interface CostTierStats {
  readonly totalUsd: number
  readonly dailyMeanUsd: number
  readonly sharpeAnnualized: number
  readonly maxDrawdownUsd: number
  readonly maxDrawdownPct: number
  readonly positiveYears: number
  readonly totalYears: number
  readonly minDayPct: number
}

export interface BacktestSummary {
  readonly label: string
  readonly sessions: number
  readonly activeDays: number
  readonly trades: number
  readonly longTrades: number
  readonly shortTrades: number
  readonly stopExits: number
  readonly skippedSpread: number
  readonly winRate: number
  readonly grossBpsPerRoundTrip: number
  readonly longGrossBps: number
  readonly shortGrossBps: number
  readonly costGrid: Readonly<Record<string, CostTierStats>>
  readonly yearlyAt2bp: Readonly<Record<string, { readonly sessions: number; readonly totalUsd: number; readonly dailyUsd: number; readonly sharpe: number }>>
  readonly yearlyAt5bp: Readonly<Record<string, { readonly totalUsd: number; readonly dailyUsd: number }>>
  readonly bootstrap2bp: ReturnType<typeof computeBlockBootstrap>
  readonly bootstrap5bp: ReturnType<typeof computeBlockBootstrap>
  readonly dsr2bpM75: ReturnType<typeof computeDeflatedSharpe>
  readonly dsr5bpM75: ReturnType<typeof computeDeflatedSharpe>
  readonly exBest1DayUsd2bp: number
  readonly exTop3DaysUsd2bp: number
  readonly exTop5DaysUsd2bp: number
  readonly rolling10dCvar99Usd2bp: number
  readonly corrSpyIntraday2bp: number
  readonly positiveSymbols2bp: number
  readonly totalTradedSymbols: number
  readonly minLosoDailyUsd2bp: number
  readonly peakGrossWeight: number
  readonly peakNetWeight: number
  readonly peakBuyingPowerWeight: number
  readonly peakOpenRiskBps: number
  readonly medianSpreadInBps: number | null
  readonly medianSpreadOutBps: number | null
  readonly dailyNet2bp: readonly number[]
}

export interface RunBacktestOptions {
  readonly label: string
  readonly panel: LoadedPanel
  readonly policy?: IntersessionLiquidityReversalPolicy
  readonly universeSymbols?: readonly string[]
  readonly dateMin?: string
  readonly dateMax?: string
  readonly quoteMode?: 'bar' | 'quote_1m_iex' | 'hft_5s_tob' | 'hft_5s_vwap'
  readonly enforceSpreadGuard?: boolean
  readonly quotes1m?: ReadonlyMap<string, QuoteObs>
  readonly hft5sQuotes?: ReadonlyMap<string, Hft5sQuote>
  readonly hft5sTrades?: ReadonlyMap<string, Hft5sTrade>
}

export const runBacktest = (opts: RunBacktestOptions): BacktestSummary => {
  const policy = opts.policy ?? defaultIntersessionLiquidityReversalPolicy
  const universeSet = new Set(opts.universeSymbols ?? policy.candidateSymbols)
  const { panel } = opts
  const quoteMode = opts.quoteMode ?? 'bar'
  const enforceSpread = opts.enforceSpreadGuard === true

  const entryBar = Math.round(policy.entryMinuteFromOpen / panel.barMinutes)
  const flatOffsetBars = Math.round(policy.flattenBeforeCloseMinutes / panel.barMinutes)
  const rollingHistory = new Map<string, CompletedSessionBarSummary[]>()
  const maxHistLen = policy.atrLookbackSessions + 1

  const evalDates: string[] = []
  const dailyGross: number[] = []
  const dailyTurn: number[] = []
  const dailyStopSlip: number[] = []
  const dailyFees: number[] = []
  const dailyQuoteNet: number[] = []
  const spyIntraday: number[] = []

  const symGross = new Map<string, number>()
  const symTurn = new Map<string, number>()
  const symStopSlip = new Map<string, number>()
  const symFees = new Map<string, number>()
  const symTrades = new Map<string, number>()

  let activeDays = 0
  let trades = 0
  let longTrades = 0
  let shortTrades = 0
  let stopExits = 0
  let skippedSpread = 0
  let winTrades = 0
  let longGross = 0
  let longTurn = 0
  let shortGross = 0
  let shortTurn = 0
  let peakGrossWeight = 0
  let peakNetWeight = 0
  let peakBuyingPowerWeight = 0
  let peakOpenRiskBps = 0
  const spreadsIn: number[] = []
  const spreadsOut: number[] = []

  for (let di = 0; di < panel.dates.length; di++) {
    const date = panel.dates[di]
    const b = panel.bounds[di]
    if (date === undefined || b === undefined) continue
    const inRange = (opts.dateMin === undefined || date >= opts.dateMin) && (opts.dateMax === undefined || date <= opts.dateMax)

    if (inRange) {
      const flatBar = Math.round(b.sessionMinutes / panel.barMinutes) - flatOffsetBars
      const observations: IntersessionCandidateObservation[] = []
      const historyObj: Record<string, readonly CompletedSessionBarSummary[]> = {}

      for (const sym of policy.candidateSymbols) {
        if (!universeSet.has(sym)) continue
        const hist = rollingHistory.get(sym)
        if (hist !== undefined) historyObj[sym] = hist
        const symBars = panel.barsByDaySym.get(barKey(di, sym))
        if (symBars === undefined || entryBar >= symBars.nBars) continue
        const refPrice = symBars.opens[entryBar] ?? Number.NaN
        if (!Number.isFinite(refPrice) || refPrice <= 0) continue

        let observedQuote: IntersessionCandidateObservation['observedQuote'] = null
        if (enforceSpread) {
          const q1 = opts.quotes1m?.get(`${sym}|${date}|4`)
          if (q1 !== undefined) {
            observedQuote = { bidPrice: q1.bid, askPrice: q1.ask, spreadBps: q1.medSpreadBps }
          } else {
            const q5 = opts.hft5sQuotes?.get(`${sym}|${date}|295`) ?? opts.hft5sQuotes?.get(`${sym}|${date}|290`)
            if (q5 !== undefined) {
              observedQuote = { bidPrice: q5.bid, askPrice: q5.ask, spreadBps: q5.medSpreadBps }
            }
          }
        }

        observations.push({
          symbol: sym,
          referencePrice: refPrice,
          priorWindowDollarVolumeUsd: priorWindowDollarVolume(symBars, entryBar),
          ...(enforceSpread ? { observedQuote } : {}),
        })
      }

      const exactPlan = planIntersessionReversalEntries({
        policy,
        sessionDate: date,
        sessionMinutes: b.sessionMinutes,
        equityUsd: EQUITY_USD,
        historyBySymbol: historyObj,
        observations,
        enforceObservedSpreadGuard: enforceSpread,
      })

      for (const reason of Object.values(exactPlan.rejected)) {
        if (reason === 'SPREAD_GUARD_REJECTED') skippedSpread += 1
      }

      let dayG = 0
      let dayT = 0
      let dayS = 0
      let dayF = 0
      let dayQNet = 0
      let dayTraded = false

      if (exactPlan.entries.length > 0 && flatBar > entryBar) {
        for (const entry of exactPlan.entries) {
          const symBars = panel.barsByDaySym.get(barKey(di, entry.symbol))
          if (symBars === undefined) continue
          const barEpx = symBars.opens[entryBar] ?? Number.NaN
          if (!Number.isFinite(barEpx) || barEpx <= 0) continue

          let epx = barEpx
          if (quoteMode === 'quote_1m_iex') {
            const qIn = opts.quotes1m?.get(`${entry.symbol}|${date}|${String(entryBar)}`)
            if (qIn === undefined || qIn.bid <= 0 || qIn.ask <= 0) continue
            epx = entry.side === 'LONG' ? qIn.ask : qIn.bid
            spreadsIn.push(((qIn.ask - qIn.bid) / (0.5 * (qIn.ask + qIn.bid))) * 10_000)
          } else if (quoteMode === 'hft_5s_tob') {
            const q5 = opts.hft5sQuotes?.get(`${entry.symbol}|${date}|300`) ?? opts.hft5sQuotes?.get(`${entry.symbol}|${date}|305`)
            if (q5 === undefined || q5.bid <= 0 || q5.ask <= 0) continue
            epx = entry.side === 'LONG' ? q5.ask : q5.bid
            spreadsIn.push(((q5.ask - q5.bid) / (0.5 * (q5.ask + q5.bid))) * 10_000)
          } else if (quoteMode === 'hft_5s_vwap') {
            const t5 = opts.hft5sTrades?.get(`${entry.symbol}|${date}|300`) ?? opts.hft5sTrades?.get(`${entry.symbol}|${date}|305`)
            if (t5 === undefined || t5.vwap <= 0) continue
            epx = t5.vwap
          }

          const stopPrice =
            entry.side === 'LONG' ? epx * (1 - entry.stopDistanceRatio) : epx * (1 + entry.stopDistanceRatio)
          const minuteBars = toMinuteBarSlice(symBars)
          const exit = evaluateIntersessionExit({
            side: entry.side,
            stopPrice,
            entryMinute: entryBar,
            flattenMinute: flatBar,
            bars: minuteBars,
            fallbackPrice: epx,
          })

          let xpx = exit.exitPrice
          if (exit.reason !== 'STOP') {
            if (quoteMode === 'quote_1m_iex') {
              const qOut =
                opts.quotes1m?.get(`${entry.symbol}|${date}|${String(flatBar)}`) ??
                opts.quotes1m?.get(`${entry.symbol}|${date}|${String(flatBar - 1)}`)
              if (qOut !== undefined && qOut.bid > 0 && qOut.ask > 0) {
                xpx = entry.side === 'LONG' ? qOut.bid : qOut.ask
                spreadsOut.push(((qOut.ask - qOut.bid) / (0.5 * (qOut.ask + qOut.bid))) * 10_000)
              }
            } else if (quoteMode === 'hft_5s_tob') {
              const fsec = flatBar * 60
              const q5o =
                opts.hft5sQuotes?.get(`${entry.symbol}|${date}|${String(fsec)}`) ??
                opts.hft5sQuotes?.get(`${entry.symbol}|${date}|${String(fsec + 5)}`) ??
                opts.hft5sQuotes?.get(`${entry.symbol}|${date}|${String(fsec - 5)}`)
              if (q5o !== undefined && q5o.bid > 0 && q5o.ask > 0) {
                xpx = entry.side === 'LONG' ? q5o.bid : q5o.ask
                spreadsOut.push(((q5o.ask - q5o.bid) / (0.5 * (q5o.ask + q5o.bid))) * 10_000)
              }
            } else if (quoteMode === 'hft_5s_vwap') {
              const fsec = flatBar * 60
              const t5o =
                opts.hft5sTrades?.get(`${entry.symbol}|${date}|${String(fsec)}`) ??
                opts.hft5sTrades?.get(`${entry.symbol}|${date}|${String(fsec + 5)}`) ??
                opts.hft5sTrades?.get(`${entry.symbol}|${date}|${String(fsec - 5)}`)
              if (t5o !== undefined && t5o.vwap > 0) xpx = t5o.vwap
            }
          }

          const sign = entry.side === 'LONG' ? 1 : -1
          const ret = sign * (xpx / epx - 1)
          const notl = entry.notionalUsd
          const pnl = notl * ret
          const turn = notl * (2 + ret)
          const stopSlip = exit.reason === 'STOP' ? notl * (1 + ret) * 5e-4 : 0
          const shares = notl / epx
          const sellNotl = entry.side === 'LONG' ? notl * (1 + ret) : notl
          const fee = computeEffectiveDatedRegulatoryFeeUsd(sellNotl, shares, 2 * shares, date)

          dayG += pnl
          dayT += turn
          dayS += stopSlip
          dayF += fee
          dayQNet += pnl - fee - stopSlip
          dayTraded = true

          trades += 1
          if (ret > 0) winTrades += 1
          if (exit.reason === 'STOP') stopExits += 1
          if (entry.side === 'LONG') {
            longTrades += 1
            longGross += pnl
            longTurn += turn
          } else {
            shortTrades += 1
            shortGross += pnl
            shortTurn += turn
          }
          symGross.set(entry.symbol, (symGross.get(entry.symbol) ?? 0) + pnl)
          symTurn.set(entry.symbol, (symTurn.get(entry.symbol) ?? 0) + turn)
          symStopSlip.set(entry.symbol, (symStopSlip.get(entry.symbol) ?? 0) + stopSlip)
          symFees.set(entry.symbol, (symFees.get(entry.symbol) ?? 0) + fee)
          symTrades.set(entry.symbol, (symTrades.get(entry.symbol) ?? 0) + 1)
        }
      }

      if (dayTraded) {
        activeDays += 1
        peakGrossWeight = Math.max(peakGrossWeight, exactPlan.grossWeight)
        peakNetWeight = Math.max(peakNetWeight, Math.abs(exactPlan.netWeight))
        peakBuyingPowerWeight = Math.max(peakBuyingPowerWeight, exactPlan.buyingPowerWeight)
        peakOpenRiskBps = Math.max(peakOpenRiskBps, exactPlan.aggregateOpenRiskBps)
      }

      const spyBars = panel.barsByDaySym.get(barKey(di, 'SPY'))
      const spyO0 = spyBars?.opens[0] ?? Number.NaN
      const spyOf = spyBars !== undefined && flatBar < spyBars.nBars ? (spyBars.opens[flatBar] ?? Number.NaN) : Number.NaN
      spyIntraday.push(Number.isFinite(spyO0) && spyO0 > 0 && Number.isFinite(spyOf) ? spyOf / spyO0 - 1 : 0)

      evalDates.push(date)
      dailyGross.push(dayG)
      dailyTurn.push(dayT)
      dailyStopSlip.push(dayS)
      dailyFees.push(dayF)
      dailyQuoteNet.push(dayQNet)
    }

    // Update strictly causal rolling history AFTER session completes
    for (const sym of policy.candidateSymbols) {
      const symBars = panel.barsByDaySym.get(barKey(di, sym))
      if (symBars === undefined) continue
      const summary = sessionSummaryFromCompact(date, symBars)
      if (summary === null) continue
      const list = rollingHistory.get(sym) ?? []
      list.push(summary)
      while (list.length > maxHistLen) list.shift()
      rollingHistory.set(sym, list)
    }
  }

  const D = evalDates.length
  const years = evalDates.map((d) => d.slice(0, 4))
  const uniqueYears = [...new Set(years)].sort(compareCodePoint)

  const netSeriesForBps = (bps: number): number[] => {
    if (quoteMode === 'quote_1m_iex' || quoteMode === 'hft_5s_tob') {
      return [...dailyQuoteNet]
    }
    if (bps === 0) return [...dailyGross]
    return dailyGross.map((g, i) => g - (dailyTurn[i] ?? 0) * bps * 1e-4 - (dailyFees[i] ?? 0) - (dailyStopSlip[i] ?? 0))
  }

  const costGrid: Record<string, CostTierStats> = {}
  const bpsList = quoteMode === 'quote_1m_iex' || quoteMode === 'hft_5s_tob' ? [0] : [0, 1, 2, 3, 5, 10]
  for (const bps of bpsList) {
    const net = netSeriesForBps(bps)
    const m = mean(net)
    const sd = stdSample(net)
    const dd = maxDrawdown(net)
    let posYrs = 0
    for (const y of uniqueYears) {
      let ySum = 0
      for (let i = 0; i < D; i++) {
        if (years[i] === y) ySum += net[i] ?? 0
      }
      if (ySum > 0) posYrs += 1
    }
    const minDay = net.length > 0 ? Math.min(...net) : 0
    const key = quoteMode === 'quote_1m_iex' || quoteMode === 'hft_5s_tob' ? 'real_quote' : `${String(bps)}bp`
    costGrid[key] = {
      totalUsd: roundTo(
        net.reduce((a, b) => a + b, 0),
        2,
      ),
      dailyMeanUsd: roundTo(m, 2),
      sharpeAnnualized: roundTo(sd > 0 ? (m / sd) * Math.sqrt(252) : 0, 2),
      maxDrawdownUsd: roundTo(dd, 2),
      maxDrawdownPct: roundTo((dd / EQUITY_USD) * 100, 2),
      positiveYears: posYrs,
      totalYears: uniqueYears.length,
      minDayPct: roundTo((minDay / EQUITY_USD) * 100, 2),
    }
  }

  const n2 = netSeriesForBps(2)
  const n5 = netSeriesForBps(5)
  const yearlyAt2bp: Record<string, { readonly sessions: number; readonly totalUsd: number; readonly dailyUsd: number; readonly sharpe: number }> = {}
  const yearlyAt5bp: Record<string, { readonly totalUsd: number; readonly dailyUsd: number }> = {}
  for (const y of uniqueYears) {
    const s2: number[] = []
    const s5: number[] = []
    for (let i = 0; i < D; i++) {
      if (years[i] === y) {
        s2.push(n2[i] ?? 0)
        s5.push(n5[i] ?? 0)
      }
    }
    const m2 = mean(s2)
    const sd2 = stdSample(s2)
    yearlyAt2bp[y] = {
      sessions: s2.length,
      totalUsd: roundTo(
        s2.reduce((a, b) => a + b, 0),
        2,
      ),
      dailyUsd: roundTo(m2, 2),
      sharpe: roundTo(sd2 > 0 ? (m2 / sd2) * Math.sqrt(252) : 0, 2),
    }
    yearlyAt5bp[y] = {
      totalUsd: roundTo(
        s5.reduce((a, b) => a + b, 0),
        2,
      ),
      dailyUsd: roundTo(mean(s5), 2),
    }
  }

  const totalNet2 = n2.reduce((a, b) => a + b, 0)
  let posSyms = 0
  let minLoso = D > 0 ? totalNet2 / D : 0
  for (const [sym, trCount] of symTrades.entries()) {
    if (trCount <= 0) continue
    const sn =
      (symGross.get(sym) ?? 0) -
      (symTurn.get(sym) ?? 0) * 2e-4 -
      (symFees.get(sym) ?? 0) -
      (symStopSlip.get(sym) ?? 0)
    if (sn > 0) posSyms += 1
    if (D > 0) minLoso = Math.min(minLoso, (totalNet2 - sn) / D)
  }

  const desc = [...n2].sort((a, b) => b - a)
  const exTop = (k: number): number =>
    desc.length > k ? roundTo(mean(desc.slice(k)), 2) : 0

  const rolling10: number[] = []
  for (let i = 0; i + 10 <= n2.length; i++) {
    let s = 0
    for (let j = 0; j < 10; j++) s += n2[i + j] ?? 0
    rolling10.push(s)
  }
  rolling10.sort((a, b) => a - b)
  const cvarCutoff = Math.max(1, Math.floor(0.01 * rolling10.length))
  const cvar10 = rolling10.length > 0 ? mean(rolling10.slice(0, cvarCutoff)) : 0

  const totalRt = dailyTurn.reduce((a, b) => a + b, 0) / 2
  const totalGross = dailyGross.reduce((a, b) => a + b, 0)
  const median = (arr: readonly number[]): number | null => {
    if (arr.length === 0) return null
    const s = [...arr].sort((a, b) => a - b)
    const mid = Math.floor(s.length / 2)
    return roundTo(s.length % 2 === 1 ? (s[mid] ?? 0) : 0.5 * ((s[mid - 1] ?? 0) + (s[mid] ?? 0)), 2)
  }

  return {
    label: opts.label,
    sessions: D,
    activeDays,
    trades,
    longTrades,
    shortTrades,
    stopExits,
    skippedSpread,
    winRate: roundTo(trades > 0 ? winTrades / trades : 0, 4),
    grossBpsPerRoundTrip: roundTo(totalRt > 0 ? (totalGross / totalRt) * 10_000 : 0, 2),
    longGrossBps: roundTo(longTurn > 0 ? (longGross / (longTurn / 2)) * 10_000 : 0, 2),
    shortGrossBps: roundTo(shortTurn > 0 ? (shortGross / (shortTurn / 2)) * 10_000 : 0, 2),
    costGrid,
    yearlyAt2bp,
    yearlyAt5bp,
    bootstrap2bp: computeBlockBootstrap(n2),
    bootstrap5bp: computeBlockBootstrap(n5),
    dsr2bpM75: computeDeflatedSharpe(n2, 75),
    dsr5bpM75: computeDeflatedSharpe(n5, 75),
    exBest1DayUsd2bp: exTop(1),
    exTop3DaysUsd2bp: exTop(3),
    exTop5DaysUsd2bp: exTop(5),
    rolling10dCvar99Usd2bp: roundTo(cvar10, 2),
    corrSpyIntraday2bp: roundTo(pearsonCorr(n2, spyIntraday), 4),
    positiveSymbols2bp: posSyms,
    totalTradedSymbols: symTrades.size,
    minLosoDailyUsd2bp: roundTo(minLoso, 2),
    peakGrossWeight: roundTo(peakGrossWeight, 4),
    peakNetWeight: roundTo(peakNetWeight, 4),
    peakBuyingPowerWeight: roundTo(peakBuyingPowerWeight, 4),
    peakOpenRiskBps: roundTo(peakOpenRiskBps, 2),
    medianSpreadInBps: median(spreadsIn),
    medianSpreadOutBps: median(spreadsOut),
    dailyNet2bp: n2,
  }
}

const resample1mTo5m = (panel: LoadedPanel): LoadedPanel => {
  const out = new Map<string, CompactSessionBars>()
  for (const [k, b1] of panel.barsByDaySym.entries()) {
    const n5 = Math.floor(b1.nBars / 5)
    const b5 = makeCompactSessionBars(n5)
    for (let s = 0; s < n5; s++) {
      const start = s * 5
      let hasAny = false
      let hi = Number.NEGATIVE_INFINITY
      let lo = Number.POSITIVE_INFINITY
      let vol = 0
      let firstOpen = Number.NaN
      let lastClose = Number.NaN
      for (let m = 0; m < 5; m++) {
        const idx = start + m
        if (b1.valid[idx] !== 1) continue
        hasAny = true
        if (!Number.isFinite(firstOpen)) firstOpen = b1.opens[idx] ?? Number.NaN
        lastClose = b1.closes[idx] ?? lastClose
        const h = b1.highs[idx] ?? Number.NaN
        const l = b1.lows[idx] ?? Number.NaN
        const v = b1.volumes[idx] ?? 0
        if (Number.isFinite(h) && h > hi) hi = h
        if (Number.isFinite(l) && l < lo) lo = l
        if (Number.isFinite(v)) vol += v
      }
      if (hasAny && Number.isFinite(firstOpen) && Number.isFinite(lastClose)) {
        b5.opens[s] = firstOpen
        b5.highs[s] = hi
        b5.lows[s] = lo
        b5.closes[s] = lastClose
        b5.volumes[s] = vol
        b5.valid[s] = 1
      }
    }
    out.set(k, b5)
  }
  return { dates: panel.dates, bounds: panel.bounds, barMinutes: 5, barsByDaySym: out }
}

const stripDailySeries = (summary: BacktestSummary): Omit<BacktestSummary, 'dailyNet2bp'> => {
  const { dailyNet2bp: _omit, ...rest } = summary
  return rest
}

const readLivePaperReference = async (compoundDir: string) => {
  const fillsPath = join(compoundDir, 'live-pg/fills_live.tsv.gz')
  const feesPath = join(compoundDir, 'live-pg/broker_fees_daily.tsv')
  let fillRows = 0
  const fillDates = new Set<string>()
  const fillSymbols = new Map<string, number>()
  await forEachGzipLine(fillsPath, true, (line) => {
    const p = line.split('\t')
    const sym = p[3]
    const ts = p[8]
    if (sym === undefined || ts === undefined) return
    fillRows += 1
    fillDates.add(ts.slice(0, 10))
    fillSymbols.set(sym, (fillSymbols.get(sym) ?? 0) + 1)
  })
  let totalFeesMicros = 0n
  let feeDays = 0
  await forEachPlainLine(feesPath, true, (line) => {
    const p = line.split('\t')
    if (p[2] !== undefined && p[2].length > 0) {
      totalFeesMicros += BigInt(p[2])
      feeDays += 1
    }
  })
  const sortedDates = [...fillDates].sort(compareCodePoint)
  const ledger = JSON.parse(readFileSync(join(compoundDir, 'compounding-ledger.json'), 'utf8')) as {
    readonly reconciledBaseline: Record<string, unknown>
  }
  return {
    evidenceScope: 'REALIZED_PAPER_REFERENCE_NON_ISLR',
    islrRealizedPaperFills: 0,
    fillRows,
    fillSessions: sortedDates.length,
    fillDateRange: [sortedDates[0] ?? '', sortedDates.at(-1) ?? ''],
    postedFeeDays: feeDays,
    postedBrokerFeesUsd: roundTo(Number(totalFeesMicros) / 1_000_000, 2),
    reconciledCampaignBaseline: ledger.reconciledBaseline,
  }
}

const renderMarkdownReport = (payload: Record<string, unknown>): string => {
  const tiers = payload['tiers'] as Record<string, ReturnType<typeof stripDailySeries>>
  const lines: string[] = [
    '# ISLR-v1 (`intersession-liquidity-reversal`) Multi-Tier Evaluation Report',
    '',
    '- **Status:** `OFFLINE_ONLY` (0 realized PAPER fills to date; do not activate until NBBO-anchored shadow/paper validation)',
    `- **Strategy Identity:** \`${String((payload['identity'] as Record<string, unknown>)['protocolHash'])}\``,
    `- **Equity Reference:** $${EQUITY_USD.toFixed(2)}`,
    `- **OOS 1m vs 5m-Resampled Daily Correlation:** ${String(payload['oos1mVs5mDailyCorr'])}`,
    '',
    '## Chronological Discovery Context',
    '- **H1 (`FGN-v1` Fresh Gap-Aligned Noise-Drift 10:00–13:30 + VWAP grace):** DEV 2016–2023 `+$58.87/d @2bp (SR +1.53)` -> **FALSIFIED** blind OOS 2024–2026 `-$31.95/d @2bp (SR -0.90)`.',
    '- **H2 (`OGND-v1` Pure 10:00 ET Unchoked Opening Drift):** DEV `+$30.6/d @2bp` -> modest OOS `+$9.5/d` (BAYN17 L/S) / `+$14.1/d` (Tight-9), not a standalone breakthrough.',
    '- **H3 (`ISLR-v1` Inter-Session Intraday Liquidity-Provision Reversal):** Fades prior-session intraday-only dislocations (`|C[d-1]/O[d-1]-1|/ATR14 >= 1.0`) from `09:35 ET` to `15:55 ET` (`12:55 ET` half-days) with `1.5x ATR14` mandatory protective stops and proportional V7 risk-parity scaling.',
    '',
    '## Evidence Summary by Reality Tier',
    '',
    '| Tier | Sessions | Trades (L/S) | Gross bp/RT | Primary Net ($/d) | SR | MaxDD | LOSO min |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  for (const [, t] of Object.entries(tiers)) {
    const primary = t.costGrid['2bp'] ?? t.costGrid['real_quote']
    if (primary === undefined) continue
    const keyLabel = t.costGrid['2bp'] !== undefined ? '@2bp' : 'quote'
    lines.push(
      `| ${t.label} | ${t.sessions} | ${t.trades} (${t.longTrades}/${t.shortTrades}) | ${t.grossBpsPerRoundTrip.toFixed(1)} | ${primary.dailyMeanUsd >= 0 ? '+' : ''}$${primary.dailyMeanUsd.toFixed(2)} ${keyLabel} | ${primary.sharpeAnnualized.toFixed(2)} | $${primary.maxDrawdownUsd.toFixed(0)} (${primary.maxDrawdownPct.toFixed(1)}%) | $${t.minLosoDailyUsd2bp.toFixed(2)} |`,
    )
  }
  lines.push(
    '',
    '## Limitations',
    '- Real single-exchange IEX 5s/1m quotes exhibit extreme Phantom/wide spreads at 09:35 ET on thin books (median 26.6 bp across 17 names, up to 1,051 bp on COHR/MRVL). Unfiltered quote crossing loses money; causal `observedSpreadBps <= 15bp` guard or Tight-9 liquidity focus restores positive 1m IEX quote expectancy, and NBBO-anchored limit collars (`±10bp`) are required before live full-universe execution.',
    '- Bar-only SIP backtests assume immediate opening prints at `09:35 ET` and `15:55 ET` plus `+5bp` extra stop slippage and effective-dated SEC/TAF/CAT fees; they do not model queue position or partial fills.',
    '- `ISLR-v1` has **0 realized PAPER fills** in `live-pg/fills_live.tsv.gz`. Realized baseline figures in JSON are for campaign context only.',
    '',
  )
  return lines.join('\n')
}

const main = async () => {
  const { values } = parseArgs({
    options: {
      'compound-dir': { type: 'string', default: '/var/cache/agents-shared/bayn/jev-compound-v1' },
      'hft-dir': { type: 'string', default: '/var/cache/agents-shared/bayn/jev-hft-pack-v1' },
      'out-dir': { type: 'string', default: '/tmp/bayn-edge29-eval' },
    },
  })

  const compoundDir = resolve(values['compound-dir'])
  const hftDir = resolve(values['hft-dir'])
  const outDir = resolve(values['out-dir'])
  mkdirSync(outDir, { recursive: true })

  const compoundCheck = await verifyManifest(compoundDir)
  const hftCheck = await verifyManifest(hftDir)

  const calDevRaw = JSON.parse(readFileSync(join(compoundDir, 'sip-multiyear/calendar_2016_2023.json'), 'utf8'))
  const calOosRaw = JSON.parse(readFileSync(join(compoundDir, 'sip-multiyear/calendar_2024_2026.json'), 'utf8'))
  const calDev = parseCalendarFile(calDevRaw).map(parseSessionBounds)
  const calOosEntries = parseCalendarFile(calOosRaw).filter((e) => e.date <= '2026-11-25')
  const calOos = calOosEntries.map(parseSessionBounds)

  const calMap = new Map<string, ExchangeCalendarEntry>()
  for (const e of calOosEntries) calMap.set(e.date, e)

  // Tier 1: DEV 2016-2023 (5m SIP)
  const devPanel = await loadSipPanel(
    join(compoundDir, 'sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz'),
    true,
    calDev,
    5,
  )
  const dev17 = runBacktest({
    label: 'Tier 1 DEV 2016-2023 5m SIP (BAYN17, bar-only)',
    panel: devPanel,
  })

  // Tier 2: Blind OOS 2024-2026 (1m SIP) + 5m-resampled parity + Tight-9
  const oosPanel1m = await loadSipPanel(
    join(compoundDir, 'sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz'),
    false,
    calOos,
    1,
  )
  const oos17 = runBacktest({
    label: 'Tier 2 OOS 2024-2026 1m SIP (BAYN17, bar-only)',
    panel: oosPanel1m,
  })
  const oos9 = runBacktest({
    label: 'Tier 2 OOS 2024-2026 1m SIP (TIGHT9, bar-only)',
    panel: oosPanel1m,
    universeSymbols: TIGHT9_SYMBOLS,
  })
  const oosPanel5m = resample1mTo5m(oosPanel1m)
  const oos17Resampled5m = runBacktest({
    label: 'Tier 2 OOS 2024-2026 5m-resampled SIP (BAYN17, parity)',
    panel: oosPanel5m,
  })
  const oos1mVs5mCorr = roundTo(pearsonCorr(oos17.dailyNet2bp, oos17Resampled5m.dailyNet2bp), 6)

  // Tier 3 & Tier 4: Live IEX 1m bars, 1m quotes, 5s HFT TOB & VWAP
  const iexPanel = await loadIexPanel(join(compoundDir, 'live-ch/iex_1m_bars_20260824_20261218.tsv.gz'), calMap)
  const iexBoundsByDate = new Map<string, SessionBounds>()
  for (const b of iexPanel.bounds) iexBoundsByDate.set(b.date, b)

  const quotes1m = await loadQuotes1m(
    join(compoundDir, 'sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz'),
    iexBoundsByDate,
  )
  const hft5s = await loadHft5s(
    join(hftDir, 'hft_5s_quotes_ofi_20261111_20261218.tsv.gz'),
    join(hftDir, 'hft_5s_trades_20261111_20261218.tsv.gz'),
    iexBoundsByDate,
  )

  const iexStart = iexPanel.dates[16] ?? '2026-09-17'
  const iexBar17 = runBacktest({
    label: 'Tier 3 IEX 1m bar-only BAYN17 (Sep17-Dec18)',
    panel: iexPanel,
    dateMin: iexStart,
  })
  const iexBarUnseen17 = runBacktest({
    label: 'Tier 3 IEX 1m bar-only BAYN17 (Nov26-Dec18 unseen)',
    panel: iexPanel,
    dateMin: '2026-11-26',
  })
  const iexQuoteUnfiltered17 = runBacktest({
    label: 'Tier 3 Real 1m IEX Quote BAYN17 unfiltered (Sep17-Nov25)',
    panel: iexPanel,
    dateMin: iexStart,
    dateMax: '2026-11-25',
    quoteMode: 'quote_1m_iex',
    quotes1m,
  })
  const iexQuoteGuarded17 = runBacktest({
    label: 'Tier 3 Real 1m IEX Quote BAYN17 spr<=15bp (Sep17-Nov25)',
    panel: iexPanel,
    dateMin: iexStart,
    dateMax: '2026-11-25',
    quoteMode: 'quote_1m_iex',
    enforceSpreadGuard: true,
    quotes1m,
    hft5sQuotes: hft5s.quotes,
  })
  const iexQuoteTight9 = runBacktest({
    label: 'Tier 3 Real 1m IEX Quote TIGHT9 (Sep17-Nov25)',
    panel: iexPanel,
    dateMin: iexStart,
    dateMax: '2026-11-25',
    universeSymbols: TIGHT9_SYMBOLS,
    quoteMode: 'quote_1m_iex',
    quotes1m,
  })
  const hft5sVwap17 = runBacktest({
    label: 'Tier 4 HFT 5s Trade VWAP BAYN17 (Nov16-Dec18)',
    panel: iexPanel,
    dateMin: '2026-11-16',
    quoteMode: 'hft_5s_vwap',
    hft5sTrades: hft5s.trades,
  })
  const hft5sTobGuarded17 = runBacktest({
    label: 'Tier 4 HFT 5s IEX TOB BAYN17 spr<=15bp (Nov16-Dec18)',
    panel: iexPanel,
    dateMin: '2026-11-16',
    quoteMode: 'hft_5s_tob',
    enforceSpreadGuard: true,
    quotes1m,
    hft5sQuotes: hft5s.quotes,
  })
  const hft5sTobTight9 = runBacktest({
    label: 'Tier 4 HFT 5s IEX TOB TIGHT9 (Nov16-Dec18)',
    panel: iexPanel,
    dateMin: '2026-11-16',
    universeSymbols: TIGHT9_SYMBOLS,
    quoteMode: 'hft_5s_tob',
    hft5sQuotes: hft5s.quotes,
  })

  const realizedReference = await readLivePaperReference(compoundDir)
  const identity = Result.getOrThrow(intersessionLiquidityReversalIdentity(defaultIntersessionLiquidityReversalPolicy))

  const payload = {
    schemaVersion: 'bayn.islr-v1-evaluation.v1',
    strategyStatus: 'OFFLINE_ONLY',
    equityUsd: EQUITY_USD,
    identity,
    manifestsVerified: {
      jevCompoundV1: compoundCheck,
      jevHftPackV1: hftCheck,
    },
    oos1mVs5mDailyCorr: oos1mVs5mCorr,
    tiers: {
      tier1DevSip5mBayn17: stripDailySeries(dev17),
      tier2OosSip1mBayn17: stripDailySeries(oos17),
      tier2OosSip1mTight9: stripDailySeries(oos9),
      tier2OosSip5mResampledBayn17: stripDailySeries(oos17Resampled5m),
      tier3Iex1mBarBayn17: stripDailySeries(iexBar17),
      tier3Iex1mBarUnseenBayn17: stripDailySeries(iexBarUnseen17),
      tier3Iex1mQuoteUnfilteredBayn17: stripDailySeries(iexQuoteUnfiltered17),
      tier3Iex1mQuoteGuardedBayn17: stripDailySeries(iexQuoteGuarded17),
      tier3Iex1mQuoteTight9: stripDailySeries(iexQuoteTight9),
      tier4Hft5sVwapBayn17: stripDailySeries(hft5sVwap17),
      tier4Hft5sTobGuardedBayn17: stripDailySeries(hft5sTobGuarded17),
      tier4Hft5sTobTight9: stripDailySeries(hft5sTobTight9),
    },
    realizedPaperReference: realizedReference,
  }

  const jsonPath = join(outDir, 'islr-v1-evaluation.json')
  const reportPath = join(outDir, 'islr-v1-report.md')
  const jsonBytes = `${JSON.stringify(payload, null, 2)}\n`
  writeFileSync(jsonPath, jsonBytes, 'utf8')
  writeFileSync(reportPath, renderMarkdownReport(payload as unknown as Record<string, unknown>), 'utf8')

  const jsonSha = createHash('sha256').update(jsonBytes).digest('hex')
  process.stdout.write(`Wrote ${jsonPath} (sha256=${jsonSha})\n`)
  process.stdout.write(`Wrote ${reportPath}\n`)
  for (const t of Object.values(payload.tiers)) {
    const p = t.costGrid['2bp'] ?? t.costGrid['real_quote']
    process.stdout.write(
      `  ${t.label}: d=${String(t.sessions)} tr=${String(t.trades)} gross=${t.grossBpsPerRoundTrip.toFixed(1)}bp net=${p !== undefined ? `$${p.dailyMeanUsd.toFixed(2)}/d (SR=${p.sharpeAnnualized.toFixed(2)})` : 'n/a'}\n`,
    )
  }
}

const invokedPath = process.argv[1] !== undefined ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
}
