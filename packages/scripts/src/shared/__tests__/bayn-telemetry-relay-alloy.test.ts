import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

const telemetryAlloyPath = new URL('../../../../../argocd/applications/bayn/telemetry.alloy', import.meta.url)

function snappyDecompress(input: Uint8Array): Uint8Array {
  let pos = 0
  let uncompressedLength = 0
  let shift = 0
  while (true) {
    const byte = input[pos++]!
    uncompressedLength |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) break
    shift += 7
  }
  const output = new Uint8Array(uncompressedLength)
  let outPos = 0
  while (pos < input.length) {
    const tag = input[pos++]!
    const type = tag & 0x03
    if (type === 0) {
      let length = (tag >>> 2) + 1
      if (length > 60) {
        const extraBytes = length - 60
        length = 0
        for (let i = 0; i < extraBytes; i++) length |= input[pos++]! << (i * 8)
        length += 1
      }
      output.set(input.subarray(pos, pos + length), outPos)
      pos += length
      outPos += length
    } else {
      let length: number
      let offset: number
      if (type === 1) {
        length = ((tag >>> 2) & 0x07) + 4
        offset = ((tag >>> 5) << 8) | input[pos++]!
      } else if (type === 2) {
        length = (tag >>> 2) + 1
        offset = input[pos++]! | (input[pos++]! << 8)
      } else {
        length = (tag >>> 2) + 1
        offset = (input[pos++]! | (input[pos++]! << 8) | (input[pos++]! << 16) | (input[pos++]! << 24)) >>> 0
      }
      for (let i = 0; i < length; i++) {
        output[outPos] = output[outPos - offset]!
        outPos++
      }
    }
  }
  return output
}

function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } {
  let value = 0
  let shift = 0
  let pos = start
  while (true) {
    const byte = bytes[pos++]!
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, next: pos }
    shift += 7
  }
}

function parseRemoteWriteLabels(compressed: Uint8Array): Record<string, string>[] {
  const bytes = snappyDecompress(compressed)
  const decoder = new TextDecoder()
  const series: Record<string, string>[] = []
  let pos = 0
  while (pos < bytes.length) {
    const { value: tag, next: afterTag } = readVarint(bytes, pos)
    pos = afterTag
    const field = tag >>> 3
    const wire = tag & 0x07
    if (wire === 2) {
      const { value: len, next: start } = readVarint(bytes, pos)
      const end = start + len
      pos = end
      if (field !== 1) continue
      const labels: Record<string, string> = {}
      let inner = start
      while (inner < end) {
        const { value: tsTag, next: afterTsTag } = readVarint(bytes, inner)
        inner = afterTsTag
        const tsField = tsTag >>> 3
        const tsWire = tsTag & 0x07
        if (tsWire === 2) {
          const { value: subLen, next: subStart } = readVarint(bytes, inner)
          const subEnd = subStart + subLen
          inner = subEnd
          if (tsField !== 1) continue
          let lp = subStart
          let name = ''
          let val = ''
          while (lp < subEnd) {
            const { value: lTag, next: afterLTag } = readVarint(bytes, lp)
            lp = afterLTag
            const lField = lTag >>> 3
            const lWire = lTag & 0x07
            if (lWire === 2) {
              const { value: strLen, next: strStart } = readVarint(bytes, lp)
              const textVal = decoder.decode(bytes.subarray(strStart, strStart + strLen))
              lp = strStart + strLen
              if (lField === 1) name = textVal
              if (lField === 2) val = textVal
            } else {
              throw new Error(`Unexpected label wire type ${lWire}`)
            }
          }
          labels[name] = val
        } else if (tsWire === 0) {
          inner = readVarint(bytes, inner).next
        } else if (tsWire === 1) {
          inner += 8
        } else if (tsWire === 5) {
          inner += 4
        }
      }
      series.push(labels)
    } else if (wire === 0) {
      pos = readVarint(bytes, pos).next
    } else if (wire === 1) {
      pos += 8
    } else if (wire === 5) {
      pos += 4
    }
  }
  return series
}

test('bayn-telemetry Alloy normalizes SQL and Restate spans, drops healthy probes, and pairs traces across replicas with unique derived-metric labels', async () => {
  const binary = Bun.which(process.env.ALLOY ?? 'alloy')
  if (!binary) throw new Error('The Bayn telemetry relay fixture requires Alloy on PATH (or ALLOY)')
  const directory = mkdtempSync(join(tmpdir(), 'bayn-telemetry-relay-'))
  const forwardedTraces: { readonly len: number; readonly text: string }[] = []
  const remoteSeries: Record<string, string>[] = []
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
      const raw = new Uint8Array(await request.arrayBuffer())
      if (raw.length > 0) remoteSeries.push(...parseRemoteWriteLabels(raw))
      return new Response(null, { status: 204 })
    },
  })
  const listeners = Array.from({ length: 6 }, () =>
    Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }),
  )
  const [otlpPortA, peerPortA, adminPortA, otlpPortB, peerPortB, adminPortB] = listeners.map((l) => l.port)
  for (const listener of listeners) await listener.stop(true)
  const peers = [`127.0.0.1:${peerPortA}`, `127.0.0.1:${peerPortB}`]
  const alloyConfig = readFileSync(telemetryAlloyPath, 'utf8')
  const startReplica = (name: string, otlpPort: number, peerPort: number, adminPort: number) => {
    const fixture = join(directory, `${name}.alloy`)
    writeFileSync(
      fixture,
      alloyConfig
        .replace('0.0.0.0:4318', `127.0.0.1:${otlpPort}`)
        .replace('0.0.0.0:4317', `127.0.0.1:${peerPort}`)
        .replace(/dns\s*\{[^}]*\}/, `static {\n      hostnames = ["${peers[0]}", "${peers[1]}"]\n    }`)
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
    const proc = Bun.spawn(
      [
        binary,
        'run',
        fixture,
        `--storage.path=${join(directory, `data-${name}`)}`,
        `--server.http.listen-addr=127.0.0.1:${adminPort}`,
        '--disable-reporting',
      ],
      {
        env: { ...process.env, HOSTNAME: name },
        stdout: 'ignore',
        stderr: 'pipe',
      },
    )
    return { name, proc, stderr: Bun.readableStreamToText(proc.stderr), otlpPort, adminPort }
  }
  const replicaA = startReplica('bayn-telemetry-a', otlpPortA!, peerPortA!, adminPortA!)
  const replicaB = startReplica('bayn-telemetry-b', otlpPortB!, peerPortB!, adminPortB!)
  const hasAllExpectedMetrics = () => {
    const spanmetricPods = new Set(
      remoteSeries
        .filter((labels) => labels.__name__ === 'traces_spanmetrics_calls_total')
        .map((labels) => labels.bayn_telemetry_pod),
    )
    const hasPairedEdge = remoteSeries.some(
      (labels) =>
        labels.__name__ === 'traces_service_graph_request_total' &&
        labels.client === 'bayn' &&
        labels.server === 'bayn-execution-controller' &&
        (labels.bayn_telemetry_pod === 'bayn-telemetry-a' || labels.bayn_telemetry_pod === 'bayn-telemetry-b'),
    )
    return spanmetricPods.has('bayn-telemetry-a') && spanmetricPods.has('bayn-telemetry-b') && hasPairedEdge
  }
  try {
    const readyDeadline = Date.now() + 12_000
    for (const replica of [replicaA, replicaB]) {
      let ready = false
      while (Date.now() < readyDeadline && replica.proc.exitCode === null) {
        try {
          const res = await fetch(`http://127.0.0.1:${replica.adminPort}/-/ready`)
          if (res.status === 200) {
            ready = true
            break
          }
        } catch {
          // Wait for Alloy HTTP server.
        }
        await Bun.sleep(100)
      }
      expect(ready).toBe(true)
    }
    const nowNs = (BigInt(Date.now()) * 1_000_000n).toString()
    const endNs = (BigInt(Date.now() + 15) * 1_000_000n).toString()
    const hugeSql = `SELECT * FROM execution_controller_status WHERE controller_key = $1 /* ${'x'.repeat(4000)} */`
    const accountHash = 'c011118021b24d7eaef048e7abb9ad6dc011118021b24d7eaef048e7abb9ad6d'
    const sharedTraceId = '11111111111111111111111111111111'
    const clientSpanId = 'aaaaaaaaaaaaaaaa'
    const payloadA = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'bayn' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: sharedTraceId,
                  spanId: clientSpanId,
                  name: 'POST marketChanged',
                  kind: 3,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                },
                {
                  traceId: sharedTraceId,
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
                  traceId: sharedTraceId,
                  spanId: '2222222222222222',
                  name: `attempt BaynExecutionController/${accountHash}/marketChanged`,
                  kind: 2,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                },
                {
                  traceId: sharedTraceId,
                  spanId: '3333333333333333',
                  name: 'bayn.reconciliation.broker-snapshot',
                  kind: 1,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                  status: { code: 2, message: 'pending' },
                  attributes: [{ key: 'bayn.stage.outcome', value: { stringValue: 'pending' } }],
                },
                {
                  traceId: sharedTraceId,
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
    const payloadB = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'bayn-execution-controller' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: sharedTraceId,
                  spanId: 'bbbbbbbbbbbbbbbb',
                  parentSpanId: clientSpanId,
                  name: 'marketChanged',
                  kind: 2,
                  startTimeUnixNano: nowNs,
                  endTimeUnixNano: endNs,
                },
              ],
            },
          ],
        },
      ],
    })
    const [resA, resB] = await Promise.all([
      fetch(`http://127.0.0.1:${replicaA.otlpPort}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payloadA,
      }),
      fetch(`http://127.0.0.1:${replicaB.otlpPort}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payloadB,
      }),
    ])
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    const flushDeadline = Date.now() + 18_000
    while (Date.now() < flushDeadline && (forwardedTraces.length < 2 || !hasAllExpectedMetrics())) {
      await Bun.sleep(100)
    }
    const combinedTraces = forwardedTraces.map((batch) => batch.text).join('\n')
    expect(combinedTraces).toContain('PG execution_controller_status')
    expect(combinedTraces).toContain('attempt BaynExecutionController/{key}/marketChanged')
    expect(combinedTraces).not.toContain(accountHash)
    expect(combinedTraces).toContain('db.system')
    expect(combinedTraces).not.toContain('/readyz')
    const sqlBatch = forwardedTraces.find((batch) => batch.text.includes('PG execution_controller_status'))
    expect(sqlBatch).toBeDefined()
    expect(sqlBatch!.len).toBeLessThan(2000)

    const spanmetricPods = new Set(
      remoteSeries
        .filter((labels) => labels.__name__ === 'traces_spanmetrics_calls_total')
        .map((labels) => labels.bayn_telemetry_pod),
    )
    expect(spanmetricPods.has('bayn-telemetry-a')).toBe(true)
    expect(spanmetricPods.has('bayn-telemetry-b')).toBe(true)

    const pairedEdges = remoteSeries.filter(
      (labels) =>
        labels.__name__ === 'traces_service_graph_request_total' &&
        labels.client === 'bayn' &&
        labels.server === 'bayn-execution-controller',
    )
    expect(pairedEdges.length).toBeGreaterThan(0)
    for (const edge of pairedEdges) {
      expect(['bayn-telemetry-a', 'bayn-telemetry-b']).toContain(edge.bayn_telemetry_pod)
    }
  } finally {
    for (const replica of [replicaA, replicaB]) {
      if (replica.proc.exitCode === null) replica.proc.kill('SIGTERM')
    }
    await Promise.all([replicaA.proc.exited, replicaB.proc.exited])
    await tempo.stop(true)
    await mimir.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
  const errorLines = (await Promise.all([replicaA.stderr, replicaB.stderr]))
    .flatMap((output) => output.split('\n'))
    .filter((line) => line.includes('"level":"error"'))
  expect(errorLines).toEqual([])
}, 30_000)
