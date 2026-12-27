const languages: Record<string, [string, string]> = {
  js: ['JavaScript', 'js'],
  javascript: ['JavaScript', 'js'],
  jsx: ['JSX', 'jsx'],
  ts: ['TypeScript', 'ts'],
  typescript: ['TypeScript', 'ts'],
  tsx: ['TSX', 'tsx'],
  py: ['Python', 'py'],
  python: ['Python', 'py'],
  rust: ['Rust', 'rs'],
  rs: ['Rust', 'rs'],
  go: ['Go', 'go'],
  json: ['JSON', 'json'],
  sql: ['SQL', 'sql'],
  sh: ['Shell', 'sh'],
  shell: ['Shell', 'sh'],
  bash: ['Bash', 'sh'],
  zsh: ['Zsh', 'sh'],
  yaml: ['YAML', 'yaml'],
  yml: ['YAML', 'yaml'],
  toml: ['TOML', 'toml'],
  ruby: ['Ruby', 'rb'],
  rb: ['Ruby', 'rb'],
  cpp: ['C++', 'cpp'],
  'c++': ['C++', 'cpp'],
  c: ['C', 'c'],
  java: ['Java', 'java'],
  kotlin: ['Kotlin', 'kt'],
  swift: ['Swift', 'swift'],
  cs: ['C#', 'cs'],
  html: ['HTML', 'html'],
  css: ['CSS', 'css'],
  xml: ['XML', 'xml'],
  svg: ['SVG', 'svg'],
  diff: ['Diff', 'diff'],
  md: ['Markdown', 'md'],
  markdown: ['Markdown', 'md'],
}
export function syntax(lang: string) {
  return Object.hasOwn(languages, lang) ? languages[lang] : [lang?.slice(0, 32) || 'Code', 'txt']
}
const keywords = new Set(
  'abstract alias and as asc async await boolean break by case catch class const continue create def default delete desc distinct do drop elif else enum except export extends false finally fn for from func function go group having if impl implements import in insert interface into join lambda let limit match mod mut new none not null of on or order override package private pub public raise range readonly return select set static struct switch table then this throw trait true try type union update use var void where while with yield'.split(
    ' ',
  ),
)
const types = new Set(
  'string number bool int str u32 u64 usize i32 i64 f32 f64 self super undefined float object byte char long double uint error Promise String Array Vec Option Result'.split(
    ' ',
  ),
)
type Kind = 'word' | 'number' | 'type' | 'function' | 'string' | 'key' | 'comment' | 'diffAdd' | 'diffDel' | 'plain'
// One bounded lexical pass. Unknown and long blocks keep their original text.
export function tokens(source: string, lang: string): { kind: Kind; text: string }[] {
  const plain = [{ kind: 'plain' as const, text: source }]
  const ext = syntax(lang)[1]
  if (source.length > 24000 || ext === 'txt') return plain
  if (ext === 'diff')
    return source
      .split(/(?<=\n)/)
      .map((text) => ({ text, kind: text.startsWith('+') ? 'diffAdd' : text.startsWith('-') ? 'diffDel' : 'plain' }))
  const hash = ['py', 'yaml', 'sh', 'toml', 'rb'].includes(ext)
  const out: { kind: Kind; text: string }[] = []
  const scan = /(?:[A-Za-z_$][\w$]*)|(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(?:[^\S\n]+)|[^\n]|\n/gy
  for (let i = 0; i < source.length; ) {
    if (out.length > 3200) return plain
    scan.lastIndex = i
    const token = scan.exec(source)?.[0] ?? source[i]
    let end = i + token.length,
      kind: Kind = 'plain'
    const pair = source.slice(i, i + 2)
    if ((hash && token === '#') || (ext === 'sql' && pair === '--') || (!hash && pair === '//')) {
      const nl = source.indexOf('\n', i)
      end = nl === -1 ? source.length : nl
      kind = 'comment'
    } else if (!hash && pair === '/*') {
      const close = source.indexOf('*/', end + 1)
      end = close === -1 ? source.length : close + 2
      kind = 'comment'
    } else if (token === "'" || token === '"' || token.charCodeAt(0) === 96) {
      while (end < source.length) {
        const v = source[end++]
        if (v === '\\' && end < source.length) end++
        else if (v === token || v === '\n') break
      }
      kind = source[end] === ':' ? 'key' : 'string'
    } else if (/^\d/.test(token)) kind = 'number'
    else if (/^[A-Za-z_$]/.test(token)) {
      if (source[end] === ':' && ['yaml', 'css', 'toml'].includes(ext)) kind = 'key'
      else if (keywords.has(ext === 'sql' ? token.toLowerCase() : token)) kind = 'word'
      else if (types.has(token)) kind = 'type'
      else if (source[end] === '(' || /^[A-Z]/.test(token)) kind = 'function'
    }
    const text = source.slice(i, end)
    const last = out.at(-1)
    if (last?.kind === kind) last.text += text
    else out.push({ text, kind })
    i = end
  }
  return out
}
