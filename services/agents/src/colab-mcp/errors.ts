const upstreamCodes = [
  'ALREADY_EXISTS',
  'CANCELLED',
  'DEADLINE_EXCEEDED',
  'FAILED_PRECONDITION',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'RATE_LIMITED',
  'RESOURCE_EXHAUSTED',
  'UNAUTHENTICATED',
  'UNAVAILABLE',
  'UNIMPLEMENTED',
] as const

const localCodes = {
  colab_caller_required: 'UNAUTHENTICATED',
  colab_credentials_unavailable: 'UNAUTHENTICATED',
  colab_invalid_runtime_arguments: 'INVALID_ARGUMENT',
  colab_lease_delete_failed: 'UPSTREAM_ERROR',
  colab_lease_list_incomplete: 'UPSTREAM_ERROR',
  colab_lease_list_invalid: 'UPSTREAM_ERROR',
  colab_rate_limit_timeout: 'RATE_LIMITED',
  colab_runtime_already_reserved: 'ALREADY_EXISTS',
  colab_runtime_count_unavailable: 'UPSTREAM_ERROR',
  colab_runtime_creation_unconfirmed: 'UPSTREAM_ERROR',
  colab_runtime_forbidden: 'PERMISSION_DENIED',
  colab_runtime_limit_reached: 'GATEWAY_RUNTIME_LIMIT',
  colab_runtime_list_invalid: 'UPSTREAM_ERROR',
  colab_runtime_response_invalid: 'UPSTREAM_ERROR',
  colab_tool_not_allowed: 'INVALID_ARGUMENT',
  colab_upstream_error: 'UPSTREAM_ERROR',
  colab_upstream_timeout: 'DEADLINE_EXCEEDED',
} as const

export type ColabErrorCode = (typeof upstreamCodes)[number] | (typeof localCodes)[keyof typeof localCodes]
export type ColabToolCallStatus = 'ok' | 'tool_error' | 'rpc_error' | 'invalid_params'

export const colabToolErrorCodes = [...upstreamCodes, 'UPSTREAM_ERROR'] as const
export const colabRpcErrorCodes = new Set<ColabErrorCode>([...upstreamCodes, ...Object.values(localCodes)])

const codes = new Set<string>(upstreamCodes)
const codePattern = new RegExp(`\\b(${upstreamCodes.join('|')})\\b`)

// Classify only recognized values. Neither free text nor an arbitrary upstream code is an audit field.
export const classifyColabUpstreamError = (status: string | null, message?: string): ColabErrorCode | undefined => {
  if (status && codes.has(status)) return status as ColabErrorCode
  const text = message?.slice(0, 4096) ?? ''
  const explicit = codePattern.exec(text)?.[1]
  if (explicit) return explicit as ColabErrorCode
  if (/\b(?:rate limit(?:ed| exceeded)?|too many requests|requests per minute)\b/i.test(text)) return 'RATE_LIMITED'
  if (/\b(?:precondition check failed|cannot assign|no available (?:gpu|tpu|backend|runtime))\b/i.test(text))
    return 'FAILED_PRECONDITION'
  if (/\b(?:quota exceeded|insufficient compute units|usage limit)\b/i.test(text)) return 'RESOURCE_EXHAUSTED'
  if (/\b(?:deadline exceeded|timed out)\b/i.test(text)) return 'DEADLINE_EXCEEDED'
  return undefined
}

export class ColabError extends Error {
  constructor(
    readonly code: keyof typeof localCodes,
    message: string,
    readonly creationRejected = false,
    readonly errorCode: ColabErrorCode = localCodes[code],
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}

// Only an HTTP 429 is a definite rejection. A kernel or an MCP error can contain arbitrary quota text.
export class ColabThrottleError extends ColabError {
  constructor(
    errorCode: ColabErrorCode,
    override readonly retryAfterSeconds: number,
  ) {
    super('colab_upstream_error', 'Colab returned HTTP 429.', true, errorCode, retryAfterSeconds)
  }
}
