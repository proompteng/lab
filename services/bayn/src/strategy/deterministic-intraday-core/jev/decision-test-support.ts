import { Result } from 'effect'
import { sha256 } from '../../../hash'
import { makeNativeChartEvidence } from '../../../jev/chart-evidence'
import { jevModel, type JevRequest, type JevResponse } from '../../../jev/contract'
import type { IntradayQuoteRow } from '../../../market-data/intraday/rows'
import { EquityCutFeed } from '../../../market-data/sip/provenance'
import { intradaySourceTopics } from '../../intraday-market'
import { history, panel } from '../core-test-support'
import {
  intradaySleeveRisk,
  replayIntradayCore,
  screenIntradayCandidate,
  type EntryEvidence,
  type IntradayAccount,
} from '../index'

const calendar = {
  date: '2026-11-27',
  regularOpenAt: '2026-11-27T14:30:00.000Z',
  regularCloseAt: '2026-11-27T18:00:00.000Z',
  sessionOpenAt: '2026-11-27T13:00:00.000Z',
  sessionCloseAt: '2026-11-27T22:00:00.000Z',
}
export const checkpoint = (decisionMinute = 14, sign = 1, names = 1) => {
  const today = panel(210, sign, names)
  const { candidates, streams } = replayIntradayCore(today, history, decisionMinute)
  const at = (delta: number) =>
    new Date(Date.parse(calendar.regularOpenAt) + (decisionMinute + 1) * 60_000 + delta).toISOString()
  const account: IntradayAccount = {
    session: today.session,
    decisionMinute,
    availableSlots: 5,
    grossCapBps: 10_000,
    streams,
    exposure: [],
    reservedSymbols: [],
  }
  const quotes = new Map<string, IntradayQuoteRow>()
  const universe = sha256(
    candidates
      .map((c) => c.symbol)
      .concat('QQQ')
      .join(','),
  )
  for (const { symbol, entryPriceMicros } of [...candidates, { symbol: 'QQQ', entryPriceMicros: 99_900_000n }]) {
    quotes.set(symbol, {
      provider: 'alpaca',
      symbol,
      feed: 'iex',
      market_session: 'regular',
      delay_class: 'real_time_exchange_only',
      event_at: at(0),
      ingested_at: at(1),
      universe_id: 'intraday-fixture',
      universe_symbol_hash: universe,
      source_topic: intradaySourceTopics.quotes,
      source_partition: 0,
      source_offset: '1',
      schema_version: 1,
      bid_price: Number(entryPriceMicros - 10_000n) / 1_000_000,
      ask_price: Number(entryPriceMicros + 10_000n) / 1_000_000,
      bid_size: 100,
      ask_size: 100,
    })
  }
  const evidence: EntryEvidence = {
    calendar,
    observedAt: at(2),
    quotes,
    obstructionBySlot: new Map(candidates.map((c) => [c.slot, null])),
    policy: {
      schemaVersion: 'bayn.jev-spread-gate-policy.v1',
      feed: EquityCutFeed.Iex,
      maximumSpreadBps: 5,
      maximumHalfSpreadToTargetRatioBps: 1_000,
      minimumDisplayedSize: 10,
      maximumQuoteAgeMs: 1_000,
    },
    spy: [
      { symbol: 'SPY', barStartAt: at(-360_000), closePriceMicros: '500000000' },
      { symbol: 'SPY', barStartAt: at(-60_000), closePriceMicros: '500000000' },
    ],
  }
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AMD',
      windowEndAt: at(0),
      bars: today.one['AMD']!.slice(0, decisionMinute + 1).map((b, i) => ({
        open: b!.open,
        high: b!.high,
        low: b!.low,
        close: b!.close,
        volume: b!.volume,
        minuteBeforeWindowEnd: decisionMinute + 1 - i,
      })),
    }),
  )
  const screened = candidates.map((c) => screenIntradayCandidate(c, evidence)!)
  return { candidates, account, evidence, screened, chart, budgetMs: 500, risk: intradaySleeveRisk([], today.session) }
}

interface Judgment {
  intact: number
  cleanliness: number
  conviction: number
  risk: number
  riskConfidence: number
  regime: 'clean_trend_continuation' | 'leader_catchup_break' | 'choppy_whipsaw' | 'exhaustion_reversal'
  regimeConfidence: number
}

export const clean: Judgment = {
  intact: 1,
  cleanliness: 4,
  conviction: 4,
  risk: 0,
  riskConfidence: 1,
  regime: 'clean_trend_continuation',
  regimeConfidence: 1,
}
export const weak: Judgment = {
  intact: 0.31,
  cleanliness: 0,
  conviction: 0,
  risk: 4,
  riskConfidence: 0.69,
  regime: 'choppy_whipsaw',
  regimeConfidence: 1,
}
export const neutral: Judgment = {
  intact: 0.5,
  cleanliness: 2,
  conviction: 2,
  risk: 2,
  riskConfidence: 1,
  regime: 'choppy_whipsaw',
  regimeConfidence: 0.25,
}

export const response = (request: JevRequest, assessment: (label: string) => Partial<Judgment>): JevResponse => {
  const answers: Record<string, JevResponse['answers'][string]> = {}
  for (const [id, q] of Object.entries(request.questions)) {
    const j = { ...neutral, ...assessment(id.slice(0, 1)) }
    switch (q.type) {
      case 'noul':
        answers[id] = { type: 'noul', noul: j.intact }
        break
      case 'choice':
        answers[id] = {
          type: 'choice',
          choice: j.regime,
          confidence: j.regimeConfidence,
          probabilities: Object.fromEntries(
            Object.keys(q.criteria).map((label) => [
              label,
              label === j.regime ? j.regimeConfidence : (1 - j.regimeConfidence) / 3,
            ]),
          ),
        }
        break
      case 'score': {
        const score = id.endsWith('cleanliness') ? j.cleanliness : id.endsWith('conviction') ? j.conviction : j.risk
        answers[id] = {
          type: 'score',
          score,
          confidence: id.endsWith('risk') ? j.riskConfidence : 1,
          probabilities: Object.fromEntries(q.criteria.map((_, i) => [i, Math.max(0, 1 - Math.abs(i - score))])),
          legend: Object.fromEntries(q.criteria.map((c, i) => [i, c])),
        }
        break
      }
      default:
        throw new Error('Unexpected question type')
    }
  }
  return { model: jevModel, answers, usage: { input_tokens: 0, output_tokens: 0 } }
}
