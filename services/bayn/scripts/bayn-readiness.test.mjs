import { expect, test } from 'bun:test'
import { readiness, readinessWithRetry, shadowEvidence } from './bayn-readiness.mjs'

const statusUrl = 'http://restate.restate.svc.cluster.local:8080/BaynJevRehearsal/daily/status'
const iso = (time) => new Date(time).toISOString()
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
  const stream = { pod: 'bayn-execution-controller-1' }
  const probe = {
    check: 'bayn-jev-rehearsal',
    revision,
    status: 'PASS',
    scheduledFor: iso(scheduled),
    startedAt: iso(scheduled + 10_000),
    completedAt: iso(scheduled + 10_620),
    durationMs: 620,
    usage: { model: 'jev-1.16.0', startedAt: iso(scheduled + 10_100), inputTokens: 300, outputTokens: 25 },
  }
  const rehearsal = {
    enabled: true,
    sourceRevision: revision,
    nextScheduledFor: iso(scheduled + 86_400_000),
    lastReceipt: probe,
  }
  const query = async (url) => {
    if (url === statusUrl) return Response.json(rehearsal)
    const result = String(url).includes('loki')
      ? [{ stream, values: [['123', JSON.stringify({ annotations: history })]] }]
      : metrics
    return Response.json({ status: 'success', data: { result } })
  }
  return {
    now,
    manifests,
    loadManifests: async () => manifests,
    revision,
    metrics,
    history,
    stream,
    probe,
    rehearsal,
    query,
    scheduled: true,
  }
}

test('only a weekday 08:40 Eastern receipt for this exchange session can pass scheduled verification', async () => {
  for (const open of ['2026-12-26T14:30:00Z', '2026-12-27T14:30:00Z', '2026-12-22T13:30:00Z', '2026-07-01T14:30:00Z']) {
    await expect(readiness(sample(open))).rejects.toThrow(/scheduled Jev/)
  }
  const wrongOpen = sample('2026-12-22T14:31:00Z')
  Object.assign(wrongOpen.rehearsal, sample().rehearsal)
  await expect(readiness(wrongOpen)).rejects.toThrow(/scheduled Jev rehearsal session/)
  const s = sample()
  s.probe.scheduledFor = '2026-12-22T13:40:00.001Z'
  await expect(readiness(s)).rejects.toThrow(/scheduled Jev/)
  await expect(readiness({ ...s, scheduled: false })).rejects.toThrow(/scheduled Jev/)
})

test('a fresh holiday rehearsal can verify manual transport while scheduled readiness stays closed', async () => {
  const now = Date.parse('2026-12-25T13:45:00Z')
  const s = sample('2026-12-28T14:30:00Z', now)
  const today = sample('2026-12-25T14:30:00Z')
  today.rehearsal.nextScheduledFor = '2026-12-28T13:40:00.000Z'
  Object.assign(s.rehearsal, today.rehearsal)
  expect(await readiness(s)).toEqual({ status: 'CLOSED', nextSession: '2026-12-28' })
  expect(await readiness({ ...s, scheduled: false })).toMatchObject({
    status: 'READY',
    providerTransport: { status: 'PASS', scheduled: false, scheduledFor: today.probe.scheduledFor },
  })
})

test('a Friday receipt must be rearmed for Monday across both DST transitions', async () => {
  for (const [open, next] of [
    ['2026-03-06T14:30:00Z', '2026-03-09T12:40:00.000Z'],
    ['2026-10-30T13:30:00Z', '2026-11-02T13:40:00.000Z'],
  ]) {
    const s = sample(open)
    s.rehearsal.nextScheduledFor = next
    expect((await readiness(s)).status).toBe('READY')
    s.rehearsal.nextScheduledFor = iso(Date.parse(next) + 86_400_000)
    await expect(readiness(s)).rejects.toThrow(/next Jev rehearsal/)
  }
})

test('workflow derives the rehearsal revision from the deployed build on both replicas', async () => {
  const s = { ...sample(), revision: undefined }
  expect((await readiness(s)).revision).toBe(revision)
  s.rehearsal.sourceRevision = 'c'.repeat(40)
  s.probe.revision = s.rehearsal.sourceRevision
  await expect(readiness(s)).rejects.toThrow(/Jev rehearsal worker/)
})

test('a disabled or mismatched rehearsal worker cannot attest a successful receipt', async () => {
  for (const patch of [
    { enabled: false },
    { enabled: 'true' },
    { sourceRevision: 'c'.repeat(40) },
    { sourceRevision: null },
    { lastReceipt: null },
    { nextScheduledFor: null },
    { nextScheduledFor: '2026-12-22T13:40:00.000Z' },
  ]) {
    const s = sample()
    Object.assign(s.rehearsal, patch)
    for (const scheduled of [true, false]) {
      await expect(readiness({ ...s, scheduled })).rejects.toThrow(/Jev rehearsal/)
    }
  }
})

test('rehearsal requires a timely start, exact duration and a causal provider request', async () => {
  for (const [delay, duration, valid] of [
    [0, 1, true],
    [119_999, 9_999, true],
    [-1, 620, false],
    [120_000, 620, false],
    [0, 0, false],
    [0, 10_000, false],
  ]) {
    const s = sample()
    const started = Date.parse(s.probe.scheduledFor) + delay
    Object.assign(s.probe, { startedAt: iso(started), completedAt: iso(started + duration), durationMs: duration })
    s.probe.usage.startedAt = iso(started)
    if (valid) expect((await readiness(s)).providerTransport.durationMs).toBe(duration)
    else await expect(readiness(s)).rejects.toThrow(/Jev rehearsal/)
  }
  for (const patch of [
    { startedAt: '2026-12-22T13:40:09.999Z' },
    { startedAt: '2026-12-22T13:40:10.621Z' },
    { model: 'unknown' },
    { inputTokens: 0 },
    { outputTokens: 1.5 },
  ]) {
    const s = sample()
    Object.assign(s.probe.usage, patch)
    await expect(readiness(s)).rejects.toThrow(/Jev rehearsal/)
  }
})

test('both checks reject future completion and manual verification expires at exactly 45 minutes', async () => {
  const open = '2026-12-22T14:30:00Z'
  const completed = Date.parse(sample(open).probe.completedAt)
  for (const scheduled of [true, false]) {
    await expect(readiness({ ...sample(open, completed - 1), scheduled })).rejects.toThrow(/Jev rehearsal/)
    expect((await readiness({ ...sample(open, completed), scheduled })).status).toBe('READY')
  }
  const expiry = completed + 45 * 60_000
  expect((await readiness({ ...sample(open, expiry - 1), scheduled: false })).status).toBe('READY')
  await expect(readiness({ ...sample(open, expiry), scheduled: false })).rejects.toThrow(/Jev rehearsal/)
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

test('a valid veto is acceptable, but malformed, failed and different-build receipts fail closed', async () => {
  for (const patch of [
    { check: 'manual' },
    { status: 'FAIL' },
    { status: 'MISSED' },
    { status: 'AMBIGUOUS' },
    { revision: 'c'.repeat(40) },
    { durationMs: 619 },
    { startedAt: null },
    { completedAt: '2026-12-22T13:40:10.620' },
    { usage: null },
  ]) {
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

test('only Xenon uses Loki and both preflight modes read only the daily Restate status', async () => {
  for (const scheduled of [true, false]) {
    const s = sample()
    const reads = []
    const query = async (url, options) => {
      reads.push({ url: new URL(String(url)), options })
      return s.query(url)
    }
    expect((await readiness({ ...s, scheduled, query })).status).toBe('READY')
    expect(reads).toHaveLength(3)
    const [metrics, history, rehearsal] = reads
    expect(metrics.url.searchParams.get('query')).not.toMatch(/bayn-jev-rehearsal|kube_(cron)?job_/)
    expect(history.url.pathname).toContain('loki')
    expect(history.url.searchParams.get('direction')).toBe('backward')
    expect(history.url.searchParams.get('query')).toContain(
      'pod=~"bayn-execution-controller-1|bayn-execution-controller-2"',
    )
    expect(history.url.searchParams.get('query')).toContain('Xenon history')
    expect(history.url.searchParams.get('query')).not.toMatch(/draining|bayn-jev-rehearsal/)
    expect(rehearsal.url.href).toBe(statusUrl)
    expect(rehearsal.options).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      redirect: 'error',
    })
    expect(rehearsal.options.signal).toBeInstanceOf(AbortSignal)
  }
})

test('an unavailable or malformed Restate response never falls back to logs or a provider call', async () => {
  for (const response of [
    new Response('unavailable', { status: 503 }),
    new Response('broken JSON'),
    Response.json(null),
  ]) {
    const s = sample()
    const urls = []
    const query = async (url) => {
      urls.push(url)
      return url === statusUrl ? response : s.query(url)
    }
    await expect(readiness({ ...s, query })).rejects.toMatchObject({
      evidence: { executionReadiness: 'PASS', providerTransport: { status: 'UNVERIFIED', scheduled: true } },
    })
    expect(urls).toHaveLength(3)
    expect(urls.at(-1)).toBe(statusUrl)
  }
})

test('schedule and strict dispatch use identical gates, with diagnostics isolated from preopen evidence', async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(new URL('../../../.github/workflows/bayn-premarket.yml', import.meta.url)).text(),
  )
  expect(workflow.on.schedule).toEqual([{ cron: '45 8 * * 1-5', timezone: 'America/New_York' }])
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(workflow.on.workflow_dispatch.inputs.mode).toMatchObject({
    type: 'choice',
    required: true,
    default: 'preopen',
    options: ['preopen', 'diagnostic'],
  })
  expect(workflow.env.BAYN_PREMARKET_MODE).toBe("${{ github.event_name == 'schedule' && 'preopen' || inputs.mode }}")
  expect(workflow.jobs.preflight.if).toBe("github.ref == 'refs/heads/main'")
  expect(workflow.jobs.preflight['timeout-minutes']).toBe(23)
  expect(workflow.jobs.replay['timeout-minutes']).toBe(20)
  for (const job of Object.values(workflow.jobs)) {
    expect(job.permissions).toBeUndefined()
    expect(job.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials']).toBe(false)
  }
  expect(workflow.jobs.replay.steps[0].with.ref).toBe('${{ needs.preflight.outputs.revision }}')
  expect(workflow.jobs.replay.if).toContain("github.event_name == 'workflow_dispatch' && inputs.mode == 'diagnostic'")
  expect(workflow.jobs.replay.if).toContain("needs.preflight.outputs.execution_readiness == 'PASS'")
  expect(workflow.jobs.replay.if).toContain("needs.preflight.outputs.provider_transport == 'UNVERIFIED'")
  const verifyRun = workflow.jobs.preflight.steps.find((step) => step.id === 'verify').run
  const match = verifyRun.match(
    /jq -ser --arg mode "\$BAYN_PREMARKET_MODE" --argjson code "\$status" '([\s\S]*?)' "\$RUNNER_TEMP\/status\.json"/,
  )
  expect(match).not.toBeNull()
  const jqExpr = match[1]
  const evalJq = (mode, statusJson, code = 0, copies = 1) => {
    const res = Bun.spawnSync(['jq', '-ser', '--arg', 'mode', mode, '--argjson', 'code', String(code), jqExpr], {
      stdin: new TextEncoder().encode((JSON.stringify(statusJson) + '\n').repeat(copies)),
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
  expect(evalJq('diagnostic', unverifiedManual)).toEqual({
    revision,
    session: '2026-12-28',
    execution_readiness: 'PASS',
    provider_transport: 'UNVERIFIED',
    failed: 'true',
  })
  for (const bad of [
    unverifiedManual,
    { ...unverifiedManual, providerTransport: { status: 'UNVERIFIED', scheduled: true } },
    { ...unverifiedManual, status: 'READY', providerTransport: { status: 'PASS', scheduled: false } },
    { status: 'CLOSED' },
    {},
  ])
    expect(evalJq('preopen', bad)).toEqual({ failed: 'true' })
  for (const mode of ['diagnostic', 'preopen']) {
    const ready = {
      status: 'READY',
      session: '2026-12-28',
      revision,
      executionReadiness: 'PASS',
      providerTransport: { status: 'PASS', scheduled: mode === 'preopen' },
    }
    expect(evalJq(mode, ready, 1)).toEqual({ failed: 'true' })
    expect(evalJq(mode, ready, 0, 2)).toEqual({ failed: 'true' })
    expect(evalJq(mode, ready, 0, 0)).toEqual({ failed: 'true' })
    expect(evalJq(mode, ready)).toEqual({
      revision,
      session: '2026-12-28',
      execution_readiness: 'PASS',
      provider_transport: 'PASS',
    })
    for (const patch of [{ executionReadiness: 'FAIL' }, { revision: 'untrusted' }, { session: '' }]) {
      expect(evalJq(mode, { ...ready, ...patch })).toEqual({ failed: 'true' })
      expect(evalJq(mode, { ...unverifiedManual, ...patch })).toEqual({ failed: 'true' })
    }
  }
  expect(evalJq('preopen', { status: 'CLOSED', nextSession: '2026-12-28' })).toEqual({ closed: 'true' })
})

test('the actual replay finish step enforces 09:25 New York in winter and summer', async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(new URL('../../../.github/workflows/bayn-premarket.yml', import.meta.url)).text(),
  )
  const replay = workflow.jobs.replay.steps.at(-1).run
  const gate = replay.slice(replay.indexOf('if [[ "$BAYN_PREMARKET_MODE"'))
  expect(gate).toContain('TZ=America/New_York date -d "$SESSION 09:25"')
  for (const deadline of ['2026-12-22T14:25:00Z', '2026-07-01T13:25:00Z']) {
    for (const delta of [-1, 0, 1]) {
      const result = Bun.spawnSync(
        [
          'bash',
          '-ec',
          `
        GITHUB_STEP_SUMMARY=$(mktemp)
        trap 'cat "$GITHUB_STEP_SUMMARY"; rm -f "$GITHUB_STEP_SUMMARY"' EXIT
        date() {
          if [[ "$1" == "+%s" ]]; then echo "$NOW"
          else command "${Bun.which('gdate') ?? 'date'}" "$@"
          fi
        }
        ${gate}`,
        ],
        {
          env: {
            ...process.env,
            BAYN_PREMARKET_MODE: 'preopen',
            SESSION: deadline.slice(0, 10),
            NOW: String(Date.parse(deadline) / 1000 + delta),
          },
        },
      )
      expect(result.exitCode).toBe(delta < 0 ? 0 : 1)
      expect(JSON.parse(result.stdout.toString())).toEqual({
        strategyEvidence: delta < 0 ? 'SIMULATED_REPLAY_PASS' : 'MISSED_PREOPEN_DEADLINE',
      })
      if (delta >= 0) expect(result.stderr.toString()).not.toContain('SIMULATED_REPLAY_PASS')
    }
  }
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
    if (String(url).includes('mimir')) {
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

  // The scheduled check retries the status read while the receipt is missing.
  let probeReads = 0
  const lateProbe = sample()
  const probeQuery = async (url) => {
    if (url === statusUrl) {
      probeReads += 1
      if (probeReads === 1) return Response.json({ ...lateProbe.rehearsal, lastReceipt: null })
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
  manual.rehearsal.lastReceipt = null
  let manualError
  try {
    await readinessWithRetry({
      ...manual,
      scheduled: false,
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
  expect(manualError?.evidence?.providerTransport).toEqual({ status: 'UNVERIFIED', scheduled: false })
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

test('morning reconnect retries reload both manifests and all observations until fresh evidence arrives', async () => {
  for (const recovery of ['2026-12-22T14:03:00Z', '2026-07-01T12:55:00Z']) {
    const recovered = Date.parse(recovery)
    const open = recovery.startsWith('2026-12') ? '2026-12-22T14:30:00Z' : '2026-07-01T13:30:00Z'
    let now = Date.parse(open) - 45 * 60_000
    const start = now
    let promotions = 0
    let observations = 0
    let receipts = 0
    const result = await readinessWithRetry({
      scheduled: true,
      clock: () => now,
      loadManifests: async () => {
        promotions++
        return manifests
      },
      sleep: async (delay) => {
        expect(delay).toBe(30_000)
        now += delay
      },
      query: async (url) => {
        const s = sample(open, now)
        if (url.includes('mimir')) observations++
        if (url === statusUrl) receipts++
        if (now < recovered - 60_000)
          s.metrics.find((r) => r.metric.__name__ === 'torghut_ws_readyz_status').value[1] = '0'
        else if (now < recovered)
          s.metrics.find((r) => r.metric.__name__ === 'torghut_ws_market_data_channel').value[1] = String(now - 180_001)
        return s.query(url)
      },
    })
    expect(result).toMatchObject({ status: 'READY', revision, providerTransport: { status: 'PASS', scheduled: true } })
    expect(now).toBe(recovered)
    expect(observations).toBe(1 + (recovered - start) / 30_000)
    expect(promotions).toBe(observations)
    expect(receipts).toBe(1)
  }
})

test('a changed Kargo proof, stale replay inputs or the morning cutoff prevent a retry from qualifying', async () => {
  const s = sample()
  const ws = s.metrics.find((r) => r.metric.__name__ === 'torghut_ws_readyz_status')
  ws.value[1] = '0'
  let promotions = 0
  await expect(
    readinessWithRetry({
      ...s,
      loadManifests: async () => (++promotions === 1 ? manifests : manifests.slice(0, 2)),
      sleep: async () => {
        ws.value[1] = '1'
      },
    }),
  ).rejects.toThrow(/torghut-ta/)
  expect(promotions).toBe(2)

  let now = Date.parse('2026-12-22T13:45:00Z')
  const open = '2026-12-22T14:30:00Z'
  const offline = async (url) => {
    const row = sample(open, now)
    row.metrics.find((r) => r.metric.__name__ === 'torghut_ws_readyz_status').value[1] = '0'
    return row.query(url)
  }
  await expect(
    readinessWithRetry({
      scheduled: true,
      loadManifests: async () => manifests,
      query: offline,
      clock: () => now,
      sleep: async (delay) => {
        now += delay
      },
    }),
  ).rejects.toThrow(/torghut_ws_readyz_status/)
  expect(iso(now)).toBe('2026-12-22T14:04:30.000Z')
  await expect(readinessWithRetry(sample(open, Date.parse('2026-12-22T13:44:59Z')))).rejects.toThrow(/08:45/)
})

test('the final evidence read cannot overrun the open deadline, quote age or projection age', async () => {
  for (const [initial, duration, reason] of [
    ['2026-12-22T14:24:59Z', 1_000, /deadline/],
    ['2026-12-22T13:45:00Z', 10, /IEX quote/],
    ['2026-12-22T13:45:00Z', 105_000, /projection/],
  ]) {
    let now = Date.parse(initial)
    const s = sample('2026-12-22T14:30:00Z', now)
    if (duration === 10)
      s.metrics.find((r) => r.metric.__name__ === 'torghut_ws_market_data_channel').value[1] = String(now - 180_000)
    const query = async (url) => {
      if (url === statusUrl) now += duration
      return s.query(url)
    }
    await expect(readiness({ ...s, now: undefined, clock: () => now, query })).rejects.toThrow(reason)
  }
})
