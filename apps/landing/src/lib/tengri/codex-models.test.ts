import { describe, expect, test } from 'bun:test'
import {
  codexOptionsForSelection,
  codexSelectionSchema,
  defaultCodexSelection,
  parseCodexModelPage,
  type TengriCodexModel,
} from './codex-models'

const model: TengriCodexModel = {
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
  test('retires Luna from the model catalog and stored preferences without losing pagination', () => {
    const retired = { ...model, model: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna' }
    const page = parseCodexModelPage(JSON.stringify({ data: [retired, model], nextCursor: 'second' }))
    expect(page).toEqual({ models: [model], nextCursor: 'second' })
    const preference = { ...defaultCodexSelection(), model: retired.model }
    expect(codexSelectionSchema.safeParse(preference).success).toBe(false)
    expect(
      codexOptionsForSelection(preference, [...page.models, { ...page.models[0]!, model: retired.model }]),
    ).toBeNull()
  })

  test('rejects an inherited native-default preference so storage resets to the explicit High default', () => {
    expect(codexSelectionSchema.safeParse({ model: 'gpt-6.3-astra', reasoningEffort: 'default' }).success).toBe(false)
    expect(defaultCodexSelection().reasoningEffort).toBe('high')
  })

  test('defaults to High even when the native model defaults to Low, and preserves an explicit choice', () => {
    const page = parseCodexModelPage(JSON.stringify({ data: [model], nextCursor: null }))
    expect(codexOptionsForSelection(defaultCodexSelection(), page.models)).toEqual({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      fastMode: false,
    })
    expect(codexOptionsForSelection({ ...defaultCodexSelection(), reasoningEffort: 'low' }, page.models)).toEqual({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'low',
      fastMode: false,
    })
  })

  test('does not substitute a model or accept unsupported reasoning', () => {
    const page = parseCodexModelPage(JSON.stringify({ data: [model], nextCursor: 'next-page' }))
    expect(page.nextCursor).toBe('next-page')
    expect(codexOptionsForSelection({ ...defaultCodexSelection(), model: 'unavailable-model' }, page.models)).toBeNull()
    expect(codexOptionsForSelection({ ...defaultCodexSelection(), reasoningEffort: 'none' }, page.models)).toBeNull()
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
    expect(
      codexOptionsForSelection({ ...defaultCodexSelection(), reasoningEffort: 'persistent' }, page.models),
    ).toEqual({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'persistent',
      fastMode: false,
    })
  })

  test('keeps stored reasoning and treats Fast as an independent opt-in', () => {
    const saved = { model: model.model, reasoningEffort: 'low' } as const
    expect(codexSelectionSchema.parse(saved)).toEqual({ ...saved, fastMode: false })
    expect(codexSelectionSchema.safeParse({ ...saved, fastMode: 'false' }).success).toBe(false)
    const fast = codexSelectionSchema.parse({ ...saved, fastMode: true })
    const catalog = (id: string) =>
      parseCodexModelPage(
        JSON.stringify({
          data: [{ ...model, serviceTiers: [{ id, name: 'Fast', description: 'Increased usage' }] }],
          nextCursor: null,
        }),
      ).models
    expect(codexOptionsForSelection(fast, catalog('priority'))).toEqual(fast)
    expect(codexOptionsForSelection(fast, catalog('ultrafast'))).toBeNull()
    expect(codexOptionsForSelection(fast, [model])).toBeNull()
    expect(codexOptionsForSelection({ ...fast, fastMode: false }, [model])?.fastMode).toBe(false)
  })

  test('rejects broken native capability metadata', () => {
    for (const invalid of [
      { ...model, defaultReasoningEffort: 'max' },
      { ...model, supportedReasoningEfforts: [] },
      { ...model, serviceTiers: [{ id: 3 }] },
      { ...model, supportedReasoningEfforts: [{ reasoningEffort: 'unknown', description: '' }] },
    ]) {
      expect(() => parseCodexModelPage(JSON.stringify({ data: [invalid], nextCursor: null }))).toThrow()
    }
    expect(() => parseCodexModelPage(JSON.stringify({ data: [model], nextCursor: 7 }))).toThrow()
  })
})
