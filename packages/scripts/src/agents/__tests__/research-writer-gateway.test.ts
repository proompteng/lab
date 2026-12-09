import { join } from 'node:path'

import { beforeAll, expect, test } from 'bun:test'

const root = join(import.meta.dir, '../../../../..')
const memoryGateway = 'agents-memory-mcp-gateway'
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
  metadata: { name: string; namespace?: string }
  spec?: {
    template?: { spec: PodSpec }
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

test('wires bayn-research-writer-db and public CA only to agents-memory-mcp-gateway and blocks AgentRun admission', () => {
  const gateway = agents.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === memoryGateway)
  const pod = gateway?.spec?.template?.spec
  expect(pod?.containers).toHaveLength(1)
  const container = pod?.containers[0]
  const env = Object.fromEntries((container?.env ?? []).map((entry) => [entry.name, entry]))

  expect(env.BAYN_RESEARCH_WRITER_DATABASE_URL).toEqual({
    name: 'BAYN_RESEARCH_WRITER_DATABASE_URL',
    valueFrom: { secretKeyRef: { name: 'bayn-research-writer-db', key: 'fqdn-uri' } },
  })
  expect(env.BAYN_RESEARCH_WRITER_SSLROOTCERT).toEqual({
    name: 'BAYN_RESEARCH_WRITER_SSLROOTCERT',
    value: '/etc/agents/research-writer-ca/ca.crt',
  })
  expect(container?.volumeMounts).toEqual([
    { name: 'research-writer-ca', mountPath: '/etc/agents/research-writer-ca', readOnly: true },
  ])
  expect(pod?.volumes).toEqual([
    {
      name: 'research-writer-ca',
      secret: {
        secretName: 'bayn-research-writer-ca',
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
          : (doc.spec?.template?.spec.containers ?? [])
      return containers
        .filter((item) =>
          (item.env ?? []).some((e) =>
            ['BAYN_RESEARCH_WRITER_DATABASE_URL', 'BAYN_RESEARCH_WRITER_SSLROOTCERT'].includes(e.name),
          ),
        )
        .map((item) => `${doc.metadata.name}/${item.name}`)
    })
  expect(writerConsumers).toEqual([`${memoryGateway}/gateway`])

  const controllers = agents.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === 'agents-controllers')
  const blockedEnv = controllers?.spec?.template?.spec.containers[0]?.env?.find(
    (entry) => entry.name === 'AGENTS_CONTROLLER_BLOCKED_SECRETS',
  )?.value
  expect(JSON.parse(blockedEnv ?? '[]')).toContain('bayn-research-writer-db')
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

  // Reader domains stay on read-only standby; AgentRuns preserve gateway access.
  expect(allowed('auto-ontology', { 'app.kubernetes.io/name': 'auto-ontology' }, 'bayn', baynReplica, 5432)).toBe(true)
  expect(allowed('auto-ontology', { 'app.kubernetes.io/name': 'auto-ontology' }, 'bayn', baynPrimary, 5432)).toBe(false)
  expect(allowed('bayn', { 'app.kubernetes.io/name': 'bayn-daily-sleeves' }, 'bayn', baynReplica, 5432)).toBe(true)
  expect(allowed('bayn', { 'app.kubernetes.io/name': 'bayn-daily-sleeves' }, 'bayn', baynPrimary, 5432)).toBe(false)
  expect(allowed('bayn', { 'app.kubernetes.io/name': 'bayn' }, 'bayn', baynPrimary, 5432)).toBe(true)
  expect(
    allowed('agents', { [runUidLabel]: 'run-4', [providerLabel]: 'agy-ultra' }, 'agents', gatewayLabels, 8080),
  ).toBe(true)
})
