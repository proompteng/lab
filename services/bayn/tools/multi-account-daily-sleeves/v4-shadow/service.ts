import * as restate from '@restatedev/restate-sdk'
import { Result } from 'effect'

import {
  buildTrailingBaseline,
  trailingBaselineCoversQuery,
  type IntradayAlphaTrailingBaseline,
} from '@/src/market-data/intraday/trailing-baseline'
import { isIsoDate } from '@/src/schemas'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { makeIntradayAlphaTrailingBaselineQuery } from '@/src/strategy/intraday-alpha/policy'
import { utcDateFromEpochMillis, utcInstantFromEpochMillis } from '@/src/time'
import type { Quotes } from '../intraday-shadow/book'
import { barDelayMs, closeTime, minuteMs, pack, quoteWindowMs, unpack } from '../intraday-shadow/data'
import type { ShadowSession, V4AssetShortInfo } from '../intraday-shadow/market'
import { ShadowQuoteError, type ShadowQuote } from '../intraday-shadow/quotes'
import { evaluateV4ShadowTick } from './evaluation'
import { isEntryTickForVariants, v4DueTimeForMinute, v4EntryShortCheckSymbols, v4NextDueMinute } from './schedule'
import { settleV4ShadowCut, v4CutQuoteSymbols } from './settlement'
import {
  priorCalendarSessionsNeeded,
  v4AllSymbols,
  v4ShadowCanonicalPolicy,
  v4ShadowKey,
  v4ShadowPolicy,
  v4ShadowService,
  v4ShadowVariants,
} from './policy'
import { finalizeV4ShadowSession } from './scoring'
import {
  digest,
  requireIsoDate,
  sipAuditKey,
  type V4ShadowCut,
  type V4ShadowJournal,
  type V4ShadowMarket,
  type V4ShadowSessionReceipt,
  type V4ShadowVariantConfig,
  type V4ShadowWindow,
} from './types'

const preOpenWarmupMs = 20 * minuteMs
const postCloseAuditDelayMs = 20 * minuteMs
const noRetry = { maxRetryAttempts: 1 }

const alarmSerde = restate.serde.json.schema<number>({ type: 'integer' })
const sessionInputSerde = restate.serde.json.schema<{ session: string }>({
  type: 'object',
  additionalProperties: false,
  required: ['session'],
  properties: { session: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
})
const optionalSessionInputSerde = restate.serde.json.schema<{ session?: string }>({
  type: 'object',
  additionalProperties: false,
  properties: { session: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
})

export interface V4ShadowSharedContext {
  readonly key: string
  readonly console: Pick<Console, 'log' | 'info' | 'warn' | 'error'>
  readonly get: <T>(name: string) => Promise<T | null>
}

export interface V4ShadowObjectContext extends V4ShadowSharedContext {
  readonly date: { readonly now: () => Promise<number> }
  readonly set: (name: string, value: unknown) => void
  readonly clear: (name: string) => void
  readonly sleep: (ms: number) => Promise<void>
  readonly run: <T>(
    name: string,
    fn: () => Promise<T>,
    options?: {
      readonly maxRetryAttempts?: number
      readonly initialRetryInterval?: number
      readonly maxRetryInterval?: number
    },
  ) => Promise<T>
  readonly request: () => { readonly attemptCompletedSignal: AbortSignal }
  readonly genericSend: (call: {
    readonly service: string
    readonly method: string
    readonly key: string
    readonly parameter: number
    readonly inputSerde?: restate.Serde<number>
    readonly delay?: number
    readonly idempotencyKey?: string
  }) => void
}

type Context = V4ShadowObjectContext
type V4Fault = { readonly at: number; readonly stage: string; readonly detail: string }

const journalKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:journal`
const receiptKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:receipt`
const panelKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:panel`
const baselineKey = (session: string) => `v4:${v4ShadowPolicy.hash}:${session}:baseline`

const requireOwner = (ctx: V4ShadowSharedContext) => {
  if (ctx.key !== v4ShadowKey) throw new restate.TerminalError('Unknown v4 shadow feed')
}

const armTick = async (ctx: Context, due: number) => {
  const now = await ctx.date.now()
  const previous = await ctx.get<number>('next')
  const at = Math.max(now, due, previous === null ? now : previous + 1)
  ctx.set('next', at)
  ctx.genericSend({
    service: v4ShadowService,
    method: 'tick',
    key: v4ShadowKey,
    parameter: at,
    inputSerde: alarmSerde,
    delay: Math.max(0, at - now),
    idempotencyKey: 'v4-shadow-' + at,
  })
  return at
}

const selectNextV4Window = (calendar: readonly ShadowSession[], now: number): V4ShadowWindow => {
  const i = calendar.findIndex((day) => closeTime(day) > now)
  if (i < priorCalendarSessionsNeeded) {
    throw new RangeError('Missing 15 prior calendar sessions for v4 baseline warmup')
  }
  const nextDay = calendar[i + 1]
  return {
    day: calendar[i]!,
    previous: calendar.slice(i - priorCalendarSessionsNeeded, i),
    nextOpenAt: nextDay === undefined ? null : utcInstantFromEpochMillis(nextDay.openMs),
  }
}

const extendPanel = (existing: Panel, chunk: Panel, expectedBefore: number, expectedAfter: number): Panel => {
  const next: Record<string, NonNullable<Panel[string]>> = {}
  for (const symbol of v4AllSymbols) {
    const prev = existing[symbol] ?? []
    const added = chunk[symbol] ?? []
    if (prev.length !== expectedBefore || added.length !== expectedAfter - expectedBefore) {
      throw new RangeError(`Broken v4 panel series for ${symbol}`)
    }
    next[symbol] = [...prev, ...added]
  }
  return next
}

const countPanelCoverage = (
  chunk: Panel,
): { readonly expected: number; readonly missing: number; readonly empty: boolean } => {
  let expected = 0
  let missing = 0
  for (const symbol of v4AllSymbols) {
    const series = chunk[symbol]
    if (series === undefined) continue
    expected += series.length
    for (const bar of series) if (bar === null) missing += 1
  }
  return { expected, missing, empty: expected > 0 && expected === missing }
}

const readConsolidatedSipQuote = async (
  ctx: Context,
  market: V4ShadowMarket,
  signal: AbortSignal,
  symbol: string,
  at: number,
  closeMs: number,
): Promise<{ readonly quote: ShadowQuote | null; readonly complete: boolean }> => {
  const through = Math.min(at + quoteWindowMs, closeMs - 1)
  if (through <= at) return { quote: null, complete: true }
  try {
    const book = await ctx.run(
      `v4-sip-${at}-${symbol}`,
      async () => {
        try {
          return await market.audit([symbol], at, through, signal)
        } catch (error) {
          if (signal.aborted) throw error
          if (
            error instanceof ShadowQuoteError &&
            error.reason !== 'transport' &&
            error.status !== 408 &&
            error.status !== 429 &&
            (error.status ?? 0) < 500
          ) {
            ctx.console.warn('v4 consolidated SIP quote rejected', at, symbol, error.reason, error.status)
            return null
          }
          throw new Error('v4 consolidated SIP quote read failed', { cause: error })
        }
      },
      { maxRetryAttempts: 3, initialRetryInterval: 1_000, maxRetryInterval: 5_000 },
    )
    if (book === null) return { quote: null, complete: false }
    return { quote: book[symbol] ?? null, complete: true }
  } catch (error) {
    if (!(error instanceof restate.TerminalError)) throw error
    ctx.console.warn('v4 consolidated SIP quote retries exhausted', at, symbol)
    return { quote: null, complete: false }
  }
}

export const v4ShadowHandlers = (
  market: V4ShadowMarket,
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
) => ({
  ensureScheduled: async (ctx: Context) => {
    requireOwner(ctx)
    const next = await ctx.get<number>('next')
    const now = await ctx.date.now()
    return next === null || next < now - 2 * minuteMs ? armTick(ctx, now) : next
  },
  tick: async (ctx: Context, scheduled: number) => {
    requireOwner(ctx)
    if (!Number.isSafeInteger(scheduled) || scheduled !== (await ctx.get<number>('next'))) return
    let now = await ctx.date.now()
    while (now < scheduled) {
      await ctx.sleep(scheduled - now)
      now = await ctx.date.now()
    }
    const signal = ctx.request().attemptCompletedSignal
    let stage = 'calendar'
    try {
      let window = await ctx.get<V4ShadowWindow>('window')

      // 1. Post-close consolidated SIP audit & finalization
      if (window !== null && now >= closeTime(window.day)) {
        const { day } = window
        const auditDue = closeTime(day) + postCloseAuditDelayMs
        if (now < auditDue) {
          await armTick(ctx, auditDue)
          return
        }
        let journal = await ctx.get<V4ShadowJournal>(journalKey(day.session))
        // Settle any close-boundary pending forward-quote cut BEFORE post-close audit so exits aren't dropped.
        const pendingBeforeAudit = await ctx.get<V4ShadowCut>('pending')
        if (pendingBeforeAudit !== null && journal !== null) {
          stage = 'forward-quotes'
          const names = v4CutQuoteSymbols(pendingBeforeAudit)
          const end = Math.min(pendingBeforeAudit.at + quoteWindowMs, closeTime(day) - 1)
          const quotes =
            names.length > 0 && end > pendingBeforeAudit.at
              ? await ctx.run(
                  `v4-quotes-${pendingBeforeAudit.minute}`,
                  async () => {
                    try {
                      return await market.quotes(names, pendingBeforeAudit.at, end, signal, 'forward')
                    } catch {
                      return null
                    }
                  },
                  noRetry,
                )
              : {}
          journal = settleV4ShadowCut(journal, pendingBeforeAudit, quotes)
          ctx.set(journalKey(day.session), journal)
          ctx.clear('pending')
        }
        stage = 'audit'
        if (journal !== null && (await ctx.get<V4ShadowSessionReceipt>(receiptKey(day.session))) === null) {
          const auditPairs = new Map<string, { readonly symbol: string; readonly at: number }>()
          for (const ticket of journal.tickets) {
            auditPairs.set(sipAuditKey(ticket.symbol, ticket.decidedAt), {
              symbol: ticket.symbol,
              at: ticket.decidedAt,
            })
            if (ticket.exitDecidedAt !== null) {
              auditPairs.set(sipAuditKey(ticket.symbol, ticket.exitDecidedAt), {
                symbol: ticket.symbol,
                at: ticket.exitDecidedAt,
              })
            }
          }
          const sipQuotes: Record<string, ShadowQuote | null> = {}
          let auditComplete = true
          const closeMs = closeTime(day)
          for (const [key, pair] of [...auditPairs.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
            const read = await readConsolidatedSipQuote(ctx, market, signal, pair.symbol, pair.at, closeMs)
            sipQuotes[key] = read.quote
            if (!read.complete) auditComplete = false
          }
          const auditedAt = utcInstantFromEpochMillis(await ctx.date.now())
          const receipt = finalizeV4ShadowSession({
            journal,
            sipQuotes,
            auditComplete,
            nextOpenAt: window.nextOpenAt,
            auditedAt,
            variants,
          })
          ctx.set(receiptKey(day.session), receipt)
          ctx.set('latestReceipt', receipt)
        }
        // Clean up active working state and roll to next trading session
        ctx.clear(panelKey(day.session))
        ctx.clear(baselineKey(day.session))
        ctx.clear('pending')
        ctx.clear('window')
        window = null
      }

      // 2. Discover active/next trading session from Alpaca calendar
      if (window === null) {
        stage = 'calendar'
        const start = utcDateFromEpochMillis(now - 45 * 86_400_000)
        const end = utcDateFromEpochMillis(now + 14 * 86_400_000)
        const cal = await ctx.run('v4-calendar', () => market.calendar(start, end, signal), noRetry)
        window = selectNextV4Window(cal, now)
        ctx.set('window', window)
      }

      const { day, previous } = window
      const warmupDue = day.openMs - preOpenWarmupMs
      if (now < warmupDue) {
        ctx.clear('fault')
        await armTick(ctx, warmupDue)
        return
      }

      // 3. Pre-open 14-session baseline warmup (5 Alpaca GETs total at openMs - 20m)
      let baseline = await ctx.get<IntradayAlphaTrailingBaseline>(baselineKey(day.session))
      if (baseline === null) {
        stage = 'warmup'
        const warmedUpBeforeOpen = now < day.openMs
        const built = await ctx.run(
          `v4-warmup-${day.session}`,
          async () => {
            const equityDaily = await market.dailyOhlc(
              v4ShadowCanonicalPolicy.equitySymbols,
              previous[0]!.session,
              previous.at(-1)!.session,
              signal,
            )
            const noise = await market.noiseHistory(previous, signal)
            const query = makeIntradayAlphaTrailingBaselineQuery(v4ShadowCanonicalPolicy, requireIsoDate(day.session))
            const res = buildTrailingBaseline({
              sessionDate: query.sessionDate,
              symbols: query.symbols,
              noiseAreaSymbols: query.noiseAreaSymbols,
              lookbackSessions: query.lookbackSessions,
              minimumSessions: query.minimumSessions,
              ...(query.checkpointMinutesFromOpen === undefined
                ? {}
                : { checkpointMinutesFromOpen: query.checkpointMinutesFromOpen }),
              ...(query.includePrev2Close === undefined ? {} : { includePrev2Close: query.includePrev2Close }),
              dailyRows: [...equityDaily, ...noise.dailyRows],
              checkpointRows: noise.checkpointRows,
            })
            if (Result.isFailure(res)) {
              throw new Error(`v4 baseline build failed: ${res.failure.message}`)
            }
            if (!trailingBaselineCoversQuery(query, res.success)) {
              throw new Error(`v4 baseline coverage incomplete for ${day.session}`)
            }
            return res.success
          },
          noRetry,
        )
        baseline = built
        ctx.set(baselineKey(day.session), baseline)
        const baselineHash = digest(baseline)
        const initialJournal: V4ShadowJournal = {
          session: day.session,
          minutes: day.minutes,
          openMs: day.openMs,
          warmedUpBeforeOpen,
          baselineHash,
          revision: market.revision,
          lastMinute: -1,
          evaluatedTicks: 0,
          missedDecisionWindows: 0,
          barExpected: 0,
          barMissing: 0,
          cuts: [],
          tickets: [],
          takenSleeve1ByVariant: {},
          completedTurnsByVariant: {},
        }
        ctx.set(journalKey(day.session), initialJournal)
        ctx.set(panelKey(day.session), pack({} satisfies Panel))
      }

      stage = 'warmup'
      const loadedJournal = await ctx.get<V4ShadowJournal>(journalKey(day.session))
      if (loadedJournal === null) {
        throw new RangeError('Missing v4 shadow session journal after warmup')
      }
      let journal: V4ShadowJournal = loadedJournal

      // 4. Resume any pending forward-quote cut interrupted by restart
      const pending = await ctx.get<V4ShadowCut>('pending')
      if (pending !== null) {
        stage = 'forward-quotes'
        const names = v4CutQuoteSymbols(pending)
        const end = Math.min(pending.at + quoteWindowMs, closeTime(day) - 1)
        const wait = end + 2_000 - (await ctx.date.now())
        if (wait > 0) await ctx.sleep(wait)
        const quotes =
          names.length > 0 && end > pending.at
            ? await ctx.run(
                `v4-quotes-${pending.minute}`,
                async () => {
                  try {
                    return await market.quotes(names, pending.at, end, signal, 'forward')
                  } catch {
                    return null
                  }
                },
                noRetry,
              )
            : {}
        journal = settleV4ShadowCut(journal, pending, quotes)
        ctx.set(journalKey(day.session), journal)
        ctx.clear('pending')
      }

      // 5. Check whether next target minute is due yet
      const nextMinute = v4NextDueMinute(day, journal.lastMinute, journal, variants)
      if (nextMinute === null) {
        ctx.clear('fault')
        await armTick(ctx, closeTime(day) + postCloseAuditDelayMs)
        return
      }
      const nextDueMs = v4DueTimeForMinute(day, nextMinute)
      now = await ctx.date.now()
      if (now >= closeTime(day)) {
        ctx.clear('fault')
        await armTick(ctx, closeTime(day) + postCloseAuditDelayMs)
        return
      }
      if (now < nextDueMs) {
        ctx.clear('fault')
        await armTick(ctx, nextDueMs)
        return
      }

      // Advance to the latest completed minute that is due (capped at nextDueMinute when catching up cleanly,
      // or the latest completed minute so an outage never stalls behind real time).
      const latestCompleted = Math.min(day.minutes - 2, Math.floor((now - day.openMs - barDelayMs) / minuteMs) - 1)
      const targetMinute = Math.max(nextMinute, latestCompleted)
      let skippedDecisionWindows = 0
      for (let m = nextMinute; m < targetMinute; m++) {
        if (isEntryTickForVariants(day, m, journal, variants)) skippedDecisionWindows += 1
      }

      // 6. Incremental 1-minute IEX bar fetch for all 20 symbols
      stage = 'bars'
      const batch = await ctx.run(
        `v4-bars-${journal.lastMinute + 1}-${targetMinute}`,
        () => market.bars(day, v4AllSymbols, journal.lastMinute, targetMinute, signal),
        noRetry,
      )
      const cov = countPanelCoverage(batch)
      if (cov.empty) {
        throw new RangeError(
          `Empty IEX 1Min bar batch for ${day.session} minutes ${journal.lastMinute + 1}..${targetMinute}`,
        )
      }
      const packedPanel = await ctx.get<string>(panelKey(day.session))
      const priorPanel = packedPanel === null ? ({} satisfies Panel) : unpack<Panel>(packedPanel)
      const nextPanel = extendPanel(priorPanel, batch, journal.lastMinute + 1, targetMinute + 1)

      // 7. Fetch live shortability + fresh indications ONLY on entry-eligible ticks.
      // Keep nextPanel in memory until all fallible pre-decision reads succeed so a transient
      // asset/indication failure never leaves panel length ahead of journal.lastMinute.
      const shortSymbols = v4EntryShortCheckSymbols(day, targetMinute, journal, variants)
      let shortableAssets: Readonly<Record<string, V4AssetShortInfo>> = {}
      let indications: Quotes = {}
      if (shortSymbols.length > 0) {
        stage = 'assets'
        shortableAssets = await ctx.run(
          `v4-assets-${targetMinute}`,
          () => market.shortableAssets(shortSymbols, signal),
          noRetry,
        )
        stage = 'indications'
        indications = await ctx.run(
          `v4-indications-${targetMinute}`,
          () => market.indications(v4AllSymbols, signal),
          noRetry,
        )
      }

      const cutAtMs = await ctx.date.now()
      const cut = evaluateV4ShadowTick({
        day,
        throughMinute: targetMinute,
        observedAtMs: cutAtMs,
        panel: nextPanel,
        baseline,
        indications,
        shortableAssets,
        journal,
        variants,
      })

      journal = {
        ...journal,
        missedDecisionWindows: journal.missedDecisionWindows + skippedDecisionWindows,
        barExpected: journal.barExpected + cov.expected,
        barMissing: journal.barMissing + cov.missing,
      }

      // 8. Persist extended panel atomically with either pending cut or advanced journal cursor.
      const names = v4CutQuoteSymbols(cut)
      if (names.length > 0) {
        stage = 'forward-quotes'
        ctx.set(panelKey(day.session), pack(nextPanel))
        ctx.set(journalKey(day.session), journal)
        ctx.set('pending', cut)
        const end = Math.min(cut.at + quoteWindowMs, closeTime(day) - 1)
        const wait = end + 2_000 - (await ctx.date.now())
        if (wait > 0) await ctx.sleep(wait)
        const quotes =
          end > cut.at
            ? await ctx.run(
                `v4-quotes-${cut.minute}`,
                async () => {
                  try {
                    return await market.quotes(names, cut.at, end, signal, 'forward')
                  } catch {
                    return null
                  }
                },
                noRetry,
              )
            : null
        journal = settleV4ShadowCut(journal, cut, quotes)
        ctx.clear('pending')
      } else {
        ctx.set(panelKey(day.session), pack(nextPanel))
        journal = {
          ...journal,
          lastMinute: targetMinute,
          evaluatedTicks: journal.evaluatedTicks + 1,
        }
      }
      ctx.set(journalKey(day.session), journal)
      ctx.clear('fault')

      const followingMinute = v4NextDueMinute(day, journal.lastMinute, journal, variants)
      if (followingMinute === null) {
        await armTick(ctx, closeTime(day) + postCloseAuditDelayMs)
      } else {
        await armTick(ctx, v4DueTimeForMinute(day, followingMinute))
      }
    } catch (error) {
      if (!(error instanceof restate.TerminalError || error instanceof RangeError)) throw error
      const detail = error instanceof Error ? error.message : String(error)
      const at = await ctx.date.now()
      ctx.set('fault', { at, stage, detail } satisfies V4Fault)
      ctx.console.warn('BaynV4Shadow tick faulted; scheduling retry', stage, detail)
      await armTick(ctx, at + minuteMs)
    }
  },
  status: async (ctx: V4ShadowSharedContext) => {
    requireOwner(ctx)
    const window = await ctx.get<V4ShadowWindow>('window')
    const next = await ctx.get<number>('next')
    const fault = await ctx.get<V4Fault>('fault')
    const latestReceipt = await ctx.get<V4ShadowSessionReceipt>('latestReceipt')
    const activeJournal = window === null ? null : await ctx.get<V4ShadowJournal>(journalKey(window.day.session))
    const openPositions = activeJournal?.tickets.filter((t) => t.open).length ?? 0
    return {
      service: v4ShadowService,
      key: v4ShadowKey,
      policyHash: v4ShadowPolicy.hash,
      revision: market.revision,
      variants: variants.map((v) => v.id),
      session: window?.day.session ?? null,
      sessionMinutes: window?.day.minutes ?? null,
      openAt: window === null ? null : utcInstantFromEpochMillis(window.day.openMs),
      nextTickAt: next === null ? null : utcInstantFromEpochMillis(next),
      warmedUp: activeJournal !== null,
      warmedUpBeforeOpen: activeJournal?.warmedUpBeforeOpen ?? null,
      baselineHash: activeJournal?.baselineHash ?? null,
      lastMinute: activeJournal?.lastMinute ?? null,
      barCoverage:
        activeJournal === null ? null : { expected: activeJournal.barExpected, missing: activeJournal.barMissing },
      openPositions,
      totalTickets: activeJournal?.tickets.length ?? 0,
      fault,
      latestReceipt:
        latestReceipt === null
          ? null
          : {
              date: latestReceipt.date,
              auditComplete: latestReceipt.auditComplete,
              primaryVariantId: latestReceipt.primaryVariantId,
              sipNetPnlMicros: latestReceipt.primary.sip.netPnlMicros,
              iexNetPnlMicros: latestReceipt.primary.iex.netPnlMicros,
              sipFillRateBps: latestReceipt.primary.sip.fillRateBps,
            },
    }
  },
  results: async (ctx: V4ShadowSharedContext, input?: { session?: string }) => {
    requireOwner(ctx)
    const window = await ctx.get<V4ShadowWindow>('window')
    const session =
      typeof input?.session === 'string' && isIsoDate(input.session)
        ? input.session
        : (window?.day.session ?? (await ctx.get<V4ShadowSessionReceipt>('latestReceipt'))?.date ?? null)
    if (session === null) return null
    return {
      session,
      policyHash: v4ShadowPolicy.hash,
      journal: await ctx.get<V4ShadowJournal>(journalKey(session)),
      receipt: await ctx.get<V4ShadowSessionReceipt>(receiptKey(session)),
    }
  },
  dayReceipt: async (
    ctx: V4ShadowSharedContext,
    input: { session: string },
  ): Promise<V4ShadowSessionReceipt | null> => {
    requireOwner(ctx)
    if (typeof input?.session !== 'string' || !isIsoDate(input.session)) return null
    return ctx.get<V4ShadowSessionReceipt>(receiptKey(input.session))
  },
})

export const makeV4Shadow = (
  market: V4ShadowMarket,
  hooks: readonly restate.HooksProvider[] = [],
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
) => {
  const handlers = v4ShadowHandlers(market, variants)
  return restate.object({
    name: v4ShadowService,
    handlers: {
      ensureScheduled: restate.handlers.object.exclusive(
        { idempotencyRetention: 0, journalRetention: 0 },
        (ctx: restate.ObjectContext) => handlers.ensureScheduled(ctx),
      ),
      tick: (ctx: restate.ObjectContext, scheduled: number) => handlers.tick(ctx, scheduled),
      status: restate.handlers.object.shared((ctx: restate.ObjectSharedContext) => handlers.status(ctx)),
      results: restate.handlers.object.shared(
        { input: optionalSessionInputSerde },
        (ctx: restate.ObjectSharedContext, input?: { session?: string }) => handlers.results(ctx, input),
      ),
      dayReceipt: restate.handlers.object.shared(
        { input: sessionInputSerde },
        (ctx: restate.ObjectSharedContext, input: { session: string }) => handlers.dayReceipt(ctx, input),
      ),
    },
    options: {
      inactivityTimeout: 90_000,
      abortTimeout: 15_000,
      enableLazyState: true,
      hooks: [...hooks],
    },
  })
}
