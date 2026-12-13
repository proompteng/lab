// Read-only reproduction of dependent Jev entry requests retained in historical financial evidence (v1–v31).
import { Result, Schema } from 'effect'

import { instrumentMarket, MarketKind } from '../instruments'
import { SymbolSchema } from '../schemas'
import type { ChartAssessmentsMaterial } from './chart-assessments'
import type { NativeChartEvidence } from './chart-evidence'
import { JevContractError, retainedJevModel as jevModel, prepareJevRequest, type JevRequest } from './contract'
import { EntrySetup, type EntryProposal } from './entry-proposals'
import { retainedEntryInstructions as jevInstructions } from './retained-entry-instructions'

const entryJudgmentThresholds = { affirmativeAtLeast: 0.7, negativeAtMost: 0.3 } as const

const retainedQuestionNames = (setup: EntrySetup) => {
  const prefix = setup === EntrySetup.SupportRecovery ? 'support_recovery' : 'base_breakout'
  return {
    setup: `${prefix}_confirmed`,
    stop: `${prefix}_stop_invalidates`,
    obstruction: `${prefix}_target_obstructed`,
  }
}

const marketQuestionNames = (setup: EntrySetup, market: MarketKind) => {
  const setupName = setup === EntrySetup.SupportRecovery ? 'support_recovery' : 'base_breakout'
  const prefix = `${market === MarketKind.Equity ? 'equity' : 'crypto'}_${setupName}`
  const common = { setup: `${prefix}_confirmed`, stop: `${prefix}_stop_invalidates` }
  return market === MarketKind.Equity
    ? ({ market: MarketKind.Equity, ...common } as const)
    : ({ market: MarketKind.Crypto, ...common, obstruction: `${prefix}_target_obstructed` } as const)
}

const coreJudgmentDefinitions = (setup: EntrySetup) => ({
  setup: {
    question:
      setup === EntrySetup.SupportRecovery
        ? 'Does the latest completed price sequence show recovery after a test of the identified support?'
        : 'Does the latest completed price sequence show acceptance above the identified consolidation?',
    criteria: {
      true:
        setup === EntrySetup.SupportRecovery
          ? 'The support test is followed by an observable recovery in the newest price sequence.'
          : 'Completed candles establish price above the base rather than a brief rejected excursion.',
      false:
        setup === EntrySetup.SupportRecovery
          ? 'Price is still falling through the support area or has not begun a recovery after the test.'
          : 'The newest candles remain inside the base or reject the attempted break above it.',
    },
  },
  stop: {
    question: 'Would reaching this proposed stop invalidate the identified setup?',
    criteria: {
      true: 'The stop lies beyond the support or base whose continued defense is essential to this setup.',
      false:
        'Ordinary movement within the same intact setup can reach the stop, or the selected level has no clear role in invalidating the setup.',
    },
  },
})

const targetObstructionDefinition = {
  question: 'Is there observed overhead resistance between the proposed entry and target?',
  criteria: {
    true: 'An identifiable resistance area in the supplied observations lies before the target.',
    false:
      'The supplied observations show clear space to the target, or their first identifiable overhead resistance is beyond it.',
  },
}

const fullJudgmentDefinitions = (setup: EntrySetup) => ({
  ...coreJudgmentDefinitions(setup),
  obstruction: targetObstructionDefinition,
})

const marketJudgmentPolicy = (market: MarketKind) => ({
  costBasis: market === MarketKind.Equity ? 'equity-cash-fees' : 'crypto-received-asset-and-sell-fees',
  setups: Object.fromEntries(
    Object.values(EntrySetup).map((setup) => [
      setup,
      {
        names: marketQuestionNames(setup, market),
        judgments: market === MarketKind.Equity ? coreJudgmentDefinitions(setup) : fullJudgmentDefinitions(setup),
      },
    ]),
  ),
})

export const retainedEntryJudgmentPolicy = {
  model: jevModel,
  thresholds: entryJudgmentThresholds,
  evidenceInstructions: jevInstructions.entry,
  setups: Object.fromEntries(
    Object.values(EntrySetup).map((setup) => [
      setup,
      { names: retainedQuestionNames(setup), judgments: fullJudgmentDefinitions(setup) },
    ]),
  ),
}

export const retainedMarketEntryJudgmentPolicy = {
  model: jevModel,
  thresholds: entryJudgmentThresholds,
  evidenceInstructions: jevInstructions.entry,
  markets: {
    [MarketKind.Equity]: marketJudgmentPolicy(MarketKind.Equity),
    [MarketKind.Crypto]: marketJudgmentPolicy(MarketKind.Crypto),
  },
}

type RetainedEntryJudgmentInput = {
  readonly numericalState: Readonly<Record<string, Schema.Json>>
  readonly chart: NativeChartEvidence
  readonly assessments: ChartAssessmentsMaterial
  readonly proposals: readonly EntryProposal[]
}

const buildRetainedEntryJudgmentRequest = (input: RetainedEntryJudgmentInput, marketScoped: boolean) =>
  Result.gen(function* () {
    if (input.proposals.length === 0) return null
    const candidate = yield* Schema.decodeUnknownResult(Schema.Struct({ symbol: SymbolSchema }))(
      input.numericalState['candidate'],
    )
    if (
      candidate.symbol !== input.assessments.symbol ||
      input.chart.barsHash !== input.assessments.barsHash ||
      input.chart.pngHash !== input.assessments.pngHash ||
      input.proposals.some(
        (proposal) => proposal.symbol !== candidate.symbol || proposal.barsHash !== input.assessments.barsHash,
      ) ||
      new Set(input.proposals.map((proposal) => proposal.source.setup)).size !== input.proposals.length
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Entry judgments require one source-bound proposal per setup' }),
      )
    const questions: Record<string, JevRequest['questions'][string]> = {}
    const market = instrumentMarket(candidate.symbol)
    for (const proposal of input.proposals) {
      const source = proposal.source
      const selectedIds =
        source.setup === EntrySetup.SupportRecovery
          ? [source.supportBarId, source.resistanceBarId]
          : [source.firstBarId, source.lastBarId]
      if (selectedIds.some((id) => !input.chart.bars.some((bar) => bar.id === id)))
        return yield* Result.fail(
          new JevContractError({ message: 'Entry question references an anchor outside its chart' }),
        )
      const sourceEvidence =
        source.setup === EntrySetup.SupportRecovery
          ? input.chart.bars.filter((bar) => selectedIds.includes(bar.id))
          : input.chart.bars.filter((bar) => bar.id >= source.firstBarId && bar.id <= source.lastBarId)
      const context = {
        ...(marketScoped ? { market } : {}),
        sourceEvidence,
        chartAssessment:
          source.setup === EntrySetup.SupportRecovery
            ? { support: input.assessments.support, resistance: input.assessments.resistance }
            : { base: input.assessments.base, resistance: input.assessments.resistance },
        proposal: {
          setup: proposal.source.setup,
          source: proposal.source,
          entryPriceUsd: Number(proposal.maximumEntryPriceMicros) / 1_000_000,
          stopPriceUsd: Number(proposal.stopPriceMicros) / 1_000_000,
          targetPriceUsd: Number(proposal.profitLimitPriceMicros) / 1_000_000,
          maximumHoldingMinutes: proposal.maximumHoldingMinutes,
          targetBasis: proposal.source.targetBasis,
        },
        evidence: jevInstructions.entry,
      }
      const definitions = coreJudgmentDefinitions(source.setup)
      const names = marketScoped ? marketQuestionNames(source.setup, market) : retainedQuestionNames(source.setup)
      for (const key of ['setup', 'stop'] as const) {
        const definition = definitions[key]
        questions[names[key]] = {
          type: 'noul',
          instructions: { question: definition.question, ...context },
          criteria: definition.criteria,
        }
      }
      if ('obstruction' in names)
        questions[names.obstruction] = {
          type: 'noul',
          instructions: { question: targetObstructionDefinition.question, ...context },
          criteria: targetObstructionDefinition.criteria,
        }
    }
    return yield* prepareJevRequest({
      model: jevModel,
      state: {
        ...input.numericalState,
        schemaVersion: 'bayn.jev-entry-state.v22',
      },
      questions,
    })
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Proposal-specific Jev questions could not be constructed', cause }),
    ),
  )

export const makeRetainedEntryJudgmentRequest = (input: RetainedEntryJudgmentInput) =>
  buildRetainedEntryJudgmentRequest(input, false)

export const makeRetainedMarketEntryJudgmentRequest = (input: RetainedEntryJudgmentInput) =>
  buildRetainedEntryJudgmentRequest(input, true)
