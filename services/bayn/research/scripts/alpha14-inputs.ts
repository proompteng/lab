import { createHash } from 'node:crypto'
import { open, writeFile } from 'node:fs/promises'

import { NodeRuntime } from '@effect/platform-node'
import { Data, Effect, Schema } from 'effect'

import { loadDevelopment, loadHoldout, sources, withArchive } from '@/tools/noise-area-study-data'
import { baskets, capital, createReplay, netAt, prepare, splits } from '@/tools/noise-area-study-replay'
import { base, verifyBaseline } from '@/tools/research-10yr-qqq-smh-conditioning'
import { normalizeResearchCalendar, requireAlignedSessions } from '@/tools/research-lib/calendar'
import { type ArchiveReader, countArchiveLines, type GzipReceipt, withS3Archive } from '@/tools/research-lib/s3-archive'
import { receipts, tapeReceipt } from '@/tools/research/etf/pure-etf-dual-horizon-data'
import { decodeUniverse } from '@/tools/research/factors/clean-factors-data'

const coreEtfRoster = [
  'SPY',
  'QQQ',
  'IWM',
  'XLK',
  'XLF',
  'XLE',
  'XLV',
  'XLI',
  'XLP',
  'XLU',
  'XLY',
  'XLB',
  'XLC',
  'XLRE',
  'TLT',
  'IEF',
  'SHY',
  'HYG',
  'LQD',
  'GLD',
  'SMH',
  'SLV',
  'DBC',
] as const

const devEnd = splits.validation.last
const holdoutEnd = splits.holdout.last
const cryptoStart = '2022-01-01'
const cryptoPrefix = 'bayn-research-datasets/2026-11-27-crypto-3yr/'
const cryptoManifestHash = '85ad2ae87c8afa8ddd0be70b31ca718a309fa335c6e7f74dbfd8252d6a7a2054'
const cryptoReceipt = {
  key: cryptoPrefix + 'alpaca_crypto_1d_10sym_20220101_20261126.tsv.gz',
  bytes: 544_353,
  sha256: '45e52815557ae52c85ecabf275c978da3621e7f57d1e12fea90c6f3583903f35',
  raw: { bytes: 1_503_741, sha256: 'fd6bd78adb2316d4cffadfeecca65914cf964196be50e20230ad4f09f1d3d5e1' },
} satisfies GzipReceipt

type Bar = { open: number; high: number; low: number; close: number; volume: number; vwap: number }
const equityTimestamp = /^\d{4}-\d{2}-\d{2}T0[45]:00:00Z$/u
const cryptoTimestamp = /^\d{4}-\d{2}-\d{2}T00:00:00Z$/u
const cryptoRoster = Schema.decodeUnknownSync(Schema.Struct({ symbols: Schema.Array(Schema.String) }))
const tipPrefix = 'bayn-research-datasets/2026-11-27-sip-10yr-sp100-supplement-tip/'
const tipManifestHash = 'c55023773b7590f9d07fd8c01ccd63edad8b6dd8f346d1529f24d87396a428d4'
const tipReceipt = {
  key: tipPrefix + 'tip.tsv.gz',
  bytes: 48_373,
  sha256: '30a30c7be78ba7347ed41b38d3fb4e1f811d604ca714ab92e25afcb927e8e01c',
  raw: { bytes: 175_525, sha256: '993425aa6c533bee649b891adfcab3e23302b24d603b2f7c591090bb64cb93de' },
} satisfies GzipReceipt

class Alpha14InputsError extends Data.TaggedError('Alpha14InputsError')<{ readonly message: string }> {}

async function dailyBars(
  archive: ArchiveReader,
  receipt: GzipReceipt,
  rowCount: number,
  roster: ReadonlySet<string>,
  timestampPattern: RegExp,
  first: string,
  last: string,
  ignored?: string,
) {
  const byDate = new Map<string, Map<string, Bar>>()
  const rows = await archive.readGzip(
    receipt,
    countArchiveLines((line) => {
      const firstTab = line.indexOf('\t')
      const timestamp = line.slice(firstTab + 1, line.indexOf('\t', firstTab + 1))
      if (!timestampPattern.test(timestamp)) throw new Error('Invalid archive session timestamp')
      const date = timestamp.slice(0, 10)
      // Do not decode or retain prices outside the admitted interval.
      if (date < first || date > last) return
      const [symbol, , ...fields] = line.split('\t')
      if (symbol === ignored) return
      const [open, high, low, close, volume, vwap] = fields.map(Number)
      const day = byDate.get(date) ?? new Map<string, Bar>()
      if (
        !roster.has(symbol) ||
        fields.length !== 6 ||
        fields.some((value) => value.trim() === '') ||
        ![open, high, low, close, volume, vwap].every(Number.isFinite) ||
        Math.min(open, high, low, close, vwap) <= 0 ||
        high < Math.max(open, close) ||
        low > Math.min(open, close) ||
        volume < 0 ||
        day.has(symbol)
      )
        throw new Error(`Invalid or duplicate daily bar: ${symbol} ${date}`)
      day.set(symbol, { open, high, low, close, volume, vwap })
      byDate.set(date, day)
    }),
  )
  if (rows !== rowCount) throw new Error(`Unexpected physical record count for ${receipt.key}: ${rows}`)
  return byDate
}

const panel = (
  dates: readonly string[],
  symbols: readonly string[],
  days: ReadonlyMap<string, ReadonlyMap<string, Bar>>,
) =>
  dates.map((date) =>
    symbols.map((symbol) => {
      // Published SP100 control protocol excludes the RTX corporate-action gap.
      if (symbol === 'RTX' && date >= '2020-03-31' && date < '2020-04-06') return null
      const bar = days.get(date)?.get(symbol)
      return bar === undefined ? null : [bar.open, bar.high, bar.low, bar.close, bar.volume, bar.vwap]
    }),
  )

const loadInputs = (
  phase: 'dev' | 'sealed' | 'playground' | 'alpha24' | 'alpha28' | 'alpha43' | 'alpha54' | 'alpha56',
  intradayPath?: string,
) =>
  Effect.gen(function* () {
    const sealed = phase === 'sealed'
    const playground = phase === 'playground'
    const withCalendarWitness = phase === 'alpha54' || phase === 'alpha56'
    const equityResearch = phase === 'alpha28' || phase === 'alpha43' || withCalendarWitness
    const last = sealed ? holdoutEnd : devEnd
    const { daily, macro } = receipts.datasets
    const intraday = yield* withArchive(async (archive) => {
      const hash = equityResearch ? createHash('sha256') : undefined
      let calendarWitness: string | undefined
      const dev = await (async () => {
        if (withCalendarWitness) {
          return loadDevelopment(archive, (line) => {
            if (calendarWitness === undefined && line.startsWith(`AAPL\t${devEnd}T`))
              calendarWitness = line.split('\t', 2)[1]
            return undefined
          })
        }
        if (intradayPath === undefined) return loadDevelopment(archive)
        const output = await open(intradayPath, 'wx', 0o600)
        let pending: string[] = []
        const flush = () => {
          const batch = pending
          pending = []
          const rows = batch.join('\n') + '\n'
          hash?.update(rows)
          return output.writeFile(rows)
        }
        try {
          const development = await loadDevelopment(archive, (line) => {
            pending.push(line)
            return pending.length === 8_192 ? flush() : undefined
          })
          if (pending.length > 0) await flush()
          return development
        } finally {
          await output.close()
        }
      })()
      const recent = sealed ? await loadHoldout(archive) : undefined
      const [devCalendar, holdoutCalendar] = await Promise.all([
        archive.json(sources.development.calendar, sources.development.calendarSha256),
        recent === undefined ? undefined : archive.json(sources.holdout.calendar, sources.holdout.calendarSha256),
      ])
      const manifest = await (await archive.open(`${daily.prefix}/MANIFEST.json`)).text()
      return {
        dev,
        recent,
        devCalendar,
        holdoutCalendar,
        universe: decodeUniverse(manifest),
        rthSha256: hash?.digest('hex'),
        calendarWitness,
      }
    })
    return yield* withS3Archive(async (archive) => {
      const calendar = [
        ...normalizeResearchCalendar({
          query: { start: splits.train.first, end: devEnd },
          response: intraday.devCalendar,
        }),
        ...(sealed ? normalizeResearchCalendar(intraday.holdoutCalendar) : []),
      ].filter(({ date }) => date <= last)
      const { sectorByStock, etfs } = intraday.universe
      // MMC is present in the registered historical roster. ALPHA-14 excludes it to avoid the holdout rename.
      const includeMmc = playground || equityResearch
      const stocks = [...sectorByStock.keys(), ...(includeMmc ? ['MMC'] : [])].sort()
      const equitySymbols = [...stocks, ...etfs].sort()
      await archive.readJson(`${macro.prefix}/MANIFEST.json`, macro.manifestSha256)
      if (playground) await archive.readJson(tipPrefix + 'MANIFEST.json', tipManifestHash)
      const [equity, supplement, tip] = await Promise.all([
        dailyBars(
          archive,
          tapeReceipt(daily),
          daily.rows,
          new Set(equitySymbols),
          equityTimestamp,
          splits.train.first,
          last,
          includeMmc ? undefined : 'MMC',
        ),
        dailyBars(
          archive,
          tapeReceipt(macro),
          macro.rows,
          new Set(['DIA', 'UUP']),
          equityTimestamp,
          splits.train.first,
          last,
        ),
        playground
          ? dailyBars(archive, tipReceipt, 2_741, new Set(['TIP']), equityTimestamp, splits.train.first, devEnd)
          : undefined,
      ])
      const equityDates = calendar.map(({ date }) => date)
      requireAlignedSessions(
        calendar,
        [...equity.keys()].sort().map((date) => ({ date })),
      )
      const b0 = [...prepare([...intraday.dev.days, ...(intraday.recent?.days ?? [])], baskets.B0)].map((day) => ({
        date: day.date,
        ...createReplay(day)(base),
      }))
      requireAlignedSessions(calendar, b0)
      verifyBaseline(b0.slice(0, splits.train.count), 'train')
      verifyBaseline(b0.slice(splits.train.count, intraday.dev.days.length), 'validation')
      if (sealed) verifyBaseline(b0.slice(intraday.dev.days.length), 'holdout')

      if (phase === 'alpha24') {
        return {
          schemaVersion: 'bayn.alpha24.benchmarks.v1',
          dates: equityDates,
          costs: ([5, 10] as const).map((bps) => ({
            bps,
            b0: b0.map((row) => {
              const net = netAt(row, 2 * bps)
              if (net === null) throw new Error(`Unresolved B0 exit: ${row.date}`)
              return net / capital
            }),
            macro: [],
            overlay: [],
          })),
        }
      }

      const baseline = b0.map((row, i) => {
        const netB0 = netAt(row, 10) // netAt takes round-trip bps; the baseline is 5 bp per side.
        if (netB0 === null) throw new Error(`Unresolved B0 exit: ${equityDates[i]}`)
        return [netB0 / capital, 0]
      })
      if (withCalendarWitness) {
        const macroBeta = phase === 'alpha56'
        const core = coreEtfRoster
        const etfs = macroBeta ? [...core.filter((symbol) => symbol !== 'SMH' && symbol !== 'SLV'), 'DIA', 'UUP'] : core
        if (
          !intraday.calendarWitness ||
          etfs.length !== 23 ||
          new Set(etfs).size !== 23 ||
          core.some((symbol) => !intraday.universe.etfs.includes(symbol))
        )
          throw new Error(`Missing ${phase} ETF roster or calendar witness`)
        const symbols = [...stocks, ...etfs]
        if (macroBeta) {
          symbols.sort()
          for (const [date, rows] of equity) {
            for (const [symbol, value] of supplement.get(date) ?? []) {
              if (rows.has(symbol)) throw new Error(`Duplicate daily supplement: ${symbol} ${date}`)
              rows.set(symbol, value)
            }
          }
        }
        return {
          schemaVersion: macroBeta ? 'bayn.alpha56.market.v1' : 'bayn.alpha54.market.v1',
          dates: equityDates,
          symbols,
          ...(macroBeta ? { stocks } : {}),
          bars: panel(equityDates, symbols, equity),
          baseline,
          calendarWitness: intraday.calendarWitness,
        }
      }
      if (equityResearch) {
        const closes = (symbol: string) =>
          equityDates.map((date) => {
            const price = equity.get(date)?.get(symbol)?.close
            if (price === undefined) throw new Error(`Missing ${symbol} total-return close: ${date}`)
            return price
          })
        const shy = closes('SHY')
        const market = {
          schemaVersion: 'bayn.alpha28.market.v1',
          calendar: calendar.map(({ date, openMs, minutes }) => [date, openMs, minutes / 5]),
          stocks,
          bars: panel(equityDates, stocks, equity),
          baseline,
          carry: shy.map((price, i) => price / (shy[i - 1] ?? price) - 1),
          rthSha256: intraday.rthSha256,
        }
        return phase === 'alpha43'
          ? { ...market, schemaVersion: 'bayn.alpha43.market.v1', spyClose: closes('SPY') }
          : market
      }
      const { symbols: cryptoSymbols } = cryptoRoster(
        await archive.readJson(cryptoPrefix + 'MANIFEST.json', cryptoManifestHash),
      )
      if (cryptoSymbols.length !== 10 || new Set(cryptoSymbols).size !== 10) throw new Error('Unexpected crypto roster')
      const crypto = await dailyBars(
        archive,
        cryptoReceipt,
        16_772,
        new Set(cryptoSymbols),
        cryptoTimestamp,
        cryptoStart,
        last,
      )
      const cryptoDates = [...crypto.keys()].sort()
      const calendarDays = (Date.parse(last) - Date.parse(cryptoStart)) / 86_400_000 + 1
      if (cryptoDates[0] !== cryptoStart || cryptoDates.at(-1) !== last || cryptoDates.length !== calendarDays)
        throw new Error('Incomplete UTC crypto calendar')
      if (tip !== undefined) {
        requireAlignedSessions(
          calendar,
          [...tip.keys()].sort().map((date) => ({ date })),
        )
        for (const [date, bars] of equity) {
          for (const [symbol, value] of [...(supplement.get(date) ?? []), ...(tip.get(date) ?? [])]) {
            if (bars.has(symbol)) throw new Error(`Duplicate daily supplement: ${symbol} ${date}`)
            bars.set(symbol, value)
          }
        }
        equitySymbols.push('DIA', 'UUP', 'TIP')
        equitySymbols.sort()
      }
      return {
        schemaVersion: playground ? 'bayn.playground.inputs.v1' : 'bayn.alpha14.inputs.v1',
        crypto: { dates: cryptoDates, symbols: cryptoSymbols, bars: panel(cryptoDates, cryptoSymbols, crypto) },
        equity: { dates: equityDates, symbols: equitySymbols, bars: panel(equityDates, equitySymbols, equity) },
        stocks,
        baseline,
      }
    })
  })

// The Python scorers invoke the sealed modes only after claiming their one-shot locks.
NodeRuntime.runMain(
  Effect.gen(function* () {
    const [phase, output, intraday, ...extra] = Bun.argv.slice(2)
    if (
      (phase !== 'dev' &&
        phase !== 'sealed' &&
        phase !== 'playground' &&
        phase !== 'alpha24' &&
        phase !== 'alpha28' &&
        phase !== 'alpha43' &&
        phase !== 'alpha54' &&
        phase !== 'alpha56') ||
      output === undefined ||
      output.length === 0 ||
      extra.length > 0 ||
      (phase === 'playground' || phase === 'alpha28'
        ? intraday === undefined || intraday.length === 0
        : intraday !== undefined)
    )
      return yield* new Alpha14InputsError({
        message: 'Usage: alpha14-inputs.ts dev|sealed|alpha24|alpha43|alpha54|alpha56 <daily-output> OR playground|alpha28 <daily-output> <rth-output>',
      })
    const inputs = yield* loadInputs(phase, intraday)
    yield* Effect.tryPromise(() => writeFile(output, Bun.gzipSync(JSON.stringify(inputs)), { flag: 'wx', mode: 0o600 }))
  }),
)
