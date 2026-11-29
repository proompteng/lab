import assert from 'node:assert/strict'

export const modelKey = (state: unknown): string =>
  JSON.stringify(state, (_key, value: unknown) => (typeof value === 'bigint' ? `bigint:${value}` : value))

/** Enumerate to a fixed point; the size guard is a test failure, not a search cutoff. */
export const checkFiniteModel = <S, E>(model: {
  readonly seeds: readonly S[]
  readonly key: (state: S) => string
  readonly events: (state: S) => readonly E[]
  readonly step: (state: S, event: E) => S
  readonly recovered: (state: S) => boolean
}): number => {
  const pending: S[] = []
  const seen = new Set<string>()
  const incoming = new Map<string, Set<string>>()
  const recovered = new Set<string>()
  const add = (state: S) => {
    const key = model.key(state)
    if (!seen.has(key)) {
      seen.add(key)
      pending.push(state)
      assert(seen.size <= 50_000, 'finite model did not converge within 50,000 states')
    }
    return key
  }
  for (const seed of model.seeds) add(seed)
  for (const state of pending) {
    const key = model.key(state)
    if (model.recovered(state)) recovered.add(key)
    for (const event of model.events(state)) {
      const next = add(model.step(state, event))
      const sources = incoming.get(next) ?? new Set<string>()
      sources.add(key)
      incoming.set(next, sources)
    }
  }

  // A backwards fixed point proves existence of a recovery path from every visited state.
  // No fairness assumption: an adversary can always withhold successful evidence.
  for (const key of recovered) {
    for (const before of incoming.get(key) ?? []) recovered.add(before)
  }
  const stranded = [...seen].filter((key) => !recovered.has(key))
  assert(stranded.length === 0, `no recovery path from ${stranded.length} states: ${stranded.slice(0, 3).join('; ')}`)
  return seen.size
}
