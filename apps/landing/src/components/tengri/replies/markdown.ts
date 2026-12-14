type Node = {
  type: string
  lang?: string
  value?: string
  data?: Record<string, unknown>
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: Node[]
}

type Span = { start: number; end: number; value: string; display: boolean }
const delimiters: Record<string, string> = { '\\(': '\\)', '\\[': '\\]', $$: '$$', $: '$' }

// Offsets are read before ReactMarkdown consumes Markdown escapes or turns
// TeX subscripts into emphasis. Code spans, links and images remain intact.
export function findMath(text: string) {
  const pattern = /\\[[(]|\$\$?/g
  const result: Span[] = []
  let m: RegExpExecArray | null
  while ((m = pattern.exec(text)) && result.length < 48) {
    const marker = m[0],
      start = m.index,
      begin = pattern.lastIndex
    if (text[start - 1] === '\\' || (marker === '$' && (!text[begin] || /\s/.test(text[begin])))) continue
    const display = marker === '$$' || marker === '\\['
    const close = delimiters[marker]
    let stop = text.indexOf(close, begin)
    while (stop > 0 && stop - begin <= 2400 && text[stop - 1] === '\\') stop = text.indexOf(close, stop + close.length)
    if (stop <= begin || stop - begin > 2400) continue
    const end = stop + close.length
    if (
      marker === '$' &&
      (/\s/.test(text[stop - 1]) || /[\d$]/.test(text[end] ?? '') || text.slice(begin, stop).includes('\n'))
    )
      continue
    const value = text.slice(begin, stop).trim()
    if (!value || value.includes('\n\n')) continue
    result.push({ start, end, value, display })
    pattern.lastIndex = end
  }
  return result
}

const plain = (v: string) => v.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')

function mathIn(node: Node, source: string, budget: number) {
  const start = node.position?.start.offset,
    end = node.position?.end.offset
  if (start == null || end == null || !node.children || end - start > 48000) return 0
  const matches = findMath(source.slice(start, end)).slice(0, budget)
  if (!matches.length) return 0
  const children = node.children,
    output: Node[] = []
  let i = 0,
    cut = -1,
    used = 0
  const first = (c: Node) => c.position?.start.offset ?? -1
  const last = (c: Node) => c.position?.end.offset ?? -1
  function append(child: Node, to: number) {
    if (cut < 0 && to === last(child)) output.push(child)
    else {
      const v = plain(source.slice(cut < 0 ? first(child) : cut, to))
      if (v) output.push({ type: 'text', value: v })
    }
    cut = -1
  }
  for (const m of matches) {
    const from = start + m.start,
      to = start + m.end
    while (i < children.length && last(children[i]) <= from) {
      append(children[i], last(children[i]))
      i++
    }
    if (i >= children.length || children[i].type !== 'text' || first(children[i]) > from) continue
    let j = i
    while (j < children.length && last(children[j]) < to) j++
    if (
      j === children.length ||
      children[j].type !== 'text' ||
      children.slice(i, j + 1).some((c) => !['text', 'emphasis', 'strong', 'break', 'delete'].includes(c.type))
    )
      continue
    append(children[i], from)
    output.push({
      type: 'inlineCode',
      value: m.value,
      data: { hProperties: { className: [m.display ? 'reply-math-block' : 'reply-math-inline'] } },
    })
    used++
    i = j
    cut = to
  }
  for (; i < children.length; i++) append(children[i], last(children[i]))
  node.children = output
  return used
}

export function remarkReplies() {
  return (tree: Node, file: { value: unknown }) => {
    const source = String(file.value)
    let formulas = 0,
      panels = 0,
      characters = 0
    function visit(node: Node) {
      if (node.type === 'code') {
        if (node.lang === 'tengri') {
          const begin = node.position?.start.offset,
            end = node.position?.end.offset
          const text = source.slice(begin, end)
          const marker = text.match(/^(?:`{3,}|~{3,})/)?.[0]
          const last = text.slice(text.lastIndexOf('\n') + 1).trim()
          const complete = marker && last.length >= marker.length && last.split('').every((c) => c === marker[0])
          if (complete && panels < 32 && characters + text.length <= 96000) {
            node.data = { ...node.data, hProperties: { 'data-view': 'complete' } }
            characters += text.length
            panels++
          }
        }
        if (node.lang === 'math' && formulas++ < 48 && node.value && node.value.length <= 2400)
          node.data = { ...node.data, hProperties: { 'data-view': 'math' } }
        return
      }
      if (formulas < 48 && ['heading', 'paragraph', 'tableCell'].includes(node.type))
        formulas += mathIn(node, source, 48 - formulas)
      node.children?.forEach(visit)
    }
    visit(tree)
  }
}
