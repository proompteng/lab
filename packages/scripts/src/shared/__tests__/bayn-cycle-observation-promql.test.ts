import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'
import YAML from 'yaml'

const scope = 'job="bayn",namespace="bayn",service="bayn"'
const observation = 'BaynCycleObservationUnavailable'
const scrape = 'BaynMetricsUnavailable'
const released = 'BaynReleasedStopGap'
const degraded = 'BaynRuntimeDegraded'
const series = (available: string | null, up = '1+0x60', instance = 'a') => [
  { series: `up{${scope},instance="${instance}"}`, values: up },
  ...(available === null
    ? []
    : [{ series: `bayn_cycle_observation_available{${scope},instance="${instance}"}`, values: available }]),
]

test('missing cycle telemetry is distinct from valid idle cycles and failed scrapes', () => {
  const manifest = YAML.parse(
    readFileSync(
      new URL('../../../../../argocd/applications/observability/graf-mimir-rules.yaml', import.meta.url),
      'utf8',
    ),
  )
  const group = YAML.parse(manifest.data['graf-rules.yaml']).groups.find(
    (group: { name: string }) => group.name === 'bayn-cycle-operations.rules',
  )
  const rules = group.rules.filter((rule: { alert: string }) =>
    [observation, scrape, degraded, released, 'BaynCycleFailed', 'BaynCycleStalled'].includes(rule.alert),
  )
  expect(rules).toHaveLength(6)
  expect(group.interval).toBe('15s')
  expect(rules.find((rule: { alert: string }) => rule.alert === observation).for).toBe('2m')
  expect(rules.find((rule: { alert: string }) => rule.alert === observation).keep_firing_for).toBe('5m')
  const expected = (name: string) => {
    const rule = rules.find((rule: { alert: string }) => rule.alert === name)
    return {
      exp_labels: { job: 'bayn', namespace: 'bayn', ...rule.labels, ...(name === scrape ? { instance: 'a' } : {}) },
      exp_annotations: rule.annotations,
    }
  }
  const cases: Record<string, unknown>[] = []
  const check = (name: string, input: ReturnType<typeof series>, at: string, fires: string[] = []) =>
    cases.push({
      name,
      interval: '15s',
      input_series: input,
      alert_rule_test: rules.map((rule: { alert: string }) => ({
        alertname: rule.alert,
        eval_time: at,
        exp_alerts: fires.includes(rule.alert) ? [expected(rule.alert)] : [],
      })),
    })
  for (const phase of ['none', 'no_trade', 'completed']) {
    check(
      `healthy ${phase} needs no trading activity`,
      [
        ...series('1+0x60'),
        { series: `bayn_cycle_phase{${scope},instance="a",phase="${phase}"}`, values: '1+0x60' },
        { series: `bayn_cycle_condition{${scope},instance="a",condition="failed"}`, values: '0+0x60' },
        { series: `bayn_cycle_condition{${scope},instance="a",condition="stalled"}`, values: '0+0x60' },
      ],
      '3m',
    )
  }
  check('missing family remains pending before two minutes', series(null), '1m45s')
  check('missing family fires at two minutes', series(null), '2m', [observation])
  check('healthy replica cannot mask missing replica', [...series(null), ...series('1+0x60', '1+0x60', 'b')], '2m', [
    observation,
  ])
  check('explicit unavailable retains its existing behavior', series('0+0x60'), '2m', [observation])
  check('stale marker removes previously healthy observation', series('1+0x3 stale'), '3m', [observation])
  check('brief missing observation does not fire', series('1+0x3 stale _x2 1+0x50'), '3m')
  check('recovery retains existing five minute hold', series('0+0x8 1+0x51'), '6m', [observation])
  check('recovery clears after existing hold', series('0+0x8 1+0x51'), '8m')
  check('missing family recovery clears after existing hold', series('_x9 1+0x51'), '8m')
  const recoveredFailure = [
    ...series('1+0x60'),
    { series: `bayn_cycle_condition{${scope},instance="a",condition="failed"}`, values: '0+0x3 1+0x5 0+0x51' },
    { series: `bayn_cycle_phase{${scope},instance="a",phase="completed"}`, values: '0+0x9 1+0x51' },
  ]
  check('fail-closed condition remains pending before one minute', recoveredFailure, '1m45s')
  check('fail-closed condition fires after one minute', recoveredFailure, '2m', ['BaynCycleFailed'])
  check('completed recovery retains the existing five minute firing hold', recoveredFailure, '7m15s', [
    'BaynCycleFailed',
  ])
  check('completed recovery clears after the existing firing hold', recoveredFailure, '7m30s')
  const waiting = (instance: string) => [
    ...series('1+0x60', '1+0x60', instance),
    { series: `bayn_runtime_ready{${scope},instance="${instance}"}`, values: '0+0x60' },
    { series: `bayn_cycle_condition{${scope},instance="${instance}",condition="failed"}`, values: '0+0x60' },
    { series: `bayn_cycle_condition{${scope},instance="${instance}",condition="stalled"}`, values: '0+0x60' },
  ]
  const feesPending = (projectionTimestamps: string) => [
    ...waiting('a'),
    { series: `bayn_cycle_reason{${scope},instance="a",reason="cash_fees_pending"}`, values: '1+0x60' },
    { series: `bayn_runtime_projection_timestamp_seconds{${scope},instance="a"}`, values: projectionTimestamps },
  ]
  check('a fresh cash fee wait is not a runtime-degraded or cycle-failed page', feesPending('0+15x60'), '10m')
  check(
    'a cash fee wait cannot hide a real degradation on another replica',
    [...feesPending('0+15x60'), ...waiting('b')],
    '3m',
    [degraded],
  )
  check('a stale cash fee wait cannot hide a stopped runtime projection', feesPending('0+0x60'), '3m', [degraded])
  check(
    'brief fail-closed observation does not fire',
    [
      ...series('1+0x60'),
      { series: `bayn_cycle_condition{${scope},instance="a",condition="failed"}`, values: '0+0x3 1+0x2 0+0x54' },
    ],
    '3m',
  )
  check('failed scrape with missing family is only scrape unavailable', series(null, '0+0x60'), '2m', [scrape])
  check(
    'stale observation during failed scrape is only scrape unavailable',
    series('1+0x3 stale', '1+0x3 0+0x56'),
    '3m',
    [scrape],
  )
  const gap = (awaiting: string, confirmed: string, clock = '0+15x60') => [
    { series: `bayn_cycle_released_stop_gap_seconds{${scope},instance="a",evidence="awaiting"}`, values: awaiting },
    { series: `bayn_cycle_released_stop_gap_seconds{${scope},instance="a",evidence="confirmed"}`, values: confirmed },
    { series: `bayn_runtime_projection_timestamp_seconds{${scope},instance="a"}`, values: clock },
  ]
  const noGap = '0+0x60'
  const healthy = series('1+0x60')
  check('protected holdings and brief releases', [...healthy, ...gap(noGap, '8.225 12.154 15')], '30s')
  check(
    'unconfirmed release on a degraded runtime fires at the first matching evaluation',
    [...healthy, ...gap('0 15.001', noGap), { series: `bayn_runtime_ready{${scope},instance="a"}`, values: '0+0x60' }],
    '15s',
    [released],
  )
  check(
    'overlapping exits and duplicate scrapes produce one incident',
    [
      ...healthy,
      ...gap('0 28.231', '0 119.415'),
      ...series('1+0x60', '1+0x60', 'b'),
      {
        series: `bayn_cycle_released_stop_gap_seconds{${scope},instance="b",evidence="confirmed"}`,
        values: '0 119.415',
      },
      { series: `bayn_runtime_projection_timestamp_seconds{${scope},instance="b"}`, values: '0 15' },
    ],
    '15s',
    [released],
  )
  check('completed QQQ gap survives between scrapes', [...healthy, ...gap(noGap, '0 0 20.468')], '30s', [released])
  check('replacement and expired history resolve', [...healthy, ...gap('16 0 0', '0 20.468 0')], '30s')
  check('stale projection is not proof of a gap', [...healthy, ...gap('45+0x60', noGap, '0+0x60')], '2m')
  check(
    'a healthy replica cannot certify a different unavailable projection',
    [...series('0+0x60'), ...series('1+0x60', '1+0x60', 'b'), ...gap('45+0x60', noGap)],
    '15s',
  )
  const directory = mkdtempSync(join(tmpdir(), 'bayn-cycle-observation-'))
  try {
    writeFileSync(
      join(directory, 'rules.yaml'),
      YAML.stringify({ groups: [{ name: group.name, interval: group.interval, rules }] }),
    )
    writeFileSync(
      join(directory, 'tests.yaml'),
      YAML.stringify({ rule_files: ['rules.yaml'], evaluation_interval: group.interval, tests: cases }),
    )
    const result = spawnSync(process.env.PROMTOOL ?? 'promtool', ['test', 'rules', 'tests.yaml'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 30_000,
    })
    if (result.error !== undefined || result.status !== 0)
      throw new Error(`PromQL evaluation failed: ${result.error ?? ''}\n${result.stdout}\n${result.stderr}`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
