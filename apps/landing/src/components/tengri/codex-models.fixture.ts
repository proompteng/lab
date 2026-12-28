import type { TengriCodexModel } from '@/lib/tengri/codex-models'

export const codexModelFixtures = [
  {
    model: 'gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    description: 'Coding and everyday work',
    serviceTiers: [{ id: 'priority' }],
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
    model: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    description: 'Focused work',
    serviceTiers: [],
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast responses' },
      { reasoningEffort: 'medium', description: 'Balanced reasoning' },
    ],
  },
] satisfies TengriCodexModel[]
