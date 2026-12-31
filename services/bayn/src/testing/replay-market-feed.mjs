import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const {
  BAYN_REPLAY_DIR: dir,
  BAYN_REPLAY_CASE: scenario,
  BAYN_TEST_KAFKA_USERNAME: user,
  BAYN_TEST_KAFKA_PASSWORD: password,
} = process.env
// Shifting CLOCK_REALTIME in Bun makes its timers spin. Shift provider timestamps only.
const offsetMs = Number(process.env.BAYN_REPLAY_OFFSET_SECONDS) * 1_000
const replayNow = () => Date.now() + offsetMs
const end = Number(process.env.BAYN_REPLAY_END_MS)
const minute = Number(process.env.BAYN_REPLAY_MINUTE)
assert.ok(end > replayNow() && Number.isInteger(minute) && user && password)

function settings(name, keep) {
  const { data } = Bun.YAML.parse(readFileSync(`argocd/applications/torghut/${name}/configmap.yaml`, 'utf8'))
  return Object.fromEntries(Object.entries(data).filter(([key]) => keep.test(key)))
}

const ws = settings(
  'ws',
  /^(SYMBOLS|SYMBOLS_ALLOWLIST|ALPACA_FEED|ALPACA_MARKET_DATA_CHANNELS|ALPACA_MARKET_DATA_\w+_SYMBOLS|ALPACA_LATEST_\w+|TOPIC_(TRADES|QUOTES|BARS_1M|STATUS))$/,
)
const ta = settings(
  'ta',
  /^TA_(TRADES_TOPIC|QUOTES_TOPIC|BARS1M_TOPIC|MARKET_FEATURES_TOPIC|TECHNICAL_FEATURES_TOPIC|FEATURE_RESTORE_TOPOLOGY|QUOTE_STALE_AFTER_MS|CHECKPOINT_INTERVAL_MS)$/,
)
const archive = settings('market-data-archive', /^ARCHIVE_CORE_(FEED|BARS_TOPIC|UNIVERSE_\w+)$/)
const tick = (symbol, time, trades) => ({
  S: symbol,
  t: new Date(time).toISOString(),
  ...(trades ? { T: 't', i: time, p: 100.2, s: 10 } : { T: 'q', bp: 100.19, ap: 100.21, bs: 1000, as: 1000 }),
})
let subscriptions = 0
const provider = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request, server) {
    const url = new URL(request.url)
    if (url.pathname === '/v2/iex' && server.upgrade(request, { data: {} })) return
    const channel = url.pathname.match(/^\/v2\/stocks\/(quotes|trades)\/latest$/)?.[1]
    if (!channel) return new Response('unknown route', { status: 404 })
    const symbols = url.searchParams.get('symbols').split(',')
    const time = replayNow() - 30
    return Response.json({
      [channel]: Object.fromEntries(symbols.map((s) => [s, tick(s, time, channel === 'trades')])),
    })
  },
  websocket: {
    open(socket) {
      socket.send(JSON.stringify([{ T: 'success', msg: 'connected' }]))
    },
    message(socket, data) {
      const { action, trades, quotes, bars } = JSON.parse(data)
      if (action === 'auth') return socket.send(JSON.stringify([{ T: 'success', msg: 'authenticated' }]))
      assert.equal(action, 'subscribe')
      assert.deepEqual([bars.length, quotes.length, trades.length], [22, 7, 1])
      socket.send(JSON.stringify([{ T: 'subscription', trades, quotes, bars, updatedBars: [], statuses: [] }]))
      subscriptions++
      console.log('IEX subscription', subscriptions)
      if (scenario === 'open' && subscriptions === 1) {
        setTimeout(() => socket.terminate(), 1800)
        return
      }
      socket.data.ticks = setInterval(() => {
        const time = replayNow() - 25
        socket.send(
          JSON.stringify([...trades.map((s) => tick(s, time, true)), ...quotes.map((s) => tick(s, time, false))]),
        )
      }, 250)
      const publish = (m) => {
        const t = new Date(end - (minute - m + 1) * 60_000).toISOString()
        socket.send(
          JSON.stringify(
            bars.map((S) => ({
              T: 'b',
              S,
              t,
              o: 100,
              h: 101,
              l: 99,
              c: m === minute - 30 ? 100 : 100.2,
              v: 5000,
              vw: 100,
              n: 100,
            })),
          ),
        )
      }
      socket.data.pending = []
      for (let m = 0; m <= minute; m++) {
        const untilClosed = end - (minute - m) * 60_000 + 15 - replayNow()
        if (untilClosed > 0) socket.data.pending.push(setTimeout(() => publish(m), untilClosed))
        else publish(m)
      }
    },
    close(socket) {
      clearInterval(socket.data.ticks)
      for (const timer of socket.data.pending ?? []) clearTimeout(timer)
    },
  },
})

const children = []
function start(module, main, memory, env) {
  const cp = readFileSync(`${dir}/${module}.cp`, 'utf8')
  const flags = [
    `-Dlogback.configurationFile=${process.cwd()}/services/dorvud/websockets/src/main/resources/logback.xml`,
    ...['java.util', 'java.lang', 'java.time', 'java.nio'].map((pkg) => `--add-opens=java.base/${pkg}=ALL-UNNAMED`),
  ]
  const child = Bun.spawn(['java', `-Xmx${memory}m`, ...flags, '-cp', cp, `ai.proompteng.dorvud.${main}Kt`], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      LD_PRELOAD: `${dir}/clock.so`,
      BAYN_REPLAY_OFFSET_SECONDS: process.env.BAYN_REPLAY_OFFSET_SECONDS,
      ...env,
    },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  children.push(child)
}

function stop() {
  void provider.stop(true)
  for (const child of children) child.kill()
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
try {
  const kafka = '127.0.0.1:19092'
  start('technical-analysis-flink', 'ta.flink.FlinkTechnicalAnalysisJob', 1800, {
    ...ta,
    ...archive,
    TORGHUT_TA_COMMIT: process.env.BAYN_REPLAY_REVISION,
    TA_KAFKA_BOOTSTRAP: kafka,
    TA_KAFKA_USERNAME: user,
    TA_KAFKA_PASSWORD: password,
    TA_AUTO_OFFSET_RESET: 'earliest',
    TA_GROUP_ID: `replay-${scenario}`,
    TA_CHECKPOINT_DIR: `file://${dir}/${scenario}`,
  })
  start('websockets', 'ws.ForwarderApp', 700, {
    ...ws,
    ALPACA_KEY_ID: 'fixture',
    ALPACA_SECRET_KEY: 'fixture',
    ALPACA_STREAM_URL: `ws://127.0.0.1:${provider.port}`,
    ALPACA_BASE_URL: `http://127.0.0.1:${provider.port}`,
    KAFKA_BOOTSTRAP: kafka,
    KAFKA_SASL_USER: user,
    KAFKA_SASL_PASSWORD: password,
    KAFKA_SECURITY_PROTOCOL: 'SASL_PLAINTEXT',
    HEALTH_PORT: '19090',
    METRICS_PORT: '19091',
  })
  await Promise.race(children.map((child) => child.exited))
} finally {
  stop()
  await Promise.all(children.map((child) => child.exited))
}
