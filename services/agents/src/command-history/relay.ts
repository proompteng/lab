import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { digest, isSummary } from '@proompteng/agent-contracts/src/command-history'
import { z } from 'zod'
import { invocationSchema } from '../server/relay/contract'
import { relayRequest, verifyRelayToken } from '../server/relay/transport'
import { context, example, sample, type Example } from './model'
import type { CommandHistory } from './store'
import { commandDefinitions, commandTools } from './tools'

export const historyTarget = { id: 'atuin/lab', name: 'Shared command history', kind: 'atuin.history' } as const
export const historyAudience = 'https://agents.k8s.proompteng.ai/mcp/relay/history'
const invocation = invocationSchema.extend({
  clientService: z.literal('tengri-web'),
  actor: z.templateLiteral(['delegation:', z.uuid()]),
  resources: z
    .array(
      invocationSchema.shape.resources.element.extend({
        kind: z.literal(historyTarget.kind),
        id: z.literal(historyTarget.id),
      }),
    )
    .length(1),
})
const batch = z.strictObject({
  items: z
    .array(sample.extend({ session: example.shape.session, kind: z.enum(['shell', 'codex']) }))
    .min(1)
    .max(32),
})
const empty = z.strictObject({})
const schemaFor = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as Tool['inputSchema']
const picker: Tool = {
  name: 'recent_commands',
  description: 'List recent distinct commands for the terminal history picker. Check each command before use.',
  inputSchema: schemaFor(empty),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}
const record: Tool = {
  name: 'record_commands',
  description:
    'Contribute completed, filtered Atuin entries from the connected Tengri shell and Codex. Used by automatic capture.',
  inputSchema: schemaFor(batch),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}
export const historyTools = [...commandDefinitions, picker, record]
export const historyAction = (name: string) =>
  name === record.name ? 'atuin.commands.contribute' : 'atuin.commands.read'

export const createHistoryRelay = (
  history: CommandHistory,
  verify = (token: string) => verifyRelayToken(token, undefined, historyAudience),
) => {
  const searches = commandTools(history.read)
  return (request: Request) => {
    if (new URL(request.url).pathname !== '/mcp/relay/history') return new Response(null, { status: 404 })
    return relayRequest(request, {
      verify,
      title: historyTarget.name,
      tools: historyTools,
      call: async (name, args, meta) => {
        const identity = invocation.parse(meta)
        if (identity.action !== historyAction(name)) throw new Error('History action denied')
        if (name === record.name) {
          const { items } = batch.parse(args)
          // Delegation IDs rotate on renewal. A retained entry must keep its identity across that rotation.
          const rows = items.map(({ kind, ...item }): Example => {
            const session = digest('tengri', kind, item.session)
            return {
              ...item,
              session,
              source: kind === 'shell' ? 'tengri-shell' : 'tengri-codex',
              id: digest(session, item.id),
            }
          })
          return { added: await history.add(rows) }
        }
        if (name === picker.name) {
          empty.parse(args)
          const unique = new Map<string, ReturnType<typeof context>>()
          for (const row of await history.read()) {
            if (!isSummary(row.command) && !unique.has(row.command)) unique.set(row.command, context(row))
            if (unique.size === 250) break
          }
          return { results: [...unique.values()] }
        }
        const tool = searches.find((t) => t.definition.name === name)
        if (!tool) throw new Error('Unknown history operation')
        return tool.call(args)
      },
    })
  }
}
