import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'
import YAML from 'yaml'

const root = new URL('../../../../../', import.meta.url)

test('in-cluster Codex AgentProviders explicitly disable native Codex OTel trace and metric export', () => {
  for (const relativePath of [
    'argocd/applications/agents/codex-agentprovider.yaml',
    'argocd/applications/agents/codex-linear-agentprovider.yaml',
  ]) {
    const provider = YAML.parse(readFileSync(new URL(relativePath, root), 'utf8')) as {
      spec: { inputFiles: Array<{ path: string; content: string }> }
    }
    const configFile = provider.spec.inputFiles.find((file) => file.path === '/root/.codex/config.toml')
    expect(configFile, `${relativePath} must provide /root/.codex/config.toml`).toBeDefined()
    const parsed = Bun.TOML.parse(configFile!.content) as {
      otel?: { exporter?: string; trace_exporter?: string; metrics_exporter?: string }
    }
    expect(parsed.otel).toEqual({
      exporter: 'none',
      trace_exporter: 'none',
      metrics_exporter: 'none',
    })
  }
})

test('documented macOS Alloy config drops codex-app-server traces and delta metrics while forwarding valid telemetry', async () => {
  const binary = Bun.which(process.env.ALLOY ?? 'alloy')
  if (!binary) throw new Error('The macOS Alloy OTLP filter fixture requires Alloy on PATH (or ALLOY)')

  const doc = readFileSync(new URL('docs/alloy-ingester-macos.md', root), 'utf8')
  const match = doc.match(/```alloy\n([\s\S]*?)\n```/)
  expect(match, 'docs/alloy-ingester-macos.md must contain a fenced alloy config block').not.toBeNull()

  const directory = mkdtempSync(join(tmpdir(), 'macos-alloy-otel-'))
  const tempoBatches: string[] = []
  const mimirBatches: string[] = []
  const lokiBatches: string[] = []

  const tempo = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const raw = new Uint8Array(await request.arrayBuffer())
      const bytes = request.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(raw) : raw
      tempoBatches.push(new TextDecoder('utf-8', { fatal: false }).decode(bytes))
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const mimir = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const raw = new Uint8Array(await request.arrayBuffer())
      const bytes = request.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(raw) : raw
      mimirBatches.push(new TextDecoder('utf-8', { fatal: false }).decode(bytes))
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const loki = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const raw = new Uint8Array(await request.arrayBuffer())
      lokiBatches.push(new TextDecoder('utf-8', { fatal: false }).decode(raw))
      return new Response(null, { status: 204 })
    },
  })

  const listeners = [0, 1].map(() => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }))
  const [otlpPort, adminPort] = listeners.map((listener) => listener.port)
  for (const listener of listeners) await listener.stop(true)

  const fixture = join(directory, 'config.alloy')
  writeFileSync(
    fixture,
    match![1]!
      .replace('127.0.0.1:4318', `127.0.0.1:${otlpPort}`)
      .replace('https://tempo.ide-newton.ts.net', `http://127.0.0.1:${tempo.port}`)
      .replace('https://mimir.ide-newton.ts.net/otlp', `http://127.0.0.1:${mimir.port}/otlp`)
      .replace('https://loki.ide-newton.ts.net/loki/api/v1/push', `http://127.0.0.1:${loki.port}/loki/api/v1/push`),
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
    { stdout: 'ignore', stderr: 'pipe' },
  )
  const stderr = Bun.readableStreamToText(alloy.stderr)

  try {
    const nowNs = (BigInt(Date.now()) * 1_000_000n).toString()
    const endNs = (BigInt(Date.now() + 25) * 1_000_000n).toString()
    const oversizedValue = 'z'.repeat(2500)

    const tracePayload = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex-app-server' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '654f7ccd49855a402d59b1dd9067b4ba',
                  spanId: '1111111111111111',
                  name: 'realtime_conversation.running_state',
                  kind: 1,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                },
              ],
            },
          ],
        },
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'local-dev-api' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '22222222222222222222222222222222',
                  spanId: '2222222222222222',
                  name: 'GET /health',
                  kind: 2,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                  attributes: [{ key: 'payload.sample', value: { stringValue: oversizedValue } }],
                },
              ],
            },
          ],
        },
      ],
    })

    const metricPayload = JSON.stringify({
      resourceMetrics: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex-app-server' } }] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: 'codex.sqlite.logs.write.v2.duration_ms',
                  histogram: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        startTimeUnixNano: nowNs,
                        timeUnixNano: endNs,
                        count: '1',
                        sum: 12.5,
                        bucketCounts: ['0', '1'],
                        explicitBounds: [10],
                      },
                    ],
                  },
                },
                {
                  name: 'local.dev.requests.total',
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [{ startTimeUnixNano: nowNs, timeUnixNano: endNs, asInt: '1' }],
                  },
                },
              ],
            },
          ],
        },
      ],
    })

    const logPayload = JSON.stringify({
      resourceLogs: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex-app-server' } }] },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: nowNs,
                  severityText: 'INFO',
                  body: { stringValue: 'codex-session-log-retained' },
                },
              ],
            },
          ],
        },
      ],
    })

    let traceResponse: Response | undefined
    const readyDeadline = Date.now() + 12_000
    while (Date.now() < readyDeadline && alloy.exitCode === null) {
      try {
        traceResponse = await fetch(`http://127.0.0.1:${otlpPort}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: tracePayload,
        })
        break
      } catch {
        await Bun.sleep(100)
      }
    }
    expect(traceResponse?.status).toBe(200)

    const [metricResponse, logResponse] = await Promise.all([
      fetch(`http://127.0.0.1:${otlpPort}/v1/metrics`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: metricPayload,
      }),
      fetch(`http://127.0.0.1:${otlpPort}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: logPayload,
      }),
    ])
    expect(metricResponse.status).toBe(200)
    expect(logResponse.status).toBe(200)

    const flushDeadline = Date.now() + 12_000
    while (
      Date.now() < flushDeadline &&
      (tempoBatches.length === 0 || mimirBatches.length === 0 || lokiBatches.length === 0)
    ) {
      await Bun.sleep(100)
    }

    const joinedTempo = tempoBatches.join('\n')
    expect(joinedTempo).toContain('local-dev-api')
    expect(joinedTempo).not.toContain('codex-app-server')
    expect(joinedTempo).not.toContain('realtime_conversation.running_state')
    expect(joinedTempo).not.toContain('z'.repeat(1100))

    const joinedMimir = mimirBatches.join('\n')
    expect(joinedMimir).toContain('local.dev.requests.total')
    expect(joinedMimir).not.toContain('codex.sqlite.logs.write.v2.duration_ms')

    expect(lokiBatches.length).toBeGreaterThan(0)
  } finally {
    if (alloy.exitCode === null) alloy.kill('SIGTERM')
    await alloy.exited
    await tempo.stop(true)
    await mimir.stop(true)
    await loki.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }

  const errorLines = (await stderr).split('\n').filter((line) => line.includes('"level":"error"'))
  expect(errorLines).toEqual([])
}, 20_000)
