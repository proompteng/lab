import type { TengriCodexModel } from '@/lib/tengri/codex-models'

export const codexModelFixtures = [
  {
    model: 'gpt-6.3-astra',
    displayName: 'GPT-6.3-Astra',
    description: 'Coding and everyday work',
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast responses' },
      { reasoningEffort: 'medium', description: 'Balanced reasoning' },
      { reasoningEffort: 'high', description: 'Deeper reasoning' },
      { reasoningEffort: 'xhigh', description: 'Extra high reasoning' },
      { reasoningEffort: 'max', description: 'Maximum reasoning' },
      { reasoningEffort: 'ultra', description: 'Reasoning with automatic delegation' },
      { reasoningEffort: 'persistent', description: 'Keep working on long-running tasks' },
    ],
  },
  {
    model: 'gpt-5.6-luna',
    displayName: 'GPT-5.6 Luna',
    description: 'Focused work',
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast responses' },
      { reasoningEffort: 'medium', description: 'Balanced reasoning' },
    ],
  },
] satisfies TengriCodexModel[]
