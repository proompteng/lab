import rules from '../../../research/src/bayn_research/jev/jaggedness.json' with { type: 'json' }
import { jevModel, type JevRequest } from '@/src/jev/contract'

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const patterns = Object.entries(rules.questions).map(([code, pattern]) => ({ code, re: new RegExp(pattern, 'i') }))
const injection = new RegExp(rules.injection, 'i')
const hash = new RegExp(rules.hash, 'i')
const numeric = new RegExp(rules.numeric, 'i')

// A conservative research profile, not a replacement decoder for historical Jev wire formats.
export const lintRequest = (request: unknown, expectedModel: JevRequest['model'] = jevModel): string[] => {
  if (!record(request)) return ['request']
  const issues = new Set<string>()
  if (request['model'] !== expectedModel) issues.add('model')
  if (Object.keys(request).some((key) => !['model', 'state', 'questions', 'assets'].includes(key)))
    issues.add('request')
  if (Buffer.byteLength(JSON.stringify(request)) > 128_000) issues.add('payload')
  const values = new Set<string>()
  const visit = (value: unknown) => {
    if (record(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (hash.test(key)) issues.add('hash')
        if (injection.test(key)) issues.add('injection')
        if (!text(key) || numeric.test(key)) issues.add('numeric_state')
        visit(child)
      }
    } else if (Array.isArray(value)) {
      if (value.length > 12) issues.add('state_size')
      value.forEach(visit)
    } else if (text(value)) {
      values.add(value)
      if (hash.test(value)) issues.add('hash')
      if (injection.test(value)) issues.add('injection')
      if (numeric.test(value)) issues.add('numeric_state')
    } else if (typeof value !== 'boolean') issues.add('numeric_state')
  }
  const state = request['state']
  if (!record(state) || Object.keys(state).length === 0) issues.add('state')
  else {
    if (Buffer.byteLength(JSON.stringify(state)) > 4096) issues.add('state_size')
    visit(state)
  }
  const assets = request['assets']
  const validImage =
    record(assets) &&
    Object.keys(assets).length === 1 &&
    Object.entries(assets).every(
      ([id, a]) =>
        values.has(id) &&
        record(a) &&
        a['type'] === 'image' &&
        a['format'] === 'png' &&
        text(a['data_base64']) &&
        /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(a['data_base64']) &&
        a['data_base64'].length % 4 === 0,
    )
  if ('assets' in request && !validImage) issues.add('assets')

  const questions = request['questions']
  if (!record(questions) || Object.keys(questions).length === 0 || Object.keys(questions).length > 32)
    issues.add('question_count')
  const seen = new Set<string>()
  for (const [name, q] of Object.entries(record(questions) ? questions : {})) {
    if (!record(q) || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
      issues.add('question')
      continue
    }
    const instructions = q['instructions']
    if (Object.keys(q).some((key) => !['type', 'instructions', 'criteria'].includes(key))) issues.add('question')
    const prompt = (text(instructions) ? instructions : (JSON.stringify(instructions) ?? ''))
      .replace(/\s+/g, ' ')
      .trim()
    if (!text(instructions) || prompt.length > 240 || seen.has(prompt.toLowerCase())) issues.add('literal')
    seen.add(prompt.toLowerCase())
    for (const { code, re } of patterns) if (re.test(prompt)) issues.add(code)
    if (injection.test(JSON.stringify(q))) issues.add('injection')
    const kind = q['type']
    const criteria = q['criteria']
    if (kind === 'box') {
      if (!validImage) issues.add('box_asset')
      if ('criteria' in q) issues.add('criteria')
      continue
    }
    const labels = Array.isArray(criteria) || record(criteria) ? Object.values(criteria) : []
    if (!labels.every(text) || new Set(labels.map((v: string) => v.trim().toLowerCase())).size !== labels.length)
      issues.add('criteria')
    for (const value of labels) {
      if (text(value)) for (const { code, re } of patterns) if (code !== 'compound' && re.test(value)) issues.add(code)
    }
    if (kind === 'noul') {
      if (
        !record(criteria) ||
        labels.length !== 2 ||
        !text(criteria['true']) ||
        !text(criteria['false']) ||
        /^(no|false)\b/i.test(criteria['true'].trim()) ||
        /^(yes|true)\b/i.test(criteria['false'].trim())
      )
        issues.add('polarity')
    } else if (kind === 'score') {
      if (!Array.isArray(criteria) || labels.length !== 5) issues.add('score_levels')
    } else if (kind === 'choice') {
      if (
        !record(criteria) ||
        labels.length < 2 ||
        labels.length > 8 ||
        Object.keys(criteria).some((key) => !/^[a-z][a-z_]{0,63}$/.test(key) || /^(first|second|last)$/.test(key))
      )
        issues.add('choice_order')
    } else issues.add('kind')
  }
  return [...issues].sort()
}
