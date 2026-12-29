import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { freezeEvidence } from '../immutable-evidence'
import { prepareEntryInferenceInput, type EntryInferenceInput } from './entry-inference-input'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  withObservedWebullBar,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

const populated = () =>
  makeObservedEntryFixture({
    attachTechnicalSymbol: 'AMD',
    patchCut: withObservedWebullBar({
      symbol: 'AMD',
      open: '100',
      high: '102',
      low: '99',
      close: '101.50',
      volume: '25000',
    }),
  })

const expectRejected = (input: EntryInferenceInput, label: string) => {
  expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(input)), label).toBe(true)
  expect(Result.isFailure(prepareEntryInferenceInput(input)), label).toBe(true)
}

describe('observed V60 entry evidence', () => {
  test('checks the actual IEX minute for both Webull comparisons, including paired absence', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated().owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    const { featureInputs } = built.context
    expect(featureInputs.marketContext).toMatchObject({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
    })
    for (const patch of [
      { webullCloseVsIex: 'ALIGNED' },
      { webullBarAgreement: 'OPPOSES' },
      { webullCloseVsIex: 'UNAVAILABLE', webullBarAgreement: 'UNAVAILABLE' },
    ] as const) {
      const marketContext = { ...featureInputs.marketContext!, ...patch }
      const xenonCandidate = { ...built.context, featureInputs: { ...featureInputs, marketContext } }
      expectRejected({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }, JSON.stringify(patch))
    }
  })

  test('rejects every incorrect tape literal at both direct build and native ingress', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated().owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    const { featureInputs } = built.context
    const tape = featureInputs.tapeContext!
    expect(Object.keys(tape)).toHaveLength(6)
    for (const [field, value] of Object.entries(tape)) {
      expect(value).not.toBe('UNAVAILABLE')
      const tapeContext = { ...tape, [field]: 'UNAVAILABLE' }
      const xenonCandidate = { ...built.context, featureInputs: { ...featureInputs, tapeContext } }
      expectRejected(freezeEvidence({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }), field)
    }
  })

  test('missing fact families do not silently turn into defaults', () => {
    const { entryInput, built } = buildObservedCandidateRequest(populated().owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const { input } = entryInput
    for (const field of ['marketContext', 'tapeContext', 'peerContext', 'observedMarket'] as const) {
      const featureInputs = { ...built.context.featureInputs }
      delete featureInputs[field]
      const xenonCandidate = { ...built.context, featureInputs }
      expectRejected({ ...input, numericalState: { ...input.numericalState, xenonCandidate } }, field)
    }
  })

  test('matches real chart slots, horizon coverage, timing and numerical evidence even across gaps', () => {
    const fixture = makeObservedEntryFixture({
      filterBars: (bar) =>
        bar.symbol !== 'AMD' || ![xenonTestSession.at(165), xenonTestSession.at(166)].includes(bar.eventAt),
    })
    const { entryInput, built } = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    expect(built.context.featureInputs.observedMarket?.minuteBars).toBe('GAPS')
    expect(built.context.featureInputs.tapeContext?.fifteenMinuteVsPriorShareVolume).toBe('UNAVAILABLE')
    const { input } = entryInput
    expect(Result.isSuccess(prepareEntryInferenceInput(structuredClone(input)))).toBe(true)
    const state = input.numericalState
    const candidate = state['candidate'] as Record<string, unknown>
    const window = candidate['priceWindow'] as Record<string, unknown>
    expect(window['observedBarCount']).toBe(28)
    const prices = (patch: Record<string, unknown>) => ({ priceWindow: { ...window, ...patch } })
    for (const patch of [
      prices({ observedBarCount: 30, missingMinuteAt: [] }),
      prices({ missingMinuteAt: [xenonTestSession.at(162), xenonTestSession.at(163)] }),
      prices({ referenceAt: xenonTestSession.at(152) }),
      prices({ rangeHigh: 110 }),
      { returnsBps: { '1': -10, '5': -10, '15': -10, '30': -10 } },
      { minuteLogReturnVolatilityBps: 500 },
      { latestTrade: null },
      { quote: null },
    ]) {
      const changed = { ...input, numericalState: { ...state, candidate: { ...candidate, ...patch } } }
      expectRejected(changed as EntryInferenceInput, JSON.stringify(patch))
    }
    const session = state['session'] as Record<string, string>
    for (const observedAt of [xenonTestSession.at(180), xenonTestSession.at(182, 1000)]) {
      expectRejected({ ...input, numericalState: { ...state, session: { ...session, observedAt } } }, observedAt)
    }
  })

  test('validates timestamp offsets before joining the opening history', () => {
    const { entryInput } = buildObservedCandidateRequest(
      makeObservedEntryFixture({ minute: 1 }).owned.verified,
      OBSERVED_ON_FLAGS,
      'AMD',
    )
    const { input } = entryInput
    const [first, last] = input.chartSource.bars
    for (const minuteBeforeWindowEnd of [0, 1.5, 2, 3]) {
      const bars = [first!, { ...last!, minuteBeforeWindowEnd }]
      expectRejected({ ...input, chartSource: { ...input.chartSource, bars } }, String(minuteBeforeWindowEnd))
    }
  })
})
