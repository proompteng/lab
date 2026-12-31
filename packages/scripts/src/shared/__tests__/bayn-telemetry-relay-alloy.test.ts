import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const relay = readFileSync(new URL('../../../../../argocd/applications/bayn/telemetry.alloy', import.meta.url), 'utf8')
const hash = 'ab'.repeat(32)
const sql = `SELECT * FROM execution_controller_status WHERE id = $1 /* ${'λ'.repeat(2000)} */`

interface Span {
  name: string
  status?: { code?: number }
  attributes: Array<{ key: string; value: { stringValue?: string } }>
}

const fixture = () => {
  let id = 0
  const now = BigInt(Date.now()) * 1_000_000n
  const span = (name: string, fields: Record<string, string | number>, code = 0) => ({
    name,
    traceId: 'ab'.repeat(16),
    spanId: (++id).toString(16).padStart(16, '0'),
    kind: 2,
    startTimeUnixNano: now.toString(),
    endTimeUnixNano: (now + 15_000_000n).toString(),
    status: { code },
    attributes: Object.entries(fields).map(([key, value]) => ({
      key,
      value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
    })),
  })
  const spans = [
    span('healthy', { 'url.path': '/readyz', 'http.response.status_code': 200 }),
    span('legacy', { 'http.route': '/metrics', 'http.status_code': 204 }),
    span('unavailable', { 'http.route': '/readyz', 'http.response.status_code': 503 }),
    span('error', { 'url.path': '/livez', 'http.response.status_code': 200 }, 2),
    span('typed-error', { 'url.path': '/livez', 'http.response.status_code': 200, 'error.type': 'timeout' }),
    span('normal', { 'http.route': '/orders', 'http.response.status_code': 200 }),
    span('unknown', { 'url.path': '/status-readyz' }),
    span('pending', { 'bayn.stage.outcome': 'pending' }, 2),
    span('bayn', { 'db.system.name': 'postgresql', 'db.query.text': sql }),
    span(`attempt BaynExecutionController/${hash}/marketChanged`, {}),
  ]
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'bayn' } }] },
        scopeSpans: [{ spans }],
      },
    ],
  })
}

test('Bayn relay keeps failed probes and bounds trace fields and per-pod latency metrics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-telemetry-'))
  const traces: Span[] = []
  let writes = 0
  const capture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const body = new Uint8Array(await request.arrayBuffer())
      if (new URL(request.url).pathname === '/api/v1/push') {
        writes++
        return new Response(null, { status: 204 })
      }
      const json = request.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(body) : body
      const batch = JSON.parse(new TextDecoder().decode(json)) as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }>
      }
      for (const resource of batch.resourceSpans) {
        for (const scope of resource.scopeSpans) traces.push(...scope.spans)
      }
      return Response.json({})
    },
  })
  const ports = [0, 1].map(() => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }))
  const [otlp, admin] = ports.map((server) => `127.0.0.1:${server.port}`)
  for (const server of ports) await server.stop(true)
  const config = join(dir, 'config.alloy')
  const localRelay = relay
    .replace('0.0.0.0:4318', otlp!)
    .replace('127.0.0.1:12345', admin!)
    .replace('http://observability-tempo-distributor.observability.svc.cluster.local:4318', capture.url.origin)
    .replace('http://observability-mimir-gateway.observability.svc.cluster.local', capture.url.origin)
    .replace('otelcol.exporter.otlphttp "tempo" {', 'otelcol.exporter.otlphttp "tempo" {\n  encoding = "json"')
    .replace(/metrics_flush_interval\s*=\s*"30s"/, 'metrics_flush_interval = "1s"')
    .replace('endpoint {', 'endpoint {\n    queue_config {\n      batch_send_deadline = "100ms"\n    }')
  expect(localRelay).not.toContain('.svc.cluster.local')
  writeFileSync(config, localRelay)
  const pod = 'bayn-telemetry-xyz'
  const alloy = Bun.spawn(
    [
      process.env.ALLOY ?? 'alloy',
      'run',
      config,
      `--storage.path=${dir}`,
      `--server.http.listen-addr=${admin}`,
      '--disable-reporting',
    ],
    { env: { ...process.env, HOSTNAME: pod }, stdout: 'ignore', stderr: 'pipe' },
  )
  const stderr = Bun.readableStreamToText(alloy.stderr)
  const waitFor = async (ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && alloy.exitCode === null) {
      if (await ready()) return
      await Bun.sleep(50)
    }
    throw new Error('Timed out waiting for Bayn relay')
  }
  try {
    await waitFor(() =>
      fetch(`http://${admin}/-/ready`).then(
        (r) => r.ok,
        () => false,
      ),
    )
    const response = await fetch(`http://${otlp}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: fixture(),
    })
    expect(response.status).toBe(200)
    await waitFor(() => traces.length > 0)
    const byName = new Map(traces.map((span) => [span.name, span]))
    expect([...byName.keys()].sort()).toEqual([
      'PG execution_controller_status',
      'attempt BaynExecutionController/{key}/marketChanged',
      'error',
      'normal',
      'pending',
      'typed-error',
      'unavailable',
      'unknown',
    ])
    expect(byName.get('error')?.status?.code).toBe(2)
    expect(byName.get('pending')?.status?.code).toBe(2)
    const fields = byName.get('PG execution_controller_status')?.attributes
    expect(fields?.find(({ key }) => key === 'db.query.text')?.value.stringValue).toBe(sql.slice(0, 512))
    expect(fields?.find(({ key }) => key === 'db.system')?.value.stringValue).toBe('postgresql')
    await waitFor(() => writes >= 2)
    alloy.kill('SIGTERM')
    expect(await alloy.exited).toBe(0)
    const dump = Bun.spawnSync([
      process.env.PROMTOOL ?? 'promtool',
      'tsdb',
      'dump',
      join(dir, 'prometheus.remote_write.mimir'),
    ])
    if (dump.exitCode !== 0) throw new Error(dump.stderr.toString())
    const rows = dump.stdout
      .toString()
      .split('\n')
      .filter((row) => row.includes('traces_spanmetrics_'))
    expect(rows.some((row) => row.includes('traces_spanmetrics_calls_total'))).toBe(true)
    expect(rows.some((row) => row.includes('traces_spanmetrics_duration_milliseconds_bucket'))).toBe(true)
    for (const row of rows) expect(row).toContain(`bayn_telemetry_pod="${pod}"`)
    expect(rows.join('\n')).not.toContain(hash)
  } catch (error) {
    if (alloy.exitCode === null) alloy.kill('SIGTERM')
    await alloy.exited
    throw new Error(`Bayn Alloy fixture failed: ${String(error)}\n${await stderr}`, { cause: error })
  } finally {
    await capture.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
