import { spawn, type ChildProcess } from 'node:child_process'

import { asRecord, asString, readNested } from '../../../src/server/primitives'
import { buildKubectlArgs, runKubectl, runKubectlOptionalJson, type KubectlOptions } from './kubectl'

const SWARM_SERVICE_LABEL = 'app.kubernetes.io/name=agents-swarm'
const DEFAULT_SWARM_SERVICE = 'agents-swarm'
const DEFAULT_SWARM_PORT = 8092
const DEFAULT_SWARM_NAMESPACE = 'agents'
const DEFAULT_OPERATOR_SA = 'agents-sa'
const DEFAULT_MUTATION_OPERATOR_SA = 'agents-shell'
const PORT_FORWARD_TIMEOUT_MS = 10_000
const FORWARD_READY_RE = /Forwarding from 127\.0\.0\.1:(\d+)\s*->/

export type SwarmGatewayTarget = {
  namespace: string
  service: string
  port: number
}

export type ActivePortForward = {
  url: string
  close: () => Promise<void>
}

export type PortForwardStarter = (target: SwarmGatewayTarget, options: KubectlOptions) => Promise<ActivePortForward>

const stopChild = async (proc: ChildProcess) => {
  if (proc.exitCode !== null || proc.killed) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already exited
      }
      resolve()
    }, 1_500)
    proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      proc.kill('SIGTERM')
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

const defaultPortForwardStarter: PortForwardStarter = (target, options) =>
  new Promise((resolve, reject) => {
    const args = [
      ...buildKubectlArgs({ kubeconfig: options.kubeconfig, context: options.context, namespace: target.namespace }),
      'port-forward',
      `svc/${target.service}`,
      `0:${target.port}`,
      '--address',
      '127.0.0.1',
    ]
    const proc = spawn('kubectl', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      void stopChild(proc).finally(() => reject(error))
    }

    const onAbort = () => {
      fail(new Error('Swarm port-forward aborted'))
    }

    const timer = setTimeout(() => {
      const detail = stderr.trim()
      fail(
        new Error(
          `Timed out waiting for kubectl port-forward to ${target.namespace}/${target.service}${detail ? `: ${detail}` : ''}`,
        ),
      )
    }, PORT_FORWARD_TIMEOUT_MS)

    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    proc.on('error', (error) => {
      fail(new Error(`Failed to start kubectl port-forward: ${error.message}`))
    })

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
      const match = FORWARD_READY_RE.exec(stdout)
      if (!match || settled) return
      settled = true
      cleanup()
      resolve({
        url: `http://127.0.0.1:${match[1]}`,
        close: () => stopChild(proc),
      })
    })

    proc.once('exit', (code) => {
      if (settled) return
      const detail = stderr.trim()
      fail(
        new Error(
          `kubectl port-forward to ${target.namespace}/${target.service} exited with code ${code ?? 'unknown'}${detail ? `: ${detail}` : ''}`,
        ),
      )
    })
  })

let startPortForward: PortForwardStarter = defaultPortForwardStarter

export const setPortForwardStarter = (next: PortForwardStarter) => {
  startPortForward = next
}

export const resetPortForwardStarter = () => {
  startPortForward = defaultPortForwardStarter
}

const tryOptionalJson = async (args: string[], options: KubectlOptions): Promise<unknown> => {
  try {
    return await runKubectlOptionalJson(args, options)
  } catch {
    return null
  }
}

const canPerformSwarmVerbs = async (
  verbs: readonly ('list' | 'get' | 'patch')[],
  swarmNamespace: string,
  swarmName: string | undefined,
  options: KubectlOptions,
  impersonateAs?: string,
) => {
  for (const verb of verbs) {
    const resource =
      verb === 'list' || !swarmName ? 'swarms.swarm.proompteng.ai' : `swarms.swarm.proompteng.ai/${swarmName}`
    const args = ['auth', 'can-i', verb, resource, '--request-timeout=10s']
    if (impersonateAs) args.push(`--as=${impersonateAs}`)
    const result = await runKubectl(args, {
      kubeconfig: options.kubeconfig,
      context: options.context,
      namespace: swarmNamespace,
      signal: options.signal,
    })
    if (result.stdout.trim().toLowerCase() !== 'yes') return { allowed: false as const, deniedVerb: verb }
  }
  return { allowed: true as const }
}

export const assertSwarmRbac = async (
  verbs: readonly ('list' | 'get' | 'patch')[],
  swarmNamespace: string,
  swarmName: string | undefined,
  options: KubectlOptions,
) => {
  const verdict = await canPerformSwarmVerbs(verbs, swarmNamespace, swarmName, options)
  if (!verdict.allowed) {
    const target = swarmName ? `${swarmNamespace}/${swarmName}` : swarmNamespace
    throw new Error(`Kubernetes RBAC denied ${verdict.deniedVerb} access to swarms in ${target}`)
  }
}

const parseSingleService = (item: unknown, namespace: string): SwarmGatewayTarget | null => {
  const service = asString(readNested(item, ['metadata', 'name']))
  if (!service) return null
  const ports = readNested(item, ['spec', 'ports'])
  const firstPort = Array.isArray(ports) ? asRecord(ports[0])?.port : undefined
  const port =
    typeof firstPort === 'number' && Number.isInteger(firstPort) && firstPort > 0 ? firstPort : DEFAULT_SWARM_PORT
  return { namespace, service, port }
}

const parseGatewayService = (raw: unknown, namespace: string): SwarmGatewayTarget | null => {
  const items = Array.isArray(asRecord(raw)?.items) ? (asRecord(raw)?.items as unknown[]) : []
  for (const item of items) {
    const parsed = parseSingleService(item, namespace)
    if (parsed) return parsed
  }
  return null
}

export const discoverSwarmGateway = async (namespace: string, options: KubectlOptions): Promise<SwarmGatewayTarget> => {
  const candidates = namespace === DEFAULT_SWARM_NAMESPACE ? [namespace] : [namespace, DEFAULT_SWARM_NAMESPACE]
  for (const candidateNs of candidates) {
    const direct = await tryOptionalJson(['get', 'svc', DEFAULT_SWARM_SERVICE, '-o', 'json', '--request-timeout=10s'], {
      kubeconfig: options.kubeconfig,
      context: options.context,
      namespace: candidateNs,
      signal: options.signal,
    })
    const directFound = parseSingleService(direct, candidateNs)
    if (directFound) return directFound

    const listed = await tryOptionalJson(
      ['get', 'svc', '-l', SWARM_SERVICE_LABEL, '-o', 'json', '--request-timeout=10s'],
      { kubeconfig: options.kubeconfig, context: options.context, namespace: candidateNs, signal: options.signal },
    )
    const found = parseGatewayService(listed, candidateNs)
    if (found) return found
  }
  throw new Error(
    `Could not locate an agents-swarm Service in namespace ${candidates.join(' or ')}; pass --server if the gateway is exposed externally`,
  )
}

const discoverCandidateServiceAccounts = async (
  gatewayNamespace: string,
  requiresMutation: boolean,
  options: KubectlOptions,
): Promise<string[]> => {
  const configured = process.env.AGENTCTL_SWARM_SERVICE_ACCOUNT?.trim()
  if (configured) return [configured]

  const deployNames = requiresMutation ? ['agents-shell', 'agents'] : ['agents', 'agents-shell']
  const discovered: string[] = []
  for (const deployName of deployNames) {
    const deploy = await tryOptionalJson(['get', 'deploy', deployName, '-o', 'json', '--request-timeout=10s'], {
      kubeconfig: options.kubeconfig,
      context: options.context,
      namespace: gatewayNamespace,
      signal: options.signal,
    })
    const sa = asString(readNested(deploy, ['spec', 'template', 'spec', 'serviceAccountName']))
    if (sa && !discovered.includes(sa)) discovered.push(sa)
  }

  const defaults = requiresMutation
    ? [DEFAULT_MUTATION_OPERATOR_SA, DEFAULT_OPERATOR_SA]
    : [DEFAULT_OPERATOR_SA, DEFAULT_MUTATION_OPERATOR_SA]
  for (const fallback of defaults) {
    if (!discovered.includes(fallback)) discovered.push(fallback)
  }
  return discovered
}

export const resolveKubeSwarmToken = async (
  input: {
    gatewayNamespace: string
    swarmNamespace: string
    swarmName: string | undefined
    verbs: readonly ('list' | 'get' | 'patch')[]
    explicitToken: string | undefined
  },
  options: KubectlOptions,
): Promise<string> => {
  if (input.explicitToken) return input.explicitToken

  // Prefer the active kubeconfig user's own bearer token when present.
  const configToken = await runKubectl(
    ['config', 'view', '--minify', '--raw', '-o', 'jsonpath={.users[0].user.token}'],
    { kubeconfig: options.kubeconfig, context: options.context, signal: options.signal },
  )
  const kubeToken = configToken.exitCode === 0 ? configToken.stdout.trim() : ''
  if (kubeToken) return kubeToken

  // Client-certificate clusters (e.g. Talos/Omni) do not store a static bearer token in kubeconfig.
  // Caller RBAC was already verified via `kubectl auth can-i`; select an operator ServiceAccount that
  // is authorized for the exact requested verbs (including `patch` for mutations).
  const requiresMutation = input.verbs.includes('patch')
  const candidates = await discoverCandidateServiceAccounts(input.gatewayNamespace, requiresMutation, options)
  for (const serviceAccount of candidates) {
    const impersonate = `system:serviceaccount:${input.gatewayNamespace}:${serviceAccount}`
    const verdict = await canPerformSwarmVerbs(input.verbs, input.swarmNamespace, input.swarmName, options, impersonate)
    if (!verdict.allowed) continue

    const minted = await runKubectl(['create', 'token', serviceAccount, '--duration=10m', '--request-timeout=10s'], {
      kubeconfig: options.kubeconfig,
      context: options.context,
      namespace: input.gatewayNamespace,
      signal: options.signal,
    })
    const token = minted.exitCode === 0 ? minted.stdout.trim() : ''
    if (token) return token
  }

  throw new Error(
    `Unable to obtain an authorized Kubernetes bearer token for swarm ${input.verbs.join('/')} (checked kubeconfig token and ServiceAccounts ${candidates.map((sa) => `${input.gatewayNamespace}/${sa}`).join(', ')}); set AGENTCTL_SWARM_SERVICE_ACCOUNT or AGENTCTL_TOKEN`,
  )
}

export const withKubeSwarmGateway = async <T>(
  input: {
    swarmNamespace: string
    swarmName: string | undefined
    verbs: readonly ('list' | 'get' | 'patch')[]
    explicitToken: string | undefined
    options: KubectlOptions
  },
  fn: (connection: { url: string; token: string }) => Promise<T>,
): Promise<T> => {
  await assertSwarmRbac(input.verbs, input.swarmNamespace, input.swarmName, input.options)
  const gateway = await discoverSwarmGateway(input.swarmNamespace, input.options)
  const token = await resolveKubeSwarmToken(
    {
      gatewayNamespace: gateway.namespace,
      swarmNamespace: input.swarmNamespace,
      swarmName: input.swarmName,
      verbs: input.verbs,
      explicitToken: input.explicitToken,
    },
    input.options,
  )
  const tunnel = await startPortForward(gateway, input.options)
  try {
    return await fn({ url: tunnel.url, token })
  } finally {
    await tunnel.close()
  }
}

export { DEFAULT_SWARM_SERVICE }
