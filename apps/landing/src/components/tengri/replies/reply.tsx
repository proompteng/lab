'use client'

import { useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { Graph } from './chart'
import { DataTable } from './data-table'
import { Locations } from './map'
import { parseReply, type Panel, type Reply, type Widget } from './schema'
import { Actions, Calculator, Cards, Checklist, Controls, Quiz, Writing } from './widgets'
import s from './reply.module.css'

function Roadmap({ data }: { data: Widget<'gantt'> }) {
  return (
    <div className={s.road} role="region" tabIndex={0} aria-label={data.title + ' schedule'}>
      <table aria-label={data.title}>
        <thead>
          <tr>
            <th scope="col">Task</th>
            {data.labels.map((x, i) => (
              <th scope="col" key={i}>
                {x}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.items.map(({ label, start, end, tone }, i) => (
            <tr key={i}>
              <th scope="row">{label}</th>
              {start > 0 && <td colSpan={start} />}
              <td colSpan={end - start + 1}>
                <span className={s.bar} data-tone={tone} title={data.labels[start] + ' – ' + data.labels[end]}>
                  <span className="sr-only">
                    {data.labels[start]} – {data.labels[end]}
                  </span>
                </span>
              </td>
              {end + 1 < data.labels.length && <td colSpan={data.labels.length - end - 1} />}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PanelBody({ data }: { data: Panel }) {
  switch (data.type) {
    case 'chart':
      return <Graph data={data} />
    case 'map':
      return <Locations data={data} />
    case 'gantt':
      return <Roadmap data={data} />
    case 'table':
      return <DataTable title={data.title} headings={data.columns} rows={data.rows.map((values) => ({ values }))} />
    case 'checklist':
      return <Checklist data={data} />
    case 'calculator':
      return <Calculator data={data} />
    case 'quiz':
      return <Quiz data={data} />
    case 'form':
      return <Controls data={data} />
    case 'writing':
      return <Writing data={data} />
    case 'actions':
      return <Actions data={data} />
    case 'cards':
      return <Cards data={data} />
    case 'sources':
      return (
        <div className={s.sources}>
          {data.items.map(({ url, label, note }, i) => (
            <a href={url} key={i} target="_blank" rel="noreferrer noopener">
              <small>{new URL(url).hostname}</small>
              {label} <ArrowUpRight size={14} />
              {note && <span>{note}</span>}
            </a>
          ))}
        </div>
      )
    case 'progress':
      return data.items.map((item, i) => (
        <div key={i} className={s.item}>
          <div className={s.between}>
            <span>{item.label}</span>
            <span>
              {item.value.toLocaleString('en-US')}
              {item.unit ?? (item.max === 100 ? '%' : ' / ' + item.max.toLocaleString('en-US'))}
            </span>
          </div>
          <progress
            className={s.meter}
            data-tone={item.tone}
            value={item.value}
            max={item.max}
            aria-label={item.label}
          />
          {item.note && <p className={s.note}>{item.note}</p>}
        </div>
      ))
    case 'metrics':
      return (
        <dl className={s.results}>
          {data.items.map((item, i) => (
            <div key={i}>
              <dt>{item.label}</dt>
              <dd data-tone={item.tone}>{item.value}</dd>
              {item.note && <dd className={s.note}>{item.note}</dd>}
            </div>
          ))}
        </dl>
      )
    case 'details':
      return data.items.map(({ label, text }, i) => (
        <details key={i} className={s.disclosure}>
          <summary>{label}</summary>
          <p>{text}</p>
        </details>
      ))
    case 'timeline':
      return (
        <ol className={s.timeline}>
          {data.items.map(({ label, note, tone, time }, i) => (
            <li key={i}>
              <span data-tone={tone} aria-hidden />
              <strong>
                {time && <small>{time}</small>}
                {label}
              </strong>
              {note && <p className={s.note}>{note}</p>}
            </li>
          ))}
        </ol>
      )
  }
}

function Views({ data }: { data: Extract<Reply, { type: 'tabs' }> }) {
  const [tab, select] = useState(0)
  const id = useId()
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  return (
    <>
      <div className={s.tabs} role="tablist" aria-label={data.title}>
        {data.items.map((item, i) => (
          <button
            key={i}
            type="button"
            role="tab"
            id={id + '-b' + i}
            aria-selected={tab === i}
            tabIndex={tab === i ? 0 : -1}
            ref={(el) => {
              buttons.current[i] = el
            }}
            aria-controls={id + '-p' + i}
            onClick={() => select(i)}
            onKeyDown={(e) => {
              const n = data.items.length
              const next =
                e.key === 'ArrowRight'
                  ? (i + 1) % n
                  : e.key === 'ArrowLeft'
                    ? (i + n - 1) % n
                    : e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? n - 1
                        : -1
              if (next < 0) return
              e.preventDefault()
              e.stopPropagation()
              select(next)
              buttons.current[next]?.focus()
            }}
          >
            {item.title}
          </button>
        ))}
      </div>
      {data.items.map((item, i) => (
        <div role="tabpanel" tabIndex={0} key={i} id={id + '-p' + i} aria-labelledby={id + '-b' + i} hidden={i !== tab}>
          <PanelBody data={item} />
          {item.note && <p className={s.note}>{item.note}</p>}
        </div>
      ))}
    </>
  )
}

function Body({ data }: { data: Reply }) {
  if (data.type === 'tabs') return <Views data={data} />
  if (data.type === 'dashboard')
    return data.items.map((block, i) => (
      <section className={s.section} key={i} aria-label={block.title}>
        <div className={s.sub}>{block.title}</div>
        <PanelBody data={block} />
        {block.note && <p className={s.note}>{block.note}</p>}
      </section>
    ))
  return <PanelBody data={data} />
}

export default function InteractiveReply({ source, children }: { source: string; children: ReactNode }) {
  const data = useMemo(() => parseReply(source), [source])
  if (!data) return children
  return (
    <section className={s.reply} aria-label={data.title} data-reply={data.type}>
      <div className={s.title}>{data.title}</div>
      <Body data={data} />
      {data.note && <p className={s.note}>{data.note}</p>}
    </section>
  )
}
