import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import * as Schema from 'effect/Schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { auditStdout } from './audit'
import type { AuthContext } from './auth'
import { defaultAgentsShellConfigFromEnv } from './config'
import { AgentsShellRunner } from './runner'
import { CommandResultSchema, ReadFileOutputSchema } from './schemas'
import { createAgentsShellServer } from './server'

const auth: AuthContext = {
  subject: 'owner',
  email: null,
  username: null,
  payload: {},
  scopes: new Set(['agents-shell.read']),
}

const connections: Array<{
  runner: AgentsShellRunner
  client: Client
  server: ReturnType<typeof createAgentsShellServer>
}> = []
const roots: string[] = []

const connect = async () => {
  const root = mkdtempSync(join(tmpdir(), 'shell-file-'))
  roots.push(root)
  mkdirSync(join(root, 'lab'), { recursive: true })
  const config = defaultAgentsShellConfigFromEnv({
    AGENTS_SHELL_WORKSPACE_ROOT: root,
    AGENTS_SHELL_AUDIT_LOG_PATH: '',
  })
  const runner = new AgentsShellRunner(config)
  const server = createAgentsShellServer(config, runner, auth, 'file-test')
  const client = new Client({ name: 'file-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  connections.push({ runner, client, server })
  return { client, workspaceRoot: root }
}

const readFileOutput = (result: Awaited<ReturnType<Client['callTool']>>) => {
  expect(result.isError).not.toBe(true)
  return Schema.decodeUnknownSync(ReadFileOutputSchema)(result.structuredContent)
}

const searchOutput = (result: Awaited<ReturnType<Client['callTool']>>) => {
  expect(result.isError).not.toBe(true)
  return Schema.decodeUnknownSync(CommandResultSchema)(result.structuredContent)
}

beforeEach(() => {
  vi.spyOn(auditStdout, 'write').mockImplementation(() => true)
})

afterEach(async () => {
  for (const { runner, client, server } of connections.splice(0)) {
    runner.shutdown()
    await client.close()
    await server.close()
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('file tools', () => {
  it('pages through files by byteOffset without splitting multi-byte UTF-8 characters', async () => {
    const { client, workspaceRoot } = await connect()
    const original = 'abc😀deféghi🚀\n'
    writeFileSync(join(workspaceRoot, 'lab', 'utf8.txt'), original, 'utf8')

    let offset = 0
    let collected = ''
    let pages = 0
    while (true) {
      const page = readFileOutput(
        await client.callTool({
          name: 'read_file',
          arguments: { path: 'lab/utf8.txt', byteOffset: offset, maxBytes: 5 },
        }),
      )
      expect(page.byteOffset).toBe(offset)
      expect(page.content).not.toContain('\uFFFD')
      collected += page.content
      pages += 1
      if (!page.truncated) {
        expect(page.nextByteOffset).toBeUndefined()
        break
      }
      expect(page.nextByteOffset).toBeGreaterThan(offset)
      offset = page.nextByteOffset ?? 0
      expect(pages).toBeLessThan(20)
    }

    expect(collected).toBe(original)
    expect(pages).toBeGreaterThan(2)

    const pastEof = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/utf8.txt', byteOffset: 9999 },
      }),
    )
    expect(pastEof).toMatchObject({ content: '', truncated: false, byteOffset: 9999 })

    writeFileSync(join(workspaceRoot, 'lab', 'emoji.txt'), '😀x\n', 'utf8')
    const tooSmallByteCap = await client.callTool({
      name: 'read_file',
      arguments: { path: 'lab/emoji.txt', byteOffset: 0, maxBytes: 3 },
    })
    expect(tooSmallByteCap.isError).toBe(true)
    expect(JSON.stringify(tooSmallByteCap.content)).toContain('4-byte UTF-8 character')

    const tooSmallLineCap = await client.callTool({
      name: 'read_file',
      arguments: { path: 'lab/emoji.txt', startLine: 1, endLine: 1, maxBytes: 3 },
    })
    expect(tooSmallLineCap.isError).toBe(true)
    expect(JSON.stringify(tooSmallLineCap.content)).toContain('4-byte UTF-8 character')
  })

  it('slices line ranges in a streaming pass over many-line files', async () => {
    const { client, workspaceRoot } = await connect()
    const totalLines = 50_000
    const lines = Array.from({ length: totalLines }, (_, i) => `row-${i + 1}`).join('\n') + '\n'
    writeFileSync(join(workspaceRoot, 'lab', 'many-lines.txt'), lines, 'utf8')

    const slice = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/many-lines.txt', startLine: 25_000, endLine: 25_002 },
      }),
    )
    expect(slice).toMatchObject({
      content: 'row-25000\nrow-25001\nrow-25002\n',
      truncated: false,
      startLine: 25_000,
      endLine: 25_002,
      totalLines,
    })
  })

  it('reads 1-based line ranges, handles maxBytes truncation, and validates bounds', async () => {
    const { client, workspaceRoot } = await connect()
    writeFileSync(join(workspaceRoot, 'lab', 'lines.txt'), 'line-1\nline-2\nline-3\nline-4\nline-5\n', 'utf8')
    writeFileSync(join(workspaceRoot, 'lab', 'empty.txt'), '', 'utf8')
    writeFileSync(join(workspaceRoot, 'lab', 'long.txt'), '0123456789abcdef\nsecond\n', 'utf8')

    const mid = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/lines.txt', startLine: 2, endLine: 4 },
      }),
    )
    expect(mid).toMatchObject({
      content: 'line-2\nline-3\nline-4\n',
      truncated: false,
      byteOffset: 7,
      startLine: 2,
      endLine: 4,
      totalLines: 5,
    })
    expect(mid.nextByteOffset).toBeUndefined()

    const capped = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/lines.txt', startLine: 2, endLine: 5, maxBytes: 15 },
      }),
    )
    expect(capped).toMatchObject({
      content: 'line-2\nline-3\n',
      truncated: true,
      byteOffset: 7,
      nextByteOffset: 21,
      startLine: 2,
      endLine: 3,
      totalLines: 5,
    })

    const tail = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/lines.txt', startLine: 4 },
      }),
    )
    expect(tail).toMatchObject({
      content: 'line-4\nline-5\n',
      truncated: false,
      startLine: 4,
      endLine: 5,
      totalLines: 5,
    })

    const longLinePrefix = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/long.txt', startLine: 1, endLine: 1, maxBytes: 6 },
      }),
    )
    expect(longLinePrefix).toMatchObject({
      content: '012345',
      truncated: true,
      byteOffset: 0,
      nextByteOffset: 6,
      startLine: 1,
      endLine: 1,
      totalLines: 2,
    })

    const pastEnd = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/lines.txt', startLine: 20 },
      }),
    )
    expect(pastEnd).toMatchObject({ content: '', truncated: false, totalLines: 5 })
    expect(pastEnd.startLine).toBeUndefined()

    const empty = readFileOutput(
      await client.callTool({
        name: 'read_file',
        arguments: { path: 'lab/empty.txt', startLine: 1, endLine: 5 },
      }),
    )
    expect(empty).toMatchObject({ content: '', bytes: 0, truncated: false, totalLines: 0 })

    const mixed = await client.callTool({
      name: 'read_file',
      arguments: { path: 'lab/lines.txt', startLine: 1, byteOffset: 0 },
    })
    expect(mixed.isError).toBe(true)

    const inverted = await client.callTool({
      name: 'read_file',
      arguments: { path: 'lab/lines.txt', startLine: 4, endLine: 2 },
    })
    expect(inverted.isError).toBe(true)
  })

  it('filters search results with optional ripgrep globs and rejects NUL bytes', async () => {
    const { client, workspaceRoot } = await connect()
    writeFileSync(join(workspaceRoot, 'lab', 'app.ts'), 'export const token = "match-me"\n', 'utf8')
    writeFileSync(join(workspaceRoot, 'lab', 'app.test.ts'), 'expect("match-me").toBeTruthy()\n', 'utf8')
    writeFileSync(join(workspaceRoot, 'lab', 'notes.md'), 'match-me in markdown\n', 'utf8')

    const onlySourceTs = searchOutput(
      await client.callTool({
        name: 'search',
        arguments: {
          query: 'match-me',
          path: 'lab',
          fixedStrings: true,
          globs: ['*.ts', '!*.test.ts'],
        },
      }),
    )
    expect(onlySourceTs.ok).toBe(true)
    expect(onlySourceTs.stdout).toContain('app.ts:')
    expect(onlySourceTs.stdout).not.toContain('app.test.ts:')
    expect(onlySourceTs.stdout).not.toContain('notes.md:')

    const onlyMarkdown = searchOutput(
      await client.callTool({
        name: 'search',
        arguments: {
          query: 'match-me',
          path: 'lab',
          fixedStrings: true,
          globs: ['*.md'],
        },
      }),
    )
    expect(onlyMarkdown.ok).toBe(true)
    expect(onlyMarkdown.stdout).toContain('notes.md:')
    expect(onlyMarkdown.stdout).not.toContain('app.ts:')

    const nulGlob = await client.callTool({
      name: 'search',
      arguments: {
        query: 'match-me',
        path: 'lab',
        globs: ['*.ts\0bad'],
      },
    })
    expect(nulGlob.isError).toBe(true)
  })
})
