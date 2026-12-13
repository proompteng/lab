import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { isSummary } from '@proompteng/agent-contracts/src/command-history'
import { z } from 'zod'
import { example, type Example } from '../../src/command-history/model'

export const grantDirectory = join(homedir(), '.tengri', 'relay')
const grantFile = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/
const reply = z.object({ structuredContent: z.record(z.string(), z.unknown()), isError: z.literal(false).optional() })
type Operation = 'record_commands' | 'recent_commands'
export type CallRelay = (args: Record<string, unknown>) => Promise<Record<string, unknown>>

// Only the installed Tengri client opens the proof key and expiring connection file.
// It rechecks that file for each call, even if the connection changed after discovery.
export async function withRelay<T>(name: Operation, action: (call: CallRelay) => Promise<T>) {
  const files = await readdir(grantDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  for (const file of files.filter((path) => grantFile.test(path))) {
    const client = new Client({ name: 'tengri-history', version: '1' })
    const transport = new StdioClientTransport({
      command: '/usr/local/bin/tengri-relay',
      args: [join(grantDirectory, file)],
      stderr: 'ignore',
    })
    try {
      const timeout = { timeout: 3000 }
      await client.connect(transport, timeout)
      const { tools } = await client.listTools(undefined, timeout)
      if (!tools.some((tool) => tool.name === name && tool.annotations?.readOnlyHint === (name === 'recent_commands')))
        continue
      return await action(async (args) => {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 85_000 })
        const block = Array.isArray(result.content) ? result.content[0] : null
        if (result.isError || block?.type !== 'text' || typeof block.text !== 'string')
          throw new Error('Tengri did not confirm the history operation')
        return reply.parse(JSON.parse(block.text)).structuredContent
      })
    } finally {
      await client.close()
    }
  }
  throw new Error('Connect Atuin in Tengri Settings to use shared command history')
}

const accepted = z.object({ added: z.int().min(0).max(32) })
export const publish = async (call: CallRelay, rows: Example[]) => {
  const items = rows.map(({ source, ...row }) => {
    if (source !== 'tengri-shell' && source !== 'tengri-codex') throw new Error('Unexpected guest history source')
    return { ...row, kind: source === 'tengri-shell' ? 'shell' : 'codex' }
  })
  const { added } = accepted.parse(await call({ items }))
  return added
}

const suggestion = example
  .pick({ command: true, source: true, at: true })
  .and(z.union([z.object({ exit: example.shape.exit }), z.object({ toolOutcome: z.enum(['success', 'failure']) })]))
export const picker = async (call: CallRelay) => {
  const rows = z.object({ results: z.array(suggestion).max(250) }).parse(await call({})).results
  return rows
    .filter((row) => !isSummary(row.command))
    .map(
      (row) =>
        [
          row.at.slice(0, 19).replace('T', ' '),
          row.source,
          'exit' in row ? row.exit : row.toolOutcome,
          row.command,
        ].join('\t') + '\0',
    )
    .join('')
}
