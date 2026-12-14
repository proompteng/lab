// A deliberately small grammar for reactive illustrations. Only numeric
// literals, declared control names, parentheses and arithmetic are supported.
type Formula = (values: ReadonlyMap<string, number>) => number
const add = (x: number, y: number) => x + y
const subtract = (x: number, y: number) => x - y
const multiply = (x: number, y: number) => x * y
const divide = (x: number, y: number) => x / y
const power = (x: number, y: number) => x ** y

export function compileFormula(source: string, names: string[]): Formula | null {
  if (!source || source.length > 240) return null
  const tokens = source.match(/\d+(?:\.\d*)?|\.\d+|[A-Za-z][A-Za-z0-9_]*|\S/g)
  if (!tokens || tokens.length > 96) return null
  let at = 0
  function read(minimum = 0): Formula {
    const token = tokens![at++]
    let left: Formula
    if (token === '(') {
      left = read()
      if (tokens![at++] !== ')') throw new Error('missing parenthesis')
    } else if (token === '-' || token === '+') {
      const term = read(3)
      left = token === '-' ? (vars) => -term(vars) : term
    } else if (names.includes(token)) {
      left = (vars) => vars.get(token) ?? NaN
    } else if (Number.isFinite(Number(token))) {
      left = () => Number(token)
    } else {
      throw new Error('expected a number or an input name')
    }

    for (;;) {
      const op = tokens![at]
      const priority = op === '+' || op === '-' ? 1 : op === '*' || op === '/' ? 2 : op === '^' ? 3 : -1
      if (priority < minimum) return left
      at++
      const a = left
      const b = read(op === '^' ? priority : priority + 1)
      const apply = op === '+' ? add : op === '-' ? subtract : op === '*' ? multiply : op === '/' ? divide : power
      left = (vars) => {
        const x = a(vars),
          y = b(vars)
        return Number.isFinite(x) && Number.isFinite(y) ? apply(x, y) : NaN
      }
    }
  }
  try {
    const evaluate = read()
    return at === tokens.length ? evaluate : null
  } catch {
    return null
  }
}

export function formatNumber(value: number, digits?: number) {
  if (!Number.isFinite(value)) return 'Undefined'
  if (value !== 0 && (Math.abs(value) >= 1e12 || (digits === undefined && Math.abs(value) < 0.001)))
    return value.toExponential(2)
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits ?? 3 })
}

// Sample valid slider stops, including both endpoints and the current value.
// Large ranges stay bounded. Positions retain the spacing between stops.
export function sampleSlider({ min, max, step }: { min: number; max: number; step: number }, value: number) {
  const last = Math.floor((max - min) / step + 1e-8)
  const selected = Math.min(last, Math.max(0, Math.round((value - min) / step)))
  const intervals = Math.min(last, 60)
  const indices = new Set(Array.from({ length: intervals + 1 }, (_, i) => Math.round((last * i) / intervals)))
  indices.add(selected)
  const steps = Array.from(indices).sort((a, b) => a - b)
  return {
    index: steps.indexOf(selected),
    positions: steps.map((i) => i / last),
    values: steps.map((i) => (i === selected ? value : Math.min(max, Number((min + i * step).toPrecision(15))))),
  }
}
