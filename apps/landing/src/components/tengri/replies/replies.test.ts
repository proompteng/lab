import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { axis, treemap } from './chart-geometry'
import { csv, selectRows } from './data'
import { compileFormula, sampleSlider } from './formula'
import { tokens } from './highlight'
import { findMath } from './markdown'
import { parseReply } from './schema'

test('every example advertised by the guest guide renders as a supported view', () => {
  const doc = readFileSync(new URL('../../../../../../services/nanoagent/reply-guide.md', import.meta.url), 'utf8')
  const examples = doc.split('\n').filter((line) => line.startsWith('{'))
  expect(examples.length).toBeGreaterThanOrEqual(16)
  for (const line of examples) {
    expect(parseReply(line)?.type).toBe(JSON.parse(line).type)
  }
})
test('calculator plots keep the active stop and preserve real spacing on sparse axes', () => {
  expect(sampleSlider({ min: 1, max: 4, step: 1 }, 3).values).toEqual([1, 2, 3, 4])
  expect(sampleSlider({ min: 0, max: 0.3, step: 0.1 }, 0.2).values).toEqual([0, 0.1, 0.2, 0.3])
  expect(sampleSlider({ min: 0, max: 23, step: 10 }, 20).values).toEqual([0, 10, 20])
  const sampled = sampleSlider({ min: 1, max: 100001, step: 1 }, 42456)
  expect(sampled.values.length).toBeLessThanOrEqual(62)
  expect(sampled.values[sampled.index]).toBe(42456)
  expect(sampled.positions[sampled.index]).toBeCloseTo(42455 / 100000, 10)
  expect(sampled.values.every(Number.isInteger)).toBe(true)
})

const sample = {
  type: 'chart',
  kind: 'line',
  title: 'Score',
  labels: ['a', 'b', 'c'],
  series: [{ label: 'Score', values: [4, 1, 3] }],
}
const slider = { id: 'x', label: 'Count', value: 10, min: 1, max: 100, step: 1 }
const calc = { type: 'calculator', title: 'Size', inputs: [slider], outputs: [{ label: 'Time', formula: 'x*6' }] }
test('rejects malformed geometry, out of bounds data, invalid actions, nested dashboards and code', () => {
  for (const bad of [
    { ...sample, series: [{ label: 'A', values: [0] }] },
    { ...sample, kind: 'donut', series: [{ label: 'A', values: [0, -1, 2] }] },
    { ...sample, kind: 'bubble', sizes: [0, 1, 2] },
    { ...sample, kind: 'box' },
    { ...sample, kind: 'bar', x: [4, 1, 3] },
    { ...sample, labels: Array(121).fill('a') },
    { ...sample, html: '<button>Run</button>' },
    { ...sample, onClick: 'open()' },
    { ...sample, kind: 'url' },
    { type: 'dashboard', title: 'Nested', items: [{ type: 'dashboard', title: 'Nested', items: [sample] }] },
    { type: 'table', title: 'Grid', columns: ['A', 'B'], rows: [[1]] },
    { type: 'quiz', title: 'Quiz', options: ['A', 'B'], answer: 2, question: '?', explanation: 'x' },
    { type: 'map', title: 'World', items: [{ label: 'a', lat: 4, lon: 181 }] },
    { type: 'actions', title: 'More', items: [{ kind: 'send', label: 'Send', text: 'A' }] },
    ...[
      'javascript:open()',
      'file:///workspace/file',
      'data:text/html,hello',
      'https://person@example.com/a',
      '//bad.test',
      'http://untrusted.test/',
      '/api/tengri',
    ].map((url) => ({ type: 'actions', title: 'Link', items: [{ kind: 'link', url, label: 'Open' }] })),
    { ...calc, inputs: [slider, slider] },
    { ...calc, inputs: [{ ...slider, value: 0.5 }] },
    { ...calc, inputs: [{ ...slider, step: 0 }] },
    { ...calc, outputs: [{ label: 'Time', formula: 'window.x' }] },
    { ...calc, plot: 'other' },
  ])
    expect(parseReply(JSON.stringify(bad))).toBeNull()
  for (const raw of ['', '[1,2]', '{"type":"table"', '{', 'null', JSON.stringify(sample) + ' '.repeat(32000)])
    expect(parseReply(raw)).toBeNull()
})
test('parses arithmetic with precedence, right associativity, and invalid input limits', () => {
  const vars = new Map([['x', 10]])
  const run = (v: string) => compileFormula(v, ['x'])?.(vars)
  expect(run('2+3*4^2')).toBe(50)
  expect(run('-(x+2)/.5')).toBe(-24)
  expect(run('-3^2')).toBe(-9)
  expect(run('2^3^2')).toBe(512)
  expect(run('2^-2')).toBe(0.25)
  expect(run('x*(1+5/100)^2')).toBeCloseTo(11.025)
  expect(Number.isFinite(run('1/0'))).toBe(false)
  for (const v of [
    '()',
    'x()',
    '(x',
    'x)',
    '0; x',
    '2x',
    'Math.random()',
    'y',
    '__proto__',
    'x+',
    'x=1',
    '-'.repeat(140) + '3',
  ])
    expect(compileFormula(v, ['x'])).toBeNull()
})
test('chart domains are finite, handle zero and negatives, and preserve treemap proportions', () => {
  for (const vals of [[0], [7.2], [1e15, 1e15 - 1], [0.00001, 0.00003], [-10, 2, 0], [-1, -5], [-1e15, 1e15]]) {
    for (const zero of [true, false]) {
      const domain = axis(vals, zero)
      expect(domain.ticks.length).toBeGreaterThan(1)
      for (const v of zero ? [...vals, 0] : vals) {
        expect(domain.fraction(v)).toBeGreaterThanOrEqual(-1e-7)
        expect(domain.fraction(v)).toBeLessThanOrEqual(1.0000001)
      }
    }
  }
  const data = [0, 4, 1, 3, 2]
  const blocks = treemap(data, { x: 0, y: 0, w: 200, h: 100 })
  expect(blocks).toHaveLength(4)
  for (const b of blocks) expect(b.w * b.h).toBeCloseTo(2000 * data[b.index])
})
test('numeric sorting and filtering never mutate a reply, CSV preserves quotes and protects spreadsheet users', () => {
  const rows = [{ values: ['June', -4] }, { values: ['Bai', -11] }, { values: ['Cookie', 8] }]
  expect(selectRows(rows, '', { index: 1, descending: false })[0]).toBe(rows[1])
  expect(selectRows(rows, 'COOK', null)).toEqual([rows[2]])
  expect(rows[0].values[0]).toBe('June')
  expect(
    csv([
      ['a,b', 'she said "hi"'],
      ['=1+1', -4],
      [' -cmd', '-11'],
    ]),
  ).toBe(`"a,b","she said ""hi"""\r\n"'=1+1","-4"\r\n"' -cmd","-11"`)
})
test('math delimiters exclude currency, escaped dollars and incomplete expressions', () => {
  const raw = String.raw`Cost $3 and $4. Inline \\(x_i\\), $y^2$, then $$x+y$$ and \\[z_{2}\\].`.replaceAll(
    '\\\\',
    '\\',
  )
  expect(findMath(raw).map(({ value, display }) => [value, display])).toEqual([
    ['x_i', false],
    ['y^2', false],
    ['x+y', true],
    ['z_{2}', true],
  ])
  expect(findMath('An unfinished $x')).toHaveLength(0)
  expect(findMath('\\$3 plus \\$6')).toHaveLength(0)
})
test('syntax spans round-trip without executing markup or reformatting code', () => {
  const text = 'export const a = "cat" // <img>\n  if(a) log(42)'
  const parts = tokens(text, 'ts')
  expect(parts.map((v) => v.text).join('')).toBe(text)
  expect(parts.map((v) => v.kind)).toContain('comment')
  expect(tokens('SELECT count(*) FROM cats', 'sql')[0].kind).toBe('word')
  expect(tokens('title: cats', 'yaml')[0].kind).toBe('key')
  expect(tokens('a'.repeat(24001), 'ts')).toHaveLength(1)
  expect(tokens('v', 'constructor')[0].kind).toBe('plain')
})
