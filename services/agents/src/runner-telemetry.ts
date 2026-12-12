import type { TokenUsageBreakdown } from '@proompteng/codex'
import { z } from 'zod'

import { redactInspectionText } from './runner-redact'

export const runnerTelemetryKey = (namespace: string, uid: string) => `runner-telemetry/${namespace}/${uid}.json`
export const RUNNER_LOG_SUFFIX = '.events.jsonl'
export const RUNNER_TELEMETRY_MAX_BYTES = 32 * 1024
export const TRAJECTORY_TOOL_LIMIT = 8

const count = z.number().int().nonnegative()
const timestamp = z.iso.datetime()
const identifier = z.string().max(256)

export const runnerUsageSchema = z.object({
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteInputTokens: count,
  outputTokens: count,
  reasoningOutputTokens: count,
  totalTokens: count,
}) satisfies z.ZodType<TokenUsageBreakdown>

const quotaWindow = z.object({
  usedPercent: z.number().nonnegative(),
  windowDurationMins: count.nullable(),
  resetsAt: count.nullable(),
})

export const runnerQuotaSchema = z.object({
  limitId: identifier.nullish().transform((value) => value ?? null),
  limitName: identifier.nullish().transform((value) => value ?? null),
  primary: quotaWindow.nullable(),
  secondary: quotaWindow.nullable(),
})

const recentRunnerEventSchema = z.object({
  at: timestamp,
  type: z.enum(['reasoning', 'tool']),
  text: z.string().max(400),
})

export const runnerDiffSchema = z.object({
  at: timestamp,
  files: z.array(z.object({ path: z.string().max(240), change: z.string().max(16) })).max(24),
  truncated: z.boolean(),
})

const mcpToolCountSchema = z.object({
  server: identifier,
  calls: count,
  errors: count,
})

const toolStatsSchema = z.object({
  tool: z.string().max(96).transform(redactInspectionText),
  calls: count,
  errors: count,
  maxDurationMs: count.nullable(),
  lastErrorCode: z.string().max(48).transform(redactInspectionText).nullable(),
})
export type RunnerToolStats = z.infer<typeof toolStatsSchema>

const trajectorySchema = z.object({
  diskUsedBytes: count.nullable(),
  diskLimitBytes: count.nullable(),
  diskWarnAt75Pct: z.boolean().nullable(),
  commandTotal: count,
  commandFailed: count,
  mcpCallErrors: count,
  slowestToolMs: count.nullable(),
  tokenCacheHitRatio: z.number().min(0).max(1).nullable(),
  inferredTurns: count,
  toolStats: toolStatsSchema.array().max(TRAJECTORY_TOOL_LIMIT).optional(),
  consecutiveToolErrors: count.optional(),
  repeatedCommandCount: count.optional(),
  lastMeaningfulProgressAt: timestamp.nullable().optional(),
  stuckReason: z
    .enum(['repeated_tool_errors', 'repeated_command_loop', 'mcp_throttle_loop', 'disk_pressure'])
    .nullable()
    .optional(),
})

export const runnerTelemetrySchema = z.object({
  version: z.literal(1),
  state: z.enum(['starting', 'running', 'finished']),
  startedAt: timestamp,
  heartbeatAt: timestamp,
  lastActivityAt: timestamp.nullable(),
  podName: identifier.nullable(),
  model: identifier.nullable(),
  effort: z.string().max(32).nullable(),
  threadId: identifier.nullable(),
  turnId: identifier.nullable(),
  activeTools: z
    .array(
      z.object({
        id: identifier,
        kind: z.enum(['commandExecution', 'mcpToolCall', 'fileChange', 'webSearch', 'dynamicToolCall']),
        title: z.string().max(256),
        startedAt: timestamp,
      }),
    )
    .max(8),
  activeToolCount: count,
  usage: runnerUsageSchema.nullable(),
  quota: runnerQuotaSchema.nullable(),
  publishErrors: count,
  paused: z.boolean().optional(),
  recentEvents: z.array(recentRunnerEventSchema).max(5).optional(),
  mcpTools: z.array(mcpToolCountSchema).max(32).optional(),
  errors: count.optional(),
  lastError: z.string().max(400).optional(),
  diff: runnerDiffSchema.nullable().optional(),
  trajectory: trajectorySchema.optional(),
  traceId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
})

export type RunnerTelemetry = z.infer<typeof runnerTelemetrySchema>

export const parseRunnerTelemetry = (value: unknown): RunnerTelemetry | null => {
  const parsed = runnerTelemetrySchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export const runSupervisionSchema = z.object({
  name: identifier,
  namespace: identifier,
  uid: identifier,
  phase: identifier,
  elapsedMs: count.nullable(),
  telemetrySource: z.enum(['status', 'pod', 'unavailable']),
  telemetryError: z.string().nullable(),
  heartbeatAt: timestamp.nullable(),
  paused: z.boolean().nullable(),
  model: identifier.nullable(),
  effort: identifier.nullable(),
  activeTools: runnerTelemetrySchema.shape.activeTools.element
    .omit({ id: true })
    .extend({ ageMs: count.nullable(), stalled: z.boolean() })
    .array()
    .max(8),
  usage: runnerUsageSchema.nullable(),
  quota: runnerQuotaSchema.nullable(),
  recentEvents: recentRunnerEventSchema.array().max(5),
  mcpTools: mcpToolCountSchema.array().max(32).nullable(),
  trajectory: trajectorySchema.nullish(),
  errors: count.nullable(),
  lastError: z.string().max(400).nullable(),
  diff: runnerDiffSchema.nullable(),
})
export type RunSupervision = z.infer<typeof runSupervisionSchema>
