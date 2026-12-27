import { digest } from '@proompteng/agent-contracts/src/command-history'
import { generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'
import { RELAY_AUDIENCE, RELAY_ID, verifyRelayToken } from '../server/relay/transport'
import type { Example } from './model'
import { createHistoryRelay, historyAudience, historyTarget } from './relay'

const item = {
  id: digest('one'),
  command: 'git status',
  at: new Date().toISOString(),
  exit: 0,
  cwd: 'services/tengri',
  kind: 'codex',
  session: digest('session'),
  durationMs: 17,
}
const contribute = 'atuin.commands.contribute'
const read = 'atuin.commands.read'
const meta = (action: string) => ({
  operationId: crypto.randomUUID(),
  authorizationReceiptId: crypto.randomUUID(),
  actor: 'delegation:' + crypto.randomUUID(),
  clientService: 'tengri-web',
  action,
  resources: [{ id: historyTarget.id, kind: historyTarget.kind, target: '' }],
})

function setup() {
  const rows = new Map<string, Example>()
  const add = vi.fn(async (batch: Example[]) => {
    const before = rows.size
    for (const row of batch) rows.set(row.id, row)
    return rows.size - before
  })
  const readRows = vi.fn(async () => [...rows.values()])
  const verify = vi.fn(async (token: string) => {
    if (token !== 'fixture') throw new Error('invalid')
  })
  const handle = createHistoryRelay({ add, read: readRows }, verify)
  const request = (params: unknown, token = 'fixture', path = historyAudience) =>
    handle(
      new Request(path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: params ? 'tools/call' : 'tools/list',
          params: params ?? {},
        }),
      }),
    )
  const call = async (name: string, args: unknown, invocation: unknown) =>
    (await (await request({ name, arguments: args, _meta: { 'io.proompteng.relay': invocation } })).json()).result
  return { request, call, add, readRows, verify }
}

describe('Tengri command history over Relay', () => {
  it('requires a dedicated audience and keeps the memory endpoint off this listener', async () => {
    const keys = await generateKeyPair('ES256')
    const sign = (aud: string) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'ES256' })
        .setSubject(RELAY_ID)
        .setAudience(aud)
        .setExpirationTime('1min')
        .sign(keys.privateKey)
    const verify = (token: string) => verifyRelayToken(token, async () => keys.publicKey, historyAudience)
    await expect(verify(await sign(RELAY_AUDIENCE))).rejects.toThrow()
    await expect(verify(await sign(historyAudience))).resolves.toBeUndefined()
    const { request } = setup()
    expect((await request(null, 'wrong')).status).toBe(401)
    expect((await request(null, 'fixture', 'https://agents/mcp')).status).toBe(404)
    expect((await request({ name: 'record_commands', arguments: { field: 'x'.repeat(70000) } })).status).toBe(400)
    const { result } = await (await request(null)).json()
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'search_commands',
      'successful_commands',
      'find_command_fix',
      'recent_commands',
      'record_commands',
    ])
    expect(
      result.tools.filter((tool: { annotations: { readOnlyHint: boolean } }) => !tool.annotations.readOnlyHint),
    ).toHaveLength(1)
  })
  it('denies a workload, an unrelated target, missing grants and crossing read/write permissions', async () => {
    const { call, add, readRows } = setup()
    for (const value of [
      undefined,
      meta(read),
      { ...meta(contribute), actor: 'workload:opencode' },
      { ...meta(contribute), clientService: 'opencode' },
      { ...meta(contribute), resources: [{ kind: 'atuin.history', id: 'atuin/other', target: '' }] },
    ]) {
      expect((await call('record_commands', { items: [item] }, value)).isError).toBe(true)
    }
    expect((await call('search_commands', {}, meta(contribute))).isError).toBe(true)
    expect((await call('recent_commands', {}, meta(contribute))).isError).toBe(true)
    expect(add).not.toHaveBeenCalled()
    expect(readRows).not.toHaveBeenCalled()
  })
  it('revalidates examples and keeps read-only activity separate from editable commands', async () => {
    const { call, add, verify } = setup()
    for (const invalid of [
      { command: 'git status; echo unsafe' },
      { cwd: '/private' },
      { kind: 'shell', source: 'shell' },
      { output: 'private' },
      { exit: -1 },
    ]) {
      expect((await call('record_commands', { items: [{ ...item, ...invalid }] }, meta(contribute))).isError).toBe(true)
    }
    expect(add).not.toHaveBeenCalled()
    const batch = { items: [item, { ...item, id: digest('two'), kind: 'shell', command: '[redacted] git' }] }
    for (const added of [2, 0]) {
      const result = await call('record_commands', batch, meta(contribute))
      expect(result.structuredContent).toEqual({ added })
    }
    verify.mockClear()
    const result = (await call('recent_commands', {}, meta(read))).structuredContent
    expect(verify).toHaveBeenCalledTimes(3)
    expect(result.activity).toEqual([
      { summary: 'git', cwd: item.cwd, source: 'tengri-shell', at: item.at, exit: 0, durationMs: 17 },
    ])
    expect(result.results).toEqual([
      { command: item.command, cwd: item.cwd, source: 'tengri-codex', at: item.at, exit: 0, durationMs: 17 },
    ])
    expect(
      (await call('search_commands', { query: 'tengri-shell' }, meta(read))).structuredContent.results[0],
    ).toMatchObject({ source: 'tengri-shell', summary: 'git' })
    expect(
      (await call('successful_commands', { query: 'status' }, meta(read))).structuredContent.results[0],
    ).toMatchObject({ command: item.command, successes: 1 })
  })
})
