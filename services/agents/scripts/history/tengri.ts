import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'
import type { Example } from '../../src/command-history/model'
import { formatPicker } from './picker'

export const grantDirectory = join(homedir(), '.tengri', 'relay')
const grantFile = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/
const reply = z.object({ structuredContent: z.record(z.string(), z.unknown()), isError: z.literal(false).optional() })
type Operation = 'record_commands' | 'recent_commands'
export type CallRelay = (args: Record<string, unknown>) => Promise<Record<string, unknown>>

async function grantPaths() {
  const files = await readdir(grantDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  // Probe recently installed grants first. Only the Relay client reads their contents.
  const grants = []
  for (const file of files) {
    if (!grantFile.test(file)) continue
    const path = join(grantDirectory, file)
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info?.isFile()) grants.push({ path, at: info.mtimeMs })
  }
  return grants.sort((a, b) => b.at - a.at)
}

// Only the installed Tengri client opens the proof key and expiring connection file.
// It rechecks that file for each call, even if the connection changed after discovery.
export async function withRelay<T>(name: Operation, action: (call: CallRelay) => Promise<T>) {
  let unavailable = false
  for (const { path } of await grantPaths()) {
    const client = new Client({ name: 'tengri-history', version: '1' })
    const transport = new StdioClientTransport({
      command: '/usr/local/bin/tengri-relay',
      args: [path],
      stderr: 'ignore',
    })
    try {
      try {
        const timeout = { timeout: 6000 }
        await client.connect(transport, timeout)
        const { tools } = await client.listTools(undefined, timeout)
        if (
          !tools.some((tool) => tool.name === name && tool.annotations?.readOnlyHint === (name === 'recent_commands'))
        )
          continue
      } catch {
        unavailable = true
        continue
      }
      // Never try a second grant after an operation has started.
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
  if (unavailable) throw new Error('Could not inspect all Tengri connections. Check Relay and retry.')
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

export const picker = async (call: CallRelay) => {
  const { commands, activity } = formatPicker(await call({}))
  return commands + activity
}
