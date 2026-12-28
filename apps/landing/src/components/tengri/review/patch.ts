import type { ReviewFile } from '@/lib/tengri/review-api'

export type Side = 'LEFT' | 'RIGHT'
export type Line = { number: number; text: string; changed?: [number, number]; noNewline?: true }
export type Pair = { kind: 'same' | 'change'; left?: Line; right?: Line }
export type Gap = { kind: 'gap'; left: number; right: number; count?: number }
export type Hunk = { gap?: Gap; rows: Pair[] }

function shared(a: string, b: string) {
  let start = 0,
    end = 0
  const length = Math.min(a.length, b.length)
  while (start < length && a[start] === b[start]) start++
  while (end < length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return { start, end }
}

function change(left?: Line, right?: Line): Pair {
  if (!left || !right) return { kind: 'change', left, right }
  const { start, end } = shared(left.text, right.text)
  const mark = (line: Line): Line =>
    start + end < line.text.length && start + end > 0 ? { ...line, changed: [start, line.text.length - end] } : line
  return { kind: 'change', left: mark(left), right: mark(right) }
}

// Match the most similar replacements within one uninterrupted change.
// A positional zip would put the old line next to unrelated insertions.
// Bound the alignment matrix for generated files or wholesale rewrites.
function align(before: Line[], after: Line[]) {
  const a = before.length,
    b = after.length
  if (!a || !b || a * b > 12_000) {
    return Array.from({ length: Math.max(a, b) }, (_, i) => change(before[i], after[i]))
  }
  const scores = Array.from({ length: a + 1 }, () => new Float64Array(b + 1))
  for (let i = a - 1; i >= 0; i--) {
    const l = before[i].text.slice(0, 240).trim()
    for (let j = b - 1; j >= 0; j--) {
      const r = after[j].text.slice(0, 240).trim()
      const { start, end } = shared(l, r)
      const similarity = (start + end) / Math.max(1, l.length, r.length)
      scores[i][j] = Math.max(scores[i + 1][j], scores[i][j + 1], scores[i + 1][j + 1] + 0.2 + similarity)
    }
  }
  const pairs: Pair[] = []
  let i = 0,
    j = 0
  while (i < a || j < b) {
    if (j === b || (i < a && scores[i][j] === scores[i + 1][j])) pairs.push(change(before[i++]))
    else if (i === a || scores[i][j] === scores[i][j + 1]) pairs.push(change(undefined, after[j++]))
    else pairs.push(change(before[i++], after[j++]))
  }
  return pairs
}

export type Patch = { hunks: Hunk[]; trailing?: Gap; incomplete: boolean; lines: number; tooLarge?: boolean }
export function parsePatch(file: ReviewFile): Patch {
  const hunks: Hunk[] = []
  // Avoid allocating a DOM proportional to an unbounded generated file.
  const large: Patch = { hunks, lines: 0, incomplete: true, tooLarge: true }
  if (file.patch && file.patch.length > 1024 * 1024) return large
  const raw = file.patch?.split('\n', 20_001) ?? []
  if (raw.length > 20_000) return large
  let i = 0,
    left = 1,
    right = 1,
    adds = 0,
    dels = 0,
    lines = 0,
    invalid = false
  while (i < raw.length) {
    const header = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/.exec(raw[i++])
    if (!header) {
      if (i < raw.length || raw[i - 1]) invalid = true
      break
    }
    const oldCount = Number(header[2] ?? 1),
      newCount = Number(header[4] ?? 1)
    const oldStart = Number(header[1]) + (oldCount === 0 ? 1 : 0),
      newStart = Number(header[3]) + (newCount === 0 ? 1 : 0)
    const skip = newStart - right
    if (skip < 0 || skip !== oldStart - left) {
      invalid = true
      break
    }
    const gap: Gap | undefined = skip ? { kind: 'gap', left, right, count: skip } : undefined
    left = oldStart
    right = newStart
    const rows: Pair[] = []
    let removed: Line[] = [],
      added: Line[] = [],
      last: Line[] = []
    const flush = () => {
      if (removed.length || added.length) rows.push(...align(removed, added))
      removed = []
      added = []
    }
    while (i < raw.length && !raw[i].startsWith('@@ ')) {
      const source = raw[i++]
      if (source === '\\ No newline at end of file') {
        for (const line of last) line.noNewline = true
        continue
      }
      if (!source && i === raw.length) break
      const text = source.slice(1).replace(/\r$/, '')
      if (source.startsWith('-')) {
        const line = { number: left++, text }
        removed.push(line)
        last = [line]
        dels++
      } else if (source.startsWith('+')) {
        const line = { number: right++, text }
        added.push(line)
        last = [line]
        adds++
      } else if (source.startsWith(' ')) {
        flush()
        const oldLine = { number: left++, text },
          newLine = { number: right++, text }
        rows.push({ kind: 'same', left: oldLine, right: newLine })
        last = [oldLine, newLine]
      } else {
        invalid = true
        break
      }
    }
    flush()
    hunks.push({ gap, rows })
    lines += rows.length
    if (invalid || left !== oldStart + oldCount || right !== newStart + newCount) {
      invalid = true
      break
    }
  }
  const incomplete = invalid || adds !== file.additions || dels !== file.deletions
  const end = hunks.at(-1)?.rows.at(-1)
  const trailing: Gap | undefined =
    !incomplete && end && file.sha && file.status !== 'added' && file.status !== 'removed' && !end.right?.noNewline
      ? { kind: 'gap', left, right }
      : undefined
  return { hunks, trailing, incomplete, lines }
}

export function unified(pairs: Pair[]) {
  const result: Pair[] = []
  let added: Pair[] = []
  for (const pair of pairs) {
    if (pair.kind === 'same') {
      result.push(...added, pair)
      added = []
    } else {
      if (pair.left) result.push({ kind: 'change', left: pair.left })
      if (pair.right) added.push({ kind: 'change', right: pair.right })
    }
  }
  result.push(...added)
  return result
}

export function contextRows(gap: Gap, source: string[], start: number, end: number): Pair[] {
  const count = gap.count ?? Math.max(0, source.length - gap.right + 1)
  const rows: Pair[] = []
  for (let i = Math.max(0, start); i < Math.min(count, end); i++) {
    const text = source[gap.right - 1 + i]
    if (text === undefined) throw new Error('File context does not match this revision.')
    rows.push({ kind: 'same', left: { number: gap.left + i, text }, right: { number: gap.right + i, text } })
  }
  return rows
}

// A long PR can have thousands of small files. Bound the number of rows
// mounted at once on first paint. Tree navigation and search can still
// reveal every file. Count before parsing hunks or computing alignment.
export function deferredPatches(files: ReviewFile[]) {
  const deferred = new Set<string>()
  let budget = 1800
  for (const file of files) {
    const text = file.patch
    if (!text) continue
    let lines = 1
    for (let i = 0; i < text.length && lines <= 800; i++) {
      if (text.charCodeAt(i) === 10) lines++
    }
    if (lines > 800 || lines > budget || text.length > 128 * 1024) deferred.add(file.filename)
    else budget -= lines
  }
  return deferred
}

export function fileGroups(files: ReviewFile[]) {
  const groups = new Map<string, ReviewFile[]>()
  for (const file of files) {
    const dir = file.filename.split('/').slice(0, -1).join('/')
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(file)
  }
  return [...groups.entries()]
}
