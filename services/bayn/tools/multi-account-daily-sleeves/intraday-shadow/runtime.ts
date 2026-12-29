import * as restate from '@restatedev/restate-sdk'
import { sha256 } from '@/src/hash'
import { isIsoDate } from '@/src/schemas'
import { utcDateFromEpochMillis } from '@/src/time'
import { intradayRisk, type IntradayTape } from '@/src/strategy/deterministic-intraday-core/model'
import type { ShadowBars } from './market'
import { openChallenge, closeChallenge, challenge, type Track, type ChallengePlan } from './challenge'
import { summarize, measureChallenge, reviewAdmissions } from './paired-session'
import { ShadowQuoteError, type ShadowQuote } from './quotes'
import {
  auditPrices,
  comparePrices,
  type AuditPrices,
  decide,
  entryScreen,
  entryNames,
  screenEntries,
  quoteSymbols,
  settleCut,
  shadowSleeves,
  type Cut,
  type Journal,
} from './book'
import {
  asTape,
  closeTime,
  coverage,
  cutAt,
  dueAfter,
  extend,
  historyHash,
  minuteMs,
  nextWindow,
  pack,
  packDay,
  preOpenMs,
  quoteWindowMs,
  restoreDay,
  skippedCuts,
  unpack,
  type Closes,
  type Market,
  type Window,
} from './data'

export const shadowService = 'BaynIntradayShadow'
export const shadowKey = 'iex'
type Context = restate.ObjectContext
type Warm = { key: string; hash: string; previousClose: IntradayTape['previousClose'] }
type Fault = { at: number; stage: string }
type Loading = { key: string; closes: Closes; ready: number }
const noRetry = { maxRetryAttempts: 1 }
export const resultKey = (date: string) => trialKey(date) + ':result'
const auditKey = (date: string) => trialKey(date) + ':audit'
const priorKey = (i: number) => 'prior:' + i
const trackKey = 'challenge:' + challenge.protocol
export const trialKey = (date: string) => trackKey + ':' + date
type Trial = {
  plan: ChallengePlan
  close:
    | (ReturnType<typeof closeChallenge>['close'] & {
        evidence: ReturnType<typeof measureChallenge>['evidence'] | null
      })
    | null
  failure: 'unbound' | null
}

const register = async (ctx: Context, window: Window, revision: string) => {
  const { day, previous } = window
  const key = trialKey(day.session)
  const existing = await ctx.get<Trial>(key)
  // A release between the previous close and warmup must not invalidate every
  // cut tomorrow. Keep the original plan and change only the pre-data revision.
  if (existing !== null) {
    if (
      existing.plan.revision === revision ||
      existing.plan.blocked !== null ||
      existing.close !== null ||
      existing.failure !== null
    )
      return
    const now = await ctx.date.now()
    if (
      now >= day.openMs - preOpenMs ||
      existing.plan.openMs !== day.openMs ||
      existing.plan.previous !== previous.at(-1)!.session ||
      existing.plan.session !== day.session ||
      (await ctx.get('loading')) !== null ||
      (await ctx.get('warm')) !== null ||
      (await ctx.get(resultKey(day.session))) !== null
    )
      return
    const track = await ctx.get<Track>(trackKey)
    const plan = openChallenge(track, { ...existing.plan, now, revision })
    if (plan.blocked !== null || JSON.stringify(plan) !== JSON.stringify({ ...existing.plan, now, revision })) return
    ctx.set(key + ':superseded:' + existing.plan.revision + ':' + existing.plan.now, existing)
    ctx.set(key, { ...existing, plan } satisfies Trial)
    return
  }
  const track = await ctx.get<Track>(trackKey)
  const plan = openChallenge(track, {
    session: day.session,
    previous: previous.at(-1)!.session,
    openMs: day.openMs,
    now: await ctx.date.now(),
    revision,
  })
  ctx.set(key, { plan, close: null, failure: null } satisfies Trial)
}

const conclude = async (ctx: Context, session: string, journal: Journal | null, prices: AuditPrices) => {
  const key = trialKey(session)
  const trial = await ctx.get<Trial>(key)
  if (trial === null || trial.plan.blocked !== null || trial.close !== null || trial.failure !== null) return
  const track = await ctx.get<Track>(trackKey)
  try {
    const { marks, evidence } =
      journal === null
        ? { marks: Object.fromEntries(challenge.members.map((m) => [m.id, null])), evidence: null }
        : measureChallenge(journal, prices, trial.plan)
    const result = closeChallenge(track, trial.plan, { session, previous: trial.plan.previous, marks })
    ctx.set(trackKey, result.track)
    if (journal === null) ctx.set('lastMissedWarmup', key)
    ctx.set(key, { ...trial, close: { ...result.close, evidence } } satisfies Trial)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    // A changed contract must not rewrite an already frozen plan or block the original books.
    ctx.console.error('Shadow challenge cannot bind closing evidence', session)
    ctx.set(key, { ...trial, failure: 'unbound' } satisfies Trial)
  }
}
const alarm = restate.serde.json.schema<number>({ type: 'integer' })

const arm = async (ctx: Context, due: number) => {
  const now = await ctx.date.now()
  const previous = await ctx.get<number>('next')
  const at = Math.max(now, due, previous === null ? now : previous + 1)
  ctx.set('next', at)
  ctx.genericSend({
    service: shadowService,
    method: 'tick',
    key: shadowKey,
    parameter: at,
    inputSerde: alarm,
    delay: Math.max(0, at - now),
    idempotencyKey: 'shadow-' + at,
  })
  return at
}

const prepare = async (ctx: Context, market: Market, window: Window, signal: AbortSignal) => {
  const prior = window.previous
  // On a failed read resume at that day, without reloading every good day on every retry.
  const key = resultKey(window.day.session)
  const staged = await ctx.get<Loading>('loading')
  const loading = staged?.key === key ? staged : null
  const closes =
    loading?.closes ??
    (await ctx.run(
      'daily-closes',
      () => market.closes(prior[0]!.session, prior[intradayRisk.lookback]!.session, signal),
      noRetry,
    ))
  const previousClose = closes[prior[intradayRisk.lookback]!.session] ?? {}
  if (Object.keys(previousClose).length === 0) throw new RangeError('No prior daily closes')
  const days: string[] = []
  for (let i = 1; i <= intradayRisk.lookback; i++) {
    if (i <= (loading?.ready ?? 0)) {
      const saved = await ctx.get<string>(priorKey(i))
      if (saved === null) throw new RangeError('Missing warmup day')
      days.push(saved)
      continue
    }
    const day = prior[i]!
    const packed = await ctx.run(
      'warm-' + day.session,
      async () => {
        const bars = await market.bars(day, -1, day.minutes - 1, signal)
        return packDay(day, bars, closes[prior[i - 1]!.session] ?? {})
      },
      noRetry,
    )
    ctx.set(priorKey(i), packed)
    ctx.set('loading', { key, closes, ready: i } satisfies Loading)
    days.push(packed)
  }
  ctx.clear('loading')
  const warm = { key, hash: historyHash(days, previousClose), previousClose }
  ctx.set('warm', warm)
  ctx.set(key, {
    session: window.day.session,
    minutes: window.day.minutes,
    openMs: window.day.openMs,
    historyHash: warm.hash,
    cuts: [],
    tickets: [],
  } satisfies Journal)
  return warm
}

const hydrate = async (ctx: Context, warm: Warm) => {
  const days: string[] = []
  for (let i = 1; i <= intradayRisk.lookback; i++) {
    const value = await ctx.get<string>(priorKey(i))
    if (value === null) throw new RangeError('Missing saved day')
    days.push(value)
  }
  if (historyHash(days, warm.previousClose) !== warm.hash) throw new RangeError('Changed prior history')
  return days
}

// The delayed IEX tape can only invalidate an indication, never choose a price or
// admission. The control's forward marks are already journaled before this check.
const confirmScreen = async (ctx: Context, market: Market, signal: AbortSignal, cut: Cut) => {
  if (cut.screen === null) return null
  const frozen = cut.screen.quotes
  const pins = Object.fromEntries(Object.entries(frozen).flatMap(([s, q]) => (q === null ? [] : [[s, q.at]])))
  const names = Object.keys(pins)
  if (names.length === 0) return cut.screen
  const end = cut.at - 1
  const check = await ctx.run(
    'confirm-screen',
    async () => {
      try {
        return await market.quotes(
          names,
          end - entryScreen.maxAgeMs,
          end,
          AbortSignal.any([signal, AbortSignal.timeout(entryScreen.maxAgeMs)]),
          pins,
        )
      } catch (error) {
        if (signal.aborted) throw error
        return null
      }
    },
    noRetry,
  )
  const verified = Object.fromEntries(
    Object.entries(frozen).map(([s, q]) => {
      const seen = check?.[s]
      return [
        s,
        q !== null &&
        seen != null &&
        q.at === seen.at &&
        q.bid === seen.bid &&
        q.ask === seen.ask &&
        q.bidSize === seen.bidSize &&
        q.askSize === seen.askSize
          ? q
          : null,
      ]
    }),
  )
  return screenEntries(cut.entries, cut.at, verified)
}

const settle = async (ctx: Context, market: Market, signal: AbortSignal, journal: Journal, cut: Cut, close: number) => {
  const names = quoteSymbols(journal, cut)
  if (names.length === 0) return settleCut(journal, cut, {})
  // Journal the intent before the measurement interval. A replay uses the original timestamps.
  ctx.set('pending', cut)
  const end = Math.min(cut.at + quoteWindowMs, close - 1)
  const wait = end + 2000 - (await ctx.date.now())
  if (wait > 0) await ctx.sleep(wait)
  const quotes =
    end > cut.at
      ? await ctx.run(
          'forward-quotes',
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
  const screen = await confirmScreen(ctx, market, signal, cut)
  ctx.clear('pending')
  return settleCut(journal, { ...cut, screen }, quotes)
}

// Consolidated quotes are fetched only after close. Retry the identical time range on a
// transport or server failure. A successful response with no tradeable quote is conclusive.
const consolidated = async (
  ctx: Context,
  market: Market,
  signal: AbortSignal,
  symbol: string,
  at: number,
  close: number,
) => {
  const through = Math.min(at + quoteWindowMs, close - 1)
  try {
    return await ctx.run(
      'consolidated-' + at + '-' + symbol,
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
            ctx.console.warn('Consolidated quote read rejected', at, symbol, error.reason, error.status)
            return null
          }
          throw new Error('Consolidated quote read failed', { cause: error })
        }
      },
      { maxRetryAttempts: 3, initialRetryInterval: 1_000, maxRetryInterval: 5_000 },
    )
  } catch (error) {
    if (!(error instanceof restate.TerminalError)) throw error
    ctx.console.warn('Consolidated quote retries exhausted', at, symbol)
    return null
  }
}

const requireOwner = (ctx: Context | restate.ObjectSharedContext) => {
  if (ctx.key !== shadowKey) throw new restate.TerminalError('Unknown shadow feed')
}

export const shadowHandlers = (market: Market) => {
  // Cache only decoded immutable priors. Losing the process never changes the inputs or requires a re-fetch.
  let cache: { hash: string; history: IntradayTape[] } | undefined
  return {
    ensureScheduled: async (ctx: Context) => {
      requireOwner(ctx)
      const next = await ctx.get<number>('next')
      const now = await ctx.date.now()
      const window = await ctx.get<Window>('window')
      if (window !== null && now < window.day.openMs) await register(ctx, window, market.revision)
      return next === null || next < now - 2 * minuteMs ? arm(ctx, now) : next
    },
    tick: async (ctx: Context, scheduled: number) => {
      requireOwner(ctx)
      if (!Number.isSafeInteger(scheduled) || scheduled !== (await ctx.get<number>('next'))) return
      // A slightly early delivery still owns this alarm. Re-sending its idempotency key would lose it.
      let now = await ctx.date.now()
      while (now < scheduled) {
        await ctx.sleep(scheduled - now)
        now = await ctx.date.now()
      }
      const signal = ctx.request().attemptCompletedSignal
      let stage = 'calendar'
      try {
        let window = await ctx.get<Window>('window')
        if (window !== null && now >= closeTime(window.day)) {
          const { day } = window
          const due = closeTime(day) + 20 * minuteMs
          if (now < due) {
            await arm(ctx, due)
            return
          }
          const key = resultKey(day.session)
          const warm = await ctx.get<Warm>('warm')
          let recorded = await ctx.get<Journal>(key)
          const pendingBeforeAudit = await ctx.get<Cut>('pending')
          if (
            pendingBeforeAudit !== null &&
            recorded !== null &&
            warm?.key === key &&
            recorded.historyHash === warm.hash
          ) {
            stage = 'settlement'
            recorded = await settle(ctx, market, signal, recorded, pendingBeforeAudit, closeTime(day))
            ctx.set(key, recorded)
            ctx.set('latest', day.session)
          }
          const result = warm?.key === key && recorded?.historyHash === warm.hash ? recorded : null
          if (result !== null && (await ctx.get(auditKey(day.session))) === null) {
            stage = 'audit'
            const prices = await auditPrices(result, async (at, names) => {
              const entries: [string, ShadowQuote | null][] = []
              for (const name of names) {
                const page = await consolidated(ctx, market, signal, name, at, closeTime(day))
                // Missing key means read failure. Explicit null means a successful read with no executable quote.
                if (page !== null) entries.push([name, page[name] ?? null])
              }
              return Object.fromEntries(entries)
            })
            await conclude(ctx, day.session, result, prices)
            ctx.set(auditKey(day.session), { prices, at: await ctx.date.now() })
          } else if (result === null) await conclude(ctx, day.session, null, {})
        }
        if (window === null || now >= closeTime(window.day)) {
          stage = 'calendar'
          const calendar = await ctx.run(
            'calendar',
            () =>
              market.calendar(
                utcDateFromEpochMillis(now - 85 * 86400000),
                utcDateFromEpochMillis(now + 14 * 86400000),
                signal,
              ),
            noRetry,
          )
          window = nextWindow(calendar, now)
          ctx.set('window', window)
          ctx.clear('loading')
          ctx.clear('warm')
          ctx.clear('prefix')
          ctx.clear('pending')
          ctx.clear('fault')
        }
        const { day } = window
        const current = await ctx.get<Warm>('warm')
        if (current === null) await register(ctx, window, market.revision)
        if (now < day.openMs - preOpenMs) {
          await arm(ctx, day.openMs - preOpenMs)
          return
        }
        stage = 'warmup'
        const key = resultKey(day.session)
        const savedJournal = await ctx.get<Journal>(key)
        const warm = current === null && savedJournal === null ? await prepare(ctx, market, window, signal) : current
        let journal = savedJournal ?? (await ctx.get<Journal>(key))
        if (warm?.key !== key || journal === null || journal.historyHash !== warm.hash) {
          // A retry cannot restore a different frozen history. Never overwrite its journal.
          ctx.set('fault', { at: now, stage: 'history' } satisfies Fault)
          await arm(ctx, closeTime(day))
          return
        }
        const pendingCut = await ctx.get<Cut>('pending')
        if (pendingCut !== null) {
          stage = 'settlement'
          journal = await settle(ctx, market, signal, journal, pendingCut, closeTime(day))
          ctx.set(key, journal)
          ctx.set('latest', day.session)
        }
        const currentNow = await ctx.date.now()
        if (currentNow >= closeTime(day)) {
          ctx.clear('fault')
          await arm(ctx, closeTime(day) + 20 * minuteMs)
          return
        }
        const after = journal.cuts.at(-1)?.through ?? -1
        const through = cutAt(day, currentNow)
        if (through <= after) {
          ctx.clear('fault')
          await arm(ctx, dueAfter(day, after))
          return
        }
        stage = 'bars'
        const saved = await ctx.get<string>('prefix')
        const { encoded, bars } = await ctx.run(
          'bars',
          async () => {
            const chunk = await market.bars(day, after, through, signal)
            return {
              encoded: pack(
                extend(saved !== null ? unpack<ShadowBars>(saved) : { one: {}, five: {} }, chunk, after, through),
              ),
              bars: coverage(chunk),
            }
          },
          noRetry,
        )
        const prefix = unpack<ShadowBars>(encoded)
        const tape = asTape(day, prefix, warm.previousClose)
        stage = 'decisions'
        const compute = (days?: string[]) =>
          ctx.run(
            'decide',
            () => {
              if (days !== undefined) cache = { hash: warm.hash, history: days.map(restoreDay) }
              if (cache?.hash !== warm.hash) return null
              return decide(tape, cache.history, through, journal)
            },
            noRetry,
          )
        const decisions = (await compute()) ?? (await compute(await hydrate(ctx, warm)))
        if (decisions === null) throw new RangeError('Missing frozen priors')
        const skipped = skippedCuts(day, after, through)
        const names =
          skipped > 0 || bars.empty
            ? []
            : entryNames(decisions.entries.filter((s) => decisions.gaps[s.sleeve] === undefined))
        let indications = null
        if (names.length > 0) {
          indications = await ctx.run(
            'entry-screen',
            async () => {
              try {
                return await market.indications(
                  names,
                  AbortSignal.any([signal, AbortSignal.timeout(entryScreen.maxAgeMs)]),
                )
              } catch (error) {
                if (signal.aborted) throw error
                return null
              }
            },
            noRetry,
          )
          if (indications === null) ctx.console.warn('Shadow spread screen unavailable', through)
        }
        // The clock is millisecond-granular. Start at the next whole millisecond to exclude the decision bucket.
        const at = (await ctx.date.now()) + 1
        const cut = {
          ...decisions,
          screen: screenEntries(decisions.entries, at, indications),
          through,
          at,
          bars,
          skipped,
          revision: market.revision,
          inputHash: sha256(JSON.stringify(prefix)),
          late: at > day.openMs + (through + 1) * minuteMs + 30_000,
        }
        stage = 'settlement'
        // Persist the bar prefix before settlement so draining a deferred pending cut on a later tick
        // always finds the matching bar prefix and never triggers RangeError('Broken shadow series').
        ctx.set('prefix', encoded)
        const result = await settle(ctx, market, signal, journal, cut, closeTime(day))
        ctx.set(resultKey(day.session), result)
        ctx.set('latest', day.session)
        ctx.clear('fault')
        await arm(ctx, dueAfter(day, through))
      } catch (error) {
        if (!(error instanceof restate.TerminalError || error instanceof RangeError)) throw error
        const at = await ctx.date.now()
        ctx.set('fault', { at, stage } satisfies Fault)
        ctx.console.error('Shadow step failed', stage)
        await arm(ctx, at + (stage === 'warmup' ? 2 * minuteMs : 15_000))
      }
    },
    status: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext) => {
      requireOwner(ctx)
      const window = await ctx.get<Window>('window')
      const warm = await ctx.get<Warm>('warm')
      const missed = await ctx.get<string>('lastMissedWarmup')
      return {
        lastMissedWarmup: missed === null ? null : await ctx.get<Trial>(missed),
        mode: 'shadow',
        feed: shadowKey,
        sleeves: shadowSleeves,
        policy: challenge,
        challenge: window === null ? null : await ctx.get<Trial>(trialKey(window.day.session)),
        day: window?.day ?? null,
        historyHash: warm?.hash ?? null,
        next: await ctx.get<number>('next'),
        latest: await ctx.get<string>('latest'),
        fault: await ctx.get<Fault>('fault'),
        pending: await ctx.get<Cut>('pending'),
      }
    }),
    results: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext, input: { session: string }) => {
      requireOwner(ctx)
      if (typeof input?.session !== 'string' || !isIsoDate(input.session))
        throw new restate.TerminalError('Invalid session')
      const journal = await ctx.get<Journal>(resultKey(input.session))
      if (journal === null) return null
      const audit = await ctx.get<{ prices: AuditPrices; at: number }>(auditKey(input.session))
      const trial = await ctx.get<Trial>(trialKey(input.session))
      return {
        mode: 'shadow',
        feed: shadowKey,
        ...journal,
        ...summarize(journal),
        challenge: trial,
        admissionReview:
          trial === null ||
          trial.plan.blocked !== null ||
          trial.plan.protocol !== challenge.protocol ||
          trial.failure !== null
            ? null
            : reviewAdmissions(
                journal,
                trial.plan,
                trial.close?.evidence != null && audit !== null ? audit.prices : null,
              ),
        comparison: audit === null ? null : { ...comparePrices(journal, audit.prices), at: audit.at },
      }
    }),
  }
}

export const makeIntradayShadow = (market: Market, hooks: readonly restate.HooksProvider[] = []) => {
  const handlers = shadowHandlers(market)
  return restate.object({
    name: shadowService,
    options: { inactivityTimeout: 90_000, abortTimeout: 15_000, enableLazyState: true, hooks: [...hooks] },
    handlers: {
      ...handlers,
      ensureScheduled: restate.handlers.object.exclusive(
        { idempotencyRetention: 0, journalRetention: 0 },
        handlers.ensureScheduled,
      ),
    },
  })
}
