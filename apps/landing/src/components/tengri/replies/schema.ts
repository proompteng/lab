import { z } from 'zod'
import { compileFormula } from './formula'

const title = z.string().trim().min(1).max(140)
const copy = z.string().trim().min(1).max(800)
const note = copy.optional()
const unit = z.string().max(24).optional()
const tone = z.enum(['positive', 'negative', 'neutral', 'warning']).optional()
const number = z.number().finite().min(-1e15).max(1e15)
const link = z
  .string()
  .max(2048)
  .refine((v) => {
    if (!/^https:\/\/[^\s\\]+$/i.test(v)) return false
    try {
      const u = new URL(v)
      return Boolean(u.host && !u.username && !u.password)
    } catch {
      return false
    }
  })
const id = z.string().regex(/^[a-zA-Z][a-zA-Z_0-9]{0,30}$/)
const list = <T extends z.ZodType>(type: T, max = 12) => z.array(type).min(1).max(max)
const frame = { title, note }
const stat = z.strictObject({ label: title, value: title, note, tone })
const metrics = z.strictObject({ type: z.literal('metrics'), ...frame, items: list(stat) })
const cards = z.strictObject({
  type: z.literal('cards'),
  ...frame,
  items: list(z.strictObject({ ...frame, facts: list(stat, 8).optional(), url: link.optional() })),
})
const progress = z.strictObject({
  type: z.literal('progress'),
  ...frame,
  items: list(
    z
      .strictObject({ label: title, value: number.min(0), max: number.positive().default(100), unit, tone, note })
      .refine((v) => v.value <= v.max),
    24,
  ),
})
const timeline = z.strictObject({
  type: z.literal('timeline'),
  ...frame,
  items: list(z.strictObject({ label: title, time: title.optional(), note, tone }), 48),
})
const details = z.strictObject({
  type: z.literal('details'),
  ...frame,
  items: list(z.strictObject({ label: title, text: z.string().min(1).max(2400) })),
})
const checklist = z.strictObject({
  type: z.literal('checklist'),
  ...frame,
  items: list(z.strictObject({ label: title, done: z.boolean().optional() }), 40),
})
const table = z
  .strictObject({
    type: z.literal('table'),
    ...frame,
    columns: list(title, 16),
    rows: list(list(z.union([z.string().max(360), number]), 16), 200),
  })
  .refine((v) => v.rows.every((r) => r.length === v.columns.length))
const writing = z.strictObject({ type: z.literal('writing'), ...frame, text: z.string().min(1).max(16000) })
const quiz = z
  .strictObject({
    type: z.literal('quiz'),
    ...frame,
    question: copy,
    options: z.array(copy).min(2).max(8),
    answer: z.number().int().nonnegative(),
    explanation: copy,
  })
  .refine((v) => v.answer < v.options.length)
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('copy'), label: title, text: z.string().min(1).max(6000) }),
  z.strictObject({ kind: z.literal('ask'), label: title, text: copy }),
  z.strictObject({ kind: z.literal('link'), label: title, url: link }),
])
const actions = z.strictObject({ type: z.literal('actions'), ...frame, items: list(action, 8) })
const sources = z.strictObject({
  type: z.literal('sources'),
  ...frame,
  items: list(z.strictObject({ label: title, url: link, note }), 16),
})

const field = { id, label: title }
const slider = { min: number, max: number, step: number.positive(), value: number }
const validSlider = (v: { min: number; max: number; step: number; value: number }) =>
  v.min < v.max &&
  (v.max - v.min) / v.step >= 1 - 1e-8 &&
  v.min + v.step > v.min &&
  v.max - v.step < v.max &&
  v.value >= v.min &&
  v.value <= v.max &&
  (v.max - v.min) / v.step <= 1e6 &&
  Math.abs(Math.round((v.value - v.min) / v.step) - (v.value - v.min) / v.step) < 1e-6

const control = z.discriminatedUnion('kind', [
  z
    .strictObject({ ...field, kind: z.literal('select'), options: list(title, 36), value: title })
    .refine((v) => v.options.includes(v.value)),
  z.strictObject({ ...field, kind: z.literal('toggle'), value: z.boolean() }),
  z.strictObject({ ...field, kind: z.literal('text'), value: z.string().max(300) }),
  z.strictObject({ ...field, kind: z.literal('date'), value: z.iso.date() }),
  z.strictObject({ ...field, kind: z.literal('range'), ...slider, unit }).refine(validSlider),
])
const distinct = (v: { id: string }[]) => new Set(v.map((e) => e.id)).size === v.length
const form = z.strictObject({ type: z.literal('form'), ...frame, fields: list(control, 12).refine(distinct) })
const calculator = z
  .strictObject({
    type: z.literal('calculator'),
    ...frame,
    inputs: list(z.strictObject({ ...field, ...slider, unit }).refine(validSlider), 8).refine(distinct),
    outputs: list(
      z.strictObject({
        label: title,
        formula: z.string().max(240),
        prefix: unit,
        unit,
        digits: z.number().int().min(0).max(6).optional(),
      }),
      6,
    ),
    plot: id.optional(),
  })
  .refine((v) => {
    const names = v.inputs.map((i) => i.id)
    return (!v.plot || names.includes(v.plot)) && v.outputs.every((o) => compileFormula(o.formula, names) !== null)
  })

const series = z.strictObject({ label: title, values: list(number, 120) })
const chart = z
  .strictObject({
    type: z.literal('chart'),
    ...frame,
    kind: z.enum([
      'line',
      'area',
      'bar',
      'horizontal',
      'pie',
      'donut',
      'scatter',
      'bubble',
      'histogram',
      'radar',
      'waterfall',
      'funnel',
      'treemap',
      'box',
      'heatmap',
    ]),
    labels: list(title, 120),
    series: list(series, 24),
    unit,
    prefix: unit,
    x: list(number, 120).optional(),
    xUnit: unit,
    sizes: list(number.positive(), 120).optional(),
  })
  .refine((v) => {
    const n = v.labels.length,
      rows = v.series,
      values = rows[0].values
    if (rows.some((r) => r.values.length !== n)) return false
    if (v.x && (!['scatter', 'bubble'].includes(v.kind) || v.x.length !== n)) return false
    if (v.sizes && (v.kind !== 'bubble' || v.sizes.length !== n)) return false
    if (v.kind === 'heatmap') return n <= 24
    if (v.kind === 'box')
      return (
        n <= 20 &&
        rows.length === 5 &&
        rows.every((row, i) => i === 0 || row.values.every((val, j) => val >= rows[i - 1].values[j]))
      )
    if (rows.length > 6) return false
    if (['pie', 'donut', 'funnel', 'treemap'].includes(v.kind))
      return n <= 20 && rows.length === 1 && values.every((x) => x >= 0) && values.some((x) => x > 0)
    if (v.kind === 'radar') return n >= 3 && n <= 12 && rows.every((r) => r.values.every((num) => num >= 0))
    if (v.kind === 'waterfall' || v.kind === 'histogram')
      return rows.length === 1 && (v.kind !== 'histogram' || values.every((x) => x >= 0))
    if (v.kind === 'bubble') return !!v.sizes && rows.length === 1
    if (v.kind === 'horizontal') return n <= 30
    return true
  })
const gantt = z
  .strictObject({
    type: z.literal('gantt'),
    ...frame,
    labels: list(title, 32),
    items: list(
      z.strictObject({ label: title, start: z.number().int().min(0), end: z.number().int().min(0), tone }),
      32,
    ),
  })
  .refine((v) => v.items.every((i) => i.start <= i.end && i.end < v.labels.length))
const map = z.strictObject({
  type: z.literal('map'),
  ...frame,
  items: list(z.strictObject({ label: title, lat: number.min(-90).max(90), lon: number.min(-180).max(180), note }), 32),
})
const cell = z.discriminatedUnion('type', [
  chart,
  metrics,
  progress,
  timeline,
  cards,
  table,
  details,
  gantt,
  checklist,
  actions,
  sources,
  quiz,
  calculator,
  writing,
  form,
  map,
])
const dashboard = z.strictObject({ type: z.literal('dashboard'), ...frame, items: list(cell, 8) })
const tabs = z.strictObject({ type: z.literal('tabs'), ...frame, items: z.array(cell).min(2).max(8) })
const response = z.union([cell, dashboard, tabs])

export type Panel = z.infer<typeof cell>
export type Widget<K extends Panel['type']> = Extract<Panel, { type: K }>
export type Reply = z.infer<typeof response>

export function parseReply(source: string): Reply | null {
  if (source.length > 32000) return null
  try {
    const result = response.safeParse(JSON.parse(source))
    return result.success ? result.data : null
  } catch {
    return null
  }
}
