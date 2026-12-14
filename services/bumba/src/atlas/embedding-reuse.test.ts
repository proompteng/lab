import { expect, test } from 'bun:test'

import { resolveAtlasEmbeddings } from './embedding-reuse'

test('reuses exact inputs, embeds distinct misses once, and preserves chunk order', async () => {
  const requests: string[][] = []
  const result = await resolveAtlasEmbeddings({
    inputs: ['new', 'same', 'new', 'Same'],
    stored: [
      { content: 'same', embedding: '[0,1,0]' },
      { content: 'unrelated', embedding: '[1,0,0]' },
    ],
    dimension: 3,
    embed: async (texts) => {
      requests.push(texts)
      return [
        [1, 0, 0],
        [0, 0, 1],
      ]
    },
  })
  expect(requests).toEqual([['new', 'Same']])
  expect(result).toEqual({
    embeddings: [
      [1, 0, 0],
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, 1],
    ],
    reusedChunks: 1,
    generatedInputs: 2,
    invalidStored: 0,
  })
})

test('invalid stored vectors require fresh valid embeddings', async () => {
  const rows = ['invalid-json', '[0,0,0]', '[1,0]', '[1e999,0,0]', '["1",0,0]']
  const inputs = rows.map((_, index) => `input-${index}`)
  const result = await resolveAtlasEmbeddings({
    inputs,
    stored: rows.map((embedding, index) => ({ content: inputs[index]!, embedding })),
    dimension: 3,
    embed: async (texts) => {
      expect(texts).toEqual(inputs)
      return texts.map(() => [1, 0, 0])
    },
  })
  expect(result.invalidStored).toBe(5)
  expect(result.reusedChunks).toBe(0)
  expect(result.generatedInputs).toBe(5)
})

test('an entirely reusable file makes no inference requests', async () => {
  const result = await resolveAtlasEmbeddings({
    inputs: ['same', 'same'],
    stored: [{ content: 'same', embedding: '[0,1,0]' }],
    dimension: 3,
    embed: async () => {
      throw new Error('inference must not run')
    },
  })
  expect(result.reusedChunks).toBe(2)
  expect(result.generatedInputs).toBe(0)
})

test('missing and invalid fresh outputs prevent publication', async () => {
  for (const vectors of [[], [[0, 0, 0]], [[1, 0]], [[Number.NaN, 0, 0]], [[Number.POSITIVE_INFINITY, 0, 0]]]) {
    await expect(
      resolveAtlasEmbeddings({ inputs: ['new'], stored: [], dimension: 3, embed: async () => vectors }),
    ).rejects.toThrow()
  }
})
