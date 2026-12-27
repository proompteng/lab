import { expect, test } from 'bun:test'
import { readiness, shadowEvidence } from './bayn-readiness.mjs'

const image = 'registry.ide-newton.ts.net/lab/'
const digest = 'sha256:' + 'a'.repeat(64)
const revision = 'b'.repeat(40)
const manifests = [
  { name: 'bayn-main', newName: image + 'bayn', digest },
  { name: image + 'torghut-ws', digest },
  { name: image + 'torghut-ta', digest },
]

function sample(sessionOpen = '2026-12-22T14:30:00Z', now = Date.parse(sessionOpen) - 45 * 60_000) {
  const series = (__name__, value, labels = {}) => ({
    metric: { __name__, ...labels },
    value: [now / 1000, String(value)],
  })
  const metrics = ['a', 'b'].flatMap((instance) => [
    ...['up', 'bayn_execution_session_ready', 'bayn_reconciliation_exact', 'bayn_broker_execution_eligible'].map(
      (name) => series(name, 1, { instance }),
    ),
    series('bayn_execution_session_condition', 1, { instance, condition: 'preopen' }),
    series('bayn_authority_effective', 1, { instance, authority: 'execution' }),
    series('bayn_authority_kill_active', 0, { instance }),
    series('bayn_runtime_projection_timestamp_seconds', now / 1000 - 15, { instance }),
    series('bayn_execution_session_submission_open_timestamp_seconds', Date.parse(sessionOpen) / 1000, {
      instance,
    }),
    series('bayn_build_info', 1, {
      instance,
      verification: 'embedded',
      image_digest: digest,
      source_revision: revision,
    }),
  ])
  metrics.push(
    series('torghut_ws_readyz_status', 1),
    series('flink_jobmanager_job_uptime', 10),
    series('bayn:execution_worker_observed_ready_replicas', 2),
    ...['bayn-execution-controller-1', 'bayn-execution-controller-2', 'draining'].flatMap((pod) => [
      series('kube_pod_info', 1, { pod }),
      series('container_memory_working_set_bytes', 4096, {
        pod,
        image: image + 'bayn@' + (pod === 'draining' ? 'sha256:' + 'd'.repeat(64) : digest),
      }),
    ]),
    ...manifests
      .slice(1)
      .map((row) =>
        series('container_memory_working_set_bytes', 4096, { image: (row.newName ?? row.name) + '@' + row.digest }),
      ),
  )
  const history = {
    sessionDate: sessionOpen.slice(0, 10),
    sessionOpenAt: sessionOpen,
    sessionCount: 10,
    symbolCount: 17,
  }
  const scheduled = Date.parse(sessionOpen) - 50 * 60_000
  const job = 'bayn-jev-rehearsal-' + scheduled / 60_000
  const pod = job + '-abcde'
  metrics.push(
    series('kube_cronjob_status_last_schedule_time', scheduled / 1000),
    series('kube_job_owner', 1, {
      job_name: job,
      owner_name: 'bayn-jev-rehearsal',
      owner_kind: 'CronJob',
      owner_is_controller: 'true',
    }),
    series('kube_job_status_start_time', scheduled / 1000 + 10, { job_name: job }),
    series('kube_job_status_succeeded', 1, { job_name: job }),
    series('kube_pod_info', 1, { pod, created_by_kind: 'Job', created_by_name: job }),
  )
  const stream = { pod: 'bayn-execution-controller-1' }
  const probe = { check: 'bayn-jev-rehearsal', status: 'PASS', revision, durationMs: 620 }
  const receipt = { pod, at: scheduled + 15_000 }
  const query = async (url) =>
    Response.json({
      status: 'success',
      data: {
        result:
          String(url).includes('loki') && String(url).includes('bayn-jev-rehearsal')
            ? [
                {
                  stream: { pod: receipt.pod },
                  values: [[String(BigInt(receipt.at) * 1_000_000n), JSON.stringify(probe)]],
                },
              ]
            : String(url).includes('loki')
              ? [
                  {
                    stream,
                    values: [['123', JSON.stringify({ annotations: history })]],
                  },
                ]
              : metrics,
      },
    })
  return { now, manifests, revision, metrics, history, stream, probe, receipt, query, scheduled: true }
}

test('a manual Jev run cannot pass for the automatic rehearsal', async () => {
  const s = sample()
  s.receipt.pod = 'bayn-jev-rehearsal-manual-abcde'
  await expect(readiness(s)).rejects.toThrow(/scheduled Jev/)
  expect(await readiness({ ...s, scheduled: false })).toMatchObject({
    status: 'READY',
    providerTransport: { scheduled: false },
  })
})

test('scheduled Jev requires the exact owner, successful job, start time and matching pod', async () => {
  for (const name of [
    'kube_job_owner',
    'kube_job_status_start_time',
    'kube_job_status_succeeded',
    'kube_cronjob_status_last_schedule_time',
  ]) {
    const s = sample()
    s.metrics.find((row) => row.metric.__name__ === name).value[1] = '0'
    await expect(readiness(s)).rejects.toThrow(/scheduled Jev/)
  }
  const s = sample()
  s.metrics.find((row) => row.metric.__name__ === 'kube_job_owner').metric.owner_name = 'another-probe'
  await expect(readiness(s)).rejects.toThrow(/scheduled Jev/)
  const early = sample()
  early.receipt.at -= 10_000
  await expect(readiness(early)).rejects.toThrow(/scheduled Jev/)
  const late = sample()
  late.receipt.at += 120_000
  await expect(readiness(late)).rejects.toThrow(/scheduled Jev/)
  const missingOwner = sample()
  missingOwner.metrics.splice(
    missingOwner.metrics.findIndex((row) => row.metric.__name__ === 'kube_job_owner'),
    1,
  )
  await expect(readiness(missingOwner)).rejects.toThrow(/scheduled Jev/)
})

test('exchange session follows the broker calendar on both sides of DST and holidays', async () => {
  for (const open of ['2026-12-22T14:30:00Z', '2026-07-01T13:30:00Z']) {
    expect(await readiness(sample(open))).toMatchObject({ status: 'READY', session: open.slice(0, 10), revision })
  }
  expect(await readiness(sample('2026-12-28T14:30:00Z', Date.parse('2026-12-25T13:45:00Z')))).toMatchObject({
    status: 'CLOSED',
  })
  await expect(readiness(sample('2026-07-01T13:30:00Z', Date.parse('2026-07-01T13:25:01Z')))).rejects.toThrow(
    /deadline/,
  )
})

test('missing data, timeouts and incomplete prewarm evidence cannot pass', async () => {
  const s = sample()
  await expect(
    readiness({
      ...s,
      query: async () => {
        throw new DOMException('timeout', 'TimeoutError')
      },
    }),
  ).rejects.toThrow()
  s.history.symbolCount = 16
  await expect(readiness(s)).rejects.toThrow(/history/)
  s.metrics.length = 0
  await expect(readiness(s)).rejects.toThrow()
})

test('a stale revision, stale projection or missing per-replica proof fails', async () => {
  const s = sample()
  await expect(readiness({ ...s, revision: 'c'.repeat(40) })).rejects.toThrow(/revision/)
  await expect(readiness({ ...s, now: s.now + 600_000 })).rejects.toThrow(/stale/)
  s.metrics.splice(
    s.metrics.findIndex((row) => row.metric.__name__ === 'bayn_reconciliation_exact'),
    1,
  )
  await expect(readiness(s)).rejects.toThrow(/reconciliation/)
})

test('mismatched Flink image and broker or feed failures never pass', async () => {
  const s = sample()
  await expect(readiness({ ...s, manifests: manifests.slice(0, 2) })).rejects.toThrow(/torghut-ta/)
  for (const name of ['torghut_ws_readyz_status', 'flink_jobmanager_job_uptime', 'bayn_broker_execution_eligible']) {
    const row = s.metrics.find((row) => row.metric.__name__ === name)
    row.value[1] = '0'
    await expect(readiness(s)).rejects.toThrow(name)
    row.value[1] = '1'
  }
})

test('a veto is valid but a failed, expired or different-build Jev rehearsal is not', async () => {
  for (const patch of [{ status: 'FAIL' }, { durationMs: 10_000 }, { revision: 'c'.repeat(40) }]) {
    const s = sample()
    Object.assign(s.probe, patch)
    await expect(readiness(s)).rejects.toThrow(/Jev rehearsal/)
  }
})

test('draining Restate pods cannot supply warm history or replace a current worker', async () => {
  const s = sample()
  expect((await readiness(s)).status).toBe('READY')
  s.stream.pod = 'draining'
  await expect(readiness(s)).rejects.toThrow(/history/)
  s.metrics.find((r) => r.metric.__name__ === 'bayn:execution_worker_observed_ready_replicas').value[1] = '1'
  await expect(readiness(s)).rejects.toThrow(/current BAYN workers/)
  const missing = sample()
  missing.metrics.splice(
    missing.metrics.findIndex((r) => r.metric.pod === 'bayn-execution-controller-2'),
    1,
  )
  await expect(readiness(missing)).rejects.toThrow(/current BAYN workers/)
})

function shadows() {
  const open = Date.parse('2026-12-22T14:30:00Z')
  const session = '2026-12-22'
  const hash = 'a'.repeat(64)
  const v4 = {
    fault: null,
    session,
    openAt: new Date(open).toISOString(),
    nextTickAt: new Date(open + 60_000).toISOString(),
    warmedUpBeforeOpen: true,
    baselineHash: hash,
    latestReceipt: { date: session, auditComplete: true },
  }
  const intraday = {
    fault: null,
    day: { session, openMs: open },
    next: open + 60_000,
    historyHash: hash,
    latest: session,
  }
  const results = { session, complete: true, comparison: { matched: 0, eligible: 0 } }
  const v4Receipt = { date: session, evaluationComplete: true, auditComplete: true, warmedUpBeforeOpen: true }
  const query = async (url) => {
    if (url.includes('mimir')) return sample().query(url)
    if (url.endsWith('/dayReceipt')) return Response.json(v4Receipt)
    if (url.includes('BaynV4Shadow')) return Response.json(v4)
    if (url.endsWith('/results')) return Response.json(results)
    return Response.json(intraday)
  }
  return { query, v4, v4Receipt, intraday, results, open, now: open - 9 * 60_000 }
}

test('shadow warnings stay separate from execution and respect both warmup times', async () => {
  const s = shadows()
  expect(await shadowEvidence(s)).toMatchObject({ v4: 'READY', intraday: 'READY' })
  s.intraday.historyHash = null
  expect(await shadowEvidence(s)).toMatchObject({ v4: 'READY', intraday: 'LATE_WARMUP' })
  expect(await shadowEvidence({ ...s, now: s.open - 17 * 60_000 })).toMatchObject({ v4: 'READY', intraday: 'NOT_DUE' })
  s.v4.fault = { stage: 'calendar' }
  expect(await shadowEvidence({ ...s, now: s.open - 45 * 60_000 })).toMatchObject({
    v4: 'FAULT_calendar',
    intraday: 'NOT_DUE',
  })
  expect(await shadowEvidence({ ...s, now: s.open - 86400000 })).toMatchObject({ status: 'CLOSED' })
})

test('post-close checks accept complete zero-trade results and detect stale receipts and missing audits', async () => {
  const s = shadows()
  s.now = s.open + 11 * 3_600_000
  expect(await shadowEvidence(s)).toMatchObject({ v4: 'COMPLETE', intraday: 'COMPLETE' })
  s.v4.latestReceipt.date = '2026-12-18'
  s.results.comparison = null
  expect(await shadowEvidence(s)).toMatchObject({ v4: 'STALE_RECEIPT', intraday: 'INCOMPLETE' })
  s.intraday.latest = null
  expect(await shadowEvidence(s)).toMatchObject({ intraday: 'STALE_RECEIPT' })
})

test('a successful V4 audit cannot conceal a session without decision evaluations', async () => {
  const s = shadows()
  s.v4Receipt.evaluationComplete = false
  expect(await shadowEvidence({ ...s, now: s.open + 11 * 3_600_000 })).toMatchObject({
    status: 'WARNING',
    v4: 'INCOMPLETE',
    intraday: 'COMPLETE',
  })
})

test('missing broker telemetry cannot hide a shadow calendar fault', async () => {
  const s = shadows()
  s.v4.fault = { stage: 'calendar' }
  const query = (url) => (url.includes('mimir') ? Promise.reject(new Error('offline')) : s.query(url))
  expect(await shadowEvidence({ ...s, query })).toMatchObject({
    status: 'WARNING',
    v4: 'FAULT_calendar',
    intraday: 'UNVERIFIED_SESSION',
  })
})
