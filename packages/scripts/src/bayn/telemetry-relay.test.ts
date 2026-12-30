import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import YAML from 'yaml'

const root = new URL('../../../../', import.meta.url)
const text = (path: string) => readFileSync(new URL(`argocd/applications/bayn/${path}`, root), 'utf8')
const objects = YAML.parseAllDocuments(text('telemetry.yaml')).map((document) => document.toJSON())

test('the bounded trace relay precedes its clients and holds no broker identity or credentials', () => {
  const deployment = objects.find((object) => object.kind === 'Deployment')
  expect(deployment.spec.replicas).toBe(2)
  expect(deployment.spec.strategy.rollingUpdate.maxUnavailable).toBe(0)
  const pod = deployment.spec.template.spec
  expect(pod.automountServiceAccountToken).toBe(false)
  expect(pod.volumes.every((volume: Record<string, unknown>) => volume.secret === undefined)).toBe(true)
  expect(pod.containers[0].image).toContain('@sha256:')
  expect(pod.containers[0].resources.limits.memory).toBe('512Mi')
  expect(
    pod.containers[0].env.find((entry: { name: string }) => entry.name === 'HOSTNAME').valueFrom.fieldRef.fieldPath,
  ).toBe('metadata.name')
  const receiver = objects.find(
    (object) => object.kind === 'NetworkPolicy' && object.metadata.name === 'bayn-telemetry',
  )
  const clients = objects.find(
    (object) => object.kind === 'NetworkPolicy' && object.metadata.name === 'bayn-telemetry-clients',
  )
  for (const name of [
    'deployment',
    'execution-controller',
    'execution-activation',
    'research-worker',
    'daily-scorecard-worker',
  ]) {
    const workload = YAML.parse(text(`${name}.yaml`))
    const template = workload.spec.template
    const label = template.metadata.labels['app.kubernetes.io/name']
    expect(receiver.spec.ingress[0].from[0].podSelector.matchExpressions[0].values).toContain(label)
    expect(clients.spec.podSelector.matchExpressions[0].values).toContain(label)
    expect(Number(deployment.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(
      Number(workload.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0),
    )
    expect(
      template.spec.containers[0].env.find(
        (entry: { name: string }) => entry.name === 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      ).value,
    ).toBe('http://bayn-telemetry.bayn.svc.cluster.local:4318/v1/traces')
  }
  const kustomization = YAML.parse(text('kustomization.yaml'))
  expect(kustomization.resources).toContain('telemetry.yaml')
  expect(
    kustomization.configMapGenerator.find((entry: { name: string }) => entry.name === 'bayn-telemetry').files,
  ).toContain('config.alloy=telemetry.alloy')
  const config = text('telemetry.alloy')
  expect(config).toContain('sizer            = "bytes"')
  expect(config).toContain('queue_size       = 16777216')
  expect(config).toContain('max_elapsed_time = "120s"')
  expect(config).toContain('otelcol.processor.memory_limiter')
  expect(config).toContain('otelcol.processor.filter "bayn"')
  expect(config).toContain('otelcol.processor.transform "bayn"')
  expect(config).toContain('otelcol.connector.spanmetrics "bayn"')
  expect(config).toContain('otelcol.connector.servicegraph "bayn"')
  expect(config).not.toContain('otelcol.exporter.debug')
})

test('bayn-telemetry Alloy normalizes SQL and Restate spans, drops healthy probes, and emits spanmetrics', async () => {
  const binary = Bun.which(process.env.ALLOY ?? 'alloy')
  if (!binary) throw new Error('The Bayn telemetry relay fixture requires Alloy on PATH (or ALLOY)')
  const directory = mkdtempSync(join(tmpdir(), 'bayn-telemetry-relay-'))
  const forwardedTraces: { readonly len: number; readonly text: string }[] = []
  let mimirWrites = 0
  const tempo = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const raw = new Uint8Array(await request.arrayBuffer())
      const bytes = request.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(raw) : raw
      forwardedTraces.push({ len: bytes.length, text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const mimir = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      await request.arrayBuffer()
      mimirWrites++
      return new Response(null, { status: 204 })
    },
  })
  const listeners = [0, 1].map(() => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }))
  const [otlpPort, adminPort] = listeners.map((listener) => listener.port)
  for (const listener of listeners) await listener.stop(true)
  const fixture = join(directory, 'config.alloy')
  writeFileSync(
    fixture,
    text('telemetry.alloy')
      .replace('0.0.0.0:4318', `127.0.0.1:${otlpPort}`)
      .replace(
        'http://observability-tempo-distributor.observability.svc.cluster.local:4318',
        `http://127.0.0.1:${tempo.port}`,
      )
      .replace(
        'http://observability-mimir-gateway.observability.svc.cluster.local/api/v1/push',
        `http://127.0.0.1:${mimir.port}/api/v1/push`,
      )
      .replace('127.0.0.1:12345', `127.0.0.1:${adminPort}`)
      .replace(/metrics_flush_interval\s*=\s*"30s"/g, 'metrics_flush_interval = "1s"'),
  )
  const alloy = Bun.spawn(
    [
      binary,
      'run',
      fixture,
      `--storage.path=${join(directory, 'data')}`,
      `--server.http.listen-addr=127.0.0.1:${adminPort}`,
      '--disable-reporting',
    ],
    {
      env: { ...process.env, HOSTNAME: 'bayn-telemetry-test' },
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )
  const stderr = Bun.readableStreamToText(alloy.stderr)
  try {
    const nowNs = (BigInt(Date.now()) * 1_000_000n).toString()
    const endNs = (BigInt(Date.now() + 15) * 1_000_000n).toString()
    const hugeSql = `SELECT * FROM execution_controller_status WHERE controller_key = $1 /* ${'x'.repeat(4000)} */`
    const accountHash = 'c011118021b24d7eaef048e7abb9ad6dc011118021b24d7eaef048e7abb9ad6d'
    const payload = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'bayn-execution-controller' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '1111111111111111',
                  name: 'bayn',
                  kind: 3,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                  attributes: [
                    { key: 'db.system.name', value: { stringValue: 'postgresql' } },
                    { key: 'db.query.text', value: { stringValue: hugeSql } },
                  ],
                },
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '2222222222222222',
                  name: `attempt BaynExecutionController/${accountHash}/marketChanged`,
                  kind: 2,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                },
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '3333333333333333',
                  name: 'bayn.reconciliation.broker-snapshot',
                  kind: 1,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                  status: { code: 2, message: 'pending' },
                  attributes: [{ key: 'bayn.stage.outcome', value: { stringValue: 'pending' } }],
                },
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '4444444444444444',
                  name: 'GET',
                  kind: 2,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                  status: { code: 0 },
                  attributes: [{ key: 'url.path', value: { stringValue: '/readyz' } }],
                },
              ],
            },
          ],
        },
      ],
    })
    let response: Response | undefined
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline && alloy.exitCode === null) {
      try {
        response = await fetch(`http://127.0.0.1:${otlpPort}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
        })
        break
      } catch {
        await Bun.sleep(100)
      }
    }
    expect(response?.status).toBe(200)
    const flushDeadline = Date.now() + 12_000
    while (Date.now() < flushDeadline && (forwardedTraces.length === 0 || mimirWrites === 0)) {
      await Bun.sleep(100)
    }
    expect(forwardedTraces.length).toBeGreaterThan(0)
    expect(mimirWrites).toBeGreaterThan(0)
    const batch = forwardedTraces[0]!
    expect(batch.text).toContain('PG execution_controller_status')
    expect(batch.text).toContain('attempt BaynExecutionController/{key}/marketChanged')
    expect(batch.text).not.toContain(accountHash)
    expect(batch.text).toContain('db.system')
    expect(batch.len).toBeLessThan(1500)
    expect(batch.text).not.toContain('/readyz')
  } finally {
    if (alloy.exitCode === null) alloy.kill('SIGTERM')
    await alloy.exited
    tempo.stop(true)
    mimir.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
  const errorLines = (await stderr).split('\n').filter((line) => line.includes('"level":"error"'))
  expect(errorLines).toEqual([])
}, 20_000)
