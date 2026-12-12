import { describe, expect, test } from 'bun:test'
import {
  codexOptionsForSelection,
  codexSelectionSchema,
  defaultCodexSelection,
  parseCodexModelPage,
} from './codex-models'

const model = {
  model: 'gpt-6.3-astra',
  displayName: 'GPT-6.3-Astra',
  description: 'A coding model',
  defaultReasoningEffort: 'low',
  supportedReasoningEfforts: [
    { reasoningEffort: 'low', description: 'Fast responses' },
    { reasoningEffort: 'high', description: 'Deeper reasoning' },
  ],
}

describe('Codex model selection', () => {
  test('rejects an inherited native-default preference so storage resets to the explicit High default', () => {
    expect(codexSelectionSchema.safeParse({ model: 'gpt-6.3-astra', reasoningEffort: 'default' }).success).toBe(false)
    expect(defaultCodexSelection().reasoningEffort).toBe('high')
  })

  test('defaults to High even when the native model defaults to Low, and preserves an explicit choice', () => {
    const page = parseCodexModelPage(JSON.stringify({ data: [model], nextCursor: null }))
    expect(codexOptionsForSelection(defaultCodexSelection(), page.models)).toEqual({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
    })
    expect(codexOptionsForSelection({ model: 'gpt-6.3-astra', reasoningEffort: 'low' }, page.models)).toEqual({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'low',
    })
  })

  test('does not substitute a model or accept unsupported reasoning', () => {
    const page = parseCodexModelPage(JSON.stringify({ data: [model], nextCursor: 'next-page' }))
    expect(page.nextCursor).toBe('next-page')
    expect(codexOptionsForSelection({ model: 'unavailable-model', reasoningEffort: 'high' }, page.models)).toBeNull()
    expect(codexOptionsForSelection({ model: 'gpt-6.3-astra', reasoningEffort: 'none' }, page.models)).toBeNull()
  })

  test('accepts the full Astra catalog and forwards explicit persistent reasoning', () => {
    const astra = {
      ...model,
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map((effort) => ({
        reasoningEffort: effort,
        description: '',
      })),
    }
    const page = parseCodexModelPage(JSON.stringify({ data: [astra], nextCursor: null }))
    expect(codexOptionsForSelection({ model: astra.model, reasoningEffort: 'persistent' }, page.models)).toEqual({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'persistent',
    })
  })

  test('rejects broken native capability metadata', () => {
    for (const invalid of [
      { ...model, defaultReasoningEffort: 'max' },
      { ...model, supportedReasoningEfforts: [] },
      { ...model, supportedReasoningEfforts: [{ reasoningEffort: 'unknown', description: '' }] },
    ]) {
      expect(() => parseCodexModelPage(JSON.stringify({ data: [invalid], nextCursor: null }))).toThrow()
    }
    expect(() => parseCodexModelPage(JSON.stringify({ data: [model], nextCursor: 7 }))).toThrow()
  })
})
