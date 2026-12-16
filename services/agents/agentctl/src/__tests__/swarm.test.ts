import { afterEach, expect, it } from 'bun:test'
import { resolve } from 'node:path'

import { resetKubectlRunner, setKubectlRunner } from '../kube/kubectl'
import {
  resetExecCredentialRunner,
  resetPortForwardStarter,
  setExecCredentialRunner,
  setPortForwardStarter,
  withKubeSwarmGateway,
} from '../kube/swarm-tunnel'

const entry = resolve(import.meta.dir, '../index.ts')

afterEach(() => {
  resetKubectlRunner()
  resetPortForwardStarter()
  resetExecCredentialRunner()
})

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
      ['add', 'hive', 'parser', '--brief', 'Read', '--task', 'api', '--task', 'board', '--provider', 'anypi'],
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
      { action: 'add', name: 'parser', brief: 'Read', tasks: ['api', 'board'], provider: 'anypi' },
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

it('verifies caller RBAC before minting a kube swarm token or starting port-forward', async () => {
  const calls: string[] = []
  let portForwardStarted = false

  setKubectlRunner(async (args, options) => {
    calls.push(`${options.namespace ?? ''}:${args.join(' ')}`)
    if (args[0] === 'auth' && args[1] === 'can-i') {
      return { stdout: 'no\n', stderr: '', exitCode: 1 }
    }
    throw new Error(`unexpected kubectl call: ${args.join(' ')}`)
  })
  setPortForwardStarter(async () => {
    portForwardStarted = true
    return { url: 'http://127.0.0.1:18092', close: async () => {} }
  })

  await expect(
    withKubeSwarmGateway(
      {
        swarmNamespace: 'agents',
        swarmName: 'hive',
        verbs: ['get', 'patch'],
        explicitToken: undefined,
        options: {},
      },
      async () => 'should-not-run',
    ),
  ).rejects.toThrow(/Kubernetes RBAC denied get access/)

  expect(calls).toEqual(['agents:auth can-i get swarms.swarm.proompteng.ai/hive --request-timeout=10s'])
  expect(portForwardStarted).toBe(false)
})

it('discovers agents-swarm across namespaces, mints short-lived token for cert auth, and closes tunnel on error', async () => {
  const calls: string[] = []
  let closed = false

  setKubectlRunner(async (args, options) => {
    calls.push(`${options.namespace ?? ''}:${args.join(' ')}`)
    if (args[0] === 'auth' && args[1] === 'can-i') return { stdout: 'yes\n', stderr: '', exitCode: 0 }
    if (args[0] === 'get' && args[1] === 'svc') {
      if (options.namespace === 'synthesis') {
        return {
          stdout: args[2] === 'agents-swarm' ? '' : JSON.stringify({ items: [] }),
          stderr: '',
          exitCode: 0,
        }
      }
      if (args[2] === 'agents-swarm') {
        return {
          stdout: JSON.stringify({ metadata: { name: 'agents-swarm' }, spec: { ports: [{ port: 8092 }] } }),
          stderr: '',
          exitCode: 0,
        }
      }
      return {
        stdout: JSON.stringify({
          items: [{ metadata: { name: 'agents-swarm' }, spec: { ports: [{ port: 8092 }] } }],
        }),
        stderr: '',
        exitCode: 0,
      }
    }
    if (args[0] === 'config' && args[1] === 'view') return { stdout: '', stderr: '', exitCode: 0 }
    if (args[0] === 'get' && args[1] === 'deploy') {
      return {
        stdout: JSON.stringify({ spec: { template: { spec: { serviceAccountName: 'agents-sa' } } } }),
        stderr: '',
        exitCode: 0,
      }
    }
    if (args[0] === 'create' && args[1] === 'token') {
      return { stdout: 'minted-short-lived-token\n', stderr: '', exitCode: 0 }
    }
    throw new Error(`unexpected kubectl call: ${args.join(' ')}`)
  })
  setPortForwardStarter(async (target) => {
    expect(target).toEqual({ namespace: 'agents', service: 'agents-swarm', port: 8092 })
    return {
      url: 'http://127.0.0.1:49152',
      close: async () => {
        closed = true
      },
    }
  })

  await expect(
    withKubeSwarmGateway(
      {
        swarmNamespace: 'synthesis',
        swarmName: undefined,
        verbs: ['list'],
        explicitToken: undefined,
        options: {},
      },
      async ({ url, token }) => {
        expect(url).toBe('http://127.0.0.1:49152')
        expect(token).toBe('minted-short-lived-token')
        throw new Error('simulated gateway failure')
      },
    ),
  ).rejects.toThrow('simulated gateway failure')

  expect(closed).toBe(true)
  expect(calls).toContain('synthesis:auth can-i list swarms.swarm.proompteng.ai --request-timeout=10s')
  expect(calls).toContain('agents:create token agents-sa --duration=10m --request-timeout=10s')
})

it('prefers kubeconfig bearer token over ServiceAccount token minting', async () => {
  const calls: string[] = []
  let closed = false

  setKubectlRunner(async (args, options) => {
    calls.push(`${options.namespace ?? ''}:${args.join(' ')}`)
    if (args[0] === 'auth' && args[1] === 'can-i') return { stdout: 'yes\n', stderr: '', exitCode: 0 }
    if (args[0] === 'get' && args[1] === 'svc') {
      if (args[2] === 'agents-swarm') return { stdout: '', stderr: '', exitCode: 0 }
      return {
        stdout: JSON.stringify({
          items: [{ metadata: { name: 'custom-agents-swarm' }, spec: { ports: [{ port: 8092 }] } }],
        }),
        stderr: '',
        exitCode: 0,
      }
    }
    if (args[0] === 'config' && args[1] === 'view')
      return { stdout: 'kubeconfig-user-token\n', stderr: '', exitCode: 0 }
    throw new Error(`unexpected kubectl call: ${args.join(' ')}`)
  })
  setPortForwardStarter(async () => ({
    url: 'http://127.0.0.1:49153',
    close: async () => {
      closed = true
    },
  }))

  const result = await withKubeSwarmGateway(
    {
      swarmNamespace: 'agents',
      swarmName: 'hive',
      verbs: ['get'],
      explicitToken: undefined,
      options: {},
    },
    async ({ token }) => token,
  )

  expect(result).toBe('kubeconfig-user-token')
  expect(closed).toBe(true)
  expect(calls.some((call) => call.includes('create token'))).toBe(false)
})

it('continues discovery when workload namespace Service reads are forbidden and selects a patch-capable SA for mutations', async () => {
  const calls: string[] = []
  let closed = false

  setKubectlRunner(async (args, options) => {
    calls.push(`${options.namespace ?? ''}:${args.join(' ')}`)
    if (args[0] === 'auth' && args[1] === 'can-i') {
      const asFlag = args.find((arg) => arg.startsWith('--as='))
      if (!asFlag) return { stdout: 'yes\n', stderr: '', exitCode: 0 }
      if (asFlag === '--as=system:serviceaccount:agents:agents-sa' && args[2] === 'patch') {
        return { stdout: 'no\n', stderr: '', exitCode: 1 }
      }
      if (asFlag === '--as=system:serviceaccount:agents:agents-shell') {
        return { stdout: 'yes\n', stderr: '', exitCode: 0 }
      }
      return { stdout: 'no\n', stderr: '', exitCode: 1 }
    }
    if (args[0] === 'get' && args[1] === 'svc') {
      if (options.namespace === 'synthesis') {
        return { stdout: '', stderr: 'Error from server (Forbidden): services is forbidden', exitCode: 1 }
      }
      if (args[2] === 'agents-swarm') {
        return {
          stdout: JSON.stringify({ metadata: { name: 'agents-swarm' }, spec: { ports: [{ port: 8092 }] } }),
          stderr: '',
          exitCode: 0,
        }
      }
      return { stdout: '', stderr: 'Error from server (Forbidden): list services is forbidden', exitCode: 1 }
    }
    if (args[0] === 'config' && args[1] === 'view') return { stdout: '', stderr: '', exitCode: 0 }
    if (args[0] === 'get' && args[1] === 'deploy') {
      if (args[2] === 'agents-shell') {
        return {
          stdout: JSON.stringify({ spec: { template: { spec: { serviceAccountName: 'agents-shell' } } } }),
          stderr: '',
          exitCode: 0,
        }
      }
      return {
        stdout: JSON.stringify({ spec: { template: { spec: { serviceAccountName: 'agents-sa' } } } }),
        stderr: '',
        exitCode: 0,
      }
    }
    if (args[0] === 'create' && args[1] === 'token' && args[2] === 'agents-shell') {
      return { stdout: 'mutation-capable-token\n', stderr: '', exitCode: 0 }
    }
    throw new Error(`unexpected kubectl call: ${args.join(' ')}`)
  })
  setPortForwardStarter(async (target) => {
    expect(target).toEqual({ namespace: 'agents', service: 'agents-swarm', port: 8092 })
    return {
      url: 'http://127.0.0.1:49154',
      close: async () => {
        closed = true
      },
    }
  })

  const token = await withKubeSwarmGateway(
    {
      swarmNamespace: 'synthesis',
      swarmName: 'hive',
      verbs: ['get', 'patch'],
      explicitToken: undefined,
      options: {},
    },
    async ({ token }) => token,
  )

  expect(token).toBe('mutation-capable-token')
  expect(closed).toBe(true)
  expect(calls).toContain('agents:create token agents-shell --duration=10m --request-timeout=10s')
  expect(calls.some((call) => call.includes('create token agents-sa'))).toBe(false)
})

it('uses kubeconfig exec ExecCredential bearer token (e.g. kubectl oidc-login) without minting ServiceAccount tokens', async () => {
  const calls: string[] = []
  let closed = false
  let seenExec: unknown

  setKubectlRunner(async (args, options) => {
    calls.push(`${options.namespace ?? ''}:${args.join(' ')}`)
    if (args[0] === 'auth' && args[1] === 'can-i') return { stdout: 'yes\n', stderr: '', exitCode: 0 }
    if (args[0] === 'get' && args[1] === 'svc' && args[2] === 'agents-swarm') {
      return {
        stdout: JSON.stringify({ metadata: { name: 'agents-swarm' }, spec: { ports: [{ port: 8092 }] } }),
        stderr: '',
        exitCode: 0,
      }
    }
    if (args[0] === 'config' && args[1] === 'view' && args.includes('jsonpath={.users[0].user.token}')) {
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'config' && args[1] === 'view' && args.includes('json')) {
      return {
        stdout: JSON.stringify({
          users: [
            {
              name: 'greg-oidc',
              user: {
                exec: {
                  apiVersion: 'client.authentication.k8s.io/v1',
                  command: 'kubectl',
                  args: ['oidc-login', 'get-token', '--oidc-client-id=kubernetes-cli'],
                  env: [{ name: 'OIDC_TEST', value: '1' }],
                },
              },
            },
          ],
        }),
        stderr: '',
        exitCode: 0,
      }
    }
    throw new Error(`unexpected kubectl call: ${args.join(' ')}`)
  })
  setExecCredentialRunner(async (config) => {
    seenExec = config
    return {
      stdout: JSON.stringify({
        apiVersion: 'client.authentication.k8s.io/v1',
        kind: 'ExecCredential',
        status: { token: 'personal-oidc-bearer-token' },
      }),
      stderr: '',
      exitCode: 0,
    }
  })
  setPortForwardStarter(async () => ({
    url: 'http://127.0.0.1:49155',
    close: async () => {
      closed = true
    },
  }))

  const token = await withKubeSwarmGateway(
    {
      swarmNamespace: 'agents',
      swarmName: 'agy-ultra-canary-authz',
      verbs: ['get', 'patch'],
      explicitToken: undefined,
      options: { context: 'galactic-oidc' },
    },
    async ({ token }) => token,
  )

  expect(token).toBe('personal-oidc-bearer-token')
  expect(closed).toBe(true)
  expect(seenExec).toEqual({
    apiVersion: 'client.authentication.k8s.io/v1',
    command: 'kubectl',
    args: ['oidc-login', 'get-token', '--oidc-client-id=kubernetes-cli'],
    env: { OIDC_TEST: '1' },
  })
  expect(calls.some((call) => call.includes('create token'))).toBe(false)
})

it('fails closed when a configured kubeconfig exec credential plugin errors instead of falling back to a ServiceAccount', async () => {
  const calls: string[] = []

  setKubectlRunner(async (args, options) => {
    calls.push(`${options.namespace ?? ''}:${args.join(' ')}`)
    if (args[0] === 'auth' && args[1] === 'can-i') return { stdout: 'yes\n', stderr: '', exitCode: 0 }
    if (args[0] === 'get' && args[1] === 'svc' && args[2] === 'agents-swarm') {
      return {
        stdout: JSON.stringify({ metadata: { name: 'agents-swarm' }, spec: { ports: [{ port: 8092 }] } }),
        stderr: '',
        exitCode: 0,
      }
    }
    if (args[0] === 'config' && args[1] === 'view' && args.includes('jsonpath={.users[0].user.token}')) {
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'config' && args[1] === 'view' && args.includes('json')) {
      return {
        stdout: JSON.stringify({
          users: [
            {
              name: 'greg-oidc',
              user: {
                exec: {
                  apiVersion: 'client.authentication.k8s.io/v1',
                  command: 'kubectl',
                  args: ['oidc-login', 'get-token'],
                },
              },
            },
          ],
        }),
        stderr: '',
        exitCode: 0,
      }
    }
    throw new Error(`unexpected kubectl call: ${args.join(' ')}`)
  })
  setExecCredentialRunner(async () => ({
    stdout: '',
    stderr: 'Authorization: Bearer secret-token login cancelled',
    exitCode: 1,
  }))

  await expect(
    withKubeSwarmGateway(
      {
        swarmNamespace: 'agents',
        swarmName: 'agy-ultra-canary-authz',
        verbs: ['get'],
        explicitToken: undefined,
        options: {},
      },
      async ({ token }) => token,
    ),
  ).rejects.toThrow(/Kubeconfig exec credential plugin \(kubectl\) failed with exit code 1/)

  expect(calls.some((call) => call.includes('create token'))).toBe(false)
})
