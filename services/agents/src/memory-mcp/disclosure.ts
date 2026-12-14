import { redactCredentials } from '../runner-redact'

const sensitivePatterns = [
  /\b(?:sk-(?:proj-|ant-|svcacct-)?|gh[pousr]_|github_pat_|auto_ontology_|xox[baprs]-|nvapi-)[\w-]{8,}/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}\b/,
  /\bBEGIN (?:[A-Z0-9]+ )*PRIVATE KEY\b/i,
  /\b(?:basic|bearer)[ \t]+[\w.~+/=-]{8,}/i,
  /\b(?:api[-_ ]?(?:key|token)|(?:access|refresh)[-_ ]?token|client[-_ ]?secret|password|passwd|secret[-_ ]?access[-_ ]?key)["']?\s*[:=]\s*["']?[^\s"',;`]+/i,
  /\b[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /(?:^|[^\w])(?:\+?1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}\b/,
]

export const isSensitiveMemoryText = (text: string) => {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  return redactCredentials(normalized) !== normalized || sensitivePatterns.some((pattern) => pattern.test(normalized))
}
