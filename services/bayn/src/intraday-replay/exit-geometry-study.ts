import { DateTime, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  computeCausalRatchetedStopMicros,
  decodeJevProfitabilityPolicy,
  describeJevProfitabilityPolicy,
  evaluateCandidateAdmission,
  JevProfitabilityPolicySchema,
  JevProfitabilitySetupSchema,
  JevProfitabilitySideSchema,
  jevProfitabilityPolicyPresets,
  type JevProfitabilityPolicy,
} from '../jev/profitability-policy'
import { quantityScale } from '../quantity'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  StrictNonEmptyStringSchema,
  strictParseOptions,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
} from '../schemas'

const minuteMs = 60_000
const slippageScale = 1_000_000n
const MinuteBar = Schema.Struct({
  startAt: UtcInstantSchema,
  openMicros: PositiveMicrosSchema,
  highMicros: PositiveMicrosSchema,
  lowMicros: PositiveMicrosSchema,
  closeMicros: PositiveMicrosSchema,
})

export const ExitGeometryEpisodeSchema = Schema.Struct({
  id: StrictNonEmptyStringSchema,
  sessionDate: IsoDateSchema,
  symbol: SymbolSchema,
  side: JevProfitabilitySideSchema,
  setup: JevProfitabilitySetupSchema,
  entryAt: UtcInstantSchema,
  flattenAt: UtcInstantSchema,
  entryPriceMicros: PositiveMicrosSchema,
  initialStopMicros: PositiveMicrosSchema,
  targetPriceMicros: PositiveMicrosSchema,
  quantityAtoms: PositiveMicrosSchema,
  modeledRewardMicros: PositiveMicrosSchema,
  modeledRiskMicros: PositiveMicrosSchema,
  regulatoryFeesMicros: UnsignedMicrosSchema,
  bars: Schema.Array(MinuteBar).check(Schema.isMinLength(1)),
})
export type ExitGeometryEpisode = typeof ExitGeometryEpisodeSchema.Type

const SlippageHundredthsBps = NonNegativeIntegerSchema.check(Schema.isLessThan(1_000_000))
const defaultSlippageHundredthsBps = Object.freeze([0, 50, 100, 200])
export const exitGeometryStudyInputVersion = 'bayn.exit-geometry-study-input.v1'
export const ExitGeometryStudyInputSchema = Schema.Struct({
  schemaVersion: Schema.Literal(exitGeometryStudyInputVersion),
  episodes: Schema.Array(ExitGeometryEpisodeSchema).check(Schema.isMinLength(1)),
  candidatePolicies: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: StrictNonEmptyStringSchema, policy: JevProfitabilityPolicySchema })),
  ),
  slippageHundredthsBps: Schema.optionalKey(Schema.Array(SlippageHundredthsBps).check(Schema.isMinLength(1))),
})

const nyDate = (ms: number) => DateTime.formatIsoDate(DateTime.makeZonedUnsafe(ms, { timeZone: 'America/New_York' }))

const prepareEpisode = (episode: ExitGeometryEpisode) => {
  const entryMs = Date.parse(episode.entryAt)
  const flattenMs = Date.parse(episode.flattenAt)
  const firstFullBarMs = Math.ceil(entryMs / minuteMs) * minuteMs
  const direction = episode.side === 'LONG' ? 1n : -1n
  const entryPriceMicros = BigInt(episode.entryPriceMicros)
  const initialStopMicros = BigInt(episode.initialStopMicros)
  const targetPriceMicros = BigInt(episode.targetPriceMicros)
  if (instrumentMarket(episode.symbol) !== MarketKind.Equity) throw new Error(`${episode.id}: expected a US equity`)
  if (
    nyDate(entryMs) !== episode.sessionDate ||
    nyDate(flattenMs) !== episode.sessionDate ||
    flattenMs <= entryMs ||
    flattenMs % minuteMs !== 0
  ) {
    throw new Error(`${episode.id}: invalid New York session or minute-aligned flatten deadline`)
  }
  if (
    direction * (entryPriceMicros - initialStopMicros) <= 0n ||
    direction * (targetPriceMicros - entryPriceMicros) <= 0n
  ) {
    throw new Error(`${episode.id}: sealed stop and target must straddle the fill in the protective direction`)
  }
  const bars = episode.bars.map((bar, index) => {
    const startMs = Date.parse(bar.startAt)
    const [open, high, low, close] = [
      BigInt(bar.openMicros),
      BigInt(bar.highMicros),
      BigInt(bar.lowMicros),
      BigInt(bar.closeMicros),
    ]
    if (startMs !== firstFullBarMs + index * minuteMs || startMs + minuteMs > flattenMs) {
      throw new Error(`${episode.id}: bars must be consecutive full post-entry minutes before flattening`)
    }
    if (low > open || low > close || high < open || high < close) {
      throw new Error(`${episode.id}: invalid OHLC for bar ${bar.startAt}`)
    }
    return { startAt: bar.startAt, startMs, open, high, low, close }
  })
  return {
    id: episode.id,
    sessionDate: episode.sessionDate,
    side: episode.side,
    setup: episode.setup,
    modeledRewardMicros: BigInt(episode.modeledRewardMicros),
    modeledRiskMicros: BigInt(episode.modeledRiskMicros),
    quantityAtoms: BigInt(episode.quantityAtoms),
    regulatoryFeesMicros: BigInt(episode.regulatoryFeesMicros),
    entryMs,
    flattenMs,
    direction,
    entryPriceMicros,
    initialStopMicros,
    targetPriceMicros,
    bars,
  }
}

type PreparedEpisode = ReturnType<typeof prepareEpisode>
type ExitReason = 'STOP' | 'TARGET' | 'MAXIMUM_HOLD' | 'SESSION_FLATTEN'

const replayExit = (episode: PreparedEpisode, policy: JevProfitabilityPolicy) => {
  const admission = evaluateCandidateAdmission(policy, episode)
  if (!admission.admitted) return { kind: 'EXCLUDED' as const, reason: admission.reason }

  const { side, direction, entryPriceMicros, initialStopMicros, targetPriceMicros } = episode
  const holdDeadlineMs = episode.entryMs + policy.maximumHoldingMinutes * minuteMs
  const timeExitReason = episode.flattenMs <= holdDeadlineMs ? 'SESSION_FLATTEN' : 'MAXIMUM_HOLD'
  // Do not peek into the OHLC of a bar that completes after the holding deadline.
  const deadlineMinuteMs = Math.floor(Math.min(episode.flattenMs, holdDeadlineMs) / minuteMs) * minuteMs
  let activeStopMicros = initialStopMicros
  let peakFavorablePriceMicros = entryPriceMicros
  for (const bar of episode.bars) {
    const exit = (reason: ExitReason, exitPriceMicros: bigint) => ({
      kind: 'EXITED' as const,
      reason,
      exitBarStartAt: bar.startAt,
      exitPriceMicros,
      activeStopMicros,
    })
    // A one-minute hold after an off-minute fill can have only the first full bar's open in scope.
    if (bar.startMs === deadlineMinuteMs) return exit(timeExitReason, bar.open)
    const favorable = side === 'LONG' ? bar.high : bar.low
    const adverse = side === 'LONG' ? bar.low : bar.high
    if (direction * (adverse - activeStopMicros) <= 0n) {
      const gapThroughStop = direction * (bar.open - activeStopMicros) < 0n
      return exit('STOP', gapThroughStop ? bar.open : activeStopMicros)
    }
    if (direction * (favorable - targetPriceMicros) >= 0n) return exit('TARGET', targetPriceMicros)
    if (bar.startMs + minuteMs === deadlineMinuteMs) return exit(timeExitReason, bar.close)

    if (direction * (favorable - peakFavorablePriceMicros) > 0n) peakFavorablePriceMicros = favorable
    activeStopMicros = computeCausalRatchetedStopMicros({
      side,
      entryPriceMicros,
      initialStopMicros,
      currentStopMicros: activeStopMicros,
      peakFavorablePriceMicros,
      policy,
    })
  }
  throw new Error(
    `${episode.id}: missing minute coverage before an exit under a ${policy.maximumHoldingMinutes}-minute hold`,
  )
}

type EpisodeExit = ReturnType<typeof replayExit>

const pnlAtSlippage = (episode: PreparedEpisode, exitPriceMicros: bigint, slippageHundredthsBps: number) => {
  const priceHaircut = (exitPriceMicros * BigInt(slippageHundredthsBps) + slippageScale - 1n) / slippageScale
  const slippedExitPriceMicros = exitPriceMicros - episode.direction * priceHaircut
  if (slippedExitPriceMicros <= 0n) throw new Error(`${episode.id}: nonpositive price under exit slippage`)
  const grossAt = (price: bigint) => {
    const numerator = episode.direction * (price - episode.entryPriceMicros) * episode.quantityAtoms
    // Floor to a micro-dollar even for a loss or a fractional-share fill.
    return numerator < 0n ? (numerator - quantityScale + 1n) / quantityScale : numerator / quantityScale
  }
  const grossPnlMicros = grossAt(exitPriceMicros)
  const afterSlippage = grossAt(slippedExitPriceMicros)
  return {
    slippedExitPriceMicros,
    grossPnlMicros,
    adverseSlippageMicros: grossPnlMicros - afterSlippage,
    regulatoryFeesMicros: episode.regulatoryFeesMicros,
    netPnlMicros: afterSlippage - episode.regulatoryFeesMicros,
  }
}

export const simulateEpisodeExit = (
  input: ExitGeometryEpisode,
  policy: JevProfitabilityPolicy,
  slippageHundredthsBps = 0,
) => {
  const episode = prepareEpisode(Schema.decodeUnknownSync(ExitGeometryEpisodeSchema, strictParseOptions)(input))
  const tier = Schema.decodeUnknownSync(SlippageHundredthsBps)(slippageHundredthsBps)
  const exit = replayExit(episode, decodeJevProfitabilityPolicy(policy))
  return exit.kind === 'EXITED' ? { ...exit, ...pnlAtSlippage(episode, exit.exitPriceMicros, tier) } : exit
}

const emptyTotals = () => ({
  admittedEpisodes: 0,
  exitCounts: { STOP: 0, TARGET: 0, MAXIMUM_HOLD: 0, SESSION_FLATTEN: 0 },
  exclusionCounts: { SETUP_EXCLUDED: 0, RR_BAND_EXCLUDED: 0, INVALID_ECONOMICS: 0 },
  grossPnlMicros: 0n,
  adverseSlippageMicros: 0n,
  regulatoryFeesMicros: 0n,
  netPnlMicros: 0n,
})

type Totals = ReturnType<typeof emptyTotals>
type StudySession = { readonly sessionDate: string; readonly episodes: readonly PreparedEpisode[] }

const summarizePerformance = (
  run: {
    readonly id: string
    readonly sessions: readonly {
      readonly sessionDate: string
      readonly outcomes: readonly { readonly episode: PreparedEpisode; readonly exit: EpisodeExit }[]
    }[]
  },
  tier: number,
) => {
  const total = emptyTotals()
  const bySession = run.sessions.map(({ sessionDate, outcomes }) => {
    const session = emptyTotals()
    for (const { episode, exit } of outcomes) {
      if (exit.kind === 'EXCLUDED') {
        session.exclusionCounts[exit.reason] += 1
        total.exclusionCounts[exit.reason] += 1
      } else {
        const pnl = pnlAtSlippage(episode, exit.exitPriceMicros, tier)
        for (const row of [session, total]) {
          row.admittedEpisodes += 1
          row.exitCounts[exit.reason] += 1
          row.grossPnlMicros += pnl.grossPnlMicros
          row.adverseSlippageMicros += pnl.adverseSlippageMicros
          row.regulatoryFeesMicros += pnl.regulatoryFeesMicros
          row.netPnlMicros += pnl.netPnlMicros
        }
      }
    }
    return { sessionDate, ...session }
  })
  return { id: run.id, total, bySession }
}

type Performance = ReturnType<typeof summarizePerformance>
type ValidationMethod = 'leaveOneSessionOut' | 'walkForward'
type TrainingObjective = 'netPnl' | 'sessionSharpe'

const trainingScore = (performance: Performance, dates: ReadonlySet<string>) => {
  let sum = 0n
  let squares = 0n
  for (const { sessionDate, netPnlMicros } of performance.bySession) {
    if (!dates.has(sessionDate)) continue
    sum += netPnlMicros
    squares += netPnlMicros * netPnlMicros
  }
  return { sum, dispersion: BigInt(dates.size) * squares - sum * sum }
}

type TrainingScore = ReturnType<typeof trainingScore>

const beatsTrainingScore = (next: TrainingScore, best: TrainingScore, objective: TrainingObjective) => {
  if (objective === 'netPnl') return next.sum > best.sum
  if (next.sum < 0n !== best.sum < 0n) return next.sum >= 0n
  // Equal fold sizes cancel the sample-variance correction. Compare signed Sharpe without division or square roots.
  const crossDiff = next.sum * next.sum * best.dispersion - best.sum * best.sum * next.dispersion
  return next.sum < 0n ? crossDiff < 0n : crossDiff > 0n
}

const summarizeValidation = (
  incumbent: Performance,
  candidates: readonly Performance[],
  method: ValidationMethod,
  objective: TrainingObjective,
) => {
  const sessionDates = incumbent.bySession.map((session) => session.sessionDate)
  let scoredFolds = 0
  let outOfSampleNet = 0n
  let incumbentNet = 0n
  const folds = incumbent.bySession.map((heldOut) => {
    const sessionDate = heldOut.sessionDate
    const trainingSessionDates = sessionDates.filter((date) =>
      method === 'walkForward' ? date < sessionDate : date !== sessionDate,
    )
    const fold = { sessionDate, trainingSessionDates, incumbentNetPnlMicros: heldOut.netPnlMicros.toString() }
    if (trainingSessionDates.length < (objective === 'sessionSharpe' ? 2 : 1)) {
      return { ...fold, status: 'INSUFFICIENT_TRAINING_SESSIONS' as const }
    }
    const dates = new Set(trainingSessionDates)
    let selection: { performance: Performance; score: TrainingScore } | undefined
    for (const performance of [incumbent, ...candidates]) {
      const score = trainingScore(performance, dates)
      if (objective === 'sessionSharpe' && score.dispersion === 0n) continue
      if (selection === undefined || beatsTrainingScore(score, selection.score, objective))
        selection = { performance, score }
    }
    if (selection === undefined) return { ...fold, status: 'UNDEFINED_TRAINING_SHARPE' as const }
    const heldOutSelected = selection.performance.bySession.find((session) => session.sessionDate === sessionDate)
    if (heldOutSelected === undefined) throw new Error(`Missing held-out policy result for ${sessionDate}`)
    scoredFolds += 1
    outOfSampleNet += heldOutSelected.netPnlMicros
    incumbentNet += heldOut.netPnlMicros
    return {
      ...fold,
      status: 'SCORED' as const,
      selectedPolicyId: selection.performance.id,
      trainingNetPnlMicros: selection.score.sum.toString(),
      outOfSampleNetPnlMicros: heldOutSelected.netPnlMicros.toString(),
    }
  })
  return {
    scoredFolds,
    scoredFoldsNetPnlMicros: scoredFolds === 0 ? null : outOfSampleNet.toString(),
    scoredFoldsIncumbentNetPnlMicros: scoredFolds === 0 ? null : incumbentNet.toString(),
    scoredFoldsDeltaMicros: scoredFolds === 0 ? null : (outOfSampleNet - incumbentNet).toString(),
    folds,
  }
}

const serializeTotals = (totals: Totals) => ({
  ...totals,
  grossPnlMicros: totals.grossPnlMicros.toString(),
  adverseSlippageMicros: totals.adverseSlippageMicros.toString(),
  regulatoryFeesMicros: totals.regulatoryFeesMicros.toString(),
  netPnlMicros: totals.netPnlMicros.toString(),
})

const sortById = (left: { readonly id: string }, right: { readonly id: string }) =>
  left.id < right.id ? -1 : left.id > right.id ? 1 : 0

const requireUnique = (values: readonly (string | number)[], label: string) => {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label} in exit geometry study`)
}

export const evaluateExitGeometryStudy = (input: unknown) => {
  const decoded = Schema.decodeUnknownSync(ExitGeometryStudyInputSchema, strictParseOptions)(input)
  const episodes = [...decoded.episodes].sort(sortById)
  const incumbent = jevProfitabilityPolicyPresets.incumbent
  const defaults = jevProfitabilityPolicyPresets
  const candidates = [...(decoded.candidatePolicies ?? [defaults.hold45, defaults.hold45Filtered, defaults.hold60])]
    .sort(sortById)
    .map(({ id, policy }) => describeJevProfitabilityPolicy(id, policy))
  const policies = [incumbent, ...candidates]
  const tiers = [...(decoded.slippageHundredthsBps ?? defaultSlippageHundredthsBps)].sort((left, right) => left - right)
  requireUnique(
    episodes.map(({ id }) => id),
    'episode ID',
  )
  requireUnique(
    policies.map(({ id }) => id),
    'policy ID',
  )
  requireUnique(tiers, 'slippage tier')

  const grouped = Map.groupBy(episodes.map(prepareEpisode), (episode) => episode.sessionDate)
  const sessions: StudySession[] = [...grouped]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([sessionDate, episodes]) => ({ sessionDate, episodes }))
  const run = ({ id, policy }: (typeof policies)[number]) => ({
    id,
    sessions: sessions.map(({ sessionDate, episodes }) => ({
      sessionDate,
      outcomes: episodes.map((episode) => ({ episode, exit: replayExit(episode, policy) })),
    })),
  })
  const incumbentRun = run(incumbent)
  const candidateRuns = candidates.map(run)
  const report = {
    schemaVersion: 'bayn.exit-geometry-study-report.v1' as const,
    inputHash: Result.getOrThrow(
      canonicalHashV1Result({ schemaVersion: decoded.schemaVersion, episodes, policies, tiers }),
    ),
    incumbentPolicyId: incumbent.id,
    policies,
    episodeCount: episodes.length,
    sessionCount: sessions.length,
    methodology: {
      prices:
        'Entry fill and initial bracket are fixed. Skip the partial entry minute. Check active stop before target, fill a gapped stop at the adverse open and a target at its sealed price. Update protection on the equity tick grid for the next bar only.',
      time: 'Use the last minute boundary at or before the elapsed hold deadline or supplied session flatten deadline, whichever is earlier. Use the preceding full bar close, or the first post-entry open if there is no earlier full bar.',
      costs:
        'Hold the supplied observed regulatory fees fixed per admitted episode. Apply adverse slippage to the simulated exit only. Floor P&L to a micro-dollar. This is not a broker fill or portfolio execution model.',
      admission:
        'Use the supplied modeled entry reward and risk, not the realized exit. Excluded episodes contribute no P&L or fees and are not replaced.',
      selection:
        'Fit on whole training sessions, including zero P&L for sessions with no admitted episodes. Ties favor the incumbent, then policy ID. Zero-variance training Sharpe is undefined. LOSO can train on later sessions; walk-forward cannot.',
    },
    slippageTiers: tiers.map((tier) => {
      const baseline = summarizePerformance(incumbentRun, tier)
      const comparisons = candidateRuns.map((candidate) => summarizePerformance(candidate, tier))
      return {
        slippageHundredthsBps: tier,
        policies: [baseline, ...comparisons].map(({ id, total, bySession }) => ({
          id,
          total: serializeTotals(total),
          netDeltaVsIncumbentMicros: (total.netPnlMicros - baseline.total.netPnlMicros).toString(),
          bySession: bySession.map((session) => ({ sessionDate: session.sessionDate, ...serializeTotals(session) })),
        })),
        leaveOneSessionOut: {
          netPnl: summarizeValidation(baseline, comparisons, 'leaveOneSessionOut', 'netPnl'),
          sessionSharpe: summarizeValidation(baseline, comparisons, 'leaveOneSessionOut', 'sessionSharpe'),
        },
        walkForward: {
          netPnl: summarizeValidation(baseline, comparisons, 'walkForward', 'netPnl'),
          sessionSharpe: summarizeValidation(baseline, comparisons, 'walkForward', 'sessionSharpe'),
        },
      }
    }),
  }
  return { ...report, receiptHash: Result.getOrThrow(canonicalHashV1Result(report)) }
}

export type ExitGeometryStudyReport = ReturnType<typeof evaluateExitGeometryStudy>
