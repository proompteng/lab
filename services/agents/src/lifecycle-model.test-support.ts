export const reachable = <State, Event>(
  initial: State,
  key: (state: State) => string,
  events: (state: State) => readonly Event[],
  step: (state: State, event: Event) => State,
) => {
  const states = [initial]
  const seen = new Set([key(initial)])
  const paths = new Map<State, { from: State; event: Event }>()
  let edges = 0
  for (const from of states) {
    for (const event of events(from)) {
      edges++
      try {
        const next = step(from, event)
        const id = key(next)
        if (!seen.has(id)) {
          seen.add(id)
          states.push(next)
          paths.set(next, { from, event })
        }
      } catch (cause) {
        const trace = [event]
        for (let link = paths.get(from); link; link = paths.get(link.from)) trace.unshift(link.event)
        throw new Error(`Shortest BFS counterexample: ${JSON.stringify(trace)}`, { cause })
      }
    }
  }
  return { states, edges }
}

export const chaos = <State, Event>(
  initial: State,
  events: (state: State) => readonly Event[],
  step: (state: State, event: Event) => State,
) => {
  for (let seed = 1; seed <= 1_024; seed++) {
    let rng = seed
    let state = initial
    const trace: Event[] = []
    for (let index = 0; index < 48; index++) {
      rng ^= rng << 13
      rng ^= rng >>> 17
      rng ^= rng << 5
      const choices = events(state)
      const event = choices[(rng >>> 0) % choices.length]!
      trace.push(event)
      try {
        state = step(state, event)
      } catch (cause) {
        throw new Error(`Chaos seed ${seed}, event ${index}: ${JSON.stringify(trace)}`, { cause })
      }
    }
  }
}
