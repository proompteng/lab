'use client'

import { useContext, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ArrowDownToLine,
  Check,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  RotateCcw,
} from 'lucide-react'
import { CodexCopyButton } from '../codex-copy-button'
import { ReplyDraft } from './context'
import { downloadText } from './data'
import { compileFormula, formatNumber, sampleSlider } from './formula'
import { Graph } from './chart'
import type { Widget } from './schema'
import s from './reply.module.css'

export function Checklist({ data }: { data: Widget<'checklist'> }) {
  const initial = data.items.map((t) => !!t.done)
  const [done, set] = useState(initial)
  const count = done.filter(Boolean).length
  return (
    <>
      <div className={s.between}>
        <progress className={s.meter} max={done.length} value={count} aria-label="Tasks completed" />
        <span role="status">
          {count}/{done.length}
        </span>
      </div>
      <div className={s.list}>
        {data.items.map(({ label }, i) => (
          <label className={s.choice} key={i}>
            <input type="checkbox" checked={done[i]} onChange={() => set(done.map((x, j) => (i === j ? !x : x)))} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <button
        type="button"
        className={s.small}
        disabled={done.every((d, i) => d === initial[i])}
        onClick={() => set(initial)}
      >
        <RotateCcw size={14} /> Reset
      </button>
    </>
  )
}

export function Quiz({ data }: { data: Widget<'quiz'> }) {
  const [answer, select] = useState<number | null>(null)
  return (
    <>
      <p className={s.question}>{data.question}</p>
      <div className={s.options}>
        {data.options.map((choice, i) => (
          <button
            key={i}
            type="button"
            onClick={() => select(i)}
            aria-pressed={i === answer}
            data-tone={answer === i ? (answer === data.answer ? 'positive' : 'negative') : undefined}
          >
            <i aria-hidden />
            {choice}
          </button>
        ))}
      </div>
      <div role="status">
        {answer !== null && (
          <div className={s.reason}>
            <strong data-tone={answer === data.answer ? 'positive' : 'negative'}>
              {answer === data.answer ? 'Correct' : 'Try again'}
            </strong>
            {answer === data.answer ? <p>{data.explanation}</p> : <span> · Choose another option.</span>}
          </div>
        )}
      </div>
    </>
  )
}

export function Writing({ data }: { data: Widget<'writing'> }) {
  const [text, edit] = useState(data.text)
  return (
    <>
      <textarea
        className={s.writing}
        rows={Math.max(4, Math.min(16, data.text.split('\n').length + Math.ceil(data.text.length / 72)))}
        aria-label={'Edit ' + data.title}
        value={text}
        onChange={(e) => edit(e.target.value)}
        maxLength={32000}
      />
      <div className={s.tools}>
        <button type="button" className={s.small} disabled={text === data.text} onClick={() => edit(data.text)}>
          <RotateCcw size={14} /> Reset
        </button>
        <button type="button" className={s.small} onClick={() => downloadText(text, 'draft.md')}>
          <ArrowDownToLine size={14} /> Save
        </button>
        <CodexCopyButton label="Copy draft" value={text} />
      </div>
      <p className={s.note}>Copy or save to keep your edits.</p>
    </>
  )
}

export function Controls({ data }: { data: Widget<'form'> }) {
  const defaults = data.fields.map((field) => field.value)
  const [values, set] = useState(defaults)
  function update(i: number, value: string | boolean | number) {
    set((current) => current.map((x, j) => (i === j ? value : x)))
  }
  const preview = JSON.stringify(Object.fromEntries(data.fields.map(({ id }, i) => [id, values[i]])), null, 2)
  return (
    <>
      {data.fields.map((field, i) => {
        const v = values[i]
        const name = field.label
        if (field.kind === 'toggle')
          return (
            <label key={i} className={s.choice}>
              <input type="checkbox" checked={!!v} onChange={(e) => update(i, e.target.checked)} />
              {name}
            </label>
          )
        if (field.kind === 'range')
          return <Slider key={i} control={field} value={Number(v)} onChange={(value) => update(i, value)} />
        return (
          <label key={i} className={s.field}>
            {name}
            {field.kind === 'select' ? (
              <select value={String(v)} onChange={(e) => update(i, e.target.value)}>
                {field.options.map((o, j) => (
                  <option key={j}>{o}</option>
                ))}
              </select>
            ) : (
              <input
                type={field.kind}
                autoComplete="off"
                maxLength={300}
                value={String(v)}
                onChange={(e) => update(i, e.target.value)}
              />
            )}
          </label>
        )
      })}
      <div className={s.config}>
        <pre>{preview}</pre>
      </div>
      <div className={s.tools}>
        <button type="button" className={s.small} onClick={() => set(defaults)}>
          <RotateCcw size={14} /> Reset
        </button>
        <button type="button" className={s.small} onClick={() => downloadText(preview, 'settings.json')}>
          <ArrowDownToLine size={14} /> JSON
        </button>
        <CodexCopyButton label="Copy configuration" value={preview} />
      </div>
      <p className={s.note}>Local preview. Changes stay in this view.</p>
    </>
  )
}

function Slider({
  control,
  value,
  onChange,
}: {
  control: Widget<'calculator'>['inputs'][number]
  value: number
  onChange: (v: number) => void
}) {
  const { min, max, step, unit, label } = control
  return (
    <label className={s.range}>
      <span className={s.between}>
        {label}{' '}
        <output>
          {formatNumber(value)}
          {unit}
        </output>
      </span>
      <input
        type="range"
        aria-label={label}
        step={step}
        min={min}
        max={max}
        value={value}
        aria-valuetext={formatNumber(value) + (unit ?? '')}
        onChange={(e) => onChange(e.target.valueAsNumber)}
      />
    </label>
  )
}

export function Calculator({ data }: { data: Widget<'calculator'> }) {
  const { inputs, outputs } = data
  const initial = () => new Map(inputs.map((i) => [i.id, i.value]))
  const [values, set] = useState(initial)
  const results = useMemo(
    () =>
      outputs.map(
        (o) =>
          compileFormula(
            o.formula,
            inputs.map((i) => i.id),
          )!,
      ),
    [inputs, outputs],
  )
  const axis = inputs.find((i) => i.id === data.plot)
  const sample = axis ? sampleSlider(axis, values.get(axis.id)!) : undefined
  const samples = axis && sample ? sample.values.map((v) => results[0](new Map(values).set(axis.id, v))) : []
  const canPlot = samples.every((n) => Number.isFinite(n) && Math.abs(n) <= 1e15)
  return (
    <>
      {inputs.map((field) => (
        <Slider
          key={field.id}
          control={field}
          value={values.get(field.id)!}
          onChange={(v) => set(new Map(values).set(field.id, v))}
        />
      ))}
      <dl className={s.results} aria-live="polite">
        {outputs.map((o, i) => {
          const value = results[i](values)
          return (
            <div key={i}>
              <dt>{o.label}</dt>
              <dd>
                {Number.isFinite(value)
                  ? (o.prefix ?? '') + formatNumber(value, o.digits) + (o.unit ?? '')
                  : 'Undefined'}
              </dd>
            </div>
          )
        })}
      </dl>
      {axis &&
        sample &&
        (canPlot ? (
          <Graph
            selection={sample}
            data={{
              type: 'chart',
              kind: 'area',
              title: outputs[0].label,
              labels: sample.values.map((n) => formatNumber(n) + (axis.unit ?? '')),
              prefix: outputs[0].prefix,
              unit: outputs[0].unit,
              series: [{ label: outputs[0].label + ' by ' + axis.label, values: samples }],
            }}
          />
        ) : (
          <p role="status">The chart is undefined over part of this range.</p>
        ))}
      <div className={s.between}>
        <details className={s.formula}>
          <summary>Formulas</summary>
          {outputs.map((o, i) => (
            <code key={i}>
              {o.label} = {o.formula}
            </code>
          ))}
        </details>
        <button type="button" className={s.small} onClick={() => set(initial())}>
          <RotateCcw size={14} /> Reset
        </button>
      </div>
    </>
  )
}

export function Actions({ data }: { data: Widget<'actions'> }) {
  const draft = useContext(ReplyDraft)
  const [added, index] = useState(-1)
  return (
    <div className={s.actions}>
      {data.items.map((a, i) => {
        if (a.kind === 'link')
          return (
            <a key={i} target="_blank" rel="noreferrer noopener" href={a.url}>
              <ArrowUpRight size={16} />
              <span>{a.label}</span>
              <small>{new URL(a.url).hostname}</small>
            </a>
          )
        if (a.kind === 'copy')
          return (
            <div key={i}>
              <span>{a.label}</span>
              <CodexCopyButton label={'Copy ' + a.label} value={a.text} />
            </div>
          )
        return (
          <button
            key={i}
            type="button"
            disabled={!draft}
            onClick={() => {
              draft?.(a.text)
              index(i)
            }}
          >
            {i === added ? <Check size={15} /> : <CornerDownLeft size={15} />}
            {a.label}
            <small>{i === added ? 'Added to draft' : 'Add to draft'}</small>
          </button>
        )
      })}
    </div>
  )
}

export function Cards({ data }: { data: Widget<'cards'> }) {
  const track = useRef<HTMLDivElement>(null)
  const [position, set] = useState({ before: false, after: true })
  const carousel = data.items.length > 2
  const move = (d: number) => {
    const viewport = track.current
    if (!viewport) return
    viewport.scrollBy({
      left: d * ((viewport.firstElementChild?.clientWidth ?? viewport.clientWidth) + 10),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }
  return (
    <>
      {carousel && (
        <div className={s.tools}>
          <button
            type="button"
            className={s.small}
            disabled={!position.before}
            onClick={() => move(-1)}
            aria-label="Previous card"
          >
            <ChevronLeft size={15} />
          </button>
          <button
            type="button"
            className={s.small}
            disabled={!position.after}
            onClick={() => move(1)}
            aria-label="Next card"
          >
            <ChevronRight size={15} />
          </button>
        </div>
      )}
      <div
        className={carousel ? s.track : s.cards}
        ref={track}
        role="group"
        aria-label={data.title}
        tabIndex={carousel ? 0 : undefined}
        onScroll={(e) => {
          const el = e.currentTarget
          set({ before: el.scrollLeft > 1, after: el.scrollLeft + el.clientWidth < el.scrollWidth - 2 })
        }}
      >
        {data.items.map((card, i) => (
          <div key={i}>
            <strong>{card.title}</strong>
            {card.note && <p className={s.note}>{card.note}</p>}
            {card.facts && (
              <dl className={s.facts}>
                {card.facts.map((item, j) => (
                  <div key={j}>
                    <dt>{item.label}</dt>
                    <dd data-tone={item.tone}>{item.value}</dd>
                    {item.note && <dd className={s.note}>{item.note}</dd>}
                  </div>
                ))}
              </dl>
            )}
            {card.url && (
              <a target="_blank" rel="noreferrer noopener" href={card.url}>
                {new URL(card.url).hostname} <ArrowUpRight size={14} />
              </a>
            )}
          </div>
        ))}
      </div>
    </>
  )
}
