import { expect, test } from 'bun:test'
import { readiness } from './bayn-readiness.mjs'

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
    series('bayn_execution_missing_cycle_alert_start_timestamp_seconds', Date.parse(sessionOpen) / 1000 + 122, {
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
    series('kube_pod_info', 1, { pod: 'bayn-execution-controller-1' }),
    ...manifests.map((row) =>
      series('container_memory_working_set_bytes', 4096, { image: (row.newName ?? row.name) + '@' + row.digest }),
    ),
  )
  const history = {
    sessionDate: sessionOpen.slice(0, 10),
    sessionOpenAt: sessionOpen,
    sessionCount: 10,
    symbolCount: 17,
  }
  const probe = { check: 'bayn-jev-rehearsal', status: 'PASS', revision, durationMs: 620 }
  const query = async (url) =>
    Response.json({
      status: 'success',
      data: {
        result: String(url).includes('bayn-jev-rehearsal')
          ? [{ values: [[String(BigInt(now - 60_000) * 1_000_000n), JSON.stringify(probe)]] }]
          : String(url).includes('loki')
            ? [
                {
                  stream: { pod: 'bayn-execution-controller-1' },
                  values: [['123', JSON.stringify({ annotations: history })]],
                },
              ]
            : metrics,
      },
    })
  return { now, manifests, revision, metrics, history, probe, query, scheduled: true }
}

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
