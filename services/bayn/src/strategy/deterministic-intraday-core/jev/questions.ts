import type { JevRequest } from '../../../jev/contract'

export const descriptions = {
  'W81-01': 'core leader catch-up',
  'W92-06': 'sector leader catch-up',
  'W8-2': 'opening range breakout',
  'W9-1': 'gap-up VWAP continuation',
}

export const questions = (label: string, chartRef?: string) => {
  const focus = `For \`${label}\` only, `
  return {
    execution_structure_intact: {
      type: 'noul',
      instructions:
        focus +
        'does participation support the stated direction rather than a failed move or chaotic chop?' +
        (chartRef === undefined ? '' : ' Completed price candles above volume, oldest first: ' + chartRef),
      criteria: {
        true: 'Orderly directional participation holds.',
        false: 'A failed break or chaotic swings disrupt participation.',
      },
    },
    setup_cleanliness: {
      type: 'score',
      instructions: focus + 'judge how cleanly the setup supports the direction.',
      criteria: [
        'Overlapping whipsaw',
        'Messy structure',
        'Mixed structure',
        'Orderly structure',
        'Crisp directional structure',
      ],
    },
    momentum_conviction: {
      type: 'score',
      instructions: focus + 'judge directional follow-through and volume support.',
      criteria: [
        'Exhausted move',
        'Fading push',
        'Mixed participation',
        'Steady follow-through',
        'Sustained volume-backed follow-through',
      ],
    },
    exhaustion_trap_risk: {
      type: 'score',
      instructions: focus + 'judge the risk of exhaustion or reversal.',
      criteria: [
        'Clean room to move',
        'Little stretch',
        'Unclear exhaustion',
        'Stretched move',
        'Blow-off reversal trap',
      ],
    },
    intraday_regime: {
      type: 'choice',
      instructions: focus + 'select the best description of the current action.',
      criteria: {
        clean_trend_continuation: 'An established move continues in order.',
        leader_catchup_break: 'A laggard breaks in the direction of a clear leader impulse.',
        choppy_whipsaw: 'Participation is mixed and direction is unstable.',
        exhaustion_reversal: 'An overextended move is failing or reversing.',
      },
    },
  } satisfies JevRequest['questions']
}

export const intradayJevPolicy = {
  labels: ['a', 'b', 'c', 'd', 'e', 'f'],
  maxQuestions: 30,
  maxBytes: 128_000,
  maxPng: 1,
  maxBudgetMs: 10_000,
  minMultiplierBps: 5_000,
  maxMultiplierBps: 12_500,
  structureVetoAtOrBelow: 0.3,
  trapVetoAtOrAbove: 3.2,
  trapConfidence: 0.7,
  reversalConfidence: 0.75,
  fallback: 'neutral',
  restrictedFallback: 'abstain',
  shortlist: 'deterministic-edge-desc-slot-asc',
  ranking: 'edge-times-tilt-desc-slot-asc',
  state: 'bayn.jev-intraday-semantic-buckets.v1',
  descriptions,
  questions: questions('{label}'),
  chartQuestion: questions('{label}', 'bayn_chart_image_{sha256}').execution_structure_intact,
} as const
