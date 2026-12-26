import { Result } from 'effect'
import { canonicalHashV1Result } from '../hash'
import {
  notionalMicrosToUsd,
  scaleNotionalMicrosHalfToEvenToCents,
  type XenonPlannedEnterOrder as Order,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError, prepareJevRequest } from './contract'
import { OvernightCrossMarketStatus, type OvernightCrossMarketEvaluation } from './cross-asset-alpha-signal'
import {
  decodeV59JevResponse,
  lintV59XenonJevRequest,
  mapXenonTagToSemantics,
  V59_RED_FLAG_NOUL_KEYS,
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES as names,
  type V59XenonJevRequest as Request,
  type V59XenonJevResponse as Response,
} from './v59-xenon-jev-questions'

const support = 'xenon_opening_support'
const questions = {
  direction: {
    question: 'Do the completed opening candles in `chart` hold the move in the direction of the `candidate` arrow?',
    true: 'Opening bodies extend the move and hold beyond the opening print.',
    false: 'The move depends on the overnight gap or has already faded.',
  },
  hedge: {
    question:
      'Does the opening tape in `chart` leave room for the `candidate` hedge to stay inside its protective stop?',
    true: 'Opening candles trade continuously with a clear buffer to the crimson stop.',
    false: 'Price gaps through the stop or recent ranges span the stop buffer.',
  },
  pair: {
    question:
      'Do completed opening candles in `chart` show a turn back toward session VWAP in the `candidate` direction?',
    true: 'An opening extension stalls and bodies turn back toward the amber curve.',
    false: 'Bodies extend away from the amber curve or the proposed turn has already crossed it.',
  },
}
const policy = {
  version: 'bayn.jev.v60.opening.observe.v1',
  model: V59_XENON_JEV_MODEL,
  support,
  questions,
  no: 300_000,
  yes: 700_000,
  exhaustion: 650_000,
  lowerTail: 350_000,
  hedge: 'REDUCE_ABSOLUTE_NET_USD',
  pair: 'RANK_BY_EXCURSION_REQUIRE_MEAN_YES',
} as const
export const openingAdmissionPolicyHash = Result.getOrThrow(canonicalHashV1Result(policy))

const roleOf = ({ state }: Request) =>
  state.candidate.basketRole === 'COUNTER_HEDGE'
    ? 'hedge'
    : state.candidate.basketRole === 'NEUTRAL_PAIR_LEG'
      ? 'pair'
      : 'direction'

export function buildOpeningAdmissionRequest(source: Request) {
  const { question, ...criteria } = questions[roleOf(source)]
  const { [names.catalystConfirmed]: catalyst, ...rest } = source.questions
  if (source.state.candidate.sessionWindow !== 'MARKET_OPEN' || catalyst?.type !== 'noul' || support in rest)
    return Result.fail(new JevContractError({ message: 'Expected the opening control question set' }))
  const request: Request = {
    ...source,
    questions: {
      ...rest,
      [support]: {
        type: 'noul',
        instructions: { question, inspect: ['`chart`', '`candidate`'] },
        criteria,
      },
    },
  }
  const issues = lintV59XenonJevRequest(request)
  if (issues.length > 0)
    return Result.fail(new JevContractError({ message: 'Invalid opening question set', cause: issues }))
  return prepareJevRequest(request).pipe(Result.map(({ requestHash }) => ({ request, requestHash })))
}

type Leg = { readonly order: Order; readonly request: Request }
type Receipt = { readonly requestHash: string; readonly responseHash: string; readonly response: unknown }
type Variant = 'opening' | 'roles' | 'rolesWithCatalyst' | 'rolesWithAllTails'
const micros = (x: number) => Math.round(x * 1_000_000)

function assess({ answers }: Response, role: keyof typeof questions, variant: Variant) {
  const noul = (name: string) => {
    const a = answers[name]
    return a?.type === 'noul' ? micros(a.noul) : NaN
  }
  const tail = (name: string) => {
    const a = answers[name]
    return a?.type === 'score' ? micros(a.probabilities['0']!) + micros(a.probabilities['1']!) : NaN
  }
  const redFlag = Math.max(...V59_RED_FLAG_NOUL_KEYS.map(noul))
  const chart = noul(names.chartIdentifiable)
  const regime = answers[names.tapeRegime]
  const exhaustion = regime?.type === 'choice' ? micros(regime.probabilities['climactic_exhaustion']!) : NaN
  const conviction = tail(names.directionalConviction)
  const tape = Math.max(tail(names.corridorClarity), tail(names.tapeQuality))
  const thesis = noul(variant === 'opening' ? support : names.catalystConfirmed)
  const excursion = noul(names.favorableExcursion)
  if (![chart, redFlag, exhaustion, conviction, tape, thesis, excursion].every(Number.isFinite)) return null
  const veto = () => {
    if (redFlag >= policy.yes) return 'RED_FLAG_VETO'
    if (chart <= policy.no) return 'UNREADABLE_CHART'
    if (chart >= policy.yes && exhaustion >= policy.exhaustion) return 'REGIME_EXHAUSTION'
    if (tape >= policy.lowerTail) return 'TAPE_OR_CORRIDOR_RISK'
    if ((role === 'direction' || variant === 'rolesWithAllTails') && conviction >= policy.lowerTail)
      return 'LOW_CONVICTION'
    if (variant === 'opening' && thesis < policy.yes) return 'OPENING_UNCONFIRMED'
    if (variant === 'rolesWithCatalyst' && thesis < policy.yes) return 'CATALYST_UNCONFIRMED'
    if (role === 'direction' && excursion < policy.yes) return 'DIRECTION_UNCONFIRMED'
    if (role === 'pair' && excursion <= policy.no) return 'PAIR_LEG_UNSUPPORTED'
    return null
  }
  return { role, excursion, thesis, conviction, tape, redFlag, chart, exhaustion, reason: veto() }
}

type Observation = NonNullable<ReturnType<typeof assess>>
type Decision = { symbol: string; requestHash: string; reason: string | null; evidence: Observation | null }

function select(orders: readonly Order[], decisions: Decision[]) {
  const reasons = new Map(decisions.map((d) => [d.symbol, d]))
  const passed = orders.filter((o) => reasons.get(o.symbol)?.reason == null)
  const reject = (reason: string) => {
    for (const d of decisions) d.reason ??= reason
  }
  if (orders.every((o) => o.tag.startsWith('F3_W1A_'))) {
    const value = (o: Order) => reasons.get(o.symbol)?.evidence?.excursion ?? 0
    const rank = (side: Order['side']) =>
      passed.filter((o) => o.side === side).sort((a, b) => value(b) - value(a) || (a.symbol < b.symbol ? -1 : 1))
    const longs = rank('LONG')
    const shorts = rank('SHORT')
    const paired = new Set<string>()
    for (const [i, long] of longs.entries()) {
      const short = shorts[i]
      if (short === undefined || value(long) + value(short) < 2 * policy.yes) break
      paired.add(long.symbol)
      paired.add(short.symbol)
    }
    for (const d of decisions) if (!paired.has(d.symbol)) d.reason ??= 'NO_SUPPORTED_PAIR'
    return null
  }
  const hedge = passed.find((o) => o.tag === 'F1_MEGA_HEDGE')
  const directions = passed.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
  if (
    hedge === undefined ||
    directions.length === 0 ||
    directions.some((o) => o.side === hedge.side) ||
    passed.length !== directions.length + 1
  ) {
    reject('NO_OPPOSING_HEDGE_BASKET')
    return null
  }
  const plannedMicros = orders.reduce((sum, o) => sum + (o.tag === 'F1_MEGA_HEDGE' ? 0n : o.notionalMicros), 0n)
  const beforeMicros = directions.reduce((sum, o) => sum + o.notionalMicros, 0n)
  const scaledMicros =
    reasons.has(hedge.symbol) && plannedMicros > 0n
      ? scaleNotionalMicrosHalfToEvenToCents(hedge.notionalMicros, beforeMicros, plannedMicros)
      : hedge.notionalMicros
  const afterMicros = beforeMicros >= scaledMicros ? beforeMicros - scaledMicros : scaledMicros - beforeMicros
  if (!(afterMicros < beforeMicros)) reject('NO_NET_RISK_REDUCTION')
  return {
    beforeUsd: notionalMicrosToUsd(beforeMicros),
    afterUsd: notionalMicrosToUsd(afterMicros),
    hedgeUsd: notionalMicrosToUsd(scaledMicros),
  }
}

function evaluate(legs: readonly Leg[], receipts: readonly Receipt[], filled: readonly Order[], variant: Variant) {
  const orders = [...legs.map((l) => l.order), ...filled]
  const valid =
    orders.length > 0 &&
    new Set(orders.map((o) => o.symbol)).size === orders.length &&
    orders.every(
      (o) =>
        o.notionalMicros > 0n &&
        Number.isFinite(o.notionalUsd) &&
        o.notionalUsd > 0 &&
        (orders[0]!.tag.startsWith('F1_')
          ? ['F1_DIR_SEMI', 'F1_DIR_ETF', 'F1_MEGA_HEDGE'].includes(o.tag)
          : o.tag === (o.side === 'LONG' ? 'F3_W1A_L' : 'F3_W1A_S')),
    )
  const missingPairReceipt = filled.length > 0 && orders[0]!.tag.startsWith('F3_')
  const decisions = legs.map(({ order, request: source }): Decision => {
    const { symbol } = order
    const missing = (reason: string, requestHash = ''): Decision => {
      return { symbol, requestHash, reason, evidence: null }
    }
    const semantics = mapXenonTagToSemantics(order.tag)
    if (
      !valid ||
      Result.isFailure(semantics) ||
      source.state.symbol !== symbol ||
      source.state.candidate.direction !== order.side ||
      source.state.candidate.sessionWindow !== 'MARKET_OPEN' ||
      source.state.candidate.basketRole !== semantics.success.basketRole ||
      source.state.candidate.sleeveFamily !== semantics.success.sleeveFamily
    )
      return missing('INVALID_OPENING_PLAN')
    const prepared =
      variant === 'opening'
        ? buildOpeningAdmissionRequest(source)
        : prepareJevRequest(source).pipe(Result.map(({ requestHash }) => ({ request: source, requestHash })))
    if (Result.isFailure(prepared)) return missing('INVALID_REQUEST')
    const { request, requestHash } = prepared.success
    const matches = receipts.filter((r) => r.requestHash === requestHash)
    if (matches.length !== 1) return missing(matches.length > 0 ? 'DUPLICATE_RECEIPT' : 'MISSING_RECEIPT', requestHash)
    const { response, responseHash } = matches[0]!
    const hash = canonicalHashV1Result(response)
    if (Result.isFailure(hash) || hash.success !== responseHash) return missing('INVALID_RECEIPT', requestHash)
    const decoded = decodeV59JevResponse(request, response)
    const evidence = Result.isFailure(decoded) ? null : assess(decoded.success, roleOf(request), variant)
    if (evidence === null) return missing('INVALID_RESPONSE', requestHash)
    return { symbol, requestHash, reason: evidence.reason, evidence }
  })
  const unknown = missingPairReceipt || decisions.length === 0 || decisions.some((d) => d.evidence === null)
  if (unknown)
    for (const d of decisions) d.reason ??= missingPairReceipt ? 'MISSING_FILLED_PAIR_RECEIPT' : 'INCOMPLETE_BASKET'
  const exposure = unknown ? null : select(orders, decisions)
  const policyHash =
    variant === 'opening' ? openingAdmissionPolicyHash : Result.getOrThrow(canonicalHashV1Result({ policy, variant }))
  const status = unknown ? ('UNKNOWN' as const) : ('OBSERVED' as const)
  return {
    variant,
    policyHash,
    status,
    decisions,
    exposure,
    symbols: unknown ? [] : decisions.filter((d) => d.reason === null).map((d) => d.symbol),
  }
}

export const evaluateOpeningAdmission = (
  legs: readonly Leg[],
  receipts: readonly Receipt[],
  filled: readonly Order[] = [],
) => evaluate(legs, receipts, filled, 'opening')

export const calibrateOpeningRoles = (
  legs: readonly Leg[],
  receipts: readonly Receipt[],
  variant: Exclude<Variant, 'opening'>,
) => evaluate(legs, receipts, [], variant)

export const crossMarketQuestion = 'xenon_overnight_transmission_confirmed' as const

export interface OvernightTransmissionPromptState {
  readonly posture: 'ALIGNED' | 'NEUTRAL' | 'HEADWIND' | 'UNOBSERVABLE'
  readonly signalStrength: 'NONE' | 'MODERATE' | 'STRONG'
  readonly peerCoverage: 'COMPLETE' | 'UNOBSERVABLE'
}

const crossMarketQuestions = {
  headwind: {
    question:
      'Does the opening tape in `chart` decisively overcome the opposing `overnightTransmission` headwind for `candidate`?',
    true: 'Forceful opening bodies advance cleanly along the arrow despite the opposing overseas backdrop.',
    false: 'Opening candles hesitate, print adverse rejection wicks, yield to the opposing overseas backdrop.',
  },
  default: {
    question:
      'Does the opening tape in `chart` confirm directional continuation matching `candidate` given `overnightTransmission`?',
    true: 'Opening bodies hold steady directional continuation supporting the intended arrow.',
    false: 'Opening candles stall sideways, print opposing rejection wicks, fade into chop.',
  },
} as const

export const crossMarketOpeningPolicy = Object.freeze({
  version: 'bayn.jev.v60.opening.cross-market.observe.v1',
  mode: 'shadow' as const,
  grantsLiveCapitalAuthority: false as const,
  requiresGenuineJevEvidence: true as const,
  model: V59_XENON_JEV_MODEL,
  support,
  question: crossMarketQuestion,
  questions: crossMarketQuestions,
  no: policy.no,
  yes: policy.yes,
  exhaustion: policy.exhaustion,
  lowerTail: policy.lowerTail,
  hedge: policy.hedge,
  pair: policy.pair,
})
export const crossMarketOpeningPolicyHash = Result.getOrThrow(canonicalHashV1Result(crossMarketOpeningPolicy))

export type CrossMarketOpeningRequest = Omit<Request, 'state'> & {
  readonly state: Request['state'] & { readonly overnightTransmission: OvernightTransmissionPromptState }
}

export const toOvernightTransmissionPromptState = (
  evaluation: OvernightCrossMarketEvaluation,
): Result.Result<OvernightTransmissionPromptState, JevContractError> => {
  if (
    evaluation.status === OvernightCrossMarketStatus.CausalityViolationFutureForeignClose ||
    evaluation.status === OvernightCrossMarketStatus.InvalidInput
  ) {
    return Result.fail(
      new JevContractError({
        message: `Refusing to pass invalid or non-causal overnight cross-market evidence to Jev: ${evaluation.status}`,
      }),
    )
  }
  if (
    evaluation.status === OvernightCrossMarketStatus.UnobservableForeignHoliday ||
    evaluation.status === OvernightCrossMarketStatus.UnobservableMissingUsOpen0930 ||
    evaluation.status === OvernightCrossMarketStatus.StaleForeignSession
  ) {
    return Result.succeed({ posture: 'UNOBSERVABLE', signalStrength: 'NONE', peerCoverage: 'UNOBSERVABLE' })
  }
  const absSigned =
    evaluation.signedTransmissionBpsTrunc === null
      ? 0n
      : BigInt(evaluation.signedTransmissionBpsTrunc) < 0n
        ? -BigInt(evaluation.signedTransmissionBpsTrunc)
        : BigInt(evaluation.signedTransmissionBpsTrunc)
  const signalStrength: OvernightTransmissionPromptState['signalStrength'] =
    absSigned >= 150n ? 'STRONG' : absSigned >= 50n ? 'MODERATE' : 'NONE'
  const posture: OvernightTransmissionPromptState['posture'] =
    evaluation.status === OvernightCrossMarketStatus.Aligned
      ? 'ALIGNED'
      : evaluation.status === OvernightCrossMarketStatus.Headwind
        ? 'HEADWIND'
        : 'NEUTRAL'
  return Result.succeed({ posture, signalStrength, peerCoverage: 'COMPLETE' })
}

export function buildCrossMarketOpeningRequest(source: Request, overnight: OvernightCrossMarketEvaluation) {
  return Result.gen(function* () {
    const overnightTransmission = yield* toOvernightTransmissionPromptState(overnight)
    const { request: base } = yield* buildOpeningAdmissionRequest(source)
    const { question, ...criteria } =
      overnightTransmission.posture === 'HEADWIND' ? crossMarketQuestions.headwind : crossMarketQuestions.default
    const request: CrossMarketOpeningRequest = {
      ...base,
      state: { ...base.state, overnightTransmission },
      questions: {
        ...base.questions,
        [crossMarketQuestion]: {
          type: 'noul',
          instructions: { question, inspect: ['`chart`', '`candidate`', '`overnightTransmission`'] },
          criteria,
        },
      },
    }
    const issues = lintV59XenonJevRequest(request)
    if (issues.length > 0) {
      return yield* Result.fail(
        new JevContractError({ message: 'Invalid cross-market opening question set', cause: issues }),
      )
    }
    const { requestHash } = yield* prepareJevRequest(request)
    return { request, requestHash }
  })
}

export type CrossMarketOpeningLeg = {
  readonly order: Order
  readonly request: Request
  readonly overnight: OvernightCrossMarketEvaluation
}

export function evaluateCrossMarketOpeningAdmission(
  legs: readonly CrossMarketOpeningLeg[],
  receipts: readonly Receipt[],
  filled: readonly Order[] = [],
) {
  const orders = [...legs.map((l) => l.order), ...filled]
  const valid =
    orders.length > 0 &&
    new Set(orders.map((o) => o.symbol)).size === orders.length &&
    orders.every(
      (o) =>
        o.notionalMicros > 0n &&
        Number.isFinite(o.notionalUsd) &&
        o.notionalUsd > 0 &&
        (orders[0]!.tag.startsWith('F1_')
          ? ['F1_DIR_SEMI', 'F1_DIR_ETF', 'F1_MEGA_HEDGE'].includes(o.tag)
          : o.tag === (o.side === 'LONG' ? 'F3_W1A_L' : 'F3_W1A_S')),
    )
  const missingPairReceipt = filled.length > 0 && orders[0]!.tag.startsWith('F3_')
  const decisions = legs.map(({ order, request: source, overnight }): Decision => {
    const { symbol } = order
    const missing = (reason: string, requestHash = ''): Decision => ({
      symbol,
      requestHash,
      reason,
      evidence: null,
    })
    if (
      overnight.status === OvernightCrossMarketStatus.CausalityViolationFutureForeignClose ||
      overnight.status === OvernightCrossMarketStatus.InvalidInput
    ) {
      return missing('CAUSALITY_VIOLATION')
    }
    const semantics = mapXenonTagToSemantics(order.tag)
    if (
      !valid ||
      Result.isFailure(semantics) ||
      source.state.symbol !== symbol ||
      source.state.candidate.direction !== order.side ||
      source.state.candidate.sessionWindow !== 'MARKET_OPEN' ||
      source.state.candidate.basketRole !== semantics.success.basketRole ||
      source.state.candidate.sleeveFamily !== semantics.success.sleeveFamily
    ) {
      return missing('INVALID_OPENING_PLAN')
    }
    const prepared = buildCrossMarketOpeningRequest(source, overnight)
    if (Result.isFailure(prepared)) return missing('INVALID_REQUEST')
    const { request, requestHash } = prepared.success
    const matches = receipts.filter((r) => r.requestHash === requestHash)
    if (matches.length !== 1) return missing(matches.length > 0 ? 'DUPLICATE_RECEIPT' : 'MISSING_RECEIPT', requestHash)
    const { response, responseHash } = matches[0]!
    const hash = canonicalHashV1Result(response)
    if (Result.isFailure(hash) || hash.success !== responseHash) return missing('INVALID_RECEIPT', requestHash)
    const decoded = decodeV59JevResponse(request as unknown as Request, response)
    if (Result.isFailure(decoded)) return missing('INVALID_RESPONSE', requestHash)
    const role = roleOf(request as unknown as Request)
    const evidence = assess(decoded.success, role, 'opening')
    const cmAnswer = decoded.success.answers[crossMarketQuestion]
    const cmMicros = cmAnswer?.type === 'noul' ? micros(cmAnswer.noul) : NaN
    if (evidence === null || !Number.isFinite(cmMicros)) return missing('INVALID_RESPONSE', requestHash)
    let reason = evidence.reason
    if (reason === null) {
      if (overnight.status === OvernightCrossMarketStatus.Headwind && role === 'direction' && cmMicros < policy.yes) {
        reason = 'OVERNIGHT_HEADWIND_UNCONFIRMED_BY_JEV'
      } else if (
        (overnight.status === OvernightCrossMarketStatus.Aligned ||
          overnight.status === OvernightCrossMarketStatus.Neutral) &&
        cmMicros <= policy.no
      ) {
        reason = 'OVERNIGHT_TRANSMISSION_REJECTED_BY_JEV'
      }
    }
    return { symbol, requestHash, reason, evidence }
  })
  const unknown = missingPairReceipt || decisions.length === 0 || decisions.some((d) => d.evidence === null)
  if (unknown) {
    for (const d of decisions) d.reason ??= missingPairReceipt ? 'MISSING_FILLED_PAIR_RECEIPT' : 'INCOMPLETE_BASKET'
  }
  const exposure = unknown ? null : select(orders, decisions)
  const status = unknown ? ('UNKNOWN' as const) : ('OBSERVED' as const)
  return {
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    requiresGenuineJevEvidence: true as const,
    policyHash: crossMarketOpeningPolicyHash,
    status,
    decisions,
    exposure,
    symbols: unknown ? [] : decisions.filter((d) => d.reason === null).map((d) => d.symbol),
  }
}
