import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, expect, test } from 'bun:test'

const root = join(import.meta.dir, '../../../../..')
const memoryGateway = 'agents-memory-mcp-gateway'
const researchWriterSecret = 'bayn-research-writer-db'
const researchWriterCaMount = '/var/run/secrets/bayn-research-writer'
const researchWriterCaPath = `${researchWriterCaMount}/ca.crt`
const stagedSealedSecretSha256 = '3086cb5611c2926b91c39fd950b23a845360f7e2009fe3bf488aa1a1a32b23ac'
const runUidLabel = 'agents.proompteng.ai/run-uid'
const providerLabel = 'agents.proompteng.ai/provider'
const nsLabel = 'kubernetes.io/metadata.name'

type Selector = {
  matchLabels?: Record<string, string>
  matchExpressions?: { key: string; operator: string; values?: string[] }[]
}
type Peer = { namespaceSelector?: Selector; podSelector?: Selector; ipBlock?: { cidr: string; except?: string[] } }
type Port = { port: number; protocol?: string }
type Container = {
  name: string
  env?: { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } }[]
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean }[]
}
type PodSpec = {
  containers: Container[]
  volumes?: {
    name: string
    secret?: { secretName: string; defaultMode?: number; items?: { key: string; path: string }[] }
  }[]
}
type Manifest = {
  kind: string
  metadata: { name: string; namespace?: string; annotations?: Record<string, string> }
  rules?: { resources?: string[]; resourceNames?: string[]; verbs?: string[] }[]
  spec?: {
    encryptedData?: Record<string, string>
    template?: {
      metadata?: { name?: string; namespace?: string }
      type?: string
      data?: Record<string, string>
      stringData?: Record<string, string>
      spec?: PodSpec
    }
    jobTemplate?: { spec?: { template?: { spec: PodSpec } } }
    podSelector?: Selector
    policyTypes?: string[]
    ingress?: { from?: Peer[]; ports?: Port[] }[]
    egress?: { to?: Peer[]; ports?: Port[] }[]
  }
}

function render(app: string, ...args: string[]) {
  const result = Bun.spawnSync(['kustomize', 'build', ...args, `argocd/applications/${app}`], { cwd: root })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return (Bun.YAML.parse(result.stdout.toString()) as Manifest[]).filter(Boolean)
}

function matchesSelector(labels: Record<string, string>, selector?: Selector): boolean {
  if (!selector) return true
  for (const [key, value] of Object.entries(selector.matchLabels ?? {})) {
    if (labels[key] !== value) return false
  }
  for (const expr of selector.matchExpressions ?? []) {
    const values = new Set(expr.values ?? [])
    const value = labels[expr.key]
    if (expr.operator === 'In' && (!value || !values.has(value))) return false
    if (expr.operator === 'NotIn' && value !== undefined && values.has(value)) return false
    if (expr.operator === 'Exists' && value === undefined) return false
    if (expr.operator === 'DoesNotExist' && value !== undefined) return false
  }
  return true
}

function matchesPeer(policyNs: string, peer: Peer, targetNs: string, targetLabels: Record<string, string>): boolean {
  if (peer.ipBlock) return false
  if (!peer.namespaceSelector && !peer.podSelector) return false
  if (peer.namespaceSelector) {
    if (!matchesSelector({ [nsLabel]: targetNs }, peer.namespaceSelector)) return false
  } else if (targetNs !== policyNs) {
    return false
  }
  if (peer.podSelector && !matchesSelector(targetLabels, peer.podSelector)) return false
  return true
}

let agents: Manifest[]
let bayn: Manifest[]
let kubeRouter: Manifest[]

beforeAll(() => {
  agents = render('agents', '--enable-helm')
  bayn = render('bayn')
  kubeRouter = render('kube-router')
}, 30_000)

test('wires encrypted-only bayn-research-writer-db and ca.crt projection only to agents-memory-mcp-gateway and blocks AgentRun admission', () => {
  const sealedBytes = readFileSync(join(root, 'argocd/applications/agents/bayn-research-writer-db-sealedsecret.yaml'))
  expect(createHash('sha256').update(sealedBytes).digest('hex')).toBe(stagedSealedSecretSha256)

  const sealed = agents.find((doc) => doc.kind === 'SealedSecret' && doc.metadata.name === researchWriterSecret)
  expect(sealed?.metadata).toEqual({
    name: researchWriterSecret,
    namespace: 'agents',
    annotations: {
      'argocd.argoproj.io/sync-wave': '-6',
      'argocd.proompteng.ai/wait-for-sealed-secret': 'true',
    },
  })
  expect(sealed?.spec?.template).toEqual({
    metadata: { name: researchWriterSecret, namespace: 'agents' },
    type: 'Opaque',
  })
  expect(Object.keys(sealed?.spec?.encryptedData ?? {}).sort()).toEqual(['ca.crt', 'fqdn-uri'])
  expect(sealed?.spec?.template?.data).toBeUndefined()
  expect(sealed?.spec?.template?.stringData).toBeUndefined()

  const gateway = agents.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === memoryGateway)
  const pod = gateway?.spec?.template?.spec
  expect(pod?.containers).toHaveLength(1)
  const container = pod?.containers[0]
  const env = Object.fromEntries((container?.env ?? []).map((entry) => [entry.name, entry]))

  expect(env.BAYN_RESEARCH_WRITER_DATABASE_URL).toEqual({
    name: 'BAYN_RESEARCH_WRITER_DATABASE_URL',
    valueFrom: { secretKeyRef: { name: researchWriterSecret, key: 'fqdn-uri' } },
  })
  expect(env.BAYN_RESEARCH_WRITER_SSLROOTCERT).toEqual({
    name: 'BAYN_RESEARCH_WRITER_SSLROOTCERT',
    value: researchWriterCaPath,
  })
  expect(env.PGSSLROOTCERT).toBeUndefined()
  expect(container?.volumeMounts).toEqual([
    { name: 'atuin', mountPath: '/var/lib/atuin' },
    { name: 'atuin-account', mountPath: '/var/run/secrets/atuin-account', readOnly: true },
    { name: 'bayn-research-writer-ca', mountPath: researchWriterCaMount, readOnly: true },
  ])
  expect(pod?.volumes).toEqual([
    { name: 'atuin', emptyDir: { sizeLimit: '1Gi' } },
    { name: 'atuin-account', secret: { secretName: 'atuin-shared', defaultMode: 288 } },
    {
      name: 'bayn-research-writer-ca',
      secret: {
        secretName: researchWriterSecret,
        defaultMode: 292,
        items: [{ key: 'ca.crt', path: 'ca.crt' }],
      },
    },
  ])

  const writerConsumers = agents
    .filter((doc) => ['Deployment', 'StatefulSet', 'Job', 'CronJob'].includes(doc.kind))
    .flatMap((doc) => {
      const containers =
        doc.kind === 'CronJob'
          ? (doc.spec?.jobTemplate?.spec?.template?.spec.containers ?? [])
          : (doc.spec?.template?.spec?.containers ?? [])
      return containers
        .filter((item) =>
          (item.env ?? []).some((e) =>
            ['BAYN_RESEARCH_WRITER_DATABASE_URL', 'BAYN_RESEARCH_WRITER_SSLROOTCERT'].includes(e.name),
          ),
        )
        .map((item) => `${doc.metadata.name}/${item.name}`)
    })
  expect(writerConsumers).toEqual([`${memoryGateway}/gateway`])

  const writerVolumeConsumers = agents
    .filter((doc) => ['Deployment', 'StatefulSet', 'Job', 'CronJob'].includes(doc.kind))
    .flatMap((doc) => {
      const volumes =
        doc.kind === 'CronJob'
          ? (doc.spec?.jobTemplate?.spec?.template?.spec.volumes ?? [])
          : (doc.spec?.template?.spec?.volumes ?? [])
      return volumes.filter((volume) => volume.secret?.secretName === researchWriterSecret).map(() => doc.metadata.name)
    })
  expect(writerVolumeConsumers).toEqual([memoryGateway])

  // No workload RBAC or ESO resource may read bayn-db-ca (which includes private ca.key).
  for (const doc of [...agents, ...bayn]) {
    expect(doc.metadata.name).not.toContain('bayn-research-writer-ca')
    if (doc.kind === 'Role' || doc.kind === 'ClusterRole') {
      for (const rule of doc.rules ?? []) {
        if ((rule.resources ?? []).includes('secrets')) {
          expect(rule.resourceNames ?? []).not.toContain('bayn-db-ca')
        }
      }
    }
  }

  const controllers = agents.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === 'agents-controllers')
  const blockedEnv = controllers?.spec?.template?.spec?.containers[0]?.env?.find(
    (entry) => entry.name === 'AGENTS_CONTROLLER_BLOCKED_SECRETS',
  )?.value
  expect(JSON.parse(blockedEnv ?? '[]')).toContain(researchWriterSecret)
  expect(JSON.parse(blockedEnv ?? '[]')).toContain('atuin-shared')
})

test('enforces primary-only TCP 5432 access to bayn-db exclusively for exact agents-memory-mcp-gateway labels', () => {
  const policies = [...agents, ...bayn, ...kubeRouter].filter((item) => item.kind === 'NetworkPolicy')

  const directionAllowed = (
    direction: 'egress' | 'ingress',
    subjectNs: string,
    subjectLabels: Record<string, string>,
    peerNs: string,
    peerLabels: Record<string, string>,
    port: number,
  ): boolean => {
    const policyType = direction === 'egress' ? 'Egress' : 'Ingress'
    const selecting = policies.filter(
      (policy) =>
        policy.metadata.namespace === subjectNs &&
        (policy.spec?.policyTypes ?? []).includes(policyType) &&
        matchesSelector(subjectLabels, policy.spec?.podSelector),
    )
    if (selecting.length === 0) return true
    for (const policy of selecting) {
      const rules = direction === 'egress' ? (policy.spec?.egress ?? []) : (policy.spec?.ingress ?? [])
      for (const rule of rules) {
        const ports = rule.ports ?? []
        if (ports.length > 0 && !ports.some((p) => p.port === port && (p.protocol ?? 'TCP') === 'TCP')) continue
        const peers = direction === 'egress' ? (rule as { to?: Peer[] }).to : (rule as { from?: Peer[] }).from
        if (peers === undefined) return true
        if (peers.some((peer) => matchesPeer(subjectNs, peer, peerNs, peerLabels))) return true
      }
    }
    return false
  }

  const allowed = (
    srcNs: string,
    srcLabels: Record<string, string>,
    dstNs: string,
    dstLabels: Record<string, string>,
    port: number,
  ) =>
    directionAllowed('egress', srcNs, srcLabels, dstNs, dstLabels, port) &&
    directionAllowed('ingress', dstNs, dstLabels, srcNs, srcLabels, port)

  const baynPrimary = { 'cnpg.io/cluster': 'bayn-db', 'cnpg.io/instanceRole': 'primary' }
  const baynReplica = { 'cnpg.io/cluster': 'bayn-db', 'cnpg.io/instanceRole': 'replica' }
  const gatewayLabels = { 'app.kubernetes.io/name': memoryGateway, 'app.kubernetes.io/instance': 'agents' }

  // Traefik may reach only the external gateway listener on 8081.
  const traefikProxy = { 'app.kubernetes.io/name': 'traefik' }
  expect(allowed('traefik', traefikProxy, 'agents', gatewayLabels, 8081)).toBe(true)
  expect(allowed('traefik', traefikProxy, 'agents', gatewayLabels, 8080)).toBe(false)
  for (const [srcNs, srcLabels] of [
    ['tengri', {}],
    ['default', traefikProxy],
    ['agents', { [runUidLabel]: 'run-123' }],
  ] as const) {
    expect(allowed(srcNs, srcLabels, 'agents', gatewayLabels, 8081)).toBe(false)
  }

  // Verify kube-router rollout allow-all selectors cannot bypass gateway, AgentRun, or bayn-db restrictions.
  const safetyByNs = Object.fromEntries(
    kubeRouter
      .filter((item) => item.kind === 'NetworkPolicy' && item.metadata.name === 'kube-router-rollout-allow-all')
      .map((item) => [item.metadata.namespace, item]),
  )
  expect(matchesSelector(gatewayLabels, safetyByNs.agents?.spec?.podSelector)).toBe(false)
  expect(
    matchesSelector({ [runUidLabel]: 'run-1', [providerLabel]: 'agy-ultra' }, safetyByNs.agents?.spec?.podSelector),
  ).toBe(false)
  expect(matchesSelector({ [runUidLabel]: 'run-2' }, safetyByNs.synthesis?.spec?.podSelector)).toBe(false)
  expect(matchesSelector(baynPrimary, safetyByNs.bayn?.spec?.podSelector)).toBe(false)
  expect(matchesSelector(baynReplica, safetyByNs.bayn?.spec?.podSelector)).toBe(false)
  expect(safetyByNs.bayn?.spec).toEqual({
    podSelector: { matchLabels: { 'network-policy.proompteng.ai/retired-rollout-policy': 'bayn' } },
    policyTypes: ['Ingress', 'Egress'],
  })

  // Positive: exact gateway identity in agents -> bayn-db primary TCP 5432.
  expect(allowed('agents', gatewayLabels, 'bayn', baynPrimary, 5432)).toBe(true)

  // Negative: gateway cannot reach replica, non-5432 ports, or unrelated Bayn pods.
  expect(allowed('agents', gatewayLabels, 'bayn', baynReplica, 5432)).toBe(false)
  expect(allowed('agents', gatewayLabels, 'bayn', baynPrimary, 8000)).toBe(false)
  expect(allowed('agents', gatewayLabels, 'bayn', baynPrimary, 9187)).toBe(false)
  expect(allowed('agents', gatewayLabels, 'bayn', { 'app.kubernetes.io/name': 'bayn' }, 8080)).toBe(false)

  // Negative: spoofed labels, wrong namespaces, AgentRuns, and other Agents pods cannot reach bayn-db.
  for (const [srcNs, srcLabels] of [
    ['agents', { 'app.kubernetes.io/name': memoryGateway }],
    ['agents', { 'app.kubernetes.io/name': memoryGateway, 'app.kubernetes.io/instance': 'other' }],
    ['synthesis', gatewayLabels],
    ['default', gatewayLabels],
    ['agents', { [runUidLabel]: 'run-1', [providerLabel]: 'codex' }],
    ['agents', { [runUidLabel]: 'run-2', [providerLabel]: 'google' }],
    ['agents', { [runUidLabel]: 'run-3', [providerLabel]: 'anypi' }],
    ['agents', { [runUidLabel]: 'run-4', [providerLabel]: 'agy-ultra' }],
    ['synthesis', { [runUidLabel]: 'run-5', [providerLabel]: 'codex' }],
    ['agents', { 'app.kubernetes.io/name': 'agents', 'app.kubernetes.io/instance': 'agents' }],
    ['agents', { 'app.kubernetes.io/name': 'agents-controllers', 'app.kubernetes.io/instance': 'agents' }],
    [
      'agents',
      { 'app.kubernetes.io/name': 'agents-auto-ontology-mcp-gateway', 'app.kubernetes.io/instance': 'agents' },
    ],
    ['agents', { 'app.kubernetes.io/name': 'agents-colab-mcp-gateway', 'app.kubernetes.io/instance': 'agents' }],
    ['agents', { 'app.kubernetes.io/name': 'agents-shell', 'app.kubernetes.io/instance': 'agents' }],
    ['agents', { 'app.kubernetes.io/name': 'agents-observability-query' }],
  ] as const) {
    expect(allowed(srcNs, srcLabels, 'bayn', baynPrimary, 5432)).toBe(false)
    expect(allowed(srcNs, srcLabels, 'bayn', baynReplica, 5432)).toBe(false)
  }

  // Primary failover simulation: swapping CNPG primary/replica labels between bayn-db-1 and bayn-db-2
  // follows the active primary for the gateway and keeps reader domains on standby.
  for (const [primaryPod, replicaPod] of [
    ['bayn-db-1', 'bayn-db-2'],
    ['bayn-db-2', 'bayn-db-1'],
  ] as const) {
    const activePrimary = {
      'cnpg.io/cluster': 'bayn-db',
      'cnpg.io/instanceName': primaryPod,
      'cnpg.io/instanceRole': 'primary',
    }
    const activeReplica = {
      'cnpg.io/cluster': 'bayn-db',
      'cnpg.io/instanceName': replicaPod,
      'cnpg.io/instanceRole': 'replica',
    }
    expect(allowed('agents', gatewayLabels, 'bayn', activePrimary, 5432)).toBe(true)
    expect(allowed('agents', gatewayLabels, 'bayn', activeReplica, 5432)).toBe(false)
    expect(allowed('auto-ontology', { 'app.kubernetes.io/name': 'auto-ontology' }, 'bayn', activeReplica, 5432)).toBe(
      true,
    )
    expect(allowed('auto-ontology', { 'app.kubernetes.io/name': 'auto-ontology' }, 'bayn', activePrimary, 5432)).toBe(
      false,
    )
    expect(allowed('bayn', { 'app.kubernetes.io/name': 'bayn-intraday-shadow' }, 'bayn', activeReplica, 5432)).toBe(
      false,
    )
    expect(allowed('bayn', { 'app.kubernetes.io/name': 'bayn-intraday-shadow' }, 'bayn', activePrimary, 5432)).toBe(
      false,
    )
    expect(
      allowed('agents', { [runUidLabel]: 'run-4', [providerLabel]: 'agy-ultra' }, 'bayn', activePrimary, 5432),
    ).toBe(false)
    expect(
      allowed('agents', { [runUidLabel]: 'run-4', [providerLabel]: 'agy-ultra' }, 'bayn', activeReplica, 5432),
    ).toBe(false)
  }

  expect(allowed('bayn', { 'app.kubernetes.io/name': 'bayn' }, 'bayn', baynPrimary, 5432)).toBe(true)
  expect(
    allowed('agents', { [runUidLabel]: 'run-4', [providerLabel]: 'agy-ultra' }, 'agents', gatewayLabels, 8080),
  ).toBe(true)

  const obsProxy = { 'app.kubernetes.io/name': 'agents-observability-query' }
  const agyRun = {
    [runUidLabel]: 'uid-4',
    'agents.proompteng.ai/agent-run': 'agy-ultra-run-1',
    [providerLabel]: 'agy-ultra',
  }
  const codexRun = {
    [runUidLabel]: 'uid-1',
    'agents.proompteng.ai/agent-run': 'codex-run-1',
    [providerLabel]: 'codex',
  }
  const anypiRun = {
    [runUidLabel]: 'uid-3',
    'agents.proompteng.ai/agent-run': 'anypi-run-1',
    [providerLabel]: 'anypi',
  }
  const retiredGoogleRun = {
    [runUidLabel]: 'uid-2',
    'agents.proompteng.ai/agent-run': 'google-run-1',
    [providerLabel]: 'google',
  }
  expect(allowed('agents', agyRun, 'agents', obsProxy, 8080)).toBe(true)
  expect(allowed('agents', codexRun, 'agents', obsProxy, 8080)).toBe(true)
  expect(allowed('agents', anypiRun, 'agents', obsProxy, 8080)).toBe(false)
  expect(allowed('agents', retiredGoogleRun, 'agents', obsProxy, 8080)).toBe(false)
  expect(
    allowed(
      'agents',
      agyRun,
      'observability',
      { 'app.kubernetes.io/instance': 'observability-mimir', 'app.kubernetes.io/component': 'gateway' },
      8080,
    ),
  ).toBe(false)
  expect(
    allowed(
      'agents',
      agyRun,
      'agents',
      { 'app.kubernetes.io/name': 'agents', 'app.kubernetes.io/instance': 'agents' },
      80,
    ),
  ).toBe(false)
})
