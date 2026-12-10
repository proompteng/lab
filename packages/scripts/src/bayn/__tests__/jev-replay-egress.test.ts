import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'
import YAML from 'yaml'

const baynDir = resolve(import.meta.dir, '../../../../../argocd/applications/bayn')
const readBaynFile = (filename: string): string => readFileSync(resolve(baynDir, filename), 'utf8')
const parseBaynDocs = (filename: string): Record<string, any>[] =>
  YAML.parseAllDocuments(readBaynFile(filename))
    .map((doc) => doc.toJSON() as Record<string, any> | null)
    .filter((doc): doc is Record<string, any> => doc !== null)

type LabelSelector = {
  readonly matchLabels?: Record<string, string>
  readonly matchExpressions?: readonly {
    readonly key: string
    readonly operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist'
    readonly values?: readonly string[]
  }[]
}

type PeerIdentity = {
  readonly namespace: string
  readonly labels: Record<string, string>
}

const matchesSelector = (selector: LabelSelector | undefined, labels: Record<string, string>): boolean => {
  if (selector === undefined) return true
  for (const [key, value] of Object.entries(selector.matchLabels ?? {})) {
    if (labels[key] !== value) return false
  }
  for (const expr of selector.matchExpressions ?? []) {
    const present = Object.prototype.hasOwnProperty.call(labels, expr.key)
    const value = labels[expr.key]
    if (expr.operator === 'In' && (!present || !(expr.values ?? []).includes(value!))) return false
    if (expr.operator === 'NotIn' && present && (expr.values ?? []).includes(value!)) return false
    if (expr.operator === 'Exists' && !present) return false
    if (expr.operator === 'DoesNotExist' && present) return false
  }
  return true
}

const matchesPeer = (policyNamespace: string, peerRule: Record<string, any>, peer: PeerIdentity): boolean => {
  if (peerRule.ipBlock !== undefined) return false
  const hasNs = peerRule.namespaceSelector !== undefined
  const hasPod = peerRule.podSelector !== undefined
  if (!hasNs && !hasPod) return false
  if (hasNs) {
    if (!matchesSelector(peerRule.namespaceSelector, { 'kubernetes.io/metadata.name': peer.namespace })) return false
  } else if (peer.namespace !== policyNamespace) {
    return false
  }
  if (hasPod && !matchesSelector(peerRule.podSelector, peer.labels)) return false
  return true
}

const matchesPort = (
  ports: readonly { readonly port?: number | string; readonly protocol?: string }[] | undefined,
  port: number | string,
  protocol: 'TCP' | 'UDP',
): boolean => {
  if (ports === undefined || ports.length === 0) return true
  return ports.some((entry) => entry.port === port && (entry.protocol ?? 'TCP') === protocol)
}

const allBaynNetworkPolicies = (): Record<string, any>[] =>
  readdirSync(baynDir)
    .filter((file) => file.endsWith('.yaml'))
    .flatMap((file) => parseBaynDocs(file))
    .filter((doc) => doc.kind === 'NetworkPolicy')

const allowsDirection = (
  policies: readonly Record<string, any>[],
  subject: PeerIdentity,
  direction: 'Ingress' | 'Egress',
  peer: PeerIdentity,
  port: number | string,
  protocol: 'TCP' | 'UDP',
): boolean => {
  const matching = policies.filter(
    (policy) =>
      (policy.metadata?.namespace ?? 'bayn') === subject.namespace &&
      matchesSelector(policy.spec?.podSelector, subject.labels) &&
      (policy.spec?.policyTypes ?? []).includes(direction),
  )
  if (matching.length === 0) return true
  return matching.some((policy) => {
    const rules: readonly Record<string, any>[] =
      direction === 'Ingress' ? (policy.spec?.ingress ?? []) : (policy.spec?.egress ?? [])
    return rules.some((rule) => {
      const peers: readonly Record<string, any>[] | undefined = direction === 'Ingress' ? rule.from : rule.to
      const peerMatch =
        peers === undefined || peers.length === 0 || peers.some((p) => matchesPeer(subject.namespace, p, peer))
      return peerMatch && matchesPort(rule.ports, port, protocol)
    })
  })
}

describe('Bayn Jev replay isolated egress manifests', () => {
  test('exposes port 3131 named jev-replay on the existing bayn-egress-proxy Deployment and Service without adding workloads or RBAC', () => {
    const docs = parseBaynDocs('egress-proxy.yaml')
    expect(docs.map((doc) => `${doc.kind}/${doc.metadata.name}`)).toEqual([
      'Deployment/bayn-egress-proxy',
      'Service/bayn-egress-proxy',
      'PodDisruptionBudget/bayn-egress-proxy',
    ])

    const deployment = docs[0]!
    const squid = deployment.spec.template.spec.containers.find((c: { name: string }) => c.name === 'squid')
    expect(squid.ports).toEqual([
      { name: 'proxy', containerPort: 3128, protocol: 'TCP' },
      { name: 'marketdata', containerPort: 3130, protocol: 'TCP' },
      { name: 'opencode', containerPort: 3129, protocol: 'TCP' },
      { name: 'jev-replay', containerPort: 3131, protocol: 'TCP' },
    ])
    expect(deployment.spec.template.spec.automountServiceAccountToken).toBe(false)

    const service = docs[1]!
    expect(service.spec.ports).toEqual([
      { name: 'proxy', port: 3128, targetPort: 'proxy', protocol: 'TCP' },
      { name: 'marketdata', port: 3130, targetPort: 'marketdata', protocol: 'TCP' },
      { name: 'opencode', port: 3129, targetPort: 'opencode', protocol: 'TCP' },
      { name: 'jev-replay', port: 3131, targetPort: 'jev-replay', protocol: 'TCP' },
    ])

    const kustomization = YAML.parse(readBaynFile('kustomization.yaml')) as Record<string, any>
    expect(kustomization.resources).toEqual(
      expect.arrayContaining(['egress-proxy.yaml', 'networkpolicy.yaml', 'research-networkpolicy.yaml']),
    )
    expect(kustomization.configMapGenerator).toContainEqual({
      name: 'bayn-egress-proxy',
      files: ['squid.conf'],
    })
  })

  test('enforces exact Kubernetes NetworkPolicy selectors for bayn-jev-replay and bayn-egress-proxy', () => {
    const policies = allBaynNetworkPolicies()
    const replayPod: PeerIdentity = {
      namespace: 'bayn',
      labels: {
        'app.kubernetes.io/name': 'bayn-jev-replay',
        'bayn.proompteng.ai/replay-role': 'jev',
        'bayn.proompteng.ai/session-date': '2026-09-04',
      },
    }
    const proxyPod: PeerIdentity = {
      namespace: 'bayn',
      labels: { 'app.kubernetes.io/name': 'bayn-egress-proxy', 'app.kubernetes.io/part-of': 'bayn' },
    }
    const kubeDnsPod: PeerIdentity = {
      namespace: 'kube-system',
      labels: { 'k8s-app': 'kube-dns' },
    }

    const selectingReplay = policies
      .filter((policy) => matchesSelector(policy.spec?.podSelector, replayPod.labels))
      .map((policy) => policy.metadata.name)
    expect(selectingReplay).toEqual(['bayn-jev-replay'])

    const replayPolicy = policies.find((policy) => policy.metadata.name === 'bayn-jev-replay')
    expect(replayPolicy).toMatchObject({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: {
        name: 'bayn-jev-replay',
        labels: { 'app.kubernetes.io/name': 'bayn-jev-replay', 'app.kubernetes.io/part-of': 'bayn' },
      },
      spec: {
        podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-jev-replay' } },
        policyTypes: ['Ingress', 'Egress'],
        ingress: [],
        egress: [
          {
            to: [
              {
                namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
                podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
              },
            ],
            ports: [
              { port: 53, protocol: 'UDP' },
              { port: 53, protocol: 'TCP' },
            ],
          },
          {
            to: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'bayn-egress-proxy' } } }],
            ports: [{ port: 3131, protocol: 'TCP' }],
          },
        ],
      },
    })

    // Replay pods deny all ingress from any namespace or workload.
    for (const source of [
      replayPod,
      proxyPod,
      { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn' } },
      { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn-research' } },
      { namespace: 'restate', labels: { app: 'restate' } },
      { namespace: 'observability', labels: { 'app.kubernetes.io/name': 'observability-cluster-metrics-alloy' } },
    ]) {
      expect(allowsDirection(policies, replayPod, 'Ingress', source, 8080, 'TCP')).toBe(false)
      expect(allowsDirection(policies, replayPod, 'Ingress', source, 3131, 'TCP')).toBe(false)
    }

    // Replay pods may only reach kube-dns (53 UDP/TCP) and bayn-egress-proxy:3131.
    expect(allowsDirection(policies, replayPod, 'Egress', kubeDnsPod, 53, 'UDP')).toBe(true)
    expect(allowsDirection(policies, replayPod, 'Egress', kubeDnsPod, 53, 'TCP')).toBe(true)
    expect(allowsDirection(policies, replayPod, 'Egress', proxyPod, 3131, 'TCP')).toBe(true)

    expect(allowsDirection(policies, replayPod, 'Egress', proxyPod, 3128, 'TCP')).toBe(false)
    expect(allowsDirection(policies, replayPod, 'Egress', proxyPod, 3129, 'TCP')).toBe(false)
    expect(allowsDirection(policies, replayPod, 'Egress', proxyPod, 3130, 'TCP')).toBe(false)
    expect(
      allowsDirection(
        policies,
        replayPod,
        'Egress',
        { namespace: 'bayn', labels: { 'cnpg.io/cluster': 'bayn-db' } },
        5432,
        'TCP',
      ),
    ).toBe(false)
    expect(
      allowsDirection(
        policies,
        replayPod,
        'Egress',
        { namespace: 'bayn', labels: { 'app.kubernetes.io/instance': 'ledger' } },
        3000,
        'TCP',
      ),
    ).toBe(false)
    expect(
      allowsDirection(policies, replayPod, 'Egress', { namespace: 'restate', labels: { app: 'restate' } }, 8080, 'TCP'),
    ).toBe(false)
    expect(
      allowsDirection(
        policies,
        replayPod,
        'Egress',
        { namespace: 'rook-ceph', labels: { app: 'rook-ceph-rgw', rook_cluster: 'rook-ceph' } },
        8080,
        'TCP',
      ),
    ).toBe(false)
    expect(
      allowsDirection(
        policies,
        replayPod,
        'Egress',
        { namespace: 'flamingo', labels: { 'app.kubernetes.io/name': 'flamingo' } },
        8000,
        'TCP',
      ),
    ).toBe(false)
    expect(
      allowsDirection(
        policies,
        replayPod,
        'Egress',
        { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn-telemetry' } },
        4318,
        'TCP',
      ),
    ).toBe(false)

    // Proxy inbound port 3131 accepts only same-namespace bayn-jev-replay pods.
    expect(allowsDirection(policies, proxyPod, 'Ingress', replayPod, 3131, 'TCP')).toBe(true)
    expect(allowsDirection(policies, proxyPod, 'Ingress', replayPod, 3128, 'TCP')).toBe(false)
    expect(allowsDirection(policies, proxyPod, 'Ingress', replayPod, 3129, 'TCP')).toBe(false)
    expect(allowsDirection(policies, proxyPod, 'Ingress', replayPod, 3130, 'TCP')).toBe(false)

    for (const unauthorized of [
      { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn' } },
      { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn-research' } },
      { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn-execution-controller' } },
      { namespace: 'opencode', labels: { 'app.kubernetes.io/name': 'opencode-research' } },
      { namespace: 'agents', labels: { 'app.kubernetes.io/name': 'bayn-jev-replay' } },
      { namespace: 'opencode', labels: { 'app.kubernetes.io/name': 'bayn-jev-replay' } },
    ]) {
      expect(allowsDirection(policies, proxyPod, 'Ingress', unauthorized, 3131, 'TCP')).toBe(false)
    }

    // Existing proxy inbound rules stay intact.
    expect(
      allowsDirection(
        policies,
        proxyPod,
        'Ingress',
        { namespace: 'bayn', labels: { 'app.kubernetes.io/name': 'bayn' } },
        3128,
        'TCP',
      ),
    ).toBe(true)
    expect(
      allowsDirection(
        policies,
        proxyPod,
        'Ingress',
        { namespace: 'opencode', labels: { 'app.kubernetes.io/name': 'opencode-research' } },
        3129,
        'TCP',
      ),
    ).toBe(true)
    expect(
      allowsDirection(policies, proxyPod, 'Ingress', { namespace: 'bayn', labels: { app: 'torghut-ws' } }, 3130, 'TCP'),
    ).toBe(true)
  })

  test('documents the isolated Jev replay egress listener, workload, scope, and owner in Bayn README', () => {
    const readme = readBaynFile('README.md')
    expect(readme).toContain('app.kubernetes.io/name=bayn-jev-replay')
    expect(readme).toContain('jev-replay')
    expect(readme).toContain('3131')
    expect(readme).toContain('CONNECT api.typesafe.ai:443')
  })
})
