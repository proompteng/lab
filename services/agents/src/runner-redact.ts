export const redactCredentials = (text: string): string =>
  text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"<>\\]*@/gi, '$1[REDACTED]@')
    .replace(/(\bauthorization["']?\s*:\s*["']?(?:bearer|basic)[ \t]+)[^\s"'`,;<>\\]+/gi, '$1[REDACTED]')
    .replace(/(\bx-access-token:[ \t]*)[^@\s"'`,;<>\\]+/gi, '$1[REDACTED]')
    .replace(/(?:gh[pousr]_|github_pat_)[a-z0-9_-]+/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')

export const runnerErrorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    const trimmed = error.message.trim()
    if (trimmed) return redactCredentials(error.message)
    const cause = 'cause' in error ? (error as { cause?: unknown }).cause : undefined
    if (cause !== undefined && cause !== error) {
      const causeMessage = runnerErrorMessage(cause).trim()
      if (causeMessage) {
        const prefix = error.name && error.name !== 'Error' ? `${error.name}: ` : ''
        return redactCredentials(`${prefix}${causeMessage}`)
      }
    }
    return redactCredentials(error.name || String(error))
  }
  return redactCredentials(String(error))
}

export const stringifyRunnerOutput = (value: unknown, space?: number): string =>
  JSON.stringify(
    value,
    (key, entry) => {
      if (/^(?:proxy-)?authorization$/i.test(key)) return '[REDACTED]'
      return typeof entry === 'string' ? redactCredentials(entry) : entry
    },
    space,
  )

export const redactInspectionText = (text: string): string =>
  redactCredentials(text)
    // Inspection is rendered in terminals as well as JSON; do not pass through control sequences.
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
