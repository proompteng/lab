import { asRecord } from '../server/primitives'

const REDACTED = '[REDACTED]'

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(Basic\s+)[A-Za-z0-9+/=]{12,}/gi,
  /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
  /\b(auto_ontology_[A-Za-z0-9_-]{8,})\b/g,
  /\b(sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
  /\b(password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|cookie)\b(\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
]

const SENSITIVE_KEY_PATTERN =
  /(secret|token|password|passwd|credential|private[_-]?key|api[_-]?key|authorization|cookie|prompt|systemprompt|stringdata|tls\.key|oauth)/i

const stripControlChars = (input: string) =>
  input
    .split('')
    .filter((char) => {
      const code = char.charCodeAt(0)
      return code === 9 || code === 10 || (code >= 32 && code !== 127)
    })
    .join('')

export const redactSensitiveText = (input: string, maxLength = 1024): string => {
  let sanitized = stripControlChars(input)
  sanitized = sanitized.replace(SECRET_PATTERNS[0]!, REDACTED)
  sanitized = sanitized.replace(SECRET_PATTERNS[1]!, `$1${REDACTED}`)
  sanitized = sanitized.replace(SECRET_PATTERNS[2]!, `$1${REDACTED}`)
  sanitized = sanitized.replace(SECRET_PATTERNS[3]!, REDACTED)
  sanitized = sanitized.replace(SECRET_PATTERNS[4]!, REDACTED)
  sanitized = sanitized.replace(SECRET_PATTERNS[5]!, REDACTED)
  sanitized = sanitized.replace(SECRET_PATTERNS[6]!, `$1${REDACTED}$3`)
  sanitized = sanitized.replace(SECRET_PATTERNS[7]!, `$1$2${REDACTED}`)
  sanitized = sanitized.replace(SECRET_PATTERNS[8]!, REDACTED)
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, Math.max(0, maxLength - 3))}...`
  }
  return sanitized
}

export const sanitizeLogLines = (raw: string, maxLines = 50, maxLineLength = 512): string[] => {
  if (!raw) return []
  const lines = raw
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .slice(-maxLines)
  return lines.map((line) => redactSensitiveText(line, maxLineLength))
}

export const redactStructuredValue = (value: unknown, depth = 0): unknown => {
  if (depth > 8) return '[TRUNCATED]'
  if (typeof value === 'string') return redactSensitiveText(value, 512)
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactStructuredValue(item, depth + 1))
  }
  const record = asRecord(value)
  if (!record) return undefined
  if (record.kind === 'Secret') {
    return {
      kind: 'Secret',
      metadata: {
        name: typeof asRecord(record.metadata)?.name === 'string' ? asRecord(record.metadata)!.name : undefined,
        namespace:
          typeof asRecord(record.metadata)?.namespace === 'string' ? asRecord(record.metadata)!.namespace : undefined,
      },
      data: REDACTED,
    }
  }
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = REDACTED
      continue
    }
    output[key] = redactStructuredValue(entry, depth + 1)
  }
  return output
}
