import { expect, it } from 'bun:test'
import { resolve } from 'node:path'

const entry = resolve(import.meta.dir, '../index.ts')

it('sends authorized swarm CLI operations to the dedicated gateway and preserves int64 cursors', async () => {
  const requests: Array<{ method: string; path: string; auth: string | null; body?: unknown }> = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push({
        method: request.method,
        path: url.pathname + url.search,
        auth: request.headers.get('authorization'),
        body: request.method === 'POST' ? await request.json() : undefined,
      })
      return Response.json({ accepted: true })
    },
  })
  const run = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, entry, '--server', server.url.origin, '-n', 'test-ns', 'swarm', ...args],
      {
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AGENTCTL_'))),
          AGENTCTL_TOKEN: 'test-kube-token',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, out, err }
  }
  try {
    for (const args of [
      ['list'],
      ['status', 'hive'],
      ['board', 'hive', '--since', '9223372036854775807'],
      ['post', 'hive', '--text', '@parser investigate', '--urgent'],
      ['add', 'hive', 'parser', '--brief', 'Read', '--task', 'api', '--task', 'board', '--provider', 'google'],
      ['model', 'hive', 'parser-1', '--provider', 'codex', '--reason', 'quota'],
      ['kill', 'hive', 'parser-2'],
    ]) {
      const result = await run(...args)
      expect(result.code, result.err).toBe(0)
      expect(result.out).toContain('accepted')
      expect(result.out + result.err).not.toContain('test-kube-token')
    }
    expect(requests.map(({ path }) => path)).toEqual([
      '/v1/swarms?namespace=test-ns',
      '/v1/swarms/hive/members?namespace=test-ns',
      '/v1/swarms/hive/board?namespace=test-ns&since=9223372036854775807',
      '/v1/swarms/hive/board?namespace=test-ns',
      ...Array(3).fill('/v1/swarms/hive/members?namespace=test-ns'),
    ])
    expect(requests.every(({ auth }) => auth === 'Bearer test-kube-token')).toBe(true)
    expect(requests.slice(3).map(({ body }) => body)).toEqual([
      { text: '@parser investigate', urgent: true, kind: 'message' },
      { action: 'add', name: 'parser', brief: 'Read', tasks: ['api', 'board'], provider: 'google' },
      { action: 'model', name: 'parser-1', provider: 'codex', reason: 'quota' },
      { action: 'kill', name: 'parser-2', cleanupWorkspace: false },
    ])
    expect((await run('board', 'hive', '--seqs', '1', '--since', '0')).code).toBe(2)
    expect((await run('add', 'hive', 'coordinator', '--brief', 'denied')).code).toBe(2)
    expect(requests).toHaveLength(7)
  } finally {
    await server.stop(true)
  }
}, 30_000)
