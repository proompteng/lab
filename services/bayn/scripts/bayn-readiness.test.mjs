import { expect, test } from 'bun:test'
import { readiness, readinessWithRetry, shadowEvidence } from './bayn-readiness.mjs'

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
    series('torghut_ws_readyz_status', 1, { instance: 'ws' }),
    series('torghut_ws_market_data_channel', now - 15_000, {
      instance: 'ws',
      feed: 'iex',
      channel: 'quotes',
      field: 'latest_kafka_success_at_ms',
    }),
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

function completedShadows(session, open, minutes) {
  const close = open + minutes * 60_000
  const at = close + 60_000
  return {
    results: { session, openMs: open, minutes, complete: true, comparison: { at, matched: 0, eligible: 0 } },
    v4Receipt: {
      date: session,
      openAt: new Date(open).toISOString(),
      minutes,
      closeAt: new Date(close).toISOString(),
      auditedAt: new Date(at).toISOString(),
      evaluationComplete: true,
      auditComplete: true,
      warmedUpBeforeOpen: true,
    },
  }
}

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
  const { v4Receipt, results } = completedShadows(session, open, 390)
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

test('a delayed evening check audits its original session after New York midnight', async () => {
  const s = shadows()
  const now = Date.parse('2026-12-23T07:46:13Z')
  const nextOpen = '2026-12-23T14:30:00Z'
  const next = Date.parse(nextOpen)
  Object.assign(s.v4, { session: '2026-12-23', openAt: nextOpen, nextTickAt: nextOpen })
  Object.assign(s.intraday, { day: { session: '2026-12-23', openMs: next }, next })
  const query = (url) => {
    if (url.includes('mimir') && Number(new URL(url).searchParams.get('time')) * 1000 > s.open)
      return sample(nextOpen).query(url)
    return s.query(url)
  }
  const workflow = Bun.YAML.parse(
    await Bun.file(new URL('../../../.github/workflows/bayn-shadow-evidence.yml', import.meta.url)).text(),
  )
  const [morning, evening] = workflow.on.schedule
  const check = (schedule) => shadowEvidence({ now, query, schedule })
  const current = { status: 'PASS', session: '2026-12-23', v4: 'NOT_DUE', intraday: 'NOT_DUE' }
  expect(await check()).toEqual(current)
  expect(await check(morning.cron)).toEqual(current)
  expect(await check(evening.cron)).toEqual({
    status: 'PASS',
    session: '2026-12-22',
    v4: 'COMPLETE',
    intraday: 'COMPLETE',
  })
  s.v4Receipt.evaluationComplete = false
  s.intraday.latest = null
  expect(await check(evening.cron)).toEqual({
    status: 'WARNING',
    session: '2026-12-22',
    v4: 'INCOMPLETE',
    intraday: 'STALE_RECEIPT',
  })
})

test.each([
  ['2026-03-10T00:34:59Z', '2026-03-06'],
  ['2026-03-10T00:35:00Z', '2026-03-09'],
  ['2026-11-03T01:34:59Z', '2026-10-30'],
  ['2026-11-03T01:35:00Z', '2026-11-02'],
])('evening selects the latest weekday slot across the New York clock change at %s', async (at, session) => {
  const query = async () => Response.error()
  const evidence = await shadowEvidence({ now: Date.parse(at), schedule: '35 20 * * 1-5', query })
  expect(evidence).toMatchObject({ status: 'WARNING', session })
})

test('post-close evidence must match the broker open, session length and audit window', async () => {
  const s = shadows()
  s.now = s.open + 11 * 3_600_000
  s.results.openMs += 60_000
  s.v4Receipt.closeAt = new Date(s.open + 120 * 60_000).toISOString()
  expect(await shadowEvidence(s)).toMatchObject({ v4: 'INCOMPLETE', intraday: 'INCOMPLETE' })
  s.results.openMs = s.open
  s.results.minutes = 0
  s.v4Receipt.minutes = 120
  expect(await shadowEvidence(s)).toMatchObject({ v4: 'INCOMPLETE', intraday: 'INCOMPLETE' })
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

test('late scheduled run cannot falsely report CLOSED after a trading session already opened', async () => {
  const makeQuery = (base, anchoredRows) => async (url) => {
    const parsed = new URL(String(url))
    if (parsed.pathname.includes('/prometheus/') && parsed.searchParams.has('time')) {
      return Response.json({ status: 'success', data: { result: anchoredRows } })
    }
    return base.query(url)
  }
  const makeAnchor = (openIso, nowMs) =>
    ['a', 'b'].map((instance) => ({
      metric: { __name__: 'bayn_execution_session_submission_open_timestamp_seconds', instance },
      value: [nowMs / 1000, String(Date.parse(openIso) / 1000)],
    }))

  const dec24Now = Date.parse('2026-12-24T19:41:07Z')
  const missed = sample('2026-12-28T14:30:00Z', dec24Now)
  await expect(
    readiness({ ...missed, query: makeQuery(missed, makeAnchor('2026-12-24T14:30:00Z', dec24Now)) }),
  ).rejects.toThrow(/missed exchange session 2026-12-24/)

  const dec25Now = Date.parse('2026-12-25T19:59:38Z')
  const holiday = sample('2026-12-28T14:30:00Z', dec25Now)
  expect(
    await readiness({ ...holiday, query: makeQuery(holiday, makeAnchor('2026-12-28T14:30:00Z', dec25Now)) }),
  ).toMatchObject({ status: 'CLOSED', nextSession: '2026-12-28' })

  await expect(
    readiness({ ...holiday, query: makeQuery(holiday, makeAnchor('2026-12-29T14:30:00Z', dec25Now)) }),
  ).rejects.toThrow(/conflicting next session/)
  await expect(readiness({ ...missed, query: makeQuery(missed, []) })).rejects.toThrow(/cannot confirm closed/)
  await expect(
    readiness({ ...missed, query: makeQuery(missed, makeAnchor('2026-12-24T14:30:00Z', dec24Now).slice(0, 1)) }),
  ).rejects.toThrow(/cannot confirm closed/)
})

test('Xenon history and scheduled Jev Loki queries scope to exact pod names', async () => {
  const s = sample()
  const urls = []
  const query = async (url) => {
    urls.push(new URL(String(url)))
    return s.query(url)
  }
  expect((await readiness({ ...s, query })).status).toBe('READY')
  const xenonUrl = urls.find((u) => u.pathname.includes('loki') && u.searchParams.get('query')?.includes('Xenon'))
  expect(xenonUrl?.searchParams.get('direction')).toBe('backward')
  expect(xenonUrl?.searchParams.get('query')).toContain(
    'pod=~"bayn-execution-controller-1|bayn-execution-controller-2"',
  )
  expect(xenonUrl?.searchParams.get('query')).not.toContain('draining')
  const jevUrl = urls.find(
    (u) => u.pathname.includes('loki') && u.searchParams.get('query')?.includes('bayn-jev-rehearsal'),
  )
  expect(jevUrl?.searchParams.get('query')).toContain(`pod="${s.receipt.pod}"`)
})

test('premarket workflow enables manual replay only for passed execution on a trusted revision', async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(new URL('../../../.github/workflows/bayn-premarket.yml', import.meta.url)).text(),
  )
  expect(workflow.on.schedule).toEqual([{ cron: '45 8 * * 1-5', timezone: 'America/New_York' }])
  expect(workflow.jobs.replay.if).toContain("github.event_name == 'workflow_dispatch'")
  expect(workflow.jobs.replay.if).toContain("needs.preflight.outputs.execution_readiness == 'PASS'")
  expect(workflow.jobs.replay.if).toContain("needs.preflight.outputs.provider_transport == 'UNVERIFIED'")
  const verifyRun = workflow.jobs.preflight.steps.find((step) => step.id === 'verify').run
  const match = verifyRun.match(/jq -r --arg event "\$GITHUB_EVENT_NAME" '([\s\S]*?)' "\$RUNNER_TEMP\/status\.json"/)
  expect(match).not.toBeNull()
  const jqExpr = match[1]
  const evalJq = (event, statusJson) => {
    const res = Bun.spawnSync(['jq', '-r', '--arg', 'event', event, jqExpr], {
      stdin: new TextEncoder().encode(JSON.stringify(statusJson)),
    })
    expect(res.exitCode).toBe(0)
    return Object.fromEntries(
      res.stdout
        .toString()
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const i = line.indexOf('=')
          return [line.slice(0, i), line.slice(i + 1)]
        }),
    )
  }

  const unverifiedManual = {
    status: 'UNVERIFIED',
    session: '2026-12-28',
    revision,
    executionReadiness: 'PASS',
    historySymbolDays: 170,
    providerTransport: { status: 'UNVERIFIED', scheduled: false },
    reason: 'missing Jev rehearsal',
  }
  expect(evalJq('workflow_dispatch', unverifiedManual)).toEqual({
    revision,
    session: '2026-12-28',
    execution_readiness: 'PASS',
    provider_transport: 'UNVERIFIED',
  })
  expect(evalJq('schedule', unverifiedManual)).toEqual({
    revision: '',
    session: '',
    execution_readiness: '',
    provider_transport: '',
  })
  expect(
    evalJq('schedule', { ...unverifiedManual, providerTransport: { status: 'UNVERIFIED', scheduled: true } }),
  ).toEqual({
    revision: '',
    session: '',
    execution_readiness: '',
    provider_transport: '',
  })
  expect(evalJq('workflow_dispatch', { ...unverifiedManual, executionReadiness: 'FAIL' })).toEqual({
    revision: '',
    session: '',
    execution_readiness: '',
    provider_transport: '',
  })
  expect(evalJq('workflow_dispatch', { ...unverifiedManual, revision: 'untrusted' })).toEqual({
    revision: '',
    session: '',
    execution_readiness: '',
    provider_transport: '',
  })

  const ready = {
    status: 'READY',
    session: '2026-12-28',
    revision,
    executionReadiness: 'PASS',
    providerTransport: { status: 'PASS', scheduled: true },
  }
  for (const event of ['schedule', 'workflow_dispatch']) {
    expect(evalJq(event, ready)).toEqual({
      revision,
      session: '2026-12-28',
      execution_readiness: 'PASS',
      provider_transport: 'PASS',
    })
  }
  expect(evalJq('schedule', { status: 'CLOSED', nextSession: '2026-12-28' })).toEqual({
    revision: '',
    session: '',
    execution_readiness: '',
    provider_transport: '',
  })
})

test('shadow evidence accepts complete early-close rollovers and rejects unverified ones', async () => {
  const open = Date.parse('2026-12-24T14:30:00Z')
  const session = '2026-12-24'
  const hash = 'a'.repeat(64)
  const v4 = {
    fault: null,
    session: '2026-12-28',
    openAt: '2026-12-28T14:30:00.000Z',
    nextTickAt: '2026-12-28T14:10:00.000Z',
    warmedUpBeforeOpen: false,
    baselineHash: null,
    latestReceipt: { date: session, auditComplete: true },
  }
  const intraday = {
    fault: null,
    day: { session: '2026-12-28', openMs: Date.parse('2026-12-28T14:30:00Z') },
    next: Date.parse('2026-12-28T14:15:00Z'),
    historyHash: null,
    latest: session,
  }
  const { v4Receipt, results } = completedShadows(session, open, 210)
  const makeQuery = () => async (url) => {
    if (url.includes('mimir')) {
      return Response.json({
        status: 'success',
        data: {
          result: ['a', 'b'].map((instance) => ({
            metric: { __name__: 'bayn_execution_session_submission_open_timestamp_seconds', instance },
            value: [open / 1000, String(open / 1000)],
          })),
        },
      })
    }
    if (url.endsWith('/dayReceipt')) return Response.json(v4Receipt)
    if (url.includes('BaynV4Shadow')) return Response.json(v4)
    if (url.endsWith('/results')) return Response.json(results)
    return Response.json(intraday)
  }

  for (const now of [open, open + 210 * 60_000]) {
    expect(await shadowEvidence({ now, query: makeQuery() })).toMatchObject({
      status: 'WARNING',
      v4: 'INCOMPLETE',
      intraday: 'INCOMPLETE',
    })
  }
  const afterEarlyClose = Date.parse('2026-12-24T19:41:08Z')
  expect(await shadowEvidence({ now: afterEarlyClose, query: makeQuery() })).toEqual({
    status: 'PASS',
    session,
    v4: 'COMPLETE',
    intraday: 'COMPLETE',
  })

  v4Receipt.evaluationComplete = false
  expect(await shadowEvidence({ now: afterEarlyClose, query: makeQuery() })).toMatchObject({
    status: 'WARNING',
    v4: 'INCOMPLETE',
    intraday: 'COMPLETE',
  })

  v4Receipt.evaluationComplete = true
  v4.latestReceipt.date = '2026-12-23'
  expect(await shadowEvidence({ now: afterEarlyClose, query: makeQuery() })).toMatchObject({
    status: 'WARNING',
    v4: 'STALE_SESSION',
    intraday: 'COMPLETE',
  })

  v4.latestReceipt.date = session
  v4.baselineHash = hash
  expect(await shadowEvidence({ now: open - 5 * 60_000, query: makeQuery() })).toMatchObject({
    status: 'WARNING',
    v4: 'STALE_SESSION',
    intraday: 'STALE_SESSION',
  })
})

test('strict readyz=1 and finite Flink uptime reject NaN, non-1 values, and missing channels', async () => {
  for (const badValue of ['0', 'NaN', 'Infinity', '2', '']) {
    const s = sample()
    const ws = s.metrics.find((row) => row.metric.__name__ === 'torghut_ws_readyz_status')
    ws.value[1] = badValue
    // Even if partial gate/channel series look healthy (no quotes ever, missing US channels, stale Kafka), reject.
    s.metrics.push(
      {
        metric: { __name__: 'torghut_ws_readyz_gate_status', gate: 'alpaca_ws' },
        value: [s.now / 1000, '1'],
      },
      {
        metric: { __name__: 'torghut_ws_readyz_gate_status', gate: 'kafka' },
        value: [s.now / 1000, '1'],
      },
      {
        metric: { __name__: 'torghut_ws_readyz_gate_status', gate: 'trade_updates' },
        value: [s.now / 1000, '1'],
      },
      {
        metric: { __name__: 'torghut_ws_market_data_channel', feed: 'iex', channel: 'bars', field: 'ready' },
        value: [s.now / 1000, '1'],
      },
    )
    await expect(readiness(s)).rejects.toThrow(/torghut_ws_readyz_status/)
  }

  const missingWs = sample()
  missingWs.metrics.splice(
    missingWs.metrics.findIndex((row) => row.metric.__name__ === 'torghut_ws_readyz_status'),
    1,
  )
  await expect(readiness(missingWs)).rejects.toThrow(/torghut_ws_readyz_status/)

  for (const badUptime of ['NaN', 'Infinity', '0']) {
    const s = sample()
    s.metrics.find((row) => row.metric.__name__ === 'flink_jobmanager_job_uptime').value[1] = badUptime
    await expect(readiness(s)).rejects.toThrow(/flink_jobmanager_job_uptime/)
  }
})

test('the scheduled check needs a fresh primary IEX quote from the ready instance even after a reconnect', async () => {
  const fixture = () => {
    const s = sample()
    const quote = s.metrics.find((row) => row.metric.__name__ === 'torghut_ws_market_data_channel')
    return { s, quote }
  }
  for (const age of [180_001, -1, Infinity, NaN]) {
    const { s, quote } = fixture()
    quote.value[1] = String(s.now - age)
    await expect(readiness(s)).rejects.toThrow(/IEX quote/)
  }
  const { s, quote } = fixture()
  quote.value[1] = String(s.now - 180_000)
  expect(await readiness(s)).toMatchObject({ status: 'READY' })
  s.metrics.push(structuredClone(quote))
  await expect(readiness(s)).rejects.toThrow(/IEX quote/)
  s.metrics.pop()
  quote.metric.instance = 'old'
  await expect(readiness(s)).rejects.toThrow(/IEX quote/)
  s.metrics.splice(s.metrics.indexOf(quote), 1)
  await expect(readiness(s)).rejects.toThrow(/IEX quote/)
  expect(await readiness({ ...s, scheduled: false })).toMatchObject({ status: 'READY' })
  const delays = []
  const result = await readinessWithRetry({
    ...s,
    sleep: async (ms) => {
      delays.push(ms)
      quote.metric.instance = 'ws'
      quote.value[1] = String(s.now)
      s.metrics.push(quote)
    },
  })
  expect(result).toMatchObject({ status: 'READY' })
  expect(delays).toEqual([15_000])
})

test('readinessWithRetry retries bounded transient flaps without relaxing strict checks or deadlines', async () => {
  const sleepCalls = []
  const sleep = async (ms) => {
    sleepCalls.push(ms)
  }

  // Real torghut_ws_readyz_status flap recovers on attempt 3 with strict readyz=1.
  let attempt = 0
  const flap = sample()
  const flapQuery = async (url) => {
    if (!String(url).includes('loki')) {
      attempt += 1
      flap.metrics.find((row) => row.metric.__name__ === 'torghut_ws_readyz_status').value[1] = attempt < 3 ? '0' : '1'
    }
    return flap.query(url)
  }
  const flapResult = await readinessWithRetry({ ...flap, query: flapQuery, attempts: 4, delayMs: 100, sleep })
  expect(flapResult).toMatchObject({ status: 'READY' })
  expect(attempt).toBe(3)
  expect(sleepCalls).toEqual([100, 100])

  // Persistent readyz=0 and NaN fail after all bounded attempts.
  for (const bad of ['0', 'NaN']) {
    const sleeps = []
    const s = sample()
    s.metrics.find((row) => row.metric.__name__ === 'torghut_ws_readyz_status').value[1] = bad
    await expect(
      readinessWithRetry({
        ...s,
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      }),
    ).rejects.toThrow(/torghut_ws_readyz_status/)
    expect(sleeps).toEqual([50, 50])
  }

  // Scheduled probe still finishing/scraping at 08:45 retries and passes once receipt lands.
  let probeReads = 0
  const lateProbe = sample()
  const probeQuery = async (url) => {
    if (String(url).includes('loki') && String(url).includes('bayn-jev-rehearsal')) {
      probeReads += 1
      if (probeReads === 1) return Response.json({ status: 'success', data: { result: [] } })
    }
    return lateProbe.query(url)
  }
  const probeSleeps = []
  expect(
    await readinessWithRetry({
      ...lateProbe,
      query: probeQuery,
      attempts: 3,
      delayMs: 25,
      sleep: async (ms) => {
        probeSleeps.push(ms)
      },
    }),
  ).toMatchObject({ status: 'READY' })
  expect(probeReads).toBe(2)
  expect(probeSleeps).toEqual([25])

  // Manual missing Jev rehearsal fails immediately without retrying and preserves executionReadiness.
  const manual = sample()
  const manualSleeps = []
  const manualQuery = async (url) => {
    if (String(url).includes('loki') && String(url).includes('bayn-jev-rehearsal')) {
      return Response.json({ status: 'success', data: { result: [] } })
    }
    return manual.query(url)
  }
  let manualError
  try {
    await readinessWithRetry({
      ...manual,
      scheduled: false,
      query: manualQuery,
      attempts: 4,
      delayMs: 25,
      sleep: async (ms) => {
        manualSleeps.push(ms)
      },
    })
  } catch (error) {
    manualError = error
  }
  expect(manualError?.message).toBe('missing Jev rehearsal')
  expect(manualError?.evidence?.executionReadiness).toBe('PASS')
  expect(manualSleeps).toEqual([])

  // Permanent failure (stale revision) fails immediately without retrying.
  const permSleeps = []
  await expect(
    readinessWithRetry({
      ...sample(),
      revision: 'c'.repeat(40),
      attempts: 4,
      delayMs: 25,
      sleep: async (ms) => {
        permSleeps.push(ms)
      },
    }),
  ).rejects.toThrow(/revision/)
  expect(permSleeps).toEqual([])

  // Advancing clock past the 09:25 ET deadline fails immediately without further retries.
  const baseOpen = '2026-12-22T14:30:00Z'
  const clocks = [Date.parse('2026-12-22T14:24:50Z'), Date.parse('2026-12-22T14:25:01Z')]
  let clockIdx = 0
  const deadlineSample = sample(baseOpen, clocks[0])
  deadlineSample.metrics.find((row) => row.metric.__name__ === 'torghut_ws_readyz_status').value[1] = '0'
  // Update sample timestamps to match the second clock so projection stays fresh on retry.
  const deadlineQuery = async (url) => {
    const currentNow = clocks[Math.min(Math.max(0, clockIdx - 1), clocks.length - 1)]
    for (const row of deadlineSample.metrics) {
      if (row.metric.__name__ === 'bayn_runtime_projection_timestamp_seconds') {
        row.value[1] = String(currentNow / 1000 - 15)
      }
    }
    return deadlineSample.query(url)
  }
  const deadlineSleeps = []
  await expect(
    readinessWithRetry({
      ...deadlineSample,
      query: deadlineQuery,
      now: undefined,
      clock: () => clocks[Math.min(clockIdx++, clocks.length - 1)],
      attempts: 4,
      delayMs: 25,
      sleep: async (ms) => {
        deadlineSleeps.push(ms)
      },
    }),
  ).rejects.toThrow(/deadline/)
  expect(deadlineSleeps).toEqual([25])
})
