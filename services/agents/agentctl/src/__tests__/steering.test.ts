import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const entry = resolve(import.meta.dir, '../index.ts')
let directory: string
let env: NodeJS.ProcessEnv
const run = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, entry, ...args], { env, stdout: 'pipe', stderr: 'pipe' })
  try {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, out, err }
  } finally {
    child.kill()
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'agentctl-steering-'))
  env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('AGENTCTL_') && !key.startsWith('AGENTS_GRPC_')),
    ),
    XDG_CONFIG_HOME: directory,
    PATH: directory + ':' + process.env.PATH,
    STATE: join(directory, 'state'),
  }
  const kubectl = join(directory, 'kubectl')
  await writeFile(
    kubectl,
    [
      '#!' + process.execPath,
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      'const state = process.env.STATE',
      "appendFileSync(state + '.calls', JSON.stringify(args) + '\\n')",
      "if (!args.includes('context-a') || !args.includes('agents')) process.exit(13)",
      'const [verb, resource] = args.slice(4)',
      'const object = (value) => console.log(JSON.stringify(value))',
      "if (verb === 'auth') object({ status: { userInfo: { username: 'kubectl-operator' } } })",
      "else if (verb === 'get' && resource.startsWith('agentruns')) object({",
      "  metadata: { name: 'test-run', namespace: 'agents', uid: 'run-uid', creationTimestamp: '2026-11-28T01:00:00Z' },",
      "  status: { phase: 'Running', runtimeRef: { type: 'job', name: 'job', uid: 'job-uid' } },",
      '})',
      "else if (verb === 'get' && resource === 'pods') object({ items: [] })",
      "else if (verb === 'get' && resource === 'configmap/test-run-steering' && existsSync(state)) {",
      "  const cm = JSON.parse(readFileSync(state, 'utf8'))",
      '  object(cm)',
      '}',
      "else if (verb === 'create' || verb === 'replace') {",
      '  const body = JSON.parse(await Bun.stdin.text())',
      "  if (verb === 'replace' && !existsSync(state + '.race')) {",
      "    const concurrent = JSON.parse(readFileSync(state, 'utf8'))",
      "    concurrent.metadata.resourceVersion = '2'",
      '    writeFileSync(state, JSON.stringify(concurrent))',
      "    writeFileSync(state + '.race', '')",
      "    console.error('Error from server (Conflict): resource changed')",
      '    process.exit(1)',
      '  }',
      "  if (verb === 'replace' && body.metadata.resourceVersion !== '2') process.exit(20)",
      "  body.metadata.resourceVersion = verb === 'create' ? '1' : '3'",
      '  writeFileSync(state, JSON.stringify(body))',
      '  object(body)',
      '}',
    ].join('\n'),
  )
  await chmod(kubectl, 0o755)
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('agentctl supervision commands', () => {
  it('validates modes and required messages without contacting a backend', async () => {
    expect((await run('steer', 'test-run', '--mode', 'nope')).code).toBe(2)
    expect((await run('steer', 'test-run', '--mode', 'interrupt')).err).toContain('message')
    expect((await run('steer', 'test-run', '--mode', 'pause', '--timeout', '-1')).code).toBe(2)
  })

  it('uses the selected kube context for owner-scoped create, CAS retry and both output formats', async () => {
    const flags = ['--context', 'context-a', '-n', 'agents']
    const first = await run(...flags, 'steer', 'test-run', '--message', '  revise the design  ')
    expect(first.code, first.err).toBe(0)
    expect(JSON.parse(first.out)).toMatchObject({
      seq: 1,
      sender: 'kubectl-operator',
      message: 'revise the design',
      status: 'queued',
    })
    const second = await run(...flags, 'steer', 'test-run', '--mode', 'pause')
    expect(second.code, second.err).toBe(0)
    expect(JSON.parse(second.out)).toMatchObject({ seq: 2, status: 'queued', mode: 'pause' })
    const map = JSON.parse(await readFile(env.STATE!, 'utf8'))
    expect(map.metadata.resourceVersion).toBe('3')
    expect(map.metadata.ownerReferences).toMatchObject([{ uid: 'run-uid', kind: 'AgentRun' }])
    const calls = await readFile(env.STATE! + '.calls', 'utf8')
    expect(calls).not.toContain('revise the design')
    const inspection = await run(...flags, 'inspect', 'test-run', '--json')
    expect(inspection.code, inspection.err).toBe(0)
    expect(JSON.parse(inspection.out)).toMatchObject({
      snapshot: { phase: 'Running' },
      directives: [{ seq: 1 }, { seq: 2 }],
    })
    const dashboard = await run(...flags, 'inspect', 'test-run')
    expect(dashboard.out).toContain('agents/test-run  Running')
    expect(dashboard.out).toContain('#2 pause  queued')
  })

  it('uses authenticated HTTP mode and waits through delivery until the directive is applied', async () => {
    const directive = {
      id: crypto.randomUUID(),
      seq: 1,
      sender: 'operator',
      mode: 'interrupt',
      message: 'Adjust the run.',
      status: 'queued',
      createdAt: '2026-11-28T00:00:00Z',
    }
    const calls: Array<{ method: string; path: string; query: string; auth: string | null; body?: unknown }> = []
    let reads = 0
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const body = request.method === 'POST' ? await request.json() : undefined
        calls.push({
          method: request.method,
          path: url.pathname,
          query: url.search,
          auth: request.headers.get('authorization'),
          body,
        })
        if (body) return Response.json({ ok: true, directive }, { status: 201 })
        if (url.searchParams.get('snapshot') === 'false') {
          return Response.json({
            ok: true,
            directives: [{ ...directive, status: ++reads === 1 ? 'delivered' : 'applied' }],
          })
        }
        return Response.json({
          ok: true,
          directives: [directive],
          snapshot: {
            name: 'test-run',
            namespace: 'agents',
            uid: 'uid',
            phase: 'Running',
            elapsedMs: 350000,
            telemetrySource: 'pod',
            telemetryError: null,
            heartbeatAt: '2026-11-28T00:00:00Z',
            paused: false,
            model: 'gpt-6',
            effort: 'high',
            activeTools: [
              {
                kind: 'mcpToolCall',
                title: 'colab/run',
                ageMs: 301000,
                stalled: true,
                startedAt: '2026-11-28T00:00:00Z',
              },
            ],
            usage: null,
            quota: null,
            recentEvents: [],
            mcpTools: [{ server: 'colab', calls: 4, errors: 1 }],
            errors: 1,
            lastError: null,
            diff: null,
          },
        })
      },
    })
    try {
      env.AGENTCTL_TOKEN = 'fixture-token'
      const flags = ['--server', server.url.origin, '-n', 'agents']
      const result = await run(
        ...flags,
        'steer',
        'test-run',
        '--mode',
        'interrupt',
        '--message',
        'Adjust the run.',
        '--wait',
        '--timeout',
        '3',
      )
      expect(result.code).toBe(0)
      expect(JSON.parse(result.out)).toMatchObject({ status: 'applied' })
      expect(calls[0]).toEqual({
        method: 'POST',
        path: '/v1/agent-runs/test-run/steer',
        query: '?namespace=agents',
        auth: 'Bearer fixture-token',
        body: { mode: 'interrupt', message: 'Adjust the run.' },
      })
      expect(reads).toBe(2)
      const inspection = await run(...flags, 'inspect', 'test-run')
      expect(inspection.code, inspection.err).toBe(0)
      expect(inspection.out).toContain('STALLED (>5m)')
      expect(inspection.out).toContain('colab: 4 / 1')
      expect(result.out + result.err + inspection.out + inspection.err).not.toContain('fixture-token')
    } finally {
      await server.stop(true)
    }
  })
})
