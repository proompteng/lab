import assert from 'node:assert/strict'

const registry = 'registry.ide-newton.ts.net/lab/'
const metricsUrl = 'http://observability-mimir-gateway.observability.svc/prometheus/api/v1/query'
const logsUrl = 'http://observability-loki-v3-gateway.observability.svc/loki/api/v1/query_range'
const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })
const required = ['up', 'bayn_execution_session_ready', 'bayn_broker_execution_eligible', 'bayn_reconciliation_exact']
const projection = 'bayn_runtime_projection_timestamp_seconds'
const submissionOpen = 'bayn_execution_session_submission_open_timestamp_seconds'
const metrics = [
  `{namespace="bayn",job="bayn",__name__=~"${[...required, projection, submissionOpen, 'bayn_build_info', 'bayn_authority_kill_active'].join('|')}"}`,
  'bayn_execution_session_condition{namespace="bayn",job="bayn",condition="preopen"}',
  'bayn_authority_effective{namespace="bayn",job="bayn",authority="execution"}',
  'torghut_ws_readyz_status{namespace="bayn",service="torghut-ws"}',
  'flink_jobmanager_job_uptime{namespace="torghut",job_name="torghut_technical_analysis_flink"}',
  'bayn:execution_worker_observed_ready_replicas{namespace="bayn",restate_deployment="bayn-execution-controller"}',
  'kube_pod_info{namespace="bayn",pod=~"bayn-execution-controller-.*"}',
  'container_memory_working_set_bytes{namespace=~"torghut|bayn",pod=~"torghut-ta-.*|torghut-ws-.*|bayn-execution-controller-.*",image=~".*/lab/(bayn|torghut-ws|torghut-ta)@sha256:.*"}',
].join(' or ')

async function read(query, url, params) {
  const res = await query(`${url}?${new URLSearchParams(params)}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { 'X-Scope-OrgID': 'anonymous' },
    redirect: 'error',
  })
  assert(res.ok, `${url} failed with HTTP ${res.status}`)
  const payload = await res.json()
  assert(payload.status === 'success' && !payload.warnings?.length, `incomplete evidence from ${url}`)
  return payload.data.result
}

export async function readiness({ manifests, revision, now = Date.now(), scheduled = false, query = fetch }) {
  const rows = await read(query, metricsUrl, { query: metrics })
  const series = (name) => rows.filter((row) => row.metric.__name__ === name)
  const instances = series('up').map((row) => row.metric.instance)
  assert.equal(new Set(instances).size, 2, 'missing BAYN replicas')
  const value = (name) => {
    const samples = series(name)
    const values = new Set(samples.map((row) => Number(row.value[1])))
    assert(
      samples.length === instances.length &&
        instances.every((instance) => samples.some((row) => row.metric.instance === instance)) &&
        values.size === 1,
      `missing or conflicting ${name}`,
    )
    return Number(samples[0].value[1])
  }
  for (const name of [...required, 'bayn_execution_session_condition', 'bayn_authority_effective', 'bayn_build_info']) {
    assert.equal(value(name), 1, name)
  }
  assert.equal(value('bayn_authority_kill_active'), 0, 'kill active')
  const fresh = series(projection).filter((row) => Math.abs(now - Number(row.value[1]) * 1000) < 120_000)
  assert(
    instances.every((instance) => fresh.some((row) => row.metric.instance === instance)),
    'stale BAYN projection',
  )
  const open = value(submissionOpen) * 1000
  assert(open > now, 'missing or expired exchange session')
  const session = ny.format(open)
  if (scheduled && session !== ny.format(now)) return { status: 'CLOSED', nextSession: session }
  const expected = {}
  const images = series('container_memory_working_set_bytes').map((row) => row.metric)
  const workers = new Set(series('kube_pod_info').map((row) => row.metric.pod))
  const pods = new Set()
  for (const name of ['bayn', 'torghut-ws', 'torghut-ta']) {
    const image = registry + name
    const declared = manifests.filter((entry) => (entry.newName ?? entry.name) === image)
    const live = images.filter((actual) => actual.image.startsWith(image + '@'))
    assert(declared.length === 1 && /^sha256:[a-f0-9]{64}$/.test(declared[0].digest), `invalid Kargo image for ${name}`)
    expected[name] = declared[0].digest
    const target = image + '@' + expected[name]
    if (name === 'bayn') {
      // Restate keeps the previous ReplicaSet alive while its invocations drain.
      for (const row of live) if (row.image === target && workers.has(row.pod)) pods.add(row.pod)
      const ready = series('bayn:execution_worker_observed_ready_replicas')
      assert(pods.size === 2 && ready.length === 1 && Number(ready[0].value[1]) === 2, 'missing current BAYN workers')
      continue
    }
    assert(live.length && live.every((actual) => actual.image === target), `deployed ${name} image differs from Kargo`)
  }
  const builds = series('bayn_build_info').map((row) => row.metric)
  const source = revision ?? builds[0].source_revision
  assert(
    /^[a-f0-9]{40}$/.test(source) &&
      builds.every(
        (build) =>
          build.verification === 'embedded' && build.source_revision === source && build.image_digest === expected.bayn,
      ),
    'stale BAYN revision',
  )
  for (const name of ['torghut_ws_readyz_status', 'flink_jobmanager_job_uptime']) {
    const samples = series(name)
    assert(samples.length && samples.every((row) => Number(row.value[1]) > 0), name)
  }
  const streams = await read(query, logsUrl, {
    query: `{namespace="bayn",pod=~"bayn-execution-controller-.*"} |~ "Xenon history (prewarmed|refreshed)" |= "${session}"`,
    since: '120h',
    limit: '100',
  })
  const warm = streams
    .filter(({ stream }) => pods.has(stream.pod))
    .flatMap(({ values }) => values.map(([, line]) => JSON.parse(line).annotations))
    .find(
      (a) =>
        a?.sessionDate === session &&
        Date.parse(a.sessionOpenAt) === open &&
        a.sessionCount === 10 &&
        a.symbolCount === 17,
    )
  assert(warm, `missing complete history for ${session}`)
  const probes = await read(query, logsUrl, {
    query: '{namespace="bayn",pod=~"bayn-jev-rehearsal-.*"} |= "bayn-jev-rehearsal"',
    since: '45m',
    limit: '1',
    direction: 'backward',
  })
  const latest = probes[0]?.values[0]
  assert(latest, 'missing Jev rehearsal')
  const jev = JSON.parse(latest[1])
  const age = now - Number(latest[0]) / 1e6
  assert(
    age >= 0 &&
      age < 45 * 60_000 &&
      jev.check === 'bayn-jev-rehearsal' &&
      jev.revision === source &&
      jev.status === 'PASS' &&
      Number.isFinite(jev.durationMs) &&
      jev.durationMs > 0 &&
      jev.durationMs < 10_000,
    'stale or failed Jev rehearsal',
  )
  if (scheduled) assert(now < Date.parse(warm.sessionOpenAt) - 300_000, 'missed the 09:25 readiness deadline')
  return {
    status: 'READY',
    session,
    revision: source,
    images: expected,
    jevDurationMs: jev.durationMs,
    historySymbolDays: warm.symbolCount * warm.sessionCount,
  }
}

if (import.meta.main) {
  try {
    const paths = process.argv.slice(2, 4)
    const manifests = (
      await Promise.all(paths.map(async (path) => Bun.YAML.parse(await Bun.file(path).text()).images))
    ).flat()
    console.log(
      JSON.stringify(
        await readiness({
          manifests,
          revision: process.argv[4],
          scheduled: process.env.GITHUB_EVENT_NAME === 'schedule',
        }),
      ),
    )
  } catch (error) {
    console.error(JSON.stringify({ status: 'UNVERIFIED', reason: error.message }))
    process.exitCode = 1
  }
}
