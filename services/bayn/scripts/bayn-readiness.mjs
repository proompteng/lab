import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const registry = 'registry.ide-newton.ts.net/lab/'
const metricsUrl = 'http://observability-mimir-gateway.observability.svc/prometheus/api/v1/query'
const logsUrl = 'http://observability-loki-v3-gateway.observability.svc/loki/api/v1/query_range'
const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })
const nyClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' })
const required = ['up', 'bayn_execution_session_ready', 'bayn_broker_execution_eligible', 'bayn_reconciliation_exact']
const projection = 'bayn_runtime_projection_timestamp_seconds'
const submissionOpen = 'bayn_execution_session_submission_open_timestamp_seconds'
const metrics = [
  `{namespace="bayn",job="bayn",__name__=~"${[...required, projection, submissionOpen, 'bayn_build_info', 'bayn_authority_kill_active'].join('|')}"}`,
  'bayn_execution_session_condition{namespace="bayn",job="bayn",condition="preopen"}',
  'bayn_authority_effective{namespace="bayn",job="bayn",authority="execution"}',
  'torghut_ws_readyz_status{namespace="bayn",service="torghut-ws"}',
  'torghut_ws_market_data_channel{namespace="bayn",service="torghut-ws",feed="iex",channel="quotes",field="latest_kafka_success_at_ms"}',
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

function parseJson(line) {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

async function readSessionOpenAt(query, timeMs) {
  const rows = await read(query, metricsUrl, {
    query: `${submissionOpen}{namespace="bayn",job="bayn"}`,
    time: timeMs / 1000,
  })
  const openings = rows.filter((row) => row.metric.__name__ === submissionOpen)
  const open = Number(openings[0]?.value[1]) * 1000
  if (
    !Number.isFinite(open) ||
    open <= 0 ||
    new Set(openings.map((row) => row.metric.instance)).size !== 2 ||
    !openings.every((row) => Number(row.value[1]) * 1000 === open)
  ) {
    return null
  }
  return open
}

class FeedPending extends Error {}

export async function readiness({
  manifests,
  revision,
  now: fixed,
  clock = Date.now,
  scheduled = false,
  query = fetch,
}) {
  const rows = await read(query, metricsUrl, { query: metrics })
  const now = fixed ?? clock()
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
  const checkProjection = (at) => {
    const fresh = series(projection).filter((row) => {
      const age = at - Number(row.value[1]) * 1000
      return age >= 0 && age < 120_000
    })
    assert(
      instances.every((instance) => fresh.some((row) => row.metric.instance === instance)),
      'stale BAYN projection',
    )
  }
  checkProjection(now)
  const open = value(submissionOpen) * 1000
  assert(open > now, 'missing or expired exchange session')
  const session = ny.format(open)
  const today = ny.format(now)
  if (scheduled && session !== today) {
    const preopenAnchor = Date.parse(today + 'T13:15:00Z')
    if (now > preopenAnchor) {
      const anchored = await readSessionOpenAt(query, preopenAnchor)
      assert(anchored !== null, `cannot confirm closed exchange session for ${today}`)
      assert(ny.format(anchored) > today, `missed exchange session ${today}`)
      assert(anchored === open, 'conflicting next session')
    }
    return { status: 'CLOSED', nextSession: session }
  }
  if (scheduled) assert(now < open - 300_000, 'missed the 09:25 readiness deadline')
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
  const flinkUptime = series('flink_jobmanager_job_uptime')
  assert(
    flinkUptime.length && flinkUptime.every((row) => Number.isFinite(Number(row.value[1])) && Number(row.value[1]) > 0),
    'flink_jobmanager_job_uptime',
  )
  const wsReady = series('torghut_ws_readyz_status')
  if (wsReady.length === 1 && wsReady[0].metric.instance && wsReady[0].value[1] === '0')
    throw new FeedPending('torghut_ws_readyz_status')
  assert(wsReady.length && wsReady.every((row) => Number(row.value[1]) === 1), 'torghut_ws_readyz_status')
  const checkQuote = (at) => {
    if (!scheduled) return
    // A reconnect can precede the first new primary quote reaching Kafka.
    const quotes = series('torghut_ws_market_data_channel')
    const delivered = Number(quotes[0]?.value[1])
    assert(
      wsReady.length === 1 &&
        quotes.length === 1 &&
        quotes[0].metric.instance &&
        quotes[0].metric.instance === wsReady[0].metric.instance &&
        Number.isSafeInteger(delivered) &&
        delivered <= at,
      'missing or stale IEX quote',
    )
    if (at - delivered > 180_000) throw new FeedPending('missing or stale IEX quote')
  }
  checkQuote(now)
  const podFilter = [...pods].toSorted().join('|')
  const streams = await read(query, logsUrl, {
    query: `{namespace="bayn",pod=~"${podFilter}"} |~ "Xenon history (prewarmed|refreshed)" |= "${session}"`,
    since: '120h',
    limit: '100',
    direction: 'backward',
  })
  const warm = streams
    .filter(({ stream }) => pods.has(stream.pod))
    .flatMap(({ values }) => values.map(([, line]) => parseJson(line)?.annotations))
    .find(
      (a) =>
        a?.sessionDate === session &&
        Date.parse(a.sessionOpenAt) === open &&
        a.sessionCount === 10 &&
        a.symbolCount === 17,
    )
  assert(warm, `missing complete history for ${session}`)
  const execution = {
    session,
    revision: source,
    images: expected,
    executionReadiness: 'PASS',
    historySymbolDays: warm.symbolCount * warm.sessionCount,
  }
  let providerTransport
  try {
    providerTransport = await verifyRehearsal({ open, scheduled, query, source, now })
  } catch (error) {
    throw Object.assign(error, { evidence: { ...execution, providerTransport: { status: 'UNVERIFIED', scheduled } } })
  }
  // The history and receipt reads consume time. Bind the proof to completion as well as observation.
  const finished = fixed ?? clock()
  if (scheduled) assert(finished < open - 300_000, 'missed the 09:25 readiness deadline')
  checkProjection(finished)
  checkQuote(finished)
  assert(finished - Date.parse(providerTransport.completedAt) < 45 * 60_000, 'stale Jev rehearsal')
  return { status: 'READY', ...execution, providerTransport }
}

const isRetryableReadinessError = (error, scheduled) => {
  const message = error?.message ?? ''
  return (
    message === 'torghut_ws_readyz_status' ||
    message === 'missing or stale IEX quote' ||
    message === 'stale BAYN projection' ||
    (scheduled && message === 'missing Jev rehearsal') ||
    /failed with HTTP 5\d\d|incomplete evidence from|fetch failed/i.test(message) ||
    error?.name === 'TimeoutError' ||
    error?.name === 'AbortError'
  )
}

export async function readinessWithRetry({
  attempts,
  delayMs,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  clock = Date.now,
  loadManifests = promotedImages,
  ...options
}) {
  assert(attempts === undefined || (Number.isInteger(attempts) && attempts >= 1), 'invalid retry attempts')
  for (let attempt = 1; ; attempt++) {
    try {
      // Refresh both Kargo branches and all runtime evidence together on every attempt.
      const manifests = await loadManifests()
      const result = await readiness({ ...options, manifests, clock })
      if (options.scheduled && result.status === 'READY')
        assert(nyClock.format(options.now ?? clock()) >= '08:45', 'before the 08:45 premarket check')
      return result
    } catch (error) {
      if (!isRetryableReadinessError(error, options.scheduled === true)) throw error
      const now = options.now ?? clock()
      const local = nyClock.format(now)
      // Only a disconnected socket or an aging quote earns the longer preopen budget.
      // Reserve the last 20 minutes for replay. Scrape and transport failures stay short.
      const morning = options.scheduled && error instanceof FeedPending && local >= '08:45' && local < '09:05'
      const delay = delayMs ?? (morning ? 30_000 : 15_000)
      if (attempt >= (attempts ?? (morning ? 40 : 4))) throw error
      if (morning && nyClock.format(now + delay) >= '09:05') throw error
      await sleep(delay)
    }
  }
}

const run = promisify(execFile)
async function promotedImages() {
  const files = await Promise.all(
    ['bayn', 'torghut'].map(async (app) => {
      const path = `repos/${process.env.GITHUB_REPOSITORY}/contents/argocd/applications/${app}/kustomization.yaml?ref=kargo/${app}`
      const { stdout } = await run('gh', ['api', '-H', 'Accept: application/vnd.github.raw+json', path], {
        timeout: 15_000,
      })
      return Bun.YAML.parse(stdout).images
    }),
  )
  return files.flat()
}

async function readRestate(query, path, body = {}) {
  const response = await query(`http://restate.restate.svc.cluster.local:8080/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  })
  assert(response.status === 200, `${path} failed with HTTP ${response.status}`)
  return response.json()
}

function rehearsalTime(value) {
  const ms = Date.parse(value)
  assert(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'invalid Jev rehearsal timestamp')
  return ms
}

function rehearsalSlot(value) {
  const ms = rehearsalTime(value)
  // At 08:40 in New York the local and UTC weekdays are identical, including through DST changes.
  const weekday = new Date(ms).getUTCDay()
  assert(
    weekday >= 1 && weekday <= 5 && ms % 60_000 === 0 && nyClock.format(ms) === '08:40',
    'invalid scheduled Jev rehearsal slot',
  )
  return ms
}

async function verifyRehearsal({ open, scheduled, query, source, now }) {
  const state = await readRestate(query, 'BaynJevRehearsal/daily/status')
  assert(state?.enabled === true, 'Jev rehearsal worker disabled')
  assert(state.sourceRevision === source, 'stale Jev rehearsal worker revision')
  const receipt = state.lastReceipt
  assert(receipt, 'missing Jev rehearsal')
  assert(receipt.check === 'bayn-jev-rehearsal' && receipt.revision === source, 'mismatched Jev rehearsal receipt')
  if (receipt.status !== 'PASS') {
    const reason = ['FAIL', 'MISSED', 'AMBIGUOUS'].includes(receipt.status) ? receipt.status : 'UNKNOWN'
    assert.fail(`Jev rehearsal returned ${reason}`)
  }
  const slot = rehearsalSlot(receipt.scheduledFor)
  if (scheduled) assert(slot === open - 50 * 60_000, 'wrong scheduled Jev rehearsal session')
  const nextDay = new Date(slot)
  nextDay.setUTCDate(nextDay.getUTCDate() + (nextDay.getUTCDay() === 5 ? 3 : 1))
  const next = rehearsalSlot(state.nextScheduledFor)
  assert(next > now && ny.format(next) === ny.format(nextDay), 'missing next Jev rehearsal')
  const started = rehearsalTime(receipt.startedAt)
  const completed = rehearsalTime(receipt.completedAt)
  const { durationMs, usage } = receipt
  assert(
    started >= slot &&
      started - slot < 120_000 &&
      durationMs === completed - started &&
      durationMs > 0 &&
      durationMs < 10_000 &&
      completed <= now &&
      now - completed < 45 * 60_000,
    'stale or mistimed Jev rehearsal',
  )
  const requested = rehearsalTime(usage?.startedAt)
  assert(
    requested >= started &&
      requested <= completed &&
      usage.model === 'jev-1.16.0' &&
      Number.isSafeInteger(usage.inputTokens) &&
      usage.inputTokens > 0 &&
      Number.isSafeInteger(usage.outputTokens) &&
      usage.outputTokens > 0,
    'invalid Jev rehearsal usage',
  )
  return {
    status: 'PASS',
    scheduled,
    scheduledFor: receipt.scheduledFor,
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt,
    durationMs,
  }
}

function shadowRead(query, service, session) {
  const path = !session ? 'status' : service === 'BaynV4Shadow' ? 'dayReceipt' : 'results'
  return readRestate(query, `${service}/iex/${path}`, session ? { session } : {})
}

// An evening workflow can start after midnight. Target the last weekday 20:35 New York slot,
// while keeping the actual check time for audit timestamps.
function eveningSession(now) {
  const date = new Date(ny.format(now - (20 * 60 + 35) * 60_000))
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

export async function shadowEvidence({ now = Date.now(), query = fetch, schedule } = {}) {
  const session = schedule === '35 20 * * 1-5' ? eveningSession(now) : ny.format(now)
  // Both winter and summer sessions are still pre-open at 13:15 UTC.
  const open = await readSessionOpenAt(query, Math.min(now, Date.parse(session + 'T13:15:00Z'))).catch(() => null)
  const verified = open !== null && ny.format(open) >= session
  if (verified && ny.format(open) !== session) return { status: 'CLOSED', session }

  const check = async (service) => {
    const v4 = service === 'BaynV4Shadow'
    const data = await shadowRead(query, service)
    if (data.fault) return 'FAULT_' + data.fault.stage
    if (!verified) return 'UNVERIFIED_SESSION'
    const verifyReceipt = async () => {
      if ((v4 ? data.latestReceipt?.date : data.latest) !== session) return 'STALE_RECEIPT'
      const result = await shadowRead(query, service, session)
      if (result?.minutes !== 210 && result?.minutes !== 390) return 'INCOMPLETE'
      const close = open + result.minutes * 60_000
      const audited = v4 ? Date.parse(result.auditedAt) : result.comparison?.at
      if (!Number.isFinite(audited) || audited < close || audited > now) return 'INCOMPLETE'
      if (v4) {
        return result.date === session &&
          Date.parse(result.openAt) === open &&
          Date.parse(result.closeAt) === close &&
          result.auditComplete === true &&
          result.evaluationComplete === true &&
          result.warmedUpBeforeOpen === true
          ? 'COMPLETE'
          : 'INCOMPLETE'
      }
      return result.session === session &&
        result.openMs === open &&
        result.complete === true &&
        Number.isInteger(result.comparison?.eligible) &&
        result.comparison.eligible === result.comparison.matched
        ? 'COMPLETE'
        : 'INCOMPLETE'
    }
    if (now >= open + 10 * 3_600_000) return verifyReceipt()
    const currentSession = v4 ? data.session : data.day?.session
    if (
      now >= open &&
      typeof currentSession === 'string' &&
      currentSession > session &&
      (v4 ? data.latestReceipt?.date : data.latest) === session
    ) {
      return verifyReceipt()
    }
    if (
      (v4 ? data.session : data.day?.session) !== session ||
      (v4 ? Date.parse(data.openAt) : data.day?.openMs) !== open
    )
      return 'STALE_SESSION'
    const next = v4 ? Date.parse(data.nextTickAt) : data.next
    if (!Number.isFinite(next) || next < now - 120_000) return 'OVERDUE'
    if (now < open - (v4 ? 20 : 15) * 60_000) return 'NOT_DUE'
    return (!v4 || data.warmedUpBeforeOpen === true) && /^[a-f0-9]{64}$/.test(v4 ? data.baselineHash : data.historyHash)
      ? 'READY'
      : 'LATE_WARMUP'
  }
  const [v4, intraday] = await Promise.all(
    ['BaynV4Shadow', 'BaynIntradayShadow'].map((service) => check(service).catch(() => 'UNAVAILABLE')),
  )
  const ok = [v4, intraday].every((state) => ['NOT_DUE', 'READY', 'COMPLETE'].includes(state))
  return { status: ok ? 'PASS' : 'WARNING', session, v4, intraday }
}

if (import.meta.main && process.argv[2] === '--shadows') {
  const evidence = await shadowEvidence({ schedule: process.env.BAYN_SHADOW_SCHEDULE }).catch(() => ({
    status: 'WARNING',
    reason: 'cannot verify session',
  }))
  console.log(JSON.stringify(evidence))
  if (evidence.status === 'WARNING')
    console.error('::warning::BAYN shadow evidence is incomplete. Check the workflow summary.')
} else if (import.meta.main) {
  try {
    const mode = process.env.BAYN_PREMARKET_MODE
    assert(
      mode === 'preopen' || (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && mode === 'diagnostic'),
      'invalid premarket mode',
    )
    console.log(JSON.stringify(await readinessWithRetry({ scheduled: mode === 'preopen' })))
  } catch (error) {
    console.log(JSON.stringify({ status: 'UNVERIFIED', ...error.evidence, reason: error.message }))
    process.exitCode = 1
  }
}
