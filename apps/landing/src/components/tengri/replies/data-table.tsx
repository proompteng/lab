'use client'

import { useMemo, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, Download, Search } from 'lucide-react'
import { csv, downloadText, selectRows, type Sort, type Value } from './data'
import styles from './data-table.module.css'

export type DataRow = { values: Value[]; content?: ReactNode[] }

export function DataTable({
  title,
  headings,
  head,
  rows,
}: {
  title: string
  headings: string[]
  head?: ReactNode[]
  rows: DataRow[]
}) {
  const [sort, setSort] = useState<Sort | null>(null)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState(false)
  const selected = useMemo(() => selectRows(rows, query, sort), [query, sort, rows])
  const name = 'Filter ' + title
  const exportLabel = 'Download ' + title + ' as CSV'
  return (
    <div className={styles.frame}>
      <div className={styles.tools}>
        {search ? (
          <input
            autoFocus
            aria-label={name}
            placeholder="Filter rows"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setQuery('')
                setSearch(false)
              }
            }}
          />
        ) : (
          <button aria-label={name} title={name} type="button" onClick={() => setSearch(true)}>
            <Search size={14} aria-hidden /> Filter
          </button>
        )}
        <span role="status">
          {query ? selected.length + ' of ' : ''}
          {rows.length} {rows.length === 1 ? 'row' : 'rows'}
        </span>
        <button
          type="button"
          aria-label={exportLabel}
          title={exportLabel}
          disabled={!selected.length}
          onClick={() => downloadText(csv([headings, ...selected.map((r) => r.values)]), 'table.csv', true)}
        >
          <Download size={14} aria-hidden /> CSV
        </button>
      </div>
      <div className={styles.scroll} tabIndex={0} role="region" aria-label={title + ' rows'}>
        <table aria-label={title}>
          <thead>
            <tr>
              {headings.map((label, index) => {
                const active = sort?.index === index
                const Icon = active ? (sort.descending ? ArrowDown : ArrowUp) : ArrowUpDown
                return (
                  <th
                    key={index}
                    scope="col"
                    aria-sort={active ? (sort.descending ? 'descending' : 'ascending') : 'none'}
                  >
                    <div className={styles.col}>
                      {head?.[index] ?? label}
                      <button
                        type="button"
                        title={active && sort.descending ? 'Clear sort' : 'Sort by ' + label}
                        aria-label={'Sort by ' + label}
                        onClick={() =>
                          setSort(
                            !active
                              ? { index, descending: false }
                              : sort.descending
                                ? null
                                : { index, descending: true },
                          )
                        }
                      >
                        <Icon size={13} aria-hidden />
                      </button>
                    </div>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {selected.map((row) => (
              <tr key={rows.indexOf(row)}>
                {row.values.map((v, i) => (
                  <td key={i}>{row.content?.[i] ?? v}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!selected.length && <p className={styles.empty}>No matching rows</p>}
      </div>
    </div>
  )
}
