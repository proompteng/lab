import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { DateTime, Result, Schema } from 'effect'

import { quantizeAlpacaLimitPriceMicros } from '../../src/broker/alpaca-price'
import { OrderStatus, U128_MAX } from '../../src/broker/alpaca/model'
import {
  evaluateDynamicExitPolicy,
  type DynamicExitPolicy,
  type DynamicExitSnapshot,
} from '../../src/execution/dynamic-exit-policy'
import { canonicalHashV1Result, canonicalJsonV1Result } from '../../src/hash'
import {
  evaluateTimedPostStopCooldownGate,
  timedCooldownIntradayAlphaFilterPolicy,
} from '../../src/jev/intraday-alpha-filter'
import { intradayInstantNanos, millisecondsAsNanos } from '../../src/market-data/intraday/time'
import { quantityScale } from '../../src/quantity'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../../src/schemas'

const MINUTE_MS = 60_000
const BPS = 10_000n
const PositiveAtoms = PositiveMicrosSchema.check(Schema.isMaxLength(39))
const NonNegativeAtoms = UnsignedMicrosSchema.check(Schema.isMaxLength(39))
const SlippageBps = NonNegativeIntegerSchema.check(Schema.isLessThan(10_000))
const MinuteBar = Schema.Struct({
  startAt: UtcInstantSchema,
  openMicros: PositiveAtoms,
  highMicros: PositiveAtoms,
  lowMicros: PositiveAtoms,
  closeMicros: PositiveAtoms,
})
const Episode = Schema.Struct({
  id: StrictNonEmptyStringSchema,
  sessionDate: IsoDateSchema,
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  observedAt: UtcSourceTimestampSchema,
  entryAt: UtcSourceTimestampSchema,
  entryMinute: Schema.NullOr(
    Schema.Struct({
      throughAt: UtcInstantSchema,
      prints: Schema.NonEmptyArray(Schema.Struct({ at: UtcSourceTimestampSchema, priceMicros: PositiveAtoms })),
    }),
  ),
  flattenAt: UtcInstantSchema,
  entryPriceMicros: PositiveAtoms,
  initialStopPriceMicros: PositiveAtoms,
  initialStopLimitPriceMicros: PositiveAtoms,
  targetPriceMicros: PositiveAtoms,
  entryOrderQuantityAtoms: PositiveAtoms,
  quantityAtoms: PositiveAtoms,
  feeSlippageBufferMicros: NonNegativeAtoms,
  regulatoryFeesMicros: NonNegativeAtoms,
  bars: Schema.Array(MinuteBar).check(Schema.isMinLength(1)),
})

export type DynamicExitStudyEpisode = typeof Episode.Type
export const dynamicExitStudyInputVersion = 'bayn.dynamic-exit-study-input.v3'
const Tape = Schema.Struct({
  schemaVersion: Schema.Literal(dynamicExitStudyInputVersion),
  sessionDates: Schema.Array(IsoDateSchema).check(Schema.isMinLength(2)),
  episodes: Schema.Array(Episode).check(Schema.isMinLength(1)),
  exitSlippageBps: SlippageBps,
})

const { postStopCooldownMs } = timedCooldownIntradayAlphaFilterPolicy
const base = { maximumHoldingMinutes: 45, maximumEvidenceAgeMs: 1_000, stall: null }
const rLadder = (firstTriggerRMilliples: number): DynamicExitPolicy['ratchet'] => ({
  kind: 'R_MULTIPLE',
  tiers: [
    { triggerRMilliples: firstTriggerRMilliples, lockRMilliples: 0 },
    { triggerRMilliples: 1_500, lockRMilliples: 500 },
  ],
})
const stall = { stallThresholdMinutes: 30, minimumProgressRMilliples: 250 }
type TrialDefinition = { readonly id: string; readonly policy: DynamicExitPolicy }
const reference = {
  id: 'BE30',
  policy: { ...base, ratchet: { kind: 'FIXED_BPS', triggerBps: 30 } },
} satisfies TrialDefinition
const challengers: readonly TrialDefinition[] = [
  { id: 'BE15', policy: { ...base, ratchet: { kind: 'FIXED_BPS', triggerBps: 15 } } },
  { id: 'HOLD45', policy: { ...base, ratchet: { kind: 'R_MULTIPLE', tiers: [] } } },
  { id: 'R075_R150', policy: { ...base, ratchet: rLadder(750) } },
  { id: 'R100_R150', policy: { ...base, ratchet: rLadder(1_000) } },
  {
    id: 'R075_R150_STALL_TIGHTEN',
    policy: {
      ...base,
      ratchet: rLadder(750),
      stall: { ...stall, action: 'STALL_TIGHTEN', remainingRiskRMilliples: 500 },
    },
  },
  {
    id: 'R075_R150_TIME_DECAY',
    policy: { ...base, ratchet: rLadder(750), stall: { ...stall, action: 'TIME_DECAY_EXIT' } },
  },
  { id: 'HOLD15', policy: { ...base, maximumHoldingMinutes: 15, ratchet: { kind: 'R_MULTIPLE', tiers: [] } } },
]

const decodeTape = Schema.decodeUnknownSync(Tape, strictParseOptions)
const decodeEpisode = Schema.decodeUnknownSync(Episode, strictParseOptions)
const nyDate = (ms: number) => DateTime.formatIsoDate(DateTime.makeZonedUnsafe(ms, { timeZone: 'America/New_York' }))

const prepare = (episode: DynamicExitStudyEpisode) => {
  const entryMs = Date.parse(episode.entryAt)
  const flattenMs = Date.parse(episode.flattenAt)
  const entryNs = intradayInstantNanos(episode.entryAt)
  const observedNs = intradayInstantNanos(episode.observedAt)
  if (observedNs > entryNs || nyDate(Date.parse(episode.observedAt)) !== episode.sessionDate) {
    throw new Error(`${episode.id}: expected same-session observation at or before the fill`)
  }
  const minute = Math.floor(entryMs / MINUTE_MS) * MINUTE_MS
  const partial = entryNs !== millisecondsAsNanos(minute)
  const firstFullMinute = partial ? minute + MINUTE_MS : minute
  if (
    nyDate(entryMs) !== episode.sessionDate ||
    nyDate(flattenMs) !== episode.sessionDate ||
    flattenMs <= entryMs ||
    flattenMs % MINUTE_MS !== 0
  ) {
    throw new Error(`${episode.id}: invalid New York session or flatten deadline`)
  }
  const atoms = (value: string) => {
    const decoded = BigInt(value)
    if (decoded > U128_MAX) throw new Error(`${episode.id}: price or quantity exceeds u128`)
    return decoded
  }
  const { entryMinute } = episode
  if (
    partial !== (entryMinute !== null) ||
    (entryMinute !== null && Date.parse(entryMinute.throughAt) !== firstFullMinute)
  ) {
    throw new Error(
      `${episode.id}: expected entry minute evidence exactly from the fill to the next minute for off-minute fills`,
    )
  }
  const endNs = millisecondsAsNanos(firstFullMinute)
  let previousNs = entryNs
  const prints = (entryMinute?.prints ?? []).map(({ at, priceMicros }) => {
    const ns = intradayInstantNanos(at)
    if (ns <= previousNs || ns >= endNs) {
      throw new Error(`${episode.id}: expected strictly ordered post-fill prints inside the entry minute`)
    }
    previousNs = ns
    return { at, price: atoms(priceMicros) }
  })
  const bars = episode.bars.map((bar, index) => {
    const startMs = Date.parse(bar.startAt)
    const open = atoms(bar.openMicros)
    const high = atoms(bar.highMicros)
    const low = atoms(bar.lowMicros)
    const close = atoms(bar.closeMicros)
    if (startMs !== firstFullMinute + index * MINUTE_MS || startMs + MINUTE_MS > flattenMs) {
      throw new Error(`${episode.id}: expected consecutive full post-fill minutes through the modeled horizon`)
    }
    if (low > open || low > close || high < open || high < close) {
      throw new Error(`${episode.id}: invalid OHLC for ${bar.startAt}`)
    }
    return { startMs, startAt: bar.startAt, open, high, low, close }
  })
  return {
    ...episode,
    entryMs,
    observedNs,
    flattenMs,
    firstFullMinute,
    prints,
    bars,
    entryPriceMicros: atoms(episode.entryPriceMicros),
    initialStopPriceMicros: atoms(episode.initialStopPriceMicros),
    initialStopLimitPriceMicros: atoms(episode.initialStopLimitPriceMicros),
    targetPriceMicros: atoms(episode.targetPriceMicros),
    entryOrderQuantityAtoms: atoms(episode.entryOrderQuantityAtoms),
    quantityAtoms: atoms(episode.quantityAtoms),
    feeSlippageBufferMicros: atoms(episode.feeSlippageBufferMicros),
    regulatoryFeesMicros: atoms(episode.regulatoryFeesMicros),
  }
}
type PreparedEpisode = ReturnType<typeof prepare>

const emptyExitCounts = () => ({ STOP: 0, TARGET: 0, MAXIMUM_HOLD: 0, SESSION_FLATTEN: 0, TIME_DECAY_EXIT: 0 })
type ExitReason = keyof ReturnType<typeof emptyExitCounts>

type TargetFill = 'ONE_TICK_THROUGH' | 'TOUCH'
const primaryFill = 'ONE_TICK_THROUGH'
const replay = (
  episode: PreparedEpisode,
  policy: DynamicExitPolicy,
  exitSlippageBps: number,
  targetFill: TargetFill,
) => {
  const {
    id,
    symbol,
    side,
    quantityAtoms,
    entryPriceMicros,
    initialStopPriceMicros,
    targetPriceMicros,
    feeSlippageBufferMicros,
  } = episode
  const long = side === 'LONG'
  const direction = long ? 1n : -1n
  const targetThreshold =
    targetFill === 'TOUCH'
      ? targetPriceMicros
      : quantizeAlpacaLimitPriceMicros(targetPriceMicros + direction, long ? 'UP' : 'DOWN')
  const reachedTarget = (price: bigint) => direction * (price - targetThreshold) >= 0n
  let stopPriceMicros = initialStopPriceMicros
  let stopLimitPriceMicros = episode.initialStopLimitPriceMicros
  let peakPriceMicros = entryPriceMicros
  let scheduledExit = false
  let stopTightens = 0
  let refusedTightens = 0
  const decide = (asOf: string, marketMicros: bigint, completedBarMfe: DynamicExitSnapshot['completedBarMfe']) => {
    const result = evaluateDynamicExitPolicy(policy, {
      symbol,
      side,
      asOf,
      feeSlippageBufferMicros,
      entry: {
        filledAt: episode.entryAt,
        priceMicros: entryPriceMicros,
        status: OrderStatus.Filled,
        orderedQuantityAtoms: episode.entryOrderQuantityAtoms,
        filledQuantityAtoms: quantityAtoms,
      },
      protection: {
        observedAt: asOf,
        openQuantityAtoms: quantityAtoms,
        stopQuantityAtoms: quantityAtoms,
        stopFilledQuantityAtoms: 0n,
        stopStatus: OrderStatus.New,
        initialStopPriceMicros,
        stopPriceMicros,
        stopLimitPriceMicros,
        takeProfit: { priceMicros: targetPriceMicros, quantityAtoms, filledQuantityAtoms: 0n, status: OrderStatus.New },
      },
      // OHLC cannot supply a historical spread. The completed close is a declared price proxy.
      quote: { symbol, observedAt: asOf, bidMicros: marketMicros, askMicros: marketMicros },
      completedBarMfe,
    } satisfies DynamicExitSnapshot)
    if (Result.isFailure(result)) {
      throw new Error(`${id}: ${result.failure.reason}: ${result.failure.message}`)
    }
    return result.success
  }
  // Validate sealed terms and the policy even when the first bar exits.
  decide(episode.entryAt, entryPriceMicros, null)
  const holdDeadline = episode.entryMs + policy.maximumHoldingMinutes * MINUTE_MS
  const deadline = Math.floor(Math.min(episode.flattenMs, holdDeadline) / MINUTE_MS) * MINUTE_MS
  const deadlineReason = episode.flattenMs <= holdDeadline ? 'SESSION_FLATTEN' : 'MAXIMUM_HOLD'
  const last = episode.bars.at(-1)
  if (deadline <= episode.firstFullMinute || last === undefined || last.startMs + MINUTE_MS < deadline) {
    throw new Error(`${id}: missing full minute coverage through the modeled deadline`)
  }

  const settle = (
    reason: ExitReason,
    exitPriceMicros: bigint,
    time: { exitPrintAt: string; exitBarStartAt: null } | { exitPrintAt: null; exitBarStartAt: string },
  ) => {
    // Stops use a stop-trigger market-exit proxy, not a claim of a native stop-limit fill.
    const haircut = reason === 'TARGET' ? 0n : (exitPriceMicros * BigInt(exitSlippageBps) + BPS - 1n) / BPS
    const slippedPriceMicros = exitPriceMicros - direction * haircut
    if (slippedPriceMicros <= 0n) throw new Error(`${id}: nonpositive modeled exit price after slippage`)
    const numerator = direction * (slippedPriceMicros - entryPriceMicros) * quantityAtoms
    const pnlMicros = (numerator < 0n ? numerator - quantityScale + 1n : numerator) / quantityScale
    return {
      reason,
      ...time,
      exitPriceMicros,
      slippedPriceMicros,
      activeStopPriceMicros: stopPriceMicros,
      activeStopLimitPriceMicros: stopLimitPriceMicros,
      triggerBeyondStopLimit: reason === 'STOP' && direction * (exitPriceMicros - stopLimitPriceMicros) < 0n,
      proxyBeyondStopLimit: reason === 'STOP' && direction * (slippedPriceMicros - stopLimitPriceMicros) < 0n,
      netPnlMicros: pnlMicros - episode.regulatoryFeesMicros,
      stopTightens,
      refusedTightens,
    }
  }

  // Only resting protection can act before the first full bar. These prints never contribute to completed-bar MFE.
  for (const { at, price } of episode.prints) {
    const time = { exitPrintAt: at, exitBarStartAt: null }
    if (direction * (price - stopPriceMicros) <= 0n) return settle('STOP', price, time)
    if (reachedTarget(price)) return settle('TARGET', targetPriceMicros, time)
  }
  for (const bar of episode.bars) {
    const exit = (reason: ExitReason, price: bigint) =>
      settle(reason, price, { exitPrintAt: null, exitBarStartAt: bar.startAt })
    const stopAtOpen = direction * (bar.open - stopPriceMicros) <= 0n
    if (scheduledExit) {
      // An open execution cannot inspect the later high or low. Resting protection gets priority at the open.
      if (stopAtOpen) return exit('STOP', bar.open)
      if (reachedTarget(bar.open)) return exit('TARGET', targetPriceMicros)
      return exit('TIME_DECAY_EXIT', bar.open)
    }

    const adverse = long ? bar.low : bar.high
    const favorable = long ? bar.high : bar.low
    if (direction * (adverse - stopPriceMicros) <= 0n) return exit('STOP', stopAtOpen ? bar.open : stopPriceMicros)
    if (reachedTarget(favorable)) return exit('TARGET', targetPriceMicros)
    const closeMs = bar.startMs + MINUTE_MS
    if (closeMs === deadline) return exit(deadlineReason, bar.close)

    if (direction * (favorable - peakPriceMicros) > 0n) peakPriceMicros = favorable
    const throughAt = new Date(closeMs).toISOString()
    const decision = decide(throughAt, bar.close, { throughAt, peakPriceMicros })
    // These state changes affect only the next bar. A retrace does not imply a fill at this close.
    switch (decision.kind) {
      case 'RATCHET':
      case 'STALL_TIGHTEN':
        stopPriceMicros = decision.stopPriceMicros
        stopLimitPriceMicros = decision.stopLimitPriceMicros
        stopTightens += 1
        break
      case 'TIME_DECAY_EXIT':
        scheduledExit = true
        break
      case 'RETRACE_EXIT_CHECK':
        refusedTightens += 1
        break
      case 'HOLD':
        if (decision.reason !== 'NO_TIGHTENING') refusedTightens += 1
        break
    }
  }
  throw new Error(`${id}: no exit by the modeled deadline`)
}

export const replayDynamicExitEpisode = (input: unknown, policy: DynamicExitPolicy, exitSlippageBps: number) =>
  replay(prepare(decodeEpisode(input)), policy, Schema.decodeUnknownSync(SlippageBps)(exitSlippageBps), primaryFill)

const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n)
const trial = (
  definition: TrialDefinition,
  sessions: ReadonlyMap<string, readonly PreparedEpisode[]>,
  exitSlippageBps: number,
  targetFill: TargetFill,
) => ({
  ...definition,
  sessions: Array.from(sessions, ([sessionDate, episodes]) => {
    let netPnlMicros = 0n
    let isolatedNetPnlMicros = 0n
    let availableAt: bigint | null = null
    const stopped = new Map<string, string>()
    let admitted = 0
    let occupied = 0
    let cooldown = 0
    let stopTightens = 0
    let refusedTightens = 0
    const exitCounts = emptyExitCounts()
    let entryMinuteExits = 0
    let triggersBeyondStopLimit = 0
    let proxiesBeyondStopLimit = 0
    for (const episode of episodes) {
      // Score the isolated control even for blocked observations. Only admitted exits change the book.
      const outcome = replay(episode, definition.policy, exitSlippageBps, targetFill)
      isolatedNetPnlMicros += outcome.netPnlMicros
      if (availableAt !== null && episode.observedNs < availableAt) {
        occupied += 1
        continue
      }
      const key = `${episode.symbol}|${episode.side}`
      const gate = evaluateTimedPostStopCooldownGate({
        evaluatedAt: episode.observedAt,
        lastSameSideStopAt: stopped.get(key) ?? null,
        cooldownMs: postStopCooldownMs,
      })
      if (!gate.admitted) {
        cooldown += 1
        continue
      }
      const releasedAt = outcome.exitPrintAt ?? new Date(Date.parse(outcome.exitBarStartAt) + MINUTE_MS).toISOString()
      availableAt = intradayInstantNanos(releasedAt)
      if (outcome.reason === 'STOP') stopped.set(key, releasedAt)
      admitted += 1
      netPnlMicros += outcome.netPnlMicros
      stopTightens += outcome.stopTightens
      refusedTightens += outcome.refusedTightens
      exitCounts[outcome.reason] += 1
      if (outcome.exitPrintAt !== null) entryMinuteExits += 1
      if (outcome.triggerBeyondStopLimit) triggersBeyondStopLimit += 1
      if (outcome.proxyBeyondStopLimit) proxiesBeyondStopLimit += 1
    }
    return {
      sessionDate,
      netPnlMicros,
      isolatedNetPnlMicros: isolatedNetPnlMicros.toString(),
      admitted,
      occupied,
      cooldown,
      exitCounts,
      entryMinuteExits,
      triggersBeyondStopLimit,
      proxiesBeyondStopLimit,
      stopTightens,
      refusedTightens,
    }
  }),
})

type Trial = ReturnType<typeof trial>
type Trials = readonly [Trial, ...Trial[]]
const pairedImpact = (run: Trial, baseline: Trial) => {
  const deltas = run.sessions.map((row, index) => {
    const ref = baseline.sessions[index]
    if (row.sessionDate !== ref?.sessionDate) throw new Error('unmatched comparison sessions')
    return row.netPnlMicros - ref.netPnlMicros
  })
  const total = sum(deltas)
  return {
    deltaNetPnlMicros: total.toString(),
    betterSessions: deltas.filter((d) => d > 0n).length,
    worseSessions: deltas.filter((d) => d < 0n).length,
    tiedSessions: deltas.filter((d) => d === 0n).length,
    minimumLeaveOneSessionDeltaMicros: (total - deltas.reduce((a, b) => (a > b ? a : b))).toString(),
    maximumLeaveOneSessionDeltaMicros: (total - deltas.reduce((a, b) => (a < b ? a : b))).toString(),
  }
}

const score = (run: Trial, dates: ReadonlySet<string>) =>
  run.sessions.reduce((total, row) => (dates.has(row.sessionDate) ? total + row.netPnlMicros : total), 0n)
const select = (runs: Trials, trainDates: readonly string[]) => {
  const dates = new Set(trainDates)
  let best = { run: runs[0], netPnlMicros: score(runs[0], dates) }
  for (const run of runs.slice(1)) {
    const netPnlMicros = score(run, dates)
    if (netPnlMicros > best.netPnlMicros) best = { run, netPnlMicros }
  }
  return best
}

const leaveOneSessionOut = (runs: Trials, dates: readonly string[]) => {
  let selectedNet = 0n
  let referenceNet = 0n
  const folds = dates.map((heldOutDate) => {
    const trainDates = dates.filter((date) => date !== heldOutDate)
    const selected = select(runs, trainDates)
    const testDates = new Set([heldOutDate])
    const oos = score(selected.run, testDates)
    const referenceOos = score(runs[0], testDates)
    selectedNet += oos
    referenceNet += referenceOos
    return {
      heldOutDate,
      trainDates,
      selectedPolicyId: selected.run.id,
      trainNetPnlMicros: selected.netPnlMicros.toString(),
      oosNetPnlMicros: oos.toString(),
      referenceOosNetPnlMicros: referenceOos.toString(),
    }
  })
  return {
    folds,
    oosNetPnlMicros: selectedNet.toString(),
    referenceOosNetPnlMicros: referenceNet.toString(),
    deltaOosNetPnlMicros: (selectedNet - referenceNet).toString(),
  }
}

const combinatoriallySymmetric = (runs: Trials, dates: readonly string[]) => {
  // Bailey et al., section 2.2: equal contiguous blocks, all half-block training combinations,
  // rank the IS winner on the disjoint complement. Bound enumeration without discarding sessions.
  const blockCount = [12, 10, 8, 6, 4, 2].find((count) => dates.length % count === 0)
  if (blockCount === undefined) {
    return { kind: 'UNAVAILABLE', reason: 'ODD_SESSION_COUNT', pbo: null } as const
  }
  const blockLength = dates.length / blockCount
  const blocks = Array.from({ length: blockCount }, (_, i) => dates.slice(i * blockLength, (i + 1) * blockLength))
  const splits = []
  let belowMedian = 0
  for (let mask = 0; mask < 1 << blockCount; mask += 1) {
    const included = (_: readonly string[], index: number) => (mask & (1 << index)) !== 0
    const inSample = blocks.filter(included)
    if (inSample.length !== blockCount / 2) continue
    const trainDates = inSample.flat()
    const testDates = new Set(dates.filter((date) => !trainDates.includes(date)))
    const best = select(runs, trainDates)
    const selectedOos = score(best.run, testDates)
    let worse = 0
    let equal = 0
    for (const candidate of runs) {
      const oos = score(candidate, testDates)
      if (oos < selectedOos) worse += 1
      if (oos === selectedOos) equal += 1
    }
    // Average tied 1-based OOS ranks. Count strictly below median, like Bayn's existing PBO evaluator.
    const twiceRank = 2 * worse + equal + 1
    if (twiceRank < runs.length + 1) belowMedian += 1
    splits.push({
      trainDates,
      testDates: [...testDates],
      selectedPolicyId: best.run.id,
      trainNetPnlMicros: best.netPnlMicros.toString(),
      oosNetPnlMicros: selectedOos.toString(),
      oosRelativeRank: twiceRank / (2 * (runs.length + 1)),
      oosRankLogit: Math.log(twiceRank / (2 * (runs.length + 1) - twiceRank)),
    })
  }
  return {
    kind: 'ESTIMATED',
    blocks,
    splitCount: splits.length,
    belowMedian,
    pbo: belowMedian / splits.length,
    splits,
  } as const
}

export const evaluateDynamicExitStudy = (input: unknown) => {
  const tape = decodeTape(input)
  const sessionDates = [...tape.sessionDates].sort()
  const sessions = new Map<string, PreparedEpisode[]>(sessionDates.map((date) => [date, []]))
  if (sessions.size !== sessionDates.length) throw new Error('duplicate session date')
  const ids = new Set<string>()
  for (const row of tape.episodes) {
    if (ids.has(row.id)) throw new Error(`duplicate episode ID: ${row.id}`)
    ids.add(row.id)
    const session = sessions.get(row.sessionDate)
    if (session === undefined) throw new Error(`${row.id}: missing from the session manifest`)
    session.push(prepare(row))
  }
  for (const session of sessions.values()) {
    session.sort((a, b) => (a.observedNs < b.observedNs ? -1 : a.observedNs > b.observedNs ? 1 : 0))
    if (session.some((row, index) => row.observedNs === session[index - 1]?.observedNs)) {
      throw new Error('cannot infer priority for simultaneous observations')
    }
  }
  const runs: Trials = [
    trial(reference, sessions, tape.exitSlippageBps, primaryFill),
    ...challengers.map((definition) => trial(definition, sessions, tape.exitSlippageBps, primaryFill)),
  ]
  const report = {
    schemaVersion: 'bayn.dynamic-exit-study-report.v4',
    inputHash: Result.getOrThrow(canonicalHashV1Result(tape)),
    episodeCount: tape.episodes.length,
    entryMinuteEpisodes: tape.episodes.filter((row) => row.entryMinute !== null).length,
    entryMinuteFillModel: 'ORDERED_POST_FILL_PRINTS_RESTING_PROTECTION_ONLY',
    researchOnly: true,
    admission: { maximumPositions: 1, postStopCooldownMs, reserveFrom: 'OBSERVATION', releaseAt: 'PRINT_OR_BAR_END' },
    selectionMetric: 'MAXIMIZE_ADMITTED_NET_PNL_MICROS',
    selectionTiebreak: 'REPORT_POLICY_ORDER',
    stopFillModel: 'STOP_TRIGGER_MARKET_PROXY',
    targetFillModel: primaryFill,
    exitSlippageBps: tape.exitSlippageBps,
    referencePolicyId: reference.id,
    policies: runs.map((run) => {
      const touch = trial({ id: run.id, policy: run.policy }, sessions, tape.exitSlippageBps, 'TOUCH')
      return {
        id: run.id,
        targetTouchControl: {
          totalNetPnlMicros: sum(touch.sessions.map((row) => row.netPnlMicros)).toString(),
          admitted: touch.sessions.reduce((count, row) => count + row.admitted, 0),
          pairedVsTradeThrough: pairedImpact(touch, run),
        },
        policy: run.policy,
        pairedVsReference: pairedImpact(run, runs[0]),
        totalNetPnlMicros: sum(run.sessions.map((row) => row.netPnlMicros)).toString(),
        positiveSessionCount: run.sessions.filter((row) => row.netPnlMicros > 0n).length,
        sessions: run.sessions.map((row) => ({ ...row, netPnlMicros: row.netPnlMicros.toString() })),
      }
    }),
    loso: leaveOneSessionOut(runs, sessionDates),
    cscv: combinatoriallySymmetric(runs, sessionDates),
  }
  return { ...report, receiptHash: Result.getOrThrow(canonicalHashV1Result(report)) }
}

const usage = `Usage: bun services/bayn/tools/research/dynamic-exit-study.ts <tape.json> [--out <new-report.json>]

Use paths outside the checkout. Without --out the canonical report goes to stdout.
Tape: { schemaVersion: "${dynamicExitStudyInputVersion}", sessionDates, exitSlippageBps, episodes }.
List every New York session in the cohort, including any confirmed zero-episode sessions. Use a matched
cohort of fully filled opportunities with fixed entry, sizing and protection terms across policies.
Each policy reserves one position at observedAt until its exit print or the end of its exit bar. A stop
blocks the same symbol and side for 15 minutes. Simultaneous observations have no inferred priority.
Rankings use admitted trades. The isolated total includes blocked opportunities for comparison. A shorter
hold cannot recover proposals missing from the supplied tape. This study does not re-size or generate entries.

Episode fields: id, sessionDate, symbol, side ("LONG" or "SHORT"), observedAt, entryAt, entryMinute, flattenAt, entryPriceMicros,
initialStopPriceMicros, initialStopLimitPriceMicros, targetPriceMicros, entryOrderQuantityAtoms,
quantityAtoms (observed fill, which must match the order quantity, both in 10^-9 shares),
feeSlippageBufferMicros (per share, sealed at entry), regulatoryFeesMicros (fixed per episode), and bars
[{ startAt, openMicros, highMicros, lowMicros, closeMicros }]. Use base-10 integer strings for money
and quantities, UTC timestamps with milliseconds and minute-aligned flattenAt. The observation, final fill (entryAt)
and trade prints (at) accept up to nine fractional digits. For a fill on a minute boundary set entryMinute
to null. Otherwise provide { throughAt, prints: [{ at, priceMicros }] } with throughAt the next minute
boundary and every trade strictly between entryAt and throughAt in increasing order. Exclude episodes
without complete evidence or with no intervening trades. Only resting stops and targets react to those
prints. Supply contiguous full bars from the first minute boundary at or after entryAt through the earlier
of the 45m hold (rounded down to the minute) and flattenAt. Slippage applies to non-target exits.

Ranking requires a trade one price increment through the target and credits only the limit price. The
touch control reruns admissions independently and stays outside selection. Stop triggers use market prices
with adverse gaps. The report counts admitted stops beyond the active limit before and after slippage.
These modeled exits remain in the totals. Bars cannot prove execution or queue position. The completed
close proxies the quote. Session LOSO is not a chronological holdout. CSCV requires an even
number of sessions. receiptHash is the SHA-256 of the canonical report without receiptHash.`

const outsideCheckout = (path: string) => {
  const checkout = realpathSync(fileURLToPath(new URL('../../../../', import.meta.url)))
  const rel = relative(checkout, path)
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    throw new Error('input and report paths must stay outside the checkout')
  }
  return path
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    })
    if (values.help === true) process.stdout.write(`${usage}\n`)
    else {
      const [input] = positionals
      if (input === undefined || positionals.length !== 1) throw new Error(usage)
      const path = outsideCheckout(realpathSync(input))
      if (!statSync(path).isFile()) throw new Error('input must be a regular file')
      const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const json = `${Result.getOrThrow(canonicalJsonV1Result(evaluateDynamicExitStudy(data)))}\n`
      if (values.out === undefined) process.stdout.write(json)
      else {
        const requested = resolve(values.out)
        const output = outsideCheckout(resolve(realpathSync(dirname(requested)), basename(requested)))
        writeFileSync(output, json, { flag: 'wx', mode: 0o600 })
      }
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
