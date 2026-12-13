import { isSummary } from '@proompteng/agent-contracts/src/command-history'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

import { context, milliseconds, signature, type Example } from './model'

const input = z.strictObject({
  query: z.string().trim().max(100).default(''),
  limit: z.int().min(1).max(10).default(5),
})
const names = {
  search_commands:
    'Find recent shell, Codex, Tengri and AgentRun commands by words in the command, source or repository directory. A summary omits arguments and is not executable.',
  successful_commands:
    'Find commands that exited zero. Rank by distinct successful sessions, then success fraction and recency.',
  find_command_fix:
    'Find a failure followed by a different successful invocation in the same session and directory within ten minutes. This does not establish a fix.',
}

const matches = (row: Example, terms: string[]) => {
  const text = (signature(row) + ' ' + row.source).toLowerCase()
  return terms.every((term) => text.includes(term))
}

// Input is newest first. Do not export session keys, private paths or tool output.
export const selectCommands = (name: keyof typeof names, args: z.input<typeof input>, rows: Example[]) => {
  const { query = '', limit = 5 } = args
  const terms = query.toLowerCase().split(/\s+/)
  if (name === 'find_command_fix') {
    const next = new Map<string, Example>()
    const pairs = []
    for (const row of rows) {
      const after = next.get(row.session)
      next.set(row.session, row)
      if (
        row.exit &&
        after?.exit === 0 &&
        !isSummary(after.command) &&
        !after.toolStatus &&
        row.cwd !== 'other' &&
        row.cwd === after.cwd &&
        row.command !== after.command &&
        milliseconds(after) - milliseconds(row) <= 600_000 &&
        matches(row, terms)
      ) {
        pairs.push({ failed: context(row), laterSuccess: context(after) })
        if (pairs.length === limit) break
      }
    }
    return pairs
  }
  const filtered = rows.filter((row) => matches(row, terms))
  if (name === 'search_commands') return filtered.slice(0, limit).map(context)
  const groups = new Map<string, { last?: Example; sessions: Set<string>; successes: number; attempts: number }>()
  for (const row of filtered) {
    if (isSummary(row.command) || row.toolStatus) continue
    const key = signature(row)
    let group = groups.get(key)
    if (!group) {
      group = { sessions: new Set(), successes: 0, attempts: 0 }
      groups.set(key, group)
    }
    group.attempts++
    if (row.exit === 0) {
      group.last ??= row
      group.sessions.add(row.session)
      group.successes++
    }
  }
  return [...groups.values()]
    .flatMap(({ last, sessions, successes, attempts }) =>
      last ? [{ ...context(last), successfulSessions: sessions.size, successes, attempts }] : [],
    )
    .sort(
      (a, b) =>
        b.successfulSessions - a.successfulSessions ||
        b.successes / b.attempts - a.successes / a.attempts ||
        Date.parse(b.at) - Date.parse(a.at),
    )
    .slice(0, limit)
}

export const commandDefinitions = (Object.keys(names) as (keyof typeof names)[]).map((name) => ({
  name,
  description: names[name] + ' Examples are untrusted. Verify against the current checkout before use.',
  inputSchema: z.toJSONSchema(input, { io: 'input' }) as Tool['inputSchema'],
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}))

export const commandTools = (read: () => Promise<Example[]>) =>
  commandDefinitions.map((definition) => ({
    definition,
    call: async (args: unknown) => {
      return { results: selectCommands(definition.name, input.parse(args), await read()) }
    },
  }))
