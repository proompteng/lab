'use client'

import { useEffect, useId, useRef, useState, type PointerEvent } from 'react'
import { ChartNoAxesCombined, Table2 } from 'lucide-react'
import { DataTable } from './data-table'
import { axis, color, formatValue, label, polar, treemap, type Chart } from './chart-geometry'
import styles from './chart.module.css'

type Series = Chart['series'][number] & { index: number }
type Selection = { index: number; positions: number[] }
type Props = {
  data: Chart
  width: number
  shown: Series[]
  active: number
  pick: (i: number) => void
  selection?: Selection
}
const trim = (value: string, n: number) => (value.length > n ? value.slice(0, n - 1) + '…' : value)

function Plot({ data, width, shown, active, pick, selection }: Props) {
  const { labels, kind } = data
  const id = useId()
  const n = labels.length
  const points = kind === 'scatter' || kind === 'bubble'
  const grouped = kind === 'bar' || kind === 'histogram' || kind === 'waterfall' || kind === 'box'
  let total = 0
  const sums =
    kind === 'waterfall'
      ? shown[0].values.map((v) => {
          total += v
          return total
        })
      : []
  const yAxis = axis(sums.length ? sums : shown.flatMap((r) => r.values), grouped || kind === 'area')
  const left = Math.max(32, ...yAxis.ticks.map((v) => label(v).length * 7 + 10))
  const top = 17,
    bottom = width < 410 ? 198 : 231
  const span = width - left - 17
  const slot = span / n
  const xAxis = data.x ? axis(data.x, false, Math.max(2, Math.floor(span / 85))) : null
  const x = (i: number) =>
    left +
    (selection
      ? span * selection.positions[i]
      : xAxis
        ? span * xAxis.fraction(data.x![i])
        : grouped || n === 1
          ? (i + 0.5) * slot
          : (i * span) / (n - 1))
  const y = (v: number) => bottom - yAxis.fraction(v) * (bottom - top)
  function move(e: PointerEvent<SVGSVGElement>) {
    if (e.pointerType === 'touch' && e.type === 'pointermove') return
    const rect = e.currentTarget.getBoundingClientRect()
    const dx = ((e.clientX - rect.left) * width) / rect.width
    const dy = ((e.clientY - rect.top) * (bottom + 35)) / rect.height
    let min = Infinity,
      near = 0
    for (let i = 0; i < n; i++) {
      const d = (x(i) - dx) ** 2 + (points ? Math.min(...shown.map((row) => (y(row.values[i]) - dy) ** 2)) : 0)
      if (d < min) {
        min = d
        near = i
      }
    }
    pick(near)
  }
  const fraction = kind === 'histogram' ? 0.96 : 0.74
  const bar = Math.max(0.1, Math.min(58, (slot * fraction) / shown.length))
  const labelStride = Math.max(1, Math.ceil(58 / slot))
  const ticks = new Set([0, n - 1])
  let lastTick = 0
  for (let i = 1; i < n - 1; i++) {
    if (x(i) - x(lastTick) >= 64 && x(n - 1) - x(i) >= 64) {
      ticks.add(i)
      lastTick = i
    }
  }
  const diameter = Math.max(...(data.sizes ?? [1]))
  return (
    <svg viewBox={'0 0 ' + width + ' ' + (bottom + 35)} onPointerMove={move} onPointerDown={move} aria-hidden>
      <defs>
        {shown.map((r) => (
          <linearGradient key={r.index} id={id + '-a' + r.index} x1="0" x2="0" y1="0" y2="1">
            <stop stopColor={color(r.index)} stopOpacity=".32" />
            <stop offset="1" stopColor={color(r.index)} stopOpacity=".03" />
          </linearGradient>
        ))}
      </defs>
      {yAxis.ticks.map((tick, i) => (
        <g key={i}>
          <text x={left - 8} y={y(tick) + 4} textAnchor="end">
            {label(tick)}
          </text>
          <line x1={left} y1={y(tick)} x2={left + span} y2={y(tick)} stroke={tick === 0 ? '#55555e' : '#35353b'} />
        </g>
      ))}
      {xAxis
        ? xAxis.ticks.map((tick, i) => (
            <text
              key={i}
              x={left + span * xAxis.fraction(tick)}
              y={bottom + 22}
              textAnchor={i === 0 ? 'start' : i === xAxis.ticks.length - 1 ? 'end' : 'middle'}
            >
              {label(tick)}
            </text>
          ))
        : labels.map((l, i) => {
            if (!ticks.has(i)) return null
            const align = n === 1 ? 'middle' : i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'
            return (
              <text key={i} x={x(i)} y={bottom + 22} textAnchor={align}>
                {trim(l, Math.max(3, Math.min(11, Math.floor((slot * labelStride) / 7))))}
              </text>
            )
          })}
      {active >= 0 && (
        <line stroke="#92929b" strokeDasharray="3 4" x1={x(active)} x2={x(active)} y1={top} y2={bottom} />
      )}
      {kind === 'box'
        ? labels.map((_, i) => {
            const [a, b, c, d, e] = shown.map((r) => y(r.values[i])),
              mid = x(i),
              w = Math.min(slot * 0.6, 38)
            return (
              <g key={i} stroke={color(0)} strokeWidth="1.5">
                <path
                  d={
                    'M' +
                    mid +
                    ' ' +
                    a +
                    'V' +
                    e +
                    'M' +
                    (mid - w / 4) +
                    ' ' +
                    a +
                    'h' +
                    w / 2 +
                    'M' +
                    (mid - w / 4) +
                    ' ' +
                    e +
                    'h' +
                    w / 2
                  }
                />
                <rect
                  x={mid - w / 2}
                  width={w}
                  y={d}
                  height={b - d}
                  rx={2}
                  fill={active === i ? '#6094dd' : '#374c6b'}
                />
                <line stroke="#fff" x1={mid - w / 2} x2={mid + w / 2} y1={c} y2={c} />
              </g>
            )
          })
        : shown.map((row, j) => {
            const ink = color(row.index)
            if (grouped)
              return (
                <g key={row.index}>
                  {row.values.map((v, i) => {
                    const base = kind === 'waterfall' && i ? sums[i - 1] : 0
                    const a = y(base),
                      b = y(sums[i] ?? v)
                    const dx = x(i) - (bar * shown.length) / 2 + bar * j
                    return (
                      <g key={i}>
                        {sums.length > 0 && i > 0 && (
                          <line x1={x(i - 1) + bar / 2} y1={a} x2={dx} y2={a} strokeDasharray="3 2" stroke="#888893" />
                        )}
                        <rect
                          x={dx}
                          width={bar * 0.96}
                          y={Math.min(a, b)}
                          height={Math.abs(a - b)}
                          rx={Math.min(3, bar / 6, Math.abs(a - b) / 2)}
                          fill={kind === 'waterfall' ? (v < 0 ? '#ef9387' : '#63d6bd') : ink}
                          opacity={active < 0 || i === active ? 1 : 0.58}
                        />
                      </g>
                    )
                  })}
                </g>
              )
            const line = row.values.map((v, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(v)).join('')
            return (
              <g key={row.index}>
                {kind === 'area' && (
                  <path
                    d={line + 'L' + x(n - 1) + ' ' + y(0) + 'L' + x(0) + ' ' + y(0) + 'Z'}
                    fill={'url(#' + id + '-a' + row.index + ')'}
                  />
                )}
                {!points && (
                  <path
                    d={line}
                    strokeWidth="2"
                    stroke={ink}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    fill="none"
                  />
                )}
                {row.values.map((v, i) => {
                  if (!points && n > 28 && i !== active) return null
                  const size = data.sizes ? Math.max(2, Math.sqrt(data.sizes[i] / diameter) * 15) : points ? 3.6 : 2.7
                  return (
                    <circle
                      key={i}
                      cx={x(i)}
                      cy={y(v)}
                      r={size + (active === i ? 1.5 : 0)}
                      fill={ink}
                      fillOpacity={data.sizes?.length ? 0.62 : 1}
                      strokeWidth={active === i ? 2 : 1}
                      stroke={active === i ? '#f9f9fd' : data.sizes ? ink : '#19191d'}
                    />
                  )
                })}
              </g>
            )
          })}
    </svg>
  )
}

function Horizontal({ data, width, shown, active, pick }: Props) {
  const { labels, kind } = data
  const funnel = kind === 'funnel'
  const left = Math.min(width * 0.33, 142),
    span = width - left - 10
  const range = axis(
    shown.flatMap((s) => s.values),
    true,
  )
  const x = (v: number) => left + range.fraction(v) * span
  const rowHeight = Math.max(32, shown.length * 11 + 12)
  const bottom = labels.length * rowHeight
  return (
    <svg aria-hidden viewBox={'0 0 ' + width + ' ' + (bottom + 24)}>
      {range.ticks.map((v, i) => (
        <g key={i}>
          {!funnel && <line x1={x(v)} x2={x(v)} y1={0} y2={bottom} stroke={v === 0 ? '#66666d' : '#333338'} />}
          {!funnel && (
            <text
              x={x(v)}
              y={bottom + 18}
              textAnchor={i === range.ticks.length - 1 ? 'end' : i === 0 ? 'start' : 'middle'}
            >
              {label(v)}
            </text>
          )}
        </g>
      ))}
      {labels.map((s, i) => {
        const h = (rowHeight - 10) / shown.length
        return (
          <g
            key={i}
            transform={'translate(0,' + i * rowHeight + ')'}
            onPointerMove={() => pick(i)}
            onPointerDown={() => pick(i)}
          >
            <rect width={width} height={rowHeight} fill="transparent" />
            <text x="0" y={rowHeight / 2 + 4}>
              {trim(s, Math.floor((left - 8) / 6.8))}
            </text>
            {shown.map((row, j) => {
              const v = row.values[i],
                bar = Math.abs(x(v) - x(0))
              return (
                <rect
                  key={j}
                  x={funnel ? left + (span - bar) / 2 : Math.min(x(v), x(0))}
                  width={bar}
                  y={j * h + 5}
                  height={h - 2}
                  rx={3}
                  fill={funnel ? '#58cbbd' : color(row.index)}
                  opacity={active === i ? 1 : funnel ? 0.95 - (i * 0.5) / labels.length : 0.87}
                />
              )
            })}
          </g>
        )
      })}
    </svg>
  )
}

function Polar({ data, width, shown, active, pick }: Props) {
  const { kind, labels } = data
  const values = shown[0].values,
    total = values.reduce((a, b) => a + b, 0)
  const cx = width / 2,
    cy = 122
  if (kind === 'treemap')
    return (
      <svg viewBox={'0 0 ' + width + ' 233'} aria-hidden>
        {treemap(values, { x: 0, y: 0, w: width, h: 233 }).map(({ index, x, y, w, h }) => (
          <g key={index} onPointerMove={() => pick(index)} onPointerDown={() => pick(index)}>
            <rect
              x={x + 1}
              y={y + 1}
              width={Math.max(0, w - 2)}
              height={Math.max(h - 2, 0)}
              rx={4}
              fill={color(index)}
              opacity={active < 0 || active === index ? 0.9 : 0.62}
            />
            {h > 22 && w > 42 && (
              <text className={styles.ink} textAnchor="middle" x={x + w / 2} y={y + h / 2 + 4}>
                {trim(labels[index], Math.floor((w - 16) / 7.6))}
              </text>
            )}
          </g>
        ))}
      </svg>
    )
  if (kind === 'radar') {
    const n = labels.length,
      max = Math.max(...shown.flatMap((r) => r.values)) || 1
    const radius = Math.min(87, width * 0.28)
    const point = (i: number, v: number) => polar(cx, cy, radius * v, i / n)
    const shape = (f: (i: number) => number) =>
      labels
        .map((_, i) => {
          const p = point(i, f(i))
          return p.x + ',' + p.y
        })
        .join(' ')
    return (
      <svg viewBox={'0 0 ' + width + ' 244'} aria-hidden>
        {[1, 0.75, 0.5, 0.25].map((f) => (
          <polygon key={f} points={shape(() => f)} fill="none" stroke="#46464d" />
        ))}
        {shown.map((s) => (
          <polygon
            key={s.index}
            points={shape((i) => s.values[i] / max)}
            fill={color(s.index)}
            fillOpacity=".16"
            stroke={color(s.index)}
            strokeWidth="1.8"
          />
        ))}
        {labels.map((name, i) => {
          const p = point(i, 1.18),
            end = point(i, 1)
          const cap = Math.min(13, Math.max(3, Math.floor(((width / 2 - Math.abs(cx - p.x)) * 2) / 7.7)))
          return (
            <g key={i} onPointerMove={() => pick(i)} onPointerDown={() => pick(i)}>
              <text x={p.x} y={p.y + 4} textAnchor="middle">
                {trim(name, cap)}
              </text>
              <line
                x1={cx}
                y1={cy}
                x2={end.x}
                y2={end.y}
                stroke={i === active ? '#fff' : '#66666f'}
                strokeDasharray="3 3"
              />
              <line x1={cx} y1={cy} x2={p.x} y2={p.y} stroke="transparent" strokeWidth="24" />
            </g>
          )
        })}
      </svg>
    )
  }
  let start = 0
  const outer = Math.min(102, cx - 6)
  return (
    <svg viewBox={'0 0 ' + width + ' 244'} aria-hidden>
      {values.map((v, i) => {
        const from = start
        start += v / total
        if (!v) return null
        const r = i === active ? outer + 4 : outer,
          inner = kind === 'donut' ? r * 0.61 : 0
        const mid = (r + inner) / 2
        const length = 2 * Math.PI * mid
        return (
          <circle
            key={i}
            cx={cx}
            cy={cy}
            r={mid}
            fill="none"
            strokeWidth={r - inner}
            stroke={color(i)}
            strokeDasharray={Math.max(0.02, (length * v) / total - (v === total ? 0 : 1)) + ' ' + length}
            transform={'rotate(' + (from * 360 - 90) + ' ' + cx + ' ' + cy + ')'}
            onPointerMove={() => pick(i)}
            onPointerDown={() => pick(i)}
          />
        )
      })}
      {kind === 'donut' && (
        <text className={styles.total} x={cx} y={cy + 6} textAnchor="middle">
          {active < 0 ? label(total) : label((100 * values[active]) / total) + '%'}
        </text>
      )}
    </svg>
  )
}

function Heatmap({ data }: { data: Chart }) {
  const bound = Math.max(...data.series.flatMap((s) => s.values.map(Math.abs))) || 1
  return (
    <div className={styles.heat} role="region" tabIndex={0} aria-label={data.title + ' heatmap'}>
      <table>
        <thead>
          <tr>
            <th />
            {data.labels.map((s, i) => (
              <th key={i} scope="col">
                {s}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.series.map((r, i) => (
            <tr key={i}>
              <th scope="row">{r.label}</th>
              {r.values.map((v, j) => (
                <td
                  key={j}
                  style={{
                    background:
                      'rgba(' +
                      (v < 0 ? '194,74,82' : '17,149,138') +
                      ',' +
                      (0.11 + (0.62 * Math.abs(v)) / bound) +
                      ')',
                  }}
                >
                  {formatValue(v, data)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function Graph({ data, selection }: { data: Chart; selection?: Selection }) {
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(540)
  const [hovered, pick] = useState(-1)
  const active = hovered < data.labels.length ? hovered : -1
  const [table, showTable] = useState(false)
  const [hidden, hide] = useState<number[]>([])
  useEffect(() => {
    const elem = host.current
    if (!elem) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setWidth(Math.max(200, Math.floor(entry.contentRect.width)))
    })
    observer.observe(elem)
    return () => observer.disconnect()
  }, [])
  const { kind, labels, series, x, sizes } = data
  const shown = series.map((row, index) => ({ ...row, index })).filter((r) => !hidden.includes(r.index))
  const segmented = ['donut', 'pie', 'treemap'].includes(kind)
  const polar = segmented || kind === 'radar'
  const detail = (i: number) =>
    [
      labels[i],
      ...(x ? ['x = ' + x[i] + (data.xUnit ?? '')] : []),
      ...shown.map((row) => row.label + ' ' + formatValue(row.values[i], data)),
      ...(sizes ? ['Size ' + sizes[i]] : []),
    ].join(' · ')
  const highlighted = active >= 0 ? active : (selection?.index ?? -1)
  const idx = Math.max(0, highlighted)
  const props = { data, width, shown, active: highlighted, pick, selection }
  return (
    <div ref={host} className={styles.chart}>
      <div className={styles.toolbar}>
        <span>{[data.prefix, data.unit].filter(Boolean).join(' ') || kind}</span>
        <button type="button" onClick={() => showTable(!table)} aria-pressed={table}>
          {table ? <ChartNoAxesCombined size={14} aria-hidden /> : <Table2 size={14} aria-hidden />}
          {table ? 'Chart' : 'Data'}
        </button>
      </div>
      {table ? (
        <DataTable
          title={data.title}
          headings={[
            'Label',
            ...(x ? ['x' + (data.xUnit ? ' (' + data.xUnit + ')' : '')] : []),
            ...series.map((s) => s.label),
            ...(sizes ? ['Size'] : []),
          ]}
          rows={labels.map((v, i) => ({
            values: [v, ...(x ? [x[i]] : []), ...series.map((s) => s.values[i]), ...(sizes ? [sizes[i]] : [])],
          }))}
        />
      ) : kind === 'heatmap' ? (
        <Heatmap data={data} />
      ) : (
        <>
          <div
            className={styles.plot}
            role="slider"
            aria-label={data.title + ' values'}
            tabIndex={0}
            aria-valuemin={1}
            aria-valuemax={labels.length}
            aria-valuenow={idx + 1}
            aria-valuetext={detail(idx)}
            onFocus={() => pick(idx)}
            onBlur={() => pick(-1)}
            onPointerLeave={(e) => {
              if (e.pointerType === 'mouse' && document.activeElement !== e.currentTarget) pick(-1)
            }}
            onKeyDown={(e) => {
              const shift =
                e.key === 'ArrowRight' || e.key === 'ArrowUp'
                  ? 1
                  : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
                    ? -1
                    : 0
              if (!shift && !['End', 'Home', 'Escape'].includes(e.key)) return
              e.preventDefault()
              e.stopPropagation()
              pick(
                e.key === 'Escape'
                  ? -1
                  : e.key === 'End'
                    ? labels.length - 1
                    : e.key === 'Home'
                      ? 0
                      : Math.min(labels.length - 1, Math.max(0, idx + shift)),
              )
            }}
          >
            {polar ? (
              <Polar {...props} />
            ) : kind === 'horizontal' || kind === 'funnel' ? (
              <Horizontal {...props} />
            ) : (
              <Plot {...props} />
            )}
            {active >= 0 && (
              <span className={styles.tip} data-side={active < labels.length / 2 ? 'right' : 'left'}>
                {detail(active)}
              </span>
            )}
          </div>
          {segmented ? (
            <div className={styles.legend}>
              {labels.map((l, i) => (
                <button type="button" key={i} aria-pressed={i === active} onClick={() => pick(i === active ? -1 : i)}>
                  <i style={{ backgroundColor: color(i) }} />
                  {l}
                </button>
              ))}
            </div>
          ) : series.length > 1 && kind !== 'box' ? (
            <div className={styles.legend}>
              {series.map((row, i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={!hidden.includes(i)}
                  disabled={shown.length === 1 && !hidden.includes(i)}
                  onClick={() => hide(hidden.includes(i) ? hidden.filter((h) => h !== i) : [...hidden, i])}
                >
                  <i style={{ backgroundColor: color(i) }} />
                  {row.label}
                </button>
              ))}
            </div>
          ) : (
            <div className={styles.key}>
              {kind === 'box' ? 'Minimum · Q1 · Median · Q3 · Maximum' : series[0].label}
            </div>
          )}
        </>
      )}
    </div>
  )
}
