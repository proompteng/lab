export type Value = string | number
export function csv(rows: Value[][]) {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const raw = String(cell)
          // Keep numbers numeric. Spreadsheet applications can interpret leading
          // whitespace before a formula as an instruction, even inside quotes.
          const text =
            typeof cell === 'string' &&
            (/^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(cell) || /^[\t\r\n]/.test(cell)) &&
            !/^-?\d+(?:\.\d+)?$/.test(cell)
              ? "'" + cell
              : raw
          return '"' + text.replaceAll('"', '""') + '"'
        })
        .join(','),
    )
    .join('\r\n')
}

export function downloadText(text: string, name: string, csvFile = false) {
  const href = URL.createObjectURL(
    new Blob([text], { type: csvFile ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' }),
  )
  const link = document.createElement('a')
  link.href = href
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 30000)
}
export type Sort = { index: number; descending: boolean }

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
function numeric(s: Value) {
  const v = String(s).trim()
  if (!/^[-+]?[€$£]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/.test(v)) return null
  return Number(v.replace(/[€$£,%]/g, '')) / (v.endsWith('%') ? 100 : 1)
}

export function selectRows<T extends { values: Value[] }>(rows: T[], query: string, sort: Sort | null) {
  const search = query.toLowerCase().trim()
  const filtered = search ? rows.filter((r) => r.values.some((v) => String(v).toLowerCase().includes(search))) : rows
  if (!sort) return filtered
  const { index, descending } = sort
  const allNumeric = filtered.every((row) => numeric(row.values[index]) !== null)
  return [...filtered].sort((a, b) => {
    const x = a.values[index],
      y = b.values[index]
    const diff = allNumeric ? Number(numeric(x)) - Number(numeric(y)) : collator.compare(String(x), String(y))
    return descending ? -diff : diff
  })
}
