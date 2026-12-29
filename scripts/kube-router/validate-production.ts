import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const kubeRouterImage =
  'docker.io/cloudnativelabs/kube-router@sha256:42e2ba1d1b112c472d7762086967a03c8cb64491ca5fcaa84611d6599d3bd23b'
const kubectlImage = 'docker.io/bitnami/kubectl@sha256:a67b11e95e953f550f020a41970185ccc5f83d78b86b8c575d02c904aa0f9cd7'
const trafficNeutralSafetyNamespaces = [
  'agents',
  'argocd',
  'bilig',
  'kafka',
  'media',
  'pgadmin',
  'synthesis',
  'torghut',
]
const excludeAgentRunJobs = { key: 'agents.proompteng.ai/run-uid', operator: 'DoesNotExist' }
const synthesisSafetySelector = { matchExpressions: [excludeAgentRunJobs] }
const agentsSafetySelector = {
  matchExpressions: [
    {
      key: 'app.kubernetes.io/name',
      operator: 'NotIn',
      values: ['auto-ontology-sync', 'agents-observability-query', 'agents-memory-mcp-gateway'],
    },
    { key: 'agents.proompteng.ai/provider', operator: 'NotIn', values: ['codex', 'google'] },
    excludeAgentRunJobs,
  ],
}
const retiredSafetyNamespace = 'bayn'
const safetyNamespaces = [...trafficNeutralSafetyNamespaces, retiredSafetyNamespace]
const enforcedNamespaces = ['hermes']
const optionalReviewedNamespaces = ['aranzal', 'glitchtip', 'jangar', 'openresearch', 'traefik']
const retiredSafetySelector = {
  'network-policy.proompteng.ai/retired-rollout-policy': retiredSafetyNamespace,
}

export const productionPaths = {
  kustomization: 'argocd/applications/kube-router/kustomization.yaml',
  serviceAccounts: 'argocd/applications/kube-router/service-account.yaml',
  rbac: 'argocd/applications/kube-router/rbac.yaml',
  safetyPolicies: 'argocd/applications/kube-router/safety-policies.yaml',
  preflightHook: 'argocd/applications/kube-router/preflight-hook.yaml',
  aranzalIngressPolicies: 'argocd/applications/aranzal/network-policy.yaml',
  aranzalEgressPolicies: 'argocd/applications/aranzal/egress.yaml',
  atuinPolicies: 'argocd/applications/agents/atuin/server.yaml',
  buzzPolicies: 'argocd/applications/buzz/networkpolicy.yaml',
  devboxPolicies: 'argocd/applications/devbox/network-policy.yaml',
  froussardPolicies: 'argocd/applications/froussard/approval-networkpolicy.yaml',
  glitchtipPolicies: 'argocd/applications/glitchtip/auto-ontology-db-networkpolicy.yaml',
  jangarPolicies: 'argocd/applications/jangar/auto-ontology-db-networkpolicy.yaml',
  kargoSmokePolicies: 'argocd/applications/kargo/smoke-access.yaml',
  keycloakPolicies: 'argocd/applications/keycloak/network-policy.yaml',
  ofzPolicies: 'argocd/applications/ofz/control-plane/network-policy.yaml',
  researchPolicies: 'argocd/applications/agents/openresearch/access/networkpolicy.yaml',
  traefikPolicies: 'argocd/applications/traefik/openresearch.yaml',
  opencodePolicies: 'argocd/applications/opencode/networkpolicy.yaml',
  opencodeResearchPolicies: 'argocd/applications/opencode/research.yaml',
  paperlessPolicies: 'argocd/applications/paperless/network.yaml',
  pelicanPolicies: 'argocd/applications/pelican/networking.yaml',
  grafanaRehearsalPolicies: 'argocd/applications/observability/grafana-upgrade-backup.yaml',
  proomptengPolicies: 'argocd/applications/proompteng/network-policy.yaml',
  platformAdminPolicies: 'argocd/applications/proompteng/admin-network-policy.yaml',
  restatePolicies: 'argocd/applications/restate/networkpolicy.yaml',
  saigakPolicies: 'argocd/applications/saigak/networkpolicy.yaml',
  cassandra311Policies: 'argocd/applications/temporal/upgrade/cassandra-31119-backup.yaml',
  cassandra411Policies: 'argocd/applications/temporal/upgrade/cassandra-4112-backup.yaml',
  cassandra411v2Policies: 'argocd/applications/temporal/upgrade/cassandra-4112-v2-backup.yaml',
  cassandra411v3Policies: 'argocd/applications/temporal/upgrade/cassandra-4112-v3-backup.yaml',
  cassandra509Policies: 'argocd/applications/temporal/upgrade/cassandra-509-backup.yaml',
  elasticRehearsalPolicies: 'argocd/applications/temporal/upgrade/elasticsearch-preparation.yaml',
  hermesPolicies: 'argocd/applications/hermes/network-policy.yaml',
  tengriPolicies: 'argocd/applications/tengri/network-policies.yaml',
  tengriReaderPolicies: 'argocd/applications/tengri/run-reader.yaml',
  relayPolicies: 'argocd/applications/relay/network-policy.yaml',
  service: 'argocd/applications/kube-router/service.yaml',
  daemonSet: 'argocd/applications/kube-router/daemonset.yaml',
  readme: 'argocd/applications/kube-router/README.md',
  cleanupKustomization: 'argocd/applications/kube-router/operations/cleanup/kustomization.yaml',
  cleanupDaemonSet: 'argocd/applications/kube-router/operations/cleanup/cleanup-daemonset.yaml',
  coverageProbe: 'scripts/kube-router/verify-safety-coverage.sh',
  allNodeProbe: 'scripts/kube-router/verify-all-node-enforcement.sh',
  platform: 'argocd/applicationsets/platform.yaml',
  clusterMetrics: 'argocd/applications/observability/cluster-metrics-alloy-config.river',
  clusterMetricsDeployment: 'argocd/applications/observability/cluster-metrics-alloy-deployment.yaml',
  kubeStateMetrics: 'argocd/applications/observability/kube-state-metrics-values.yaml',
  mimirRules: 'argocd/applications/observability/graf-mimir-rules.yaml',
  runbook: 'docs/runbooks/kube-router-network-policy-rollout.md',
  impactMap: '.github/ci/impact-map.yml',
  pullRequestWorkflow: '.github/workflows/pull-request.yml',
} as const

export const reviewedPolicySources = {
  aranzal: ['aranzalIngressPolicies', 'aranzalEgressPolicies'],
  atuin: ['atuinPolicies'],
  buzz: ['buzzPolicies', 'kargoSmokePolicies'],
  'codex-devbox': ['devboxPolicies', 'kargoSmokePolicies'],
  froussard: ['froussardPolicies'],
  glitchtip: ['glitchtipPolicies'],
  jangar: ['jangarPolicies'],
  keycloak: ['keycloakPolicies'],
  observability: ['grafanaRehearsalPolicies'],
  ofz: ['ofzPolicies'],
  opencode: ['opencodePolicies', 'opencodeResearchPolicies', 'kargoSmokePolicies'],
  openresearch: ['researchPolicies'],
  paperless: ['paperlessPolicies'],
  pelican: ['pelicanPolicies'],
  proompteng: ['proomptengPolicies', 'platformAdminPolicies', 'kargoSmokePolicies'],
  restate: ['restatePolicies', 'kargoSmokePolicies', 'tengriReaderPolicies'],
  saigak: ['saigakPolicies'],
  temporal: [
    'cassandra311Policies',
    'cassandra411Policies',
    'cassandra411v2Policies',
    'cassandra411v3Policies',
    'cassandra509Policies',
    'elasticRehearsalPolicies',
  ],
  traefik: ['traefikPolicies'],
} as const

// These namespaces combine policies rendered by a pinned Helm chart.
const renderedPolicyHashes = {
  'rook-ceph': '72ec16072dbec52057f238d5cdb5b7639465636dbd575ee4dc5a924abdee9732',
}

export type ProductionPath = keyof typeof productionPaths
export type ProductionFiles = Record<ProductionPath, string>

type YamlObject = Record<string, any>

function requireTerms(failures: string[], path: string, content: string, terms: string[]): void {
  for (const term of terms) {
    if (!content.includes(term)) {
      failures.push(`${path}: missing production invariant ${JSON.stringify(term)}`)
    }
  }
}

function forbidTerms(failures: string[], path: string, content: string, terms: string[]): void {
  for (const term of terms) {
    if (content.includes(term)) {
      failures.push(`${path}: contains forbidden production term ${JSON.stringify(term)}`)
    }
  }
}

function yamlDocuments(content: string): YamlObject[] {
  const parsed = Bun.YAML.parse(content)
  if (Array.isArray(parsed)) {
    return parsed as YamlObject[]
  }
  return [parsed as YamlObject]
}

function resource(documents: YamlObject[], kind: string, name: string): YamlObject | undefined {
  return documents.find((document) => document.kind === kind && document.metadata?.name === name)
}

function sortedStrings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    return []
  }
  return [...value].sort()
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalJson(entry)]),
  )
}

function networkPolicyHash(content: string, namespace: string): string {
  const contract = yamlDocuments(content)
    .filter((policy) => policy?.kind === 'NetworkPolicy' && (policy.metadata?.namespace ?? namespace) === namespace)
    .map((policy) => {
      const spec = { ...policy.spec }
      for (const direction of ['ingress', 'egress']) {
        if (Array.isArray(spec[direction]) && spec[direction].length === 0) delete spec[direction]
      }
      return { name: policy.metadata?.name, spec }
    })
    .sort((left, right) => String(left.name).localeCompare(String(right.name)))
  return createHash('sha256')
    .update(`${JSON.stringify(canonicalJson(contract))}\n`)
    .digest('hex')
}

export async function loadProductionFiles(): Promise<ProductionFiles> {
  const entries = await Promise.all(
    Object.entries(productionPaths).map(async ([name, path]) => [name, await readFile(path, 'utf8')] as const),
  )
  return Object.fromEntries(entries) as ProductionFiles
}

export function validateProductionContent(files: ProductionFiles): string[] {
  const failures: string[] = []

  const kustomization = yamlDocuments(files.kustomization)[0]
  const expectedResources = [
    'service-account.yaml',
    'rbac.yaml',
    'safety-policies.yaml',
    'preflight-hook.yaml',
    'service.yaml',
    'daemonset.yaml',
  ]
  if (kustomization.kind !== 'Kustomization' || kustomization.namespace !== undefined) {
    failures.push(
      `${productionPaths.kustomization}: must be a cross-namespace Kustomization without namespace override`,
    )
  }
  if (JSON.stringify(kustomization.resources) !== JSON.stringify(expectedResources)) {
    failures.push(`${productionPaths.kustomization}: production resources are incomplete or reordered`)
  }
  forbidTerms(failures, productionPaths.kustomization, files.kustomization, ['operations/cleanup', 'kind: Namespace'])

  const daemonSet = resource(yamlDocuments(files.daemonSet), 'DaemonSet', 'kube-router')
  const podSpec = daemonSet?.spec?.template?.spec
  const container = podSpec?.containers?.find((entry: YamlObject) => entry.name === 'kube-router')
  const args = sortedStrings(container?.args)
  const requiredArgs = [
    '--cache-sync-timeout=1m',
    '--enable-cni=false',
    '--enable-ipv4=true',
    '--enable-ipv6=false',
    '--health-port=20244',
    '--hostname-override=$(NODE_NAME)',
    '--iptables-sync-period=30s',
    '--metrics-port=20241',
    '--run-firewall=true',
    '--run-loadbalancer=false',
    '--run-router=false',
    '--run-service-proxy=false',
    '--service-cluster-ip-range=10.96.0.0/12',
    '--v=2',
  ].sort()
  if (daemonSet?.metadata?.namespace !== 'kube-system') {
    failures.push(`${productionPaths.daemonSet}: DaemonSet must run in kube-system`)
  }
  if (container?.image !== kubeRouterImage) {
    failures.push(`${productionPaths.daemonSet}: kube-router must use the immutable multi-architecture v2.12.1 index`)
  }
  if (JSON.stringify(args) !== JSON.stringify(requiredArgs)) {
    failures.push(`${productionPaths.daemonSet}: controller flags must select firewall-only Flannel coexistence`)
  }
  if (
    podSpec?.hostNetwork !== true ||
    podSpec?.hostPID !== true ||
    podSpec?.priorityClassName !== 'system-node-critical' ||
    podSpec?.nodeSelector?.['kubernetes.io/os'] !== 'linux' ||
    podSpec?.nodeSelector?.['kubernetes.io/arch'] !== undefined
  ) {
    failures.push(`${productionPaths.daemonSet}: controller must cover every Linux architecture in the cluster`)
  }
  if (
    daemonSet?.spec?.updateStrategy?.rollingUpdate?.maxUnavailable !== 1 ||
    daemonSet?.spec?.updateStrategy?.rollingUpdate?.maxSurge !== 0 ||
    daemonSet?.spec?.minReadySeconds !== 15
  ) {
    failures.push(`${productionPaths.daemonSet}: rolling availability controls are not production-safe`)
  }
  if (
    container?.securityContext?.privileged !== true ||
    container?.securityContext?.runAsUser !== 0 ||
    container?.securityContext?.readOnlyRootFilesystem !== true
  ) {
    failures.push(`${productionPaths.daemonSet}: required host-firewall privilege must be explicit and bounded`)
  }
  const volumes = podSpec?.volumes ?? []
  const moduleVolume = volumes.find((entry: YamlObject) => entry.name === 'lib-modules')
  const xtablesVolume = volumes.find((entry: YamlObject) => entry.name === 'xtables-lock')
  if (moduleVolume?.hostPath?.path !== '/usr/lib/modules' || moduleVolume?.hostPath?.type !== 'Directory') {
    failures.push(`${productionPaths.daemonSet}: Talos modules must be mounted from /usr/lib/modules`)
  }
  if (xtablesVolume?.hostPath?.path !== '/run/xtables.lock' || xtablesVolume?.hostPath?.type !== 'FileOrCreate') {
    failures.push(`${productionPaths.daemonSet}: kube-router and host firewall writers must share xtables.lock`)
  }
  forbidTerms(failures, productionPaths.daemonSet, files.daemonSet, [
    ':latest',
    '/etc/cni/net.d',
    '/opt/cni/bin',
    '--run-router=true',
    '--run-service-proxy=true',
    '--enable-cni=true',
  ])

  const safetyPolicies = yamlDocuments(files.safetyPolicies)
  const actualSafetyNamespaces = safetyPolicies.map((policy) => policy.metadata?.namespace).sort()
  if (JSON.stringify(actualSafetyNamespaces) !== JSON.stringify([...safetyNamespaces].sort())) {
    failures.push(`${productionPaths.safetyPolicies}: safety policy namespace coverage must match the audited live set`)
  }
  for (const policy of safetyPolicies) {
    const namespace = policy.metadata?.namespace ?? '<missing>'
    const invalidMetadata =
      policy.apiVersion !== 'networking.k8s.io/v1' ||
      policy.kind !== 'NetworkPolicy' ||
      policy.metadata?.name !== 'kube-router-rollout-allow-all' ||
      JSON.stringify(sortedStrings(policy.spec?.policyTypes)) !== JSON.stringify(['Egress', 'Ingress']) ||
      policy.metadata?.annotations?.['argocd.argoproj.io/sync-wave'] !== '-3' ||
      policy.metadata?.annotations?.['argocd.argoproj.io/sync-options'] !== 'Prune=false'

    if (invalidMetadata) {
      failures.push(`${productionPaths.safetyPolicies}: ${namespace} is not a retained traffic-neutral safety policy`)
      continue
    }

    if (namespace === retiredSafetyNamespace) {
      if (
        JSON.stringify(policy.spec?.podSelector?.matchLabels) !== JSON.stringify(retiredSafetySelector) ||
        policy.spec?.ingress !== undefined ||
        policy.spec?.egress !== undefined
      ) {
        failures.push(`${productionPaths.safetyPolicies}: ${namespace} is not an inert retired rollout policy`)
      }
      continue
    }

    if (
      !trafficNeutralSafetyNamespaces.includes(namespace) ||
      JSON.stringify(policy.spec?.podSelector) !==
        JSON.stringify(
          namespace === 'agents' ? agentsSafetySelector : namespace === 'synthesis' ? synthesisSafetySelector : {},
        ) ||
      JSON.stringify(policy.spec?.ingress) !== '[{}]' ||
      JSON.stringify(policy.spec?.egress) !== '[{}]'
    ) {
      failures.push(`${productionPaths.safetyPolicies}: ${namespace} is not a retained traffic-neutral safety policy`)
    }
  }

  const hook = resource(yamlDocuments(files.preflightHook), 'Job', 'kube-router-policy-preflight')
  const hookContainer = hook?.spec?.template?.spec?.containers?.[0]
  const expectedHermesPolicyHash = networkPolicyHash(
    [files.hermesPolicies, files.kargoSmokePolicies].join('\n---\n'),
    'hermes',
  )
  const expectedTengriPolicyHash = networkPolicyHash(
    [files.tengriPolicies, files.kargoSmokePolicies].join('\n---\n'),
    'tengri',
  )
  const expectedRelayPolicyHash = networkPolicyHash(files.relayPolicies, 'relay')
  if (
    hook?.metadata?.annotations?.['argocd.argoproj.io/hook'] !== 'Sync' ||
    hook?.metadata?.annotations?.['argocd.argoproj.io/sync-wave'] !== '-2' ||
    hook?.spec?.backoffLimit !== 0 ||
    hook?.spec?.activeDeadlineSeconds !== 120 ||
    hookContainer?.image !== kubectlImage ||
    hookContainer?.env?.find((entry: YamlObject) => entry.name === 'HOME')?.value !== '/tmp'
  ) {
    failures.push(`${productionPaths.preflightHook}: the bounded pre-DaemonSet coverage gate is incomplete`)
  }
  requireTerms(failures, productionPaths.preflightHook, files.preflightHook, [
    `printf '%s\\n' ${[...safetyNamespaces, ...enforcedNamespaces].sort().join(' ')}`,
    '} | sort -u',
    'kubectl -n kube-system get networkpolicies.networking.k8s.io --all-namespaces -o json',
    'if [[ "$actual_namespaces" != "$expected_namespaces" ]]',
    'kubectl -n "$namespace" get networkpolicy kube-router-rollout-allow-all -o json',
    'case "$namespace" in',
    'network-policy.proompteng.ai/retired-rollout-policy',
    `expected_hermes_policy_hash=${expectedHermesPolicyHash}`,
    `expected_tengri_policy_hash=${expectedTengriPolicyHash}`,
    `expected_relay_policy_hash=${expectedRelayPolicyHash}`,
    'if [[ "$actual_relay_policy_hash" != "$expected_relay_policy_hash" ]]',
    'kubectl -n "$namespace" get networkpolicies.networking.k8s.io -o json',
    "jq -cS '[.items[] | {name: .metadata.name, spec: .spec}] | sort_by(.name)'",
    'Hermes NetworkPolicies differ from the exact reviewed policy set.',
    "kubectl -n bayn get pods -l 'network-policy.proompteng.ai/retired-rollout-policy=bayn' -o json",
    'if $namespace == "agents" then',
    JSON.stringify(agentsSafetySelector),
    'elif $namespace == "synthesis" then',
    JSON.stringify(synthesisSafetySelector),
    'else {} end',
    '.spec.ingress == [{}]',
    '.spec.egress == [{}]',
  ])

  const reviewedNamespaces = [...Object.keys(reviewedPolicySources), ...Object.keys(renderedPolicyHashes)].sort()
  const requiredReviewedNamespaces = reviewedNamespaces
    .filter((namespace) => !optionalReviewedNamespaces.includes(namespace))
    .join(' ')
  requireTerms(failures, productionPaths.preflightHook, files.preflightHook, [
    `printf '%s\\n' ${requiredReviewedNamespaces}\n`,
    `${reviewedNamespaces.join('|')})`,
    'if [[ "$actual_reviewed_policy_hash" != "$expected_reviewed_policy_hash" ]]',
    'network-policy\\.proompteng\\.ai/externally-managed',
  ])
  requireTerms(failures, productionPaths.coverageProbe, files.coverageProbe, [
    `printf '%s\\n' hermes ${requiredReviewedNamespaces}\n`,
    'network-policy\\.proompteng\\.ai/externally-managed',
  ])
  for (const key of ['preflightHook', 'coverageProbe'] as const) {
    const script = files[key].replace(/^[ \t]+/gm, '')
    for (const namespace of ['tengri', 'relay', ...optionalReviewedNamespaces]) {
      const check = [
        `if kubectl -n kube-system get namespace ${namespace} >/dev/null 2>&1 &&`,
        `kubectl -n ${namespace} get networkpolicies.networking.k8s.io -o json |`,
        "jq -e '.items | length > 0' >/dev/null; then",
        `printf '%s\\n' ${namespace}`,
        'fi',
      ].join('\n')
      if (!script.includes(check)) {
        failures.push(`${productionPaths[key]}: ${namespace} coverage must check for live NetworkPolicies`)
      }
    }
  }
  const rootScriptPaths = yamlDocuments(files.impactMap)[0]?.targets?.['root-scripts']?.paths ?? []
  for (const [namespace, sources] of Object.entries(reviewedPolicySources)) {
    const hash = networkPolicyHash(sources.map((key) => files[key]).join('\n---\n'), namespace)
    requireTerms(failures, productionPaths.preflightHook, files.preflightHook, [
      `${namespace}) expected_reviewed_policy_hash=${hash} ;;`,
    ])
    for (const key of sources) {
      if (!rootScriptPaths.includes(productionPaths[key])) {
        failures.push(`${productionPaths.impactMap}: root-scripts must cover ${productionPaths[key]}`)
      }
    }
  }

  for (const [namespace, hash] of Object.entries(renderedPolicyHashes)) {
    requireTerms(failures, productionPaths.preflightHook, files.preflightHook, [
      `${namespace}) expected_reviewed_policy_hash=${hash} ;;`,
    ])
  }

  const roles = yamlDocuments(files.rbac).filter((document) => document.kind === 'ClusterRole')
  for (const role of roles) {
    const verbs = (role.rules ?? []).flatMap((rule: YamlObject) => rule.verbs ?? [])
    if (verbs.some((verb: string) => ['*', 'create', 'delete', 'deletecollection', 'patch', 'update'].includes(verb))) {
      failures.push(`${productionPaths.rbac}: ${role.metadata?.name} must remain read-only`)
    }
  }
  const preflightRole = roles.find((role) => role.metadata?.name === 'kube-router-policy-preflight')
  const hasExactReadRule = (apiGroup: string, resource: string, verbs = ['get', 'list']): boolean =>
    (preflightRole?.rules ?? []).some(
      (rule: YamlObject) =>
        JSON.stringify(sortedStrings(rule.apiGroups)) === JSON.stringify([apiGroup]) &&
        JSON.stringify(sortedStrings(rule.resources)) === JSON.stringify([resource]) &&
        JSON.stringify(sortedStrings(rule.verbs)) === JSON.stringify(sortedStrings(verbs)),
    )
  if (
    !hasExactReadRule('', 'pods') ||
    !hasExactReadRule('networking.k8s.io', 'networkpolicies') ||
    !hasExactReadRule('', 'namespaces', ['get'])
  ) {
    failures.push(
      `${productionPaths.rbac}: preflight must read namespaces, policy state, and retired-selector Pod matches`,
    )
  }
  requireTerms(failures, productionPaths.rbac, files.rbac, [
    '- endpointslices',
    '- networkpolicies',
    'name: kube-router-policy-preflight',
  ])
  forbidTerms(failures, productionPaths.rbac, files.rbac, ['services/status', 'resources:\n      - "*"'])

  requireTerms(failures, productionPaths.serviceAccounts, files.serviceAccounts, [
    'name: kube-router',
    'name: kube-router-policy-preflight',
    'namespace: kube-system',
  ])
  requireTerms(failures, productionPaths.service, files.service, [
    'name: kube-router-metrics',
    'clusterIP: None',
    'port: 20241',
    'port: 20244',
  ])

  const cleanupKustomization = yamlDocuments(files.cleanupKustomization)[0]
  const cleanupDaemonSet = resource(yamlDocuments(files.cleanupDaemonSet), 'DaemonSet', 'kube-router-cleanup')
  const cleanupInit = cleanupDaemonSet?.spec?.template?.spec?.initContainers?.[0]
  if (
    cleanupKustomization.namespace !== 'kube-system' ||
    JSON.stringify(cleanupKustomization.resources) !== JSON.stringify(['cleanup-daemonset.yaml']) ||
    cleanupInit?.image !== kubeRouterImage ||
    JSON.stringify(cleanupInit?.command) !== JSON.stringify(['/bin/bash', '-ec']) ||
    cleanupInit?.securityContext?.privileged !== true ||
    cleanupDaemonSet?.spec?.template?.spec?.automountServiceAccountToken !== false
  ) {
    failures.push(`${productionPaths.cleanupDaemonSet}: pinned all-node emergency cleanup is incomplete`)
  }
  requireTerms(failures, productionPaths.cleanupDaemonSet, files.cleanupDaemonSet, [
    'cleanup_filter_family /usr/sbin/iptables /usr/sbin/iptables-save',
    'cleanup_filter_family /usr/sbin/ip6tables /usr/sbin/ip6tables-save',
    "awk '/^:KUBE-(ROUTER|NWPLCY|POD-FW)-/",
    "awk '/^(inet6:)?KUBE-(SRC|DST)-|^(inet6:)?kube-router-local-pods$/",
  ])
  forbidTerms(failures, productionPaths.cleanupDaemonSet, files.cleanupDaemonSet, ['--cleanup-config'])
  requireTerms(failures, productionPaths.readme, files.readme, [
    'manual Argo CD application',
    'amd64: `sha256:136cbadf90cb0114d8b929dbc9c8cc5538dc4d974d43cf4bdb792e49acd255be`',
    'arm64: `sha256:bc0534aec8ec0a70019df12dfd8f56265b1f05ee8bd8119c60f9ffe9a3cdf874`',
    'Prune=false',
  ])

  const kubeRouterEntry =
    /\n\s+- name: kube-router\n[\s\S]*?\n\s+- name: volume-snapshot-controller/.exec(files.platform)?.[0] ?? ''
  requireTerms(failures, productionPaths.platform, kubeRouterEntry, [
    'path: argocd/applications/kube-router',
    'namespace: kube-system',
    'automation: manual',
    'enabled: "true"',
  ])

  requireTerms(failures, productionPaths.clusterMetrics, files.clusterMetrics, [
    'discovery.kubernetes "kube_router_pods"',
    'prometheus.scrape "kube_router"',
    'job_name        = "kube-router"',
    'kube_router_controller_(iptables|policy)_.*',
    'kube_daemonset_status_desired_number_scheduled',
    'kube_daemonset_status_number_ready',
  ])
  const metricsHash = createHash('sha256').update(files.clusterMetrics).digest('hex')
  requireTerms(failures, productionPaths.clusterMetricsDeployment, files.clusterMetricsDeployment, [
    `observability.proompteng.ai/config-sha256: ${metricsHash}`,
  ])
  requireTerms(failures, productionPaths.kubeStateMetrics, files.kubeStateMetrics, ['  - daemonsets'])
  requireTerms(failures, productionPaths.mimirRules, files.mimirRules, [
    '- name: kube-router-network-policy.rules',
    'record: kube_router_rollout_enabled',
    'alert: KubeRouterDaemonSetUnavailable',
    'alert: KubeRouterMetricsMissing',
    'alert: KubeRouterContainerRestarting',
    '(kube_router_rollout_enabled == 1)',
    'runbook_url: docs/runbooks/kube-router-network-policy-rollout.md',
  ])

  requireTerms(failures, productionPaths.coverageProbe, files.coverageProbe, [
    'set -euo pipefail',
    'kubectl -n kube-system get networkpolicies.networking.k8s.io --all-namespaces -o json',
    'if [[ "$actual_namespaces" != "$desired_namespaces" ]]',
  ])
  requireTerms(failures, productionPaths.allNodeProbe, files.allNodeProbe, [
    kubeRouterImage,
    'kind: Pod',
    'activeDeadlineSeconds: 900',
    'nodeName: PROBE_NODE',
    'wait pod -l app.kubernetes.io/component=server',
    'wait pod -l app.kubernetes.io/component=client',
    'test "$client_count" = "$linux_node_count"',
    'test "$server_count" = "$linux_node_count"',
    'index($client_node)',
    '$servers[(($client_index + 1) % ($servers | length))].status.podIP',
    'name: deny-client-egress',
    'egress: []',
    'name: deny-server-ingress',
    'ingress: []',
    'if [[ "$policy_enforced" != true ]]',
    'if [[ "$policy_released" != true ]]',
    'network_policy_ingress_and_egress_enforced_on_all_linux_nodes=true',
  ])
  forbidTerms(failures, productionPaths.allNodeProbe, files.allNodeProbe, ['kubernetes.io/arch'])
  const safetyCheckPosition = files.runbook.indexOf('bash scripts/kube-router/verify-safety-coverage.sh')
  const syncPosition = files.runbook.indexOf('argocd app sync kube-router')
  const allNodeEnforcementPosition = files.runbook.indexOf('bash scripts/kube-router/verify-all-node-enforcement.sh')
  const enforcementPosition = files.runbook.indexOf('bash scripts/hermes/verify-network-policy-enforcement.sh')
  if (
    !(
      safetyCheckPosition >= 0 &&
      safetyCheckPosition < syncPosition &&
      syncPosition < allNodeEnforcementPosition &&
      allNodeEnforcementPosition < enforcementPosition
    )
  ) {
    failures.push(`${productionPaths.runbook}: coverage, activation, and enforcement proof are out of order`)
  }
  requireTerms(failures, productionPaths.runbook, files.runbook, [
    'kubectl -n kube-system rollout status daemonset/kube-router',
    'kube_router_index_digest=sha256:42e2ba1d1b112c472d7762086967a03c8cb64491ca5fcaa84611d6599d3bd23b',
    'pod_rows=$(',
    'if [ "$pod_count" -ne "$desired" ]; then',
    "while IFS=$'\\t' read -r pod node pod_ready restart_count image_id",
    'test "$restart_count" = 0',
    'node_arch=$(kubectl get node "$node" -o jsonpath=\'{.status.nodeInfo.architecture}\')',
    '*"@$kube_router_index_digest"|*"@$platform_digest")',
    'test "$(kubectl -n kube-system exec "$pod" -c kube-router -- uname -m)" = "$expected_runtime_arch"',
    'metrics=$(kubectl -n kube-system exec "$pod" -c kube-router -- wget -qO- http://127.0.0.1:20241/metrics)',
    'grep -Eq \'^kube_router_controller_policy_(chains|ipsets) \' <<< "$metrics"',
    'pod_logs=$(kubectl -n kube-system logs "$pod" -c kube-router --prefix --tail=500)',
    'done <<< "$pod_rows"',
    'operations/cleanup',
    'kubectl -n kube-system delete daemonset kube-router --wait=true',
    'KUBE-ROUTER-*',
    "does not use kube-router's generic cleanup mode",
    'iptables_state=$(kubectl -n kube-system exec "$pod" -c verifier -- iptables-save)',
    'ipset_state=$(kubectl -n kube-system exec "$pod" -c verifier -- ipset list -name)',
    'Do not sync Hermes unless the policy probe passes',
  ])

  requireTerms(failures, productionPaths.impactMap, files.impactMap, [
    '- argocd/applications/kube-router/**',
    '- argocd/applications/tengri/network-policies.yaml',
    '- argocd/applications/relay/network-policy.yaml',
    '- docs/runbooks/kube-router-network-policy-rollout.md',
  ])
  requireTerms(failures, productionPaths.pullRequestWorkflow, files.pullRequestWorkflow, [
    'bun run scripts/kube-router/validate-production.ts',
    'bun test scripts/kube-router/*.test.ts',
  ])

  return failures
}

if (import.meta.main) {
  const failures = validateProductionContent(await loadProductionFiles())
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(failure)
    }
    process.exitCode = 1
  } else {
    console.log('kube-router production validation passed')
  }
}
