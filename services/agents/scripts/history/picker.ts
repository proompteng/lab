import { isSharedCommand, isSummary } from '@proompteng/agent-contracts/src/command-history'
import { z } from 'zod'
import { example } from '../../src/command-history/model'

const source = z.object({ source: example.shape.source, at: example.shape.at })
const outcome = z.union([
  z.object({ exit: example.shape.exit }),
  z.object({ toolOutcome: z.enum(['success', 'failure']) }),
])
const command = source.extend({ command: example.shape.command }).and(outcome)
const summary = source
  .extend({
    summary: z
      .string()
      .max(189)
      .refine((value) => isSharedCommand('[redacted] ' + value)),
  })
  .and(outcome)
const data = z.object({ results: z.array(command).max(5000), activity: z.array(summary).max(250) })

const status = (row: z.infer<typeof outcome>) => ('exit' in row ? row.exit : row.toolOutcome)
export function formatPicker(input: unknown) {
  const { results, activity } = data.parse(input)
  return {
    commands: results
      .filter((row) => !isSummary(row.command))
      .map((row) => [row.at.slice(0, 19).replace('T', ' '), row.source, status(row), row.command].join('\t') + '\0')
      .join(''),
    // Both shell widgets require four tab-separated fields before changing the edit buffer.
    // Use three fields for activity. Never add a fourth field, even an empty one.
    activity: activity
      .map(
        (row) =>
          [row.at, row.source, status(row) + '  [summary] ' + row.summary + '  ' + row.at.slice(11, 19) + ' UTC'].join(
            '\t',
          ) + '\0',
      )
      .join(''),
  }
}
