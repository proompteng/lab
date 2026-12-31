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

const metricRows = (storage: string) => {
  const dump = Bun.spawnSync([
    process.env.PROMTOOL ?? 'promtool',
    'tsdb',
    'dump',
    join(storage, 'prometheus.remote_write.mimir'),
  ])
  if (dump.exitCode !== 0) throw new Error(dump.stderr.toString())
  return dump.stdout
    .toString()
    .split('\n')
    .filter((row) => row.includes('traces_spanmetrics_') || row.includes('traces_service_graph_'))
}

const pairedEdge = (row: string) =>
  row.includes('traces_service_graph_request_total') &&
  row.includes('client="bayn"') &&
  row.includes('server="bayn-execution-controller"')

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
  const client = { ...span('POST marketChanged', {}), kind: 3 }
  const server = { ...span('marketChanged', {}), parentSpanId: client.spanId }
  const spans = [
    client,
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
  const payload = (service: string, spans: ReturnType<typeof span>[]) =>
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
          scopeSpans: [{ spans }],
        },
      ],
    })
  return [payload('bayn', spans), payload('bayn-execution-controller', [server])]
}

test('Bayn relay preserves failures, bounds fields, and pairs traces across replicas with per-pod metrics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-telemetry-'))
  const traces: Span[] = []
  const writes = new Map<string, number>()
  const capture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const body = new Uint8Array(await request.arrayBuffer())
      if (new URL(request.url).pathname === '/api/v1/push') {
        const pod = new URL(request.url).searchParams.get('pod')!
        writes.set(pod, (writes.get(pod) ?? 0) + 1)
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
  const ports = Array.from({ length: 6 }, () =>
    Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }),
  )
  const [otlpA, adminA, peerA, otlpB, adminB, peerB] = ports.map((server) => `127.0.0.1:${server.port}`)
  for (const server of ports) await server.stop(true)
  const start = (pod: string, otlp: string, admin: string, peer: string) => {
    const config = join(dir, `${pod}.alloy`)
    const storage = join(dir, pod)
    const localRelay = relay
      .replace('0.0.0.0:4318', otlp)
      .replace('0.0.0.0:4317', peer)
      .replace(/dns\s*\{[^}]*\}/, `static {\n      hostnames = ["${peerA}", "${peerB}"]\n    }`)
      .replace('127.0.0.1:12345', admin)
      .replace('http://observability-tempo-distributor.observability.svc.cluster.local:4318', capture.url.origin)
      .replace(
        'http://observability-mimir-gateway.observability.svc.cluster.local/api/v1/push',
        `${capture.url.origin}/api/v1/push?pod=${pod}`,
      )
      .replace('otelcol.exporter.otlphttp "tempo" {', 'otelcol.exporter.otlphttp "tempo" {\n  encoding = "json"')
      .replace(/metrics_flush_interval\s*=\s*"30s"/g, 'metrics_flush_interval = "1s"')
      .replace('endpoint {', 'endpoint {\n    queue_config {\n      batch_send_deadline = "100ms"\n    }')
    expect(localRelay).not.toContain('.svc.cluster.local')
    writeFileSync(config, localRelay)
    const alloy = Bun.spawn(
      [
        process.env.ALLOY ?? 'alloy',
        'run',
        config,
        `--storage.path=${storage}`,
        `--server.http.listen-addr=${admin}`,
        '--disable-reporting',
      ],
      { env: { ...process.env, HOSTNAME: pod }, stdout: 'ignore', stderr: 'pipe' },
    )
    return { pod, admin, otlp, storage, alloy, stderr: Bun.readableStreamToText(alloy.stderr) }
  }
  const replicas: ReturnType<typeof start>[] = []
  const stop = async () => {
    for (const { alloy } of replicas) if (alloy.exitCode === null) alloy.kill('SIGTERM')
    await Promise.all(replicas.map(({ alloy }) => alloy.exited))
  }
  const waitFor = async (ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 13_000
    while (Date.now() < deadline && replicas.every(({ alloy }) => alloy.exitCode === null)) {
      if (await ready()) return
      await Bun.sleep(50)
    }
    throw new Error('Timed out waiting for Bayn relay')
  }
  try {
    replicas.push(start('bayn-telemetry-a', otlpA!, adminA!, peerA!))
    replicas.push(start('bayn-telemetry-b', otlpB!, adminB!, peerB!))
    await Promise.all(
      replicas.map(({ admin }) =>
        waitFor(() =>
          fetch(`http://${admin}/-/ready`).then(
            (r) => r.ok,
            () => false,
          ),
        ),
      ),
    )
    const payloads = fixture()
    await Promise.all(
      replicas.map(async ({ otlp }, index) => {
        const response = await fetch(`http://${otlp}/v1/traces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payloads[index],
        })
        expect(response.status).toBe(200)
      }),
    )
    // Peer gRPC may retry after startup. Wait for the paired edge before shutting down either replica.
    let lastChecked = 0
    await waitFor(() => {
      const batches = Math.min(...replicas.map(({ pod }) => writes.get(pod) ?? 0))
      if (batches <= lastChecked) return false
      lastChecked = batches
      return replicas.some(({ storage }) => metricRows(storage).some(pairedEdge))
    })
    expect(traces).toHaveLength(10)
    const byName = new Map(traces.map((span) => [span.name, span]))
    expect([...byName.keys()].sort()).toEqual([
      'PG execution_controller_status',
      'POST marketChanged',
      'attempt BaynExecutionController/{key}/marketChanged',
      'error',
      'marketChanged',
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
    await stop()
    const graphOwners = new Set<string>()
    for (const { pod, storage, alloy, stderr } of replicas) {
      expect(alloy.exitCode).toBe(0)
      expect(await stderr).not.toContain('"level":"error"')
      const rows = metricRows(storage)
      expect(rows.some((row) => row.includes('traces_spanmetrics_calls_total'))).toBe(true)
      expect(rows.some((row) => row.includes('traces_spanmetrics_duration_milliseconds_bucket'))).toBe(true)
      for (const row of rows) {
        expect(row).toContain(`bayn_telemetry_pod="${pod}"`)
        if (pairedEdge(row)) graphOwners.add(pod)
      }
      expect(rows.join('\n')).not.toContain(hash)
    }
    expect(graphOwners.size).toBe(1)
  } catch (error) {
    await stop()
    const logs = await Promise.all(replicas.map(({ stderr }) => stderr))
    throw new Error(`Bayn Alloy fixture failed: ${String(error)}\n${logs.join('\n')}`, { cause: error })
  } finally {
    await capture.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
