export type StoredAtlasEmbedding = { content: string; embedding: string }

const validVector = (value: unknown, dimension: number): value is number[] =>
  Array.isArray(value) &&
  value.length === dimension &&
  value.every((entry) => typeof entry === 'number' && Number.isFinite(entry)) &&
  value.some((entry) => entry !== 0)

// Callers select only the same repository, file, model and dimension while the
// reconciliation configuration matches. Compare exact input strings, never a
// fuzzy match or a source location, and preserve the current chunk ordering.
export const resolveAtlasEmbeddings = async (input: {
  inputs: string[]
  stored: StoredAtlasEmbedding[]
  dimension: number
  embed: (inputs: string[]) => Promise<number[][]>
}) => {
  const requested = new Set(input.inputs)
  const vectors = new Map<string, number[]>()
  let invalidStored = 0
  for (const row of input.stored) {
    if (!requested.has(row.content)) continue
    let vector: unknown
    try {
      vector = JSON.parse(row.embedding)
    } catch {
      invalidStored += 1
      continue
    }
    if (!validVector(vector, input.dimension)) {
      invalidStored += 1
      continue
    }
    vectors.set(row.content, vector)
  }

  const reusedChunks = input.inputs.filter((text) => vectors.has(text)).length
  const missing = [...requested].filter((text) => !vectors.has(text))
  if (missing.length > 0) {
    const generated = await input.embed(missing)
    if (generated.length !== missing.length) throw new Error('Atlas embedding response count mismatch')
    for (let index = 0; index < missing.length; index += 1) {
      const vector = generated[index]
      if (!validVector(vector, input.dimension)) throw new Error('Atlas embedding response contains an invalid vector')
      vectors.set(missing[index]!, vector)
    }
  }

  const embeddings = input.inputs.map((text) => {
    const vector = vectors.get(text)
    if (!vector) throw new Error('Atlas embedding input was not resolved')
    return vector
  })
  return { embeddings, reusedChunks, generatedInputs: missing.length, invalidStored }
}
