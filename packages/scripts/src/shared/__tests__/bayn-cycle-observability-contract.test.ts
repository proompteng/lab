import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, test } from 'bun:test'
import YAML from 'yaml'

const repoRoot = new URL('../../../../../', import.meta.url)
const readRepoFile = (path: string): string => readFileSync(new URL(path, repoRoot), 'utf8')

interface MimirRule {
  readonly alert: string
  readonly expr: string
  readonly for: string
  readonly keep_firing_for?: string
  readonly annotations: { readonly summary: string; readonly description: string; readonly email_title?: string }
}

interface MimirRuleGroup {
  readonly name: string
  readonly interval: string
  readonly rules: readonly MimirRule[]
}

const baynGroupNames = ['bayn-broker-feed.rules', 'bayn-cycle-operations.rules']

const baynRuleGroups = (): readonly MimirRuleGroup[] => {
  const configMap = YAML.parse(readRepoFile('argocd/applications/observability/graf-mimir-rules.yaml')) as {
    readonly data: { readonly 'graf-rules.yaml': string }
  }
  const { groups } = YAML.parse(configMap.data['graf-rules.yaml']) as { readonly groups: readonly MimirRuleGroup[] }
  return groups.filter(({ name }) => baynGroupNames.includes(name))
}

const baynRules = (): readonly MimirRule[] => {
  return baynRuleGroups().flatMap(({ rules }) => rules.filter((rule) => typeof rule.alert === 'string'))
}

const alertmanagerConfig = () => {
  const secret = YAML.parse(
    readRepoFile('argocd/applications/observability/observability-alertmanager-email-externalsecret.yaml'),
  )
  return YAML.parse(secret.spec.target.template.data['alertmanager_fallback_config.yaml'])
}

describe('Bayn cycle operations alert contract', () => {
  test('fits the deployed Mimir rule-group limit at the existing evaluation interval', () => {
    const groups = baynRuleGroups()
    expect(groups.map(({ name }) => name)).toEqual(baynGroupNames)
    for (const { interval, rules } of groups) {
      expect(interval).toBe('15s')
      expect(rules.length).toBeLessThanOrEqual(20)
    }
  })

  test('alerts only on scrape health, broker connectivity, bounded runtime readiness, and canonical cycle conditions', () => {
    const rules = baynRules()
    expect(rules.map(({ alert }) => alert)).toEqual([
      'BaynBrokerFeedUnavailable',
      'BaynBrokerSourceProjectionFallbackHigh',
      'BaynBrokerSourceProjectionLatencyHigh',
      'BaynBrokerSourceProjectionStalled',
      'BaynMetricsUnavailable',
      'BaynStatusReplicaTargetMissed',
      'BaynEgressProxyReplicaTargetMissed',
      'BaynBrokerEgressTunnelFailures',
      'BaynExecutionWorkerObservationUnavailable',
      'BaynExecutionWorkerUnavailable',
      'BaynExecutionWorkerReplicaTargetMissed',
      'BaynExecutionControllerOverdue',
      'BaynPremarketReplayMissing',
      'BaynExecutionWindowUnready',
      'BaynInputWindowUnavailable',
      'BaynExecutionDecisionLagging',
      'BaynCycleObservationUnavailable',
      'BaynRuntimeDegraded',
      'BaynRepeatedEntryExpiry',
      'BaynReleasedStopGap',
      'BaynCycleStalled',
      'BaynCycleFailed',
    ])
    expect(rules.find((rule) => rule.alert === 'BaynInputWindowUnavailable')?.for).toBe('0s')
    expect(rules.find((rule) => rule.alert === 'BaynBrokerSourceProjectionFallbackHigh')?.for).toBe('5m')
    expect(rules.find((rule) => rule.alert === 'BaynBrokerSourceProjectionLatencyHigh')?.for).toBe('5m')
    expect(
      rules
        .filter(
          (rule) =>
            ![
              'BaynReleasedStopGap',
              'BaynPremarketReplayMissing',
              'BaynInputWindowUnavailable',
              'BaynBrokerSourceProjectionFallbackHigh',
              'BaynBrokerSourceProjectionLatencyHigh',
            ].includes(rule.alert),
        )
        .every((rule) => rule.for === '1m' || rule.for === '2m'),
    ).toBe(true)

    const expressions = Object.fromEntries(rules.map((rule) => [rule.alert, rule.expr]))
    expect(expressions.BaynMetricsUnavailable).toContain('up{')
    expect(expressions.BaynStatusReplicaTargetMissed).toMatch(
      /kube_deployment_status_replicas_available\{[^}]*namespace="bayn"[^}]*deployment="bayn"/s,
    )
    expect(expressions.BaynStatusReplicaTargetMissed).toContain('kube_deployment_spec_replicas{')
    expect(expressions.BaynEgressProxyReplicaTargetMissed).toContain('deployment="bayn-egress-proxy"')
    expect(expressions.BaynBrokerEgressTunnelFailures).toContain(
      'increase(bayn_egress_proxy_connect_failures_total{namespace="bayn",service="bayn-egress-proxy",container="squid"}[5m])',
    )
    expect(expressions.BaynBrokerEgressTunnelFailures).not.toContain('kube_deployment_status_replicas_available')
    expect(expressions.BaynBrokerFeedUnavailable).toContain('dorvud_broker_feed_ready{')
    expect(expressions.BaynBrokerSourceProjectionFallbackHigh).toContain('bayn_broker_source_projection_total{')
    expect(expressions.BaynBrokerSourceProjectionLatencyHigh).toContain(
      'bayn_broker_source_projection_lag_seconds_bucket{',
    )
    expect(expressions.BaynBrokerSourceProjectionStalled).toContain(
      'bayn_broker_source_projection_oldest_pending_seconds{',
    )
    expect(expressions.BaynBrokerSourceProjectionStalled).toContain(
      'bayn_broker_source_projection_observation_success{',
    )
    expect(expressions.BaynBrokerSourceProjectionStalled).toContain(
      'absent(bayn_broker_source_projection_observation_success{',
    )
    expect(expressions.BaynExecutionWorkerObservationUnavailable).toContain(
      'absent(bayn:execution_worker_observed_ready_replicas{',
    )
    expect(expressions.BaynExecutionWorkerObservationUnavailable).toContain(
      'restate_deployment="bayn-execution-controller"',
    )
    expect(expressions.BaynExecutionWorkerUnavailable).toContain('bayn:execution_worker_observed_ready_replicas{')
    expect(expressions.BaynExecutionWorkerUnavailable).not.toContain('kube_replicaset_status_ready_replicas')
    expect(expressions.BaynExecutionWorkerUnavailable).toContain('bayn:execution_worker_observed_desired_replicas{')
    expect(expressions.BaynExecutionWorkerUnavailable).toContain('restate_deployment="bayn-execution-controller"')
    expect(expressions.BaynExecutionWorkerReplicaTargetMissed).toContain(
      'bayn:execution_worker_observed_desired_replicas{',
    )
    expect(expressions.BaynExecutionWorkerReplicaTargetMissed).toContain('> 1')
    expect(expressions.BaynExecutionControllerOverdue).toContain('bayn_execution_controller_active{')
    expect(expressions.BaynExecutionControllerOverdue).toContain(
      'bayn_execution_controller_next_due_timestamp_seconds{',
    )
    expect(expressions.BaynExecutionControllerOverdue).toContain('bayn_cycle_stall_threshold_seconds{')
    expect(expressions.BaynExecutionWindowUnready).toContain('bayn_execution_session_ready{')
    expect(expressions.BaynExecutionWindowUnready).toContain('bayn_cycle_decision_bound{')
    expect(expressions.BaynExecutionWindowUnready).toContain('bayn_cycle_submission_open_timestamp_seconds{')
    expect(expressions.BaynExecutionWindowUnready).toContain('bayn_cycle_submission_cutoff_timestamp_seconds{')
    expect(expressions.BaynExecutionWindowUnready).toContain('- 600')
    expect(expressions.BaynExecutionWindowUnready).toMatch(
      /unless on\(job, namespace, service, instance\)[\s\S]+condition="decision_lagging"/,
    )
    expect(expressions.BaynExecutionWindowUnready).toContain('condition="input_unavailable"')
    expect(expressions.BaynExecutionWindowUnready).toContain('bayn_runtime_ready{')
    expect(expressions.BaynExecutionWindowUnready).toContain('bayn_cycle_first_observation_timestamp_seconds{')
    expect(expressions.BaynInputWindowUnavailable).toContain('condition="input_unavailable"')
    expect(expressions.BaynInputWindowUnavailable).toContain('bayn_cycle_first_observation_timestamp_seconds{')
    expect(expressions.BaynInputWindowUnavailable.match(/and on\(job, namespace, service, instance\)/g)).toHaveLength(7)
    expect(expressions.BaynExecutionDecisionLagging).toContain('bayn_execution_session_preflight_ready{')
    expect(expressions.BaynExecutionDecisionLagging).toContain('bayn_cycle_decision_bound{')
    expect(expressions.BaynExecutionDecisionLagging).toContain('bayn_cycle_decision_deadline_timestamp_seconds{')
    expect(expressions.BaynExecutionDecisionLagging).toContain('bayn_cycle_submission_cutoff_timestamp_seconds{')
    expect(expressions.BaynExecutionDecisionLagging).not.toContain('+ 120')
    expect(expressions.BaynCycleObservationUnavailable).toContain('bayn_cycle_observation_available')
    expect(expressions.BaynCycleObservationUnavailable).not.toContain('absent(')
    expect(expressions.BaynRuntimeDegraded).toContain('bayn_runtime_ready')
    expect(expressions.BaynRuntimeDegraded).toMatch(/bayn_cycle_observation_available\{[^}]+\} == 1/s)
    expect(expressions.BaynRuntimeDegraded).toMatch(/condition="stalled"\s*\} == 0/)
    expect(expressions.BaynRuntimeDegraded).toMatch(/condition="failed"\s*\} == 0/)
    expect(expressions.BaynRuntimeDegraded.match(/and on\(job, namespace, service, instance\)/g)).toHaveLength(4)
    expect(expressions.BaynReleasedStopGap).toContain('bayn_cycle_released_stop_gap_seconds')
    expect(rules.find((rule) => rule.alert === 'BaynReleasedStopGap')?.for).toBe('0s')
    expect(expressions.BaynCycleStalled).toContain('condition="stalled"')
    expect(expressions.BaynCycleFailed).toContain('condition="failed"')
    expect(
      rules
        .filter(({ alert }) => !alert.startsWith('BaynBroker'))
        .map(({ expr }) => expr)
        .join('\n'),
    ).not.toMatch(
      /cycle_id|account_id|decision_hash|mutation_id|bayn_authority_|bayn_broker_|bayn_reconciliation_|bayn_unresolved_/,
    )
  })

  test('collects bounded Bayn metrics and trace-correlated logs through the existing cluster collector', () => {
    const rules = baynRules()
    const alloy = readRepoFile('argocd/applications/observability/cluster-metrics-alloy-config.river')
    const kubeStateMetricsSource = readRepoFile('argocd/applications/observability/kube-state-metrics-values.yaml')
    const kubeStateMetrics = YAML.parse(kubeStateMetricsSource) as { readonly collectors: readonly string[] }
    const grafanaConfiguration = YAML.parse(
      readRepoFile('argocd/applications/observability/grafana-values.yaml'),
    ) as Record<string, any>
    const resources = YAML.parse(readRepoFile('argocd/applications/observability/kustomization.yaml'))
      .resources as string[]
    for (const resource of resources.filter(
      (path) => path.startsWith('bayn-') && path.endsWith('dashboard-configmap.yaml'),
    )) {
      const { name } = YAML.parse(readRepoFile(`argocd/applications/observability/${resource}`)).metadata
      expect(grafanaConfiguration.dashboardsConfigMaps[name]).toBe(name)
      expect(grafanaConfiguration.dashboardProviders['dashboardproviders.yaml'].providers).toContainEqual(
        expect.objectContaining({
          name,
          type: 'file',
          options: { path: `/var/lib/grafana/dashboards/${name}` },
        }),
      )
    }
    const deployment = YAML.parse(
      readRepoFile('argocd/applications/observability/cluster-metrics-alloy-deployment.yaml'),
    ) as Record<string, any>
    const digest = createHash('sha256').update(alloy).digest('hex')

    expect(alloy).toContain('discovery.kubernetes "bayn_pods"')
    expect(alloy).toContain('label = "app.kubernetes.io/name=bayn"')
    expect(alloy).toContain('targets         = discovery.relabel.bayn_metrics.output')
    expect(alloy).not.toContain('__meta_kubernetes_pod_ready')
    expect(alloy).toContain('regex         = "up|bayn_.*"')
    const brokerStreamBlock = /prometheus\.relabel "bayn_broker_stream_metrics" \{([\s\S]*?)\n\}/.exec(alloy)?.[1]
    const brokerStreamRegex = /regex\s*=\s*"([^"]+)"/.exec(brokerStreamBlock ?? '')?.[1]
    if (brokerStreamRegex === undefined) throw new Error('Bayn broker stream allowlist regex is missing')
    const retainedBrokerStreamMetric = new RegExp(`^(?:${brokerStreamRegex})$`)
    for (const metric of [
      'up',
      'dorvud_broker_feed_ready',
      'dorvud_broker_feed_publications_total',
      'dorvud_broker_feed_session_failures_total',
      'dorvud_broker_trade_updates_ready',
      'dorvud_broker_activities_ready',
      'dorvud_broker_activity_heartbeats_total',
    ]) {
      expect(retainedBrokerStreamMetric.test(metric)).toBe(true)
    }
    for (const metric of ['dorvud_broker_unbounded_future_metric', 'jvm_memory_used_bytes']) {
      expect(retainedBrokerStreamMetric.test(metric)).toBe(false)
    }
    expect(alloy).toContain('kube_replicaset_spec_replicas')
    expect(alloy).toContain('kube_replicaset_status_ready_replicas')
    expect(alloy).toContain('kube_restate_deployment_spec_replicas')
    expect(kubeStateMetrics.collectors).toContain('replicasets')
    expect(kubeStateMetricsSource).toContain('kind: RestateDeployment')
    expect(kubeStateMetricsSource).toContain('name: deployment_spec_replicas')
    expect(alloy).toContain('discovery.kubernetes "bayn_log_pods"')
    const baynLogDiscovery = /discovery\.kubernetes "bayn_log_pods" \{(.*?)\n\}/s.exec(alloy)?.[1]
    expect(baynLogDiscovery).toContain('names = ["bayn"]')
    expect(baynLogDiscovery).not.toContain('app.kubernetes.io/part-of')
    const baynContainerKeepRule =
      /source_labels = \["__meta_kubernetes_pod_container_name"\]\s+regex\s+=\s+"([^"]+)"/s.exec(alloy)?.[1]
    if (baynContainerKeepRule === undefined) throw new Error('Bayn container log keep rule is missing')
    const retainedBaynContainer = new RegExp(`^(?:${baynContainerKeepRule})$`)
    const research = YAML.parse(readRepoFile('argocd/applications/bayn/research-worker.yaml'))
    expect(research.spec.template.spec.containers[0].name).toMatch(retainedBaynContainer)
    expect(alloy).not.toContain('bayn-jev-rehearsal-')
    expect(readRepoFile('argocd/applications/bayn/kustomization.yaml')).not.toContain('jev-rehearsal.yaml')
    expect(
      ['bayn', 'execution-controller', 'activate', 'postgres', 'vllm', 'provision-model'].filter((container) =>
        retainedBaynContainer.test(container),
      ),
    ).toEqual(['bayn', 'execution-controller', 'activate', 'postgres', 'vllm', 'provision-model'])
    expect(
      ['lifecycle', 'register', 'egress-proxy'].filter((container) => retainedBaynContainer.test(container)),
    ).toEqual([])
    expect(alloy).toContain('loki.source.kubernetes "bayn_pod_logs"')
    expect(alloy).toContain('forward_to = [loki.write.bayn.receiver]')
    expect(alloy).not.toMatch(/trace_id|span_id/)
    expect(alloy).toContain(
      'url = "http://observability-loki-loki-distributed-gateway.observability.svc.cluster.local/loki/api/v1/push"',
    )
    expect(deployment.spec.template.metadata.annotations['observability.proompteng.ai/config-sha256']).toBe(digest)

    const datasources = grafanaConfiguration.datasources['datasources.yaml'].datasources as ReadonlyArray<
      Record<string, any>
    >
    const lokiDatasource = datasources.find((datasource) => datasource.uid === 'loki')
    const tempoDatasource = datasources.find((datasource) => datasource.uid === 'tempo')
    expect(lokiDatasource?.jsonData.derivedFields).toEqual([
      {
        datasourceUid: 'tempo',
        matcherRegex: '"trace_id"\\s*:\\s*"([0-9a-f]{32})"',
        name: 'TraceID',
        url: '$${__value.raw}',
        urlDisplayLabel: 'View trace',
      },
    ])
    expect(
      new RegExp(lokiDatasource?.jsonData.derivedFields[0].matcherRegex).exec(
        '{"trace_id":"0123456789abcdef0123456789abcdef"}',
      )?.[1],
    ).toBe('0123456789abcdef0123456789abcdef')
    expect(tempoDatasource?.jsonData.tracesToLogsV2).toEqual({
      datasourceUid: 'loki',
      spanStartTimeShift: '-5s',
      spanEndTimeShift: '5s',
      tags: [
        { key: 'service.name', value: 'service' },
        { key: 'k8s.namespace.name', value: 'namespace' },
      ],
      filterByTraceID: false,
      filterBySpanID: false,
      customQuery: true,
      query: '{$${__tags}} |= "$${__trace.traceId}"',
    })

    const collectorRbac = YAML.parseAllDocuments(
      readRepoFile('argocd/applications/observability/cluster-metrics-alloy-rbac.yaml'),
    ).map((document) => document.toJSON() as Record<string, any>)
    const baynLogRole = collectorRbac.find(
      (resource) => resource.kind === 'Role' && resource.metadata?.name === 'observability-bayn-log-reader',
    )
    const baynLogBinding = collectorRbac.find(
      (resource) => resource.kind === 'RoleBinding' && resource.metadata?.name === 'observability-bayn-log-reader',
    )
    expect(baynLogRole).toMatchObject({
      metadata: { namespace: 'bayn' },
      rules: [{ apiGroups: [''], resources: ['pods/log'], verbs: ['get'] }],
    })
    expect(baynLogBinding).toMatchObject({
      metadata: { namespace: 'bayn' },
      roleRef: { kind: 'Role', name: 'observability-bayn-log-reader' },
      subjects: [
        {
          kind: 'ServiceAccount',
          name: 'observability-cluster-metrics-alloy',
          namespace: 'observability',
        },
      ],
    })

    const policies = YAML.parseAllDocuments(readRepoFile('argocd/applications/bayn/networkpolicy.yaml')).map(
      (document) => document.toJSON() as Record<string, any>,
    )
    const bayn = policies.find((policy) => policy.metadata?.name === 'bayn')
    expect(bayn?.spec.ingress).toContainEqual({
      from: [
        {
          namespaceSelector: {
            matchLabels: { 'kubernetes.io/metadata.name': 'observability' },
          },
          podSelector: {
            matchLabels: { 'app.kubernetes.io/name': 'observability-cluster-metrics-alloy' },
          },
        },
      ],
      ports: [{ port: 'http', protocol: 'TCP' }],
    })
    expect(bayn?.spec.egress).toContainEqual({
      to: [
        {
          namespaceSelector: {
            matchLabels: { 'kubernetes.io/metadata.name': 'observability' },
          },
          podSelector: {
            matchLabels: {
              'app.kubernetes.io/instance': 'observability-mimir',
              'app.kubernetes.io/name': 'mimir',
              'app.kubernetes.io/component': 'gateway',
            },
          },
        },
      ],
      ports: [{ port: 8080, protocol: 'TCP' }],
    })
    const baynDeployment = YAML.parse(readRepoFile('argocd/applications/bayn/deployment.yaml')) as Record<string, any>
    const baynEnv = new Map<string, string | undefined>(
      baynDeployment.spec.template.spec.containers[0].env.map((entry: { name: string; value?: string }) => [
        entry.name,
        entry.value,
      ]),
    )
    expect(baynEnv.get('NODE_OPTIONS')).toBe('--max-old-space-size=4096 --max-semi-space-size=32')
    expect(baynEnv.get('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT')).toBe(
      'http://observability-mimir-gateway.observability.svc.cluster.local/otlp/v1/metrics',
    )

    const dashboardConfigMap = YAML.parse(
      readRepoFile('argocd/applications/observability/bayn-cycle-operations-dashboard-configmap.yaml'),
    ) as Record<string, any>
    type DashboardPanel = {
      readonly datasource:
        | { readonly type: 'prometheus'; readonly uid: 'prom' }
        | {
            readonly type: 'loki'
            readonly uid: 'loki'
          }
      readonly description?: string
      readonly gridPos: {
        readonly h: number
        readonly w: number
        readonly x: number
        readonly y: number
      }
      readonly title: string
      readonly type: string
      readonly targets?: readonly {
        readonly expr?: string
        readonly instant?: boolean
        readonly legendFormat?: string
        readonly maxLines?: number
        readonly queryType?: 'range' | 'instant'
        readonly range?: boolean
        readonly refId?: string
      }[]
      readonly fieldConfig?: Record<string, any>
      readonly options?: Record<string, any>
      readonly panels?: readonly DashboardPanel[]
      readonly collapsed?: boolean
    }
    const dashboard = JSON.parse(dashboardConfigMap.data['bayn-cycle-operations-dashboard.json']) as {
      readonly description: string
      readonly title: string
      readonly uid: string
      readonly version: number
      readonly time: { readonly from: string; readonly to: string }
      readonly panels: readonly DashboardPanel[]
    }
    const allPanels = dashboard.panels.flatMap((panel) => (panel.type === 'row' ? (panel.panels ?? []) : [panel]))
    const dashboardExpressions = allPanels.flatMap(({ targets = [] }) =>
      targets.flatMap(({ expr }) => (expr === undefined ? [] : [expr])),
    )
    const kustomization = readRepoFile('argocd/applications/observability/kustomization.yaml')
    const grafanaValues = readRepoFile('argocd/applications/observability/grafana-values.yaml')

    expect(dashboard.uid).toBe('bayn-cycle-operations')
    expect(dashboard.title).toBe('Bayn Trading Operations')
    expect(dashboard.version).toBe(9)
    expect(dashboard.time).toEqual({ from: 'now-24h', to: 'now' })
    expect(dashboard.description).toContain('zero orders are explained by the first stage that did not advance')
    const overview = dashboard.panels.filter(({ type }) => type !== 'row')
    expect(overview.length).toBeLessThanOrEqual(9)
    expect(overview.map(({ title }) => title)).toEqual(
      expect.arrayContaining([
        'Runtime',
        'Authority',
        'Cycle condition',
        'Current blocker',
        'Ledger safety',
        'Accounting',
        'Latest cycle funnel',
        'Blocker history',
      ]),
    )
    expect(dashboard.panels.filter(({ type }) => type === 'row').every(({ collapsed }) => collapsed === true)).toBe(
      true,
    )
    expect(new Set(allPanels.map(({ title }) => title)).size).toBe(allPanels.length)
    const exportFailures = allPanels.find(({ title }) => title === 'OTLP export failures')
    const exportLogs = allPanels.find(({ title }) => title === 'OTLP export failure logs')
    expect(exportFailures?.type).toBe('timeseries')
    expect(exportLogs?.type).toBe('logs')
    for (const panel of [exportFailures, exportLogs]) {
      expect(panel?.datasource).toEqual({ type: 'loki', uid: 'loki' })
      expect(panel?.targets).toHaveLength(1)
      expect(panel?.targets?.[0]?.queryType).toBe('range')
      const expression = panel?.targets?.[0]?.expr
      expect(expression).toContain('{namespace="bayn",container=~"bayn|execution-controller|activate"}')
      expect(expression).toMatch(/\|= "bayn\.telemetry\.export" \| json /)
      expect(expression).toContain('export_stage="annotations.stage"')
      expect(expression).toContain('export_service="annotations.serviceName"')
      expect(expression).toContain('export_signal="annotations.signal"')
      expect(expression).toContain('export_reason="annotations.failureReason"')
      expect(expression).toContain('export_http_status="annotations.httpStatus"')
      expect(expression).toContain('| export_stage="bayn.telemetry.export" | __error__=""')
      expect(expression).not.toMatch(/vector\(|or\s+(?:on\([^)]*\)\s+)?0/)
      expect(panel?.description).toContain('unavailable logs')
    }
    expect(exportFailures?.targets?.[0]?.expr).toBe(
      `sum by (export_service, export_signal, export_reason, export_http_status) (count_over_time(${exportLogs?.targets?.[0]?.expr} [5m]))`,
    )
    expect(exportFailures?.description).toContain('failed export attempts')
    expect(exportFailures?.description).toContain('lost spans')
    expect(exportLogs?.targets?.[0]?.maxLines).toBe(1000)
    expect(exportLogs?.options?.dedupStrategy).toBe('none')
    const targetPlanPanel = allPanels.find(({ title }) => title === 'Target plan')
    expect(targetPlanPanel?.fieldConfig?.defaults?.noValue).toBe('NO CYCLE')
    expect(targetPlanPanel?.description).toContain('NO DECISION')
    expect(targetPlanPanel?.description).toContain('NO CYCLE')
    expect(targetPlanPanel?.targets?.map(({ refId }) => refId)).toEqual(['A', 'B'])
    expect(targetPlanPanel?.targets?.[1]?.legendFormat).toBe('NO DECISION')
    expect(targetPlanPanel?.targets?.[1]?.expr).toContain('bayn_cycle_unfinished_count')
    expect(targetPlanPanel?.targets?.[1]?.expr).toContain('unless on(instance)')
    expect(targetPlanPanel?.targets?.[1]?.expr).toContain('bayn_cycle_target_plan_info')
    for (const title of ['Recorded costs', 'Net realized P&L']) {
      const panel = allPanels.find((candidate) => candidate.title === title)
      expect(panel?.fieldConfig?.defaults?.noValue).toBe('NO CYCLE')
      expect(panel?.description).toContain('NO FILLS')
      expect(panel?.description).toContain('NO ACCOUNTED FILLS')
      expect(panel?.targets?.map(({ refId }) => refId)).toEqual(['A', 'B', 'C'])
      expect(panel?.targets?.[1]?.expr).toContain('state="idle"')
      expect(panel?.targets?.[2]?.expr).toContain('state="gap"')
      expect(panel?.targets?.[2]?.expr).toContain('kind="transactions"')
      expect(panel?.targets?.[2]?.expr).toContain('(bayn_accounting_activity_count')
      expect(panel?.targets?.[2]?.expr).toContain('kind="transactions"} == 0) + 1')
      expect(panel?.targets?.[2]?.expr).not.toContain('kind="transactions"} == bool 0')
      expect(panel?.targets?.every(({ expr }) => expr?.includes('bayn_cycle_unfinished_count'))).toBe(true)
      expect(panel?.targets?.every(({ expr }) => expr?.includes('>= bool 0'))).toBe(true)
      const fallbackMappings = Object.fromEntries(
        (panel?.fieldConfig?.overrides ?? []).map((override: Record<string, any>) => [
          override.matcher.options,
          override.properties[0].value[0].options['1'].text,
        ]),
      )
      expect(fallbackMappings).toEqual({ B: 'NO FILLS', C: 'NO ACCOUNTED FILLS' })
    }
    expect(allPanels.find(({ title }) => title === 'Terminal receipt')?.fieldConfig?.defaults?.noValue).toBe(
      'NO COMPLETED RECEIPT',
    )
    const panelGroups = [
      dashboard.panels,
      ...dashboard.panels.flatMap((panel) => (panel.type === 'row' ? [panel.panels ?? []] : [])),
    ]
    const overlappingPanels = panelGroups.flatMap((group) =>
      group.flatMap((left, leftIndex) =>
        group.slice(leftIndex + 1).flatMap((right) => {
          const overlapsHorizontally =
            left.gridPos.x < right.gridPos.x + right.gridPos.w && right.gridPos.x < left.gridPos.x + left.gridPos.w
          const overlapsVertically =
            left.gridPos.y < right.gridPos.y + right.gridPos.h && right.gridPos.y < left.gridPos.y + left.gridPos.h
          return overlapsHorizontally && overlapsVertically ? [`${left.title} / ${right.title}`] : []
        }),
      ),
    )
    expect(overlappingPanels).toEqual([])
    expect(dashboardExpressions).toEqual(
      expect.arrayContaining([
        'min(bayn_runtime_ready{job="bayn",namespace="bayn",service="bayn"})',
        'min(bayn_reconciliation_exact{job="bayn",namespace="bayn",service="bayn"} * bayn_reconciliation_covers_latest_mutation{job="bayn",namespace="bayn",service="bayn"} * (bayn_unresolved_mutations{job="bayn",namespace="bayn",service="bayn"} == bool 0))',
        'max by (authority) (bayn_authority_effective{job="bayn",namespace="bayn",service="bayn"} == 1)',
        'max by (condition) (bayn_cycle_condition{job="bayn",namespace="bayn",service="bayn"} == 1)',
        'max by (reason) (bayn_cycle_reason{job="bayn",namespace="bayn",service="bayn"} == 1)',
        'max by (phase) (bayn_cycle_phase{job="bayn",namespace="bayn",service="bayn"} == 1)',
        'min(bayn_execution_session_preflight_ready{job="bayn",namespace="bayn",service="bayn"})',
        'max by (status, reason) (bayn_cycle_target_plan_info{job="bayn",namespace="bayn",service="bayn"} and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_broker_position_count{job="bayn",namespace="bayn",service="bayn"} and on(instance) (((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) >= 0) and on(instance) ((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) <= on(instance) bayn_reconciliation_stale_threshold_seconds{job="bayn",namespace="bayn",service="bayn"})) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_broker_gross_exposure_dollars{job="bayn",namespace="bayn",service="bayn"} and on(instance) (((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) >= 0) and on(instance) ((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) <= on(instance) bayn_reconciliation_stale_threshold_seconds{job="bayn",namespace="bayn",service="bayn"})) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_broker_net_exposure_dollars{job="bayn",namespace="bayn",service="bayn"} and on(instance) (((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) >= 0) and on(instance) ((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) <= on(instance) bayn_reconciliation_stale_threshold_seconds{job="bayn",namespace="bayn",service="bayn"})) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_broker_unrealized_pnl_dollars{job="bayn",namespace="bayn",service="bayn"} and on(instance) (((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) >= 0) and on(instance) ((time() - bayn_broker_position_snapshot_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) <= on(instance) bayn_reconciliation_stale_threshold_seconds{job="bayn",namespace="bayn",service="bayn"})) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_broker_account_dollars{job="bayn",namespace="bayn",service="bayn",kind="buying_power"} and on(instance) (((time() - bayn_broker_account_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) >= 0) and on(instance) ((time() - bayn_broker_account_observed_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}) <= on(instance) bayn_reconciliation_stale_threshold_seconds{job="bayn",namespace="bayn",service="bayn"})) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_accounting_execution_fees_dollars{job="bayn",namespace="bayn",service="bayn"} and on(instance) (bayn_cycle_unfinished_count{job="bayn",namespace="bayn",service="bayn"} >= bool 0) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_accounting_net_realized_pnl_after_execution_fees_dollars{job="bayn",namespace="bayn",service="bayn"} and on(instance) (bayn_cycle_unfinished_count{job="bayn",namespace="bayn",service="bayn"} >= bool 0) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max by (profitability) ((bayn_forward_performance_profitability{job="bayn",namespace="bayn",service="bayn"} == 1) and on(instance) topk(1, bayn_forward_performance_receipt_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max by (status) ((bayn_forward_performance_evidence{job="bayn",namespace="bayn",service="bayn"} == 1) and on(instance) topk(1, bayn_forward_performance_receipt_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max by (state) ((bayn_accounting_state{job="bayn",namespace="bayn",service="bayn"} == 1) and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"}))',
        'max(bayn_unresolved_mutations{job="bayn",namespace="bayn",service="bayn"})',
        'max(bayn_cycle_submission_open_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"} and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"})) * 1000 > 0',
        'max(bayn_cycle_submission_cutoff_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"} and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"})) * 1000 > 0',
        'max(bayn_cycle_execution_open_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"} and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"})) * 1000 > 0',
        'max(bayn_cycle_execution_close_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"} and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds{job="bayn",namespace="bayn",service="bayn"})) * 1000 > 0',
        'max(bayn_oldest_unresolved_mutation_age_seconds{job="bayn",namespace="bayn",service="bayn"})',
        'max(bayn_reconciliation_age_seconds{job="bayn",namespace="bayn",service="bayn"})',
        'max(bayn_autonomous_cycle_loop_last_pass_age_seconds{job="bayn",namespace="bayn",service="bayn"})',
        'max by (source_revision, verification) (bayn_build_info{job="bayn",namespace="bayn",service="bayn"})',
      ]),
    )
    expect(allPanels.find(({ title }) => title === 'Latest cycle funnel')?.type).toBe('bargauge')
    expect(
      dashboardExpressions
        .filter((expression) => expression.includes('bayn_execution_funnel_count'))
        .every((expression) =>
          expression.includes('and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds'),
        ),
    ).toBe(true)
    expect(
      dashboardExpressions
        .find((expression) => expression.includes('bayn_cycle_target_plan_info'))
        ?.includes('and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds'),
    ).toBe(true)
    const sessionWindow = allPanels.find(({ title }) => title === 'Session window')
    expect(
      sessionWindow?.targets?.every(({ expr }) =>
        expr?.includes('and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds'),
      ),
    ).toBe(true)
    for (const metric of [
      'bayn_cycle_order_observation_latency_seconds',
      'bayn_cycle_intent_to_broker_fill_latency_seconds',
      'bayn_cycle_fill_ingestion_latency_seconds',
    ]) {
      expect(
        dashboardExpressions
          .find((expression) => expression.includes(metric))
          ?.includes('and on(instance) topk(1, bayn_runtime_projection_timestamp_seconds'),
      ).toBe(true)
    }
    for (const title of ['Open positions', 'Gross exposure', 'Net exposure', 'Buying power', 'Unrealized P&L']) {
      expect(allPanels.find((panel) => panel.title === title)?.fieldConfig?.defaults?.noValue).toBe(
        'STALE / NO SNAPSHOT',
      )
    }
    expect(dashboardExpressions.join('\n')).not.toContain('bayn_intents{')
    const statPanels = allPanels.filter(({ type }) => type === 'stat')
    expect(
      statPanels.every(({ targets = [] }) =>
        targets.every(({ instant, range }) => instant === true && range === false),
      ),
    ).toBe(true)
    expect(
      allPanels.filter(({ type }) => type === 'state-timeline').every(({ options }) => options?.showValue === 'never'),
    ).toBe(true)
    expect(
      allPanels
        .filter(({ title }) =>
          [
            'Runtime',
            'Execution controller',
            'Broker binding',
            'Ledger safety',
            'Session preflight',
            'Snapshot',
            'Decision',
            'Unresolved mutations',
          ].includes(title),
        )
        .every(({ fieldConfig }) => (fieldConfig?.defaults?.mappings?.length ?? 0) > 0),
    ).toBe(true)
    expect(allPanels.every(({ description }) => description !== undefined && description.length > 0)).toBe(true)
    expect(allPanels.map(({ title }) => title)).not.toEqual(
      expect.arrayContaining(['Metrics scrape', 'Cycle projection', 'Authority and mutation facts', 'Autonomous loop']),
    )
    expect(kustomization).toContain('bayn-cycle-operations-dashboard-configmap.yaml')
    expect(grafanaValues).toContain('bayn-cycle-operations-dashboard: bayn-cycle-operations-dashboard')
    expect([...rules.map(({ expr }) => expr), ...dashboardExpressions].join('\n')).not.toMatch(
      /cycle_id|account_id|decision_hash|mutation_id|client_order_id/,
    )
  })

  test('distinguishes a notification hold or an elapsed premarket deadline from a trading stop', () => {
    const rules = new Map(baynRules().map((rule) => [rule.alert, rule]))
    for (const name of ['BaynCycleFailed', 'BaynRuntimeDegraded']) {
      const rule = rules.get(name)
      expect(rule?.keep_firing_for).toBe('5m')
      expect(rule?.annotations.email_title).toContain('5 min hold')
      expect(rule?.annotations.description).toContain('broker')
    }
    const replay = rules.get('BaynPremarketReplayMissing')
    expect(replay?.annotations.email_title).toContain('deadline')
    expect(replay?.annotations.description.replaceAll(/\s+/g, ' ')).toContain('also clears at the open')
    const config = alertmanagerConfig()
    const email = config.receivers.find(({ name }: { name: string }) => name === 'critical-email').email_configs[0]
    expect(email.headers.subject).toContain('with index .CommonAnnotations "email_title"')
    expect(email.headers.subject).toContain('{{ end }}{{ .CommonLabels.alertname }}')
  })

  test('only the matching Torghut feed outage can inhibit its duplicate deployment email', () => {
    const config = alertmanagerConfig()
    expect(config.inhibit_rules).toContainEqual({
      source_matchers: [
        'alertname = "TorghutWSForwarderNotReady"',
        'namespace = "bayn"',
        'service = "torghut-ws"',
        'severity = "critical"',
        'notify = "email"',
      ],
      target_matchers: [
        'alertname = "KafkaDependentDeploymentUnavailable"',
        'deployment = "torghut-ws"',
        'service = "kafka-dependent"',
      ],
      equal: ['namespace'],
    })
  })

  test('routes every bounded alert through one source-of-truth recovery contract', () => {
    const runbook = readRepoFile('docs/runbooks/bayn-cycle-operations.md')
    const normalizedRunbook = runbook.replaceAll(/\s+/g, ' ')

    for (const { alert } of baynRules()) {
      expect(runbook).toContain(`\`${alert}\``)
    }
    expect(normalizedRunbook).toContain(
      'The underlying condition clears only when its source-of-truth state changes and the next bounded projection or health probe confirms recovery.',
    )
    const failed = baynRules().find(({ alert }) => alert === 'BaynCycleFailed')
    expect(failed?.for).toBe('1m')
    expect(failed?.keep_firing_for).toBe('5m')
    expect(failed?.annotations.summary).toContain('fail-closed execution condition')
    const description = failed?.annotations.description.replaceAll(/\s+/g, ' ')
    expect(description).toContain('does not necessarily mean a terminal cycle failure')
    expect(description).toContain('Firing is retained for 5 minutes after the condition clears')
    expect(description).toContain('Check cycle.reason and the matching cycle/trace')
    expect(description).not.toContain('remains current')
    expect(normalizedRunbook).toContain('Notification timestamps are not incident onset or duration')
    expect(normalizedRunbook).toContain('A terminal COMPLETED cycle can include a canceled, unfilled entry')
    expect(normalizedRunbook).toContain(
      'When `cycle.reason=LAST_CYCLE_BLOCKED`, branch on the exact persisted `cycle.last.terminalReason`',
    )
    expect(normalizedRunbook).toContain(
      'compare configured provenance with the embedded source revision, image digest, strategy behavior hash, and strategy parameter hash',
    )
    expect(runbook).toContain('{job="bayn", namespace="bayn"} |= "<trace_id>"')
    expect(runbook).not.toMatch(/clear.*(Prometheus|Mimir|Grafana)|restart.*autonomous cycle loop/i)
  })
})
