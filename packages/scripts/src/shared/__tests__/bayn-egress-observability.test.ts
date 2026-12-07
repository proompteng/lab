import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { observabilityDirectory } from './mimir-rules'

test('native Alloy writes a zero and the first Alpaca CONNECT failures to the Mimir remote-write WAL', async () => {
  const binary = Bun.which(process.env.ALLOY ?? 'alloy')
  if (!binary) throw new Error('The Bayn egress fixture requires Alloy on PATH (or ALLOY)')
  const river = readFileSync(new URL('cluster-metrics-alloy-config.river', observabilityDirectory), 'utf8')
  const deployment = YAML.parse(
    readFileSync(new URL('cluster-metrics-alloy-deployment.yaml', observabilityDirectory), 'utf8'),
  )
  const stabilityArgs = (deployment.spec.template.spec.containers[0].args as string[]).filter((arg) =>
    arg.startsWith('--stability.level='),
  )
  const components = ['loki.process', 'prometheus.exporter.self', 'prometheus.relabel', 'prometheus.scrape'].map(
    (kind) => {
      const pattern = new RegExp(
        `^${kind.replaceAll('.', '\\.')} "bayn_egress_metrics" \\{(?:[^\\n]*\\}|[\\s\\S]*?\\n\\})`,
        'm',
      )
      const component = river.match(pattern)?.[0]
      if (!component) throw new Error(`Missing Bayn egress ${kind}`)
      return component
    },
  )
  const directory = mkdtempSync(join(tmpdir(), 'bayn-egress-alloy-'))
  let writes = 0
  const remote = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      await request.arrayBuffer()
      writes++
      return new Response(null, { status: 204 })
    },
  })
  const listeners = [0, 1].map(() => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }))
  const [apiPort, adminPort] = listeners.map((listener) => listener.port)
  for (const listener of listeners) await listener.stop(true)
  const data = join(directory, 'data')
  const fixture = join(directory, 'config.river')
  writeFileSync(
    fixture,
    `
logging {
  level = "warn"
}
loki.source.api "fixture" {
  use_incoming_timestamp = true
  http {
    listen_address = "127.0.0.1"
    listen_port = ${apiPort}
  }
  grpc {
    listen_address = "127.0.0.1"
  }
  forward_to = [loki.process.bayn_egress_metrics.receiver]
}
prometheus.remote_write "mimir" {
  endpoint {
    url = "http://127.0.0.1:${remote.port}/api/v1/write"
    queue_config {
      batch_send_deadline = "100ms"
    }
  }
}
${components.join('\n').replace('"30s"', '"1s"').replace('"10s"', '"1s"')}
`,
  )
  const alloy = Bun.spawn(
    [
      binary,
      'run',
      ...stabilityArgs,
      fixture,
      `--storage.path=${data}`,
      `--server.http.listen-addr=127.0.0.1:${adminPort}`,
      '--disable-reporting',
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  )
  const stderr = Bun.readableStreamToText(alloy.stderr)
  const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline && alloy.exitCode === null) {
      if (await predicate()) return
      await Bun.sleep(25)
    }
    throw new Error('Timed out waiting for Alloy to process the fixture')
  }
  try {
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${adminPort}/-/ready`)).ok
      } catch {
        return false
      }
    })
    const now = BigInt(Date.now()) * 1_000_000n
    const old = now - 360_000_000_000n
    const line = (host: string, detail = '', result = 'TCP_TUNNEL/503', method = 'CONNECT') =>
      `1796400000.123    100 192.0.2.10 ${result} 512 ${method} ${host} - HIER_NONE/- text/html${detail}`
    const dns = ' error=ERR_DNS_FAIL dns_ms=73'
    const connect = ' error=ERR_CONNECT_FAIL dns_ms=4'
    const labels = { namespace: 'bayn', service: 'bayn-egress-proxy', container: 'squid' }
    const stream = (pod: string, lines: (string | [bigint, string])[], extra: Record<string, string> = {}) => ({
      stream: { ...labels, pod, ...extra },
      values: lines.map((entry, index) => {
        const [ts, log] = typeof entry === 'string' ? [now + BigInt(index), entry] : entry
        return [ts.toString(), log]
      }),
    })
    const paper = line('paper-api.alpaca.markets:443', dns)
    const response = await fetch(`http://127.0.0.1:${apiPort}/loki/api/v1/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        streams: [
          stream('proxy-a', [
            [old, paper],
            paper,
            paper,
            line('api.alpaca.markets:443', connect),
            line('paper-api.alpaca.markets:443', ' error=- dns_ms=2', 'TCP_TUNNEL/200'),
            line('paper-api.alpaca.markets:443', ' error=ERR_ACCESS_DENIED dns_ms=-', 'TCP_DENIED/403'),
            line('paper-api.alpaca.markets:443', dns, 'TCP_TUNNEL/503', 'GET'),
            line('paper-api.alpaca.markets:80', dns),
            line('paper-api.alpaca.markets.example:443', dns),
            line('opencode.ai:443', connect),
            'unrelated daemon log',
          ]),
          stream('proxy-b', [
            line('data.alpaca.markets:443', ' error=ERR_CANNOT_FORWARD dns_ms=-'),
            line('stream.data.alpaca.markets:443'),
          ]),
          stream('wrong-namespace', [paper], { namespace: 'other' }),
          stream('wrong-service', [paper], { service: 'other' }),
          stream('wrong-container', [paper], { container: 'other' }),
        ],
      }),
    })
    expect(response.status).toBe(204)
    await waitFor(() => writes >= 2)
    alloy.kill('SIGTERM')
    expect(await alloy.exited).toBe(0)

    const dump = Bun.spawnSync([
      process.env.PROMTOOL ?? 'promtool',
      'tsdb',
      'dump',
      join(data, 'prometheus.remote_write.mimir'),
    ])
    if (dump.exitCode !== 0) throw new Error(dump.stderr.toString())
    const series = new Map<string, number[]>()
    for (const row of dump.stdout.toString().trim().split('\n')) {
      const match = row.match(
        /^\{__name__="bayn_egress_proxy_connect_failures_total",.*\bfailure_class="([^"]+)",.*\bpod="([^"]+)".*\} (\d+) \d+$/,
      )
      if (!match) throw new Error(`Unexpected egress sample: ${row}`)
      const [, failureClass, pod, count] = match
      const key = `${pod}/${failureClass}`
      series.set(key, [...(series.get(key) ?? []), Number(count)])
    }
    expect(
      Object.fromEntries([...series].map(([key, [first, ...rest]]) => [key, [first, [...new Set(rest)]]])),
    ).toEqual({
      'proxy-a/ERR_CONNECT_FAIL': [0, [1]],
      'proxy-a/ERR_DNS_FAIL': [0, [2]],
      'proxy-b/other': [0, [2]],
    })
  } catch (error) {
    if (alloy.exitCode === null) alloy.kill('SIGTERM')
    await alloy.exited
    throw new Error(`Bayn egress Alloy fixture failed: ${String(error)}\n${await stderr}`, { cause: error })
  } finally {
    await remote.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
