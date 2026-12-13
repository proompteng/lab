import { commandDirectory, isSharedCommand, isSummary } from '@proompteng/agent-contracts/src/command-history'
import { z } from 'zod'
import { isSensitiveMemoryText } from '../memory-mcp/disclosure'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const sample = z.strictObject({
  id: hash,
  command: z
    .string()
    .max(200)
    .refine((value) => isSharedCommand(value) && !isSensitiveMemoryText(value)),
  cwd: z.string().max(80).regex(commandDirectory).or(z.literal('other')),
  exit: z.int().min(0).max(255),
  durationMs: z.int().min(0).max(86_400_000).nullable(),
  toolStatus: z.literal(true).optional(),
  at: z.iso.datetime({ precision: 3 }),
})
export type Sample = z.infer<typeof sample>

export const example = sample.extend({
  session: hash,
  source: z.enum([
    'shell',
    'codex',
    'tengri-shell',
    'tengri-codex',
    'agentrun',
    'agentrun-codex',
    'agentrun-anypi',
    'agentrun-google',
    'amp',
    'claude-code',
    'copilot',
    'grok',
    'antigravity',
    'cursor',
    'gemini',
    'kiro',
    'opencode',
    'pi',
    'hermes',
    'vibe',
    'omp',
    'agent',
  ]),
})
export type Example = z.infer<typeof example>

export const milliseconds = (row: Sample) => Date.parse(row.at)
export const recent = (rows: Example[], now = Date.now()) =>
  rows
    .filter((row) => {
      const age = now - milliseconds(row)
      return age >= -60_000 && age < 90 * 86_400_000
    })
    .sort((a, b) => milliseconds(b) - milliseconds(a))

// A tool label never contains enough information to reconstruct its original command.
export const pickerHistory = (rows: Example[], limit = 250) => {
  const commands = new Map<string, ReturnType<typeof context>>()
  const activity: ReturnType<typeof context>[] = []
  for (const row of rows) {
    if (isSummary(row.command)) {
      if (activity.length < 250) activity.push(context(row))
    } else if (commands.size < limit && !commands.has(row.command)) {
      commands.set(row.command, context(row))
    }
    if (activity.length === 250 && commands.size === limit) break
  }
  return { results: [...commands.values()], activity }
}

export const signature = (row: Sample) => row.cwd + '\t' + row.command
export const context = (row: Example) => {
  const { command, cwd, source, at, exit, durationMs } = row
  const text = isSummary(command) ? { summary: command.slice('[redacted] '.length) } : { command }
  const result = row.toolStatus ? { toolOutcome: exit === 0 ? 'success' : 'failure' } : { exit }
  return { ...text, cwd, source, at, ...result, durationMs }
}
