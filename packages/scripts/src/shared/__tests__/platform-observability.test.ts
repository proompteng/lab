import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import YAML from 'yaml'
import { deployedMimirRules, mimirRuleGroup, observabilityDirectory } from './mimir-rules'

const root = resolve(import.meta.dir, '../../../../..')
const readValues = (name: string) =>
  YAML.parse(readFileSync(resolve(root, `argocd/applications/observability/${name}-values.yaml`), 'utf8'))

const tempo = readValues('tempo-v3')

test('Loki bounds push decoding and reserves a 2 MiB envelope for intact log records', () => {
  const values = readValues('loki-v3')
  expect(values.loki.distributor).toMatchObject({
    max_recv_msg_size: 8 * 1024 ** 2,
    max_decompressed_size: 16 * 1024 ** 2,
  })
  expect(values.loki.limits_config).toMatchObject({
    max_line_size: 2 * 1024 ** 2,
    max_line_size_truncate: false,
    allow_structured_metadata: false,
  })
  for (const component of ['distributor', 'querier', 'queryFrontend']) {
    expect(values[component]).toMatchObject({ replicas: 2, podDisruptionBudget: { maxUnavailable: 1 } })
  }
})

test('Mimir doubles tenant series headroom without imposing a hard ingester memory cap', () => {
  const values = readValues('mimir')
  expect(values.ingester).toMatchObject({
    replicas: 3,
    resources: { requests: { cpu: '500m', memory: '2Gi' } },
    persistentVolume: { enabled: true, size: '20Gi', storageClass: 'rook-ceph-block' },
  })
  expect(values.ingester.resources.limits).toBeUndefined()
  expect(values.runtimeConfig.overrides.anonymous).toMatchObject({
    ingestion_rate: 20000,
    ingestion_burst_size: 400000,
    max_global_series_per_user: 600_000,
  })
})

test.each([
  ['blockBuilder', '8Gi'],
  ['liveStore', '4Gi'],
] as const)(
  'Tempo gives %s memory headroom and reserves disk for local Kafka-derived working data',
  (component, disk) => {
    expect(tempo[component]).toMatchObject({
      replicas: 3,
      resources: {
        requests: { cpu: '200m', memory: '1Gi', 'ephemeral-storage': disk },
        limits: { cpu: 1, memory: '2Gi' },
      },
    })
  },
)

const runPromtool = (directory: string, ...args: string[]) => {
  const result = Bun.spawnSync([process.env.PROMTOOL ?? 'promtool', ...args], { cwd: directory })
  expect({ exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }).toEqual({
    exitCode: 0,
    output: expect.stringContaining('SUCCESS'),
  })
}

test('validates the full deployed Mimir rule file with native Prometheus', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'platform-promql-'))
  try {
    writeFileSync(resolve(directory, 'rules.yaml'), deployedMimirRules)
    runPromtool(directory, 'check', 'rules', 'rules.yaml')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)

const readFixture = (name: string) => readFileSync(new URL(`tests/${name}`, observabilityDirectory), 'utf8')

const evaluateAlerts = (groups: ReturnType<typeof mimirRuleGroup>[], fixture: string) => {
  const directory = mkdtempSync(resolve(tmpdir(), 'platform-promql-'))
  try {
    writeFileSync(resolve(directory, 'rules.yaml'), YAML.stringify({ groups }))
    writeFileSync(resolve(directory, 'tests.yaml'), fixture)
    runPromtool(directory, 'test', 'rules', 'tests.yaml')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('Bayn upstream egress failure detection is independent of replica readiness', () => {
  const group = mimirRuleGroup('bayn-cycle-operations.rules')
  const rule = group.rules.find((entry) => entry.alert === 'BaynBrokerEgressTunnelFailures')
  if (!rule) throw new Error('Missing Bayn broker egress alert')
  evaluateAlerts([{ ...group, rules: [rule] }], readFixture('bayn-egress-tunnel-alerts.yaml'))
}, 30_000)

test('trajectory dashboard queries distinguish healthy, failed, and absent observations', () => {
  const config = YAML.parse(
    readFileSync(new URL('agents-trajectories-dashboard-configmap.yaml', observabilityDirectory), 'utf8'),
  )
  const dashboard = JSON.parse(config.data['agents-trajectories.json']) as {
    panels: { id: number; datasource: { uid: string }; targets: { expr: string; refId: string }[] }[]
  }
  const query = (id: number, refId = 'A') => {
    const panel = dashboard.panels.find((entry) => entry.id === id)
    const target = panel?.targets.find((entry) => entry.refId === refId)
    if (!target || panel?.datasource.uid !== 'prom') throw new Error(`Missing Prometheus query ${id}:${refId}`)
    return target.expr.replaceAll('[$__rate_interval]', '[4m]').replaceAll('[$__range]', '[4m]')
  }
  const controller = 'job="agents",service="agents-controllers"'
  const codex = `${controller},provider="codex"`
  const colab = 'job="agents",service="agents-colab-mcp-gateway",tool="create_runtime"'
  const ageBuckets = (namespace: string, pod: string, under30: number) =>
    [
      ['10', 0],
      ['30', under30],
      ['60', 2],
      ['+Inf', 2],
    ].map(([le, value]) => ({
      series: `agents_agentrun_active_age_distribution{${codex},namespace="${namespace}",pod="${pod}",upper_bound="${le}"}`,
      values: `${value}+0x4`,
    }))
  const completionBuckets = [
    ['10', '0+0x4'],
    ['30', '0+2x4'],
    ['+Inf', '0+2x4'],
  ].map(([le, values]) => ({
    series: `agents_agentrun_duration_seconds_bucket{${codex},outcome="Succeeded",le="${le}"}`,
    values,
  }))
  const checks = [
    { expr: query(4), samples: [{ labels: '{provider="codex"}', value: 25 }] },
    {
      expr: query(5),
      samples: [
        { labels: '{provider="codex"}', value: 25 },
        { labels: '{provider="google"}', value: 0 },
      ],
    },
    { expr: query(6), samples: [{ labels: '{outcome="Succeeded",provider="codex"}', value: 20 }] },
    { expr: query(6, 'B'), samples: [{ labels: '{outcome="Succeeded",provider="codex"}', value: 29 }] },
    { expr: query(12), samples: [{ labels: '{provider="codex"}', value: 30 }] },
    { expr: query(12, 'B'), samples: [{ labels: '{provider="codex"}', value: 57 }] },
    {
      expr: query(13),
      samples: [
        { labels: '{error_code="FAILED_PRECONDITION",tool="create_runtime"}', value: 2 },
        { labels: '{error_code="DEADLINE_EXCEEDED",tool="create_runtime"}', value: 1 },
      ],
    },
    { expr: query(13, 'B'), samples: [{ labels: '{}', value: 1 }] },
  ]
  const series = [
    [`agents_runner_tokens_total{${codex},direction="input"}`, '0+40x4'],
    [`agents_runner_tokens_total{${codex},direction="cached_input"}`, '0+10x4'],
    [`agents_runner_tokens_total{${controller},provider="google",direction="input"}`, '0+0x4'],
    [`agents_runner_tokens_total{${controller},provider="google",direction="cached_input"}`, '0+0x4'],
    [`agents_runner_tool_calls_total{${codex},kind="commandExecution",result="ok"}`, '0+3x4'],
    [`agents_runner_tool_calls_total{${codex},kind="commandExecution",result="failed"}`, '0+1x4'],
    [`agents_runner_tool_calls_total{${controller},provider="google",kind="commandExecution",result="ok"}`, '0+2x4'],
    [
      `agents_runner_tool_calls_total{${controller},provider="google",kind="commandExecution",result="failed"}`,
      '0+0x4',
    ],
    [`agents_colab_mcp_tool_calls_total{${colab},status="tool_error",error_code="FAILED_PRECONDITION"}`, '0 0 0 1 2'],
    [`agents_colab_mcp_tool_calls_total{${colab},status="rpc_error",error_code="DEADLINE_EXCEEDED"}`, '0 0 0 0 1'],
    [`agents_colab_mcp_tool_calls_total{${colab},status="rpc_error",error_code="RATE_LIMITED"}`, '0+0x4'],
    [`agents_colab_mcp_tool_calls_total{${colab},status="ok",error_code="NONE"}`, '0+8x4'],
    ['agents_auto_ontology_mcp_timeouts_total{job="agents",service="agents-alloy"}', '0 0 0 0 1'],
  ].map(([series, values]) => ({ series, values }))
  evaluateAlerts(
    [],
    YAML.stringify({
      rule_files: ['rules.yaml'],
      evaluation_interval: '1m',
      fuzzy_compare: true,
      tests: [
        {
          name: 'dashboard metrics',
          interval: '1m',
          input_series: [
            ...series,
            ...completionBuckets,
            ...ageBuckets('agents', 'leader', 2),
            ...ageBuckets('agents', 'former-leader', 2),
            ...ageBuckets('synthesis', 'leader', 0),
          ],
          promql_expr_test: checks.map(({ expr, samples }) => ({ expr, eval_time: '4m', exp_samples: samples })),
        },
        {
          name: 'no telemetry',
          promql_expr_test: checks.map(({ expr }) => ({ expr, eval_time: '4m', exp_samples: [] })),
        },
      ],
    }),
  )
}, 30_000)

test('Colab metrics reach Mimir via the scoped cluster Alloy scrape', () => {
  const alloy = readFileSync(new URL('cluster-metrics-alloy-config.river', observabilityDirectory), 'utf8')
  const scrape = alloy.match(/discovery.kubernetes "agents" \{[\s\S]*?prometheus.scrape "agents" \{[\s\S]*?\n\}/)?.[0]
  expect(scrape).toMatch(/[,(]agents-colab-mcp-gateway[,)]/)
  expect(scrape).toContain('gateway);http')
  expect(scrape).toContain('metrics_path    = "/metrics"')
  expect(scrape).toContain('prometheus.relabel.agents_metrics.receiver')
  const deployment = readFileSync(new URL('cluster-metrics-alloy-deployment.yaml', observabilityDirectory), 'utf8')
  expect(deployment).toContain(`config-sha256: ${createHash('sha256').update(alloy).digest('hex')}`)
  const policies = YAML.parseAllDocuments(
    readFileSync(resolve(root, 'argocd/applications/agents/colab-mcp-networkpolicy.yaml'), 'utf8'),
  ).map((doc) => doc.toJSON())
  expect(policies.find((policy) => policy.metadata.name === 'agents-colab-mcp-gateway-metrics').spec).toMatchObject({
    podSelector: { matchLabels: { 'app.kubernetes.io/name': 'agents-colab-mcp-gateway' } },
    policyTypes: ['Ingress'],
    ingress: [
      {
        from: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'observability' } },
            podSelector: { matchLabels: { 'app.kubernetes.io/name': 'observability-cluster-metrics-alloy' } },
          },
        ],
        ports: [{ port: 8080, protocol: 'TCP' }],
      },
    ],
  })
})

test('Saigak embedding metrics reach Mimir via the scoped cluster Alloy scrape', () => {
  const alloy = readFileSync(new URL('cluster-metrics-alloy-config.river', observabilityDirectory), 'utf8')
  const scrape = alloy.match(/prometheus\.scrape "saigak" \{[\s\S]*?\n\}/)?.[0]
  const relabel = alloy.match(/prometheus\.relabel "saigak_metrics" \{[\s\S]*?\n\}/)?.[0]
  expect(scrape).toContain('job_name = "saigak"')
  expect(scrape).toContain('"__address__" = "saigak.saigak.svc.cluster.local:11434"')
  expect(scrape).toContain('prometheus.relabel.saigak_metrics.receiver')
  expect(relabel).toContain('regex         = "up|saigak_embedding_.*"')
  const deployment = readFileSync(new URL('cluster-metrics-alloy-deployment.yaml', observabilityDirectory), 'utf8')
  expect(deployment).toContain(`config-sha256: ${createHash('sha256').update(alloy).digest('hex')}`)
})

test('Grafana pins Burstable memory headroom and Alloy monitors LGTM, Restate, and Bayn telemetry logs', () => {
  const grafana = YAML.parse(readFileSync(new URL('grafana-values.yaml', observabilityDirectory), 'utf8')) as {
    readonly resources?: {
      readonly requests?: { readonly cpu?: string; readonly memory?: string }
      readonly limits?: { readonly cpu?: string; readonly memory?: string }
    }
  }
  expect(grafana.resources?.requests?.memory).toBe('768Mi')
  expect(grafana.resources?.limits?.memory).toBe('2Gi')

  const alloy = readFileSync(new URL('cluster-metrics-alloy-config.river', observabilityDirectory), 'utf8')
  for (const snippet of [
    'prometheus.scrape "tempo"',
    'prometheus.scrape "loki"',
    'prometheus.scrape "mimir_components"',
    'prometheus.scrape "grafana"',
    'prometheus.scrape "cluster_metrics_alloy_self"',
    'loki.source.kubernetes "restate_pod_logs"',
    'daily-scorecard|alloy',
  ]) {
    expect(alloy).toContain(snippet)
  }

  const rbac = readFileSync(new URL('cluster-metrics-alloy-rbac.yaml', observabilityDirectory), 'utf8')
  expect(rbac).toContain('name: observability-restate-log-reader')
  expect(rbac).toContain('namespace: restate')
})

test.each([
  ['agents-auto-ontology-alerts.yaml', ['agents-auto-ontology.rules']],
  ['agents-fleet-alerts.yaml', ['agents-fleet.rules']],
  ['agents-trajectories-alerts.yaml', ['agents-trajectories.rules']],
  ['bayn-backup-alerts.yaml', ['bayn-database-backup.rules']],
  ['flannel-cbr0-ipam-alerts.yaml', ['flannel-cbr0-ipam.rules']],
  ['observability-lgtm-alerts.yaml', ['observability-lgtm.rules']],
  ['platform-alerts.yaml', ['ofz-relay-platform.rules', 'tengri-production.rules']],
  ['restate-alerts.yaml', ['restate-control-plane.rules']],
] as const)(
  '%s fires, clears, and detects missing observations',
  (fixture, groupNames) => {
    evaluateAlerts(groupNames.map(mimirRuleGroup), readFixture(fixture))
  },
  30_000,
)

const torghutRegistryFixture = YAML.parse(readFixture('torghut-registry-alerts.yaml')) as {
  tests: { name: string }[]
}
const isMarketHoursCase = ({ name }: { name: string }) => name.startsWith('market-hours Kafka stall ')

test('Torghut WS and registry alerts fire, clear, and detect missing observations', () => {
  const tests = torghutRegistryFixture.tests.filter((scenario) => !isMarketHoursCase(scenario))
  expect(tests.length).toBeGreaterThan(0)
  evaluateAlerts(
    ['torghut-ws.rules', 'registry.rules'].map(mimirRuleGroup),
    YAML.stringify({ ...torghutRegistryFixture, tests }),
  )
}, 30_000)

test('Torghut WS Kafka stalls page during market hours only when the forwarder is ready', () => {
  const tests = torghutRegistryFixture.tests.filter(isMarketHoursCase)
  expect(tests.length).toBeGreaterThan(0)
  const group = mimirRuleGroup('torghut-ws.rules')
  const rule = group.rules.find(({ alert }) => alert === 'TorghutWSKafkaSendsStalledDuringMarketHours')
  if (!rule) throw new Error('Torghut WS market-hours stall alert is missing')
  // These cases span 14 hours and reference only this alert. Run the other rules in the shorter cases above.
  evaluateAlerts([{ ...group, rules: [rule] }], YAML.stringify({ ...torghutRegistryFixture, tests }))
}, 30_000)
