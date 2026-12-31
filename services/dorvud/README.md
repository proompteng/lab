# Dorvud market data

Dorvud ingests market data, calculates technical signals, and archives source records and derived features.

- `websockets`: Alpaca WebSocket ingestion and Kafka publication, including source identity and bar revisions.
- `technical-analysis-flink`: the Flink technical-analysis job and the separate market-data archive job. The TA job
  consumes trades, quotes, and minute bars, produces microbars and technical signals, and publishes versioned rolling
  features for Bayn. The archive job writes raw records and published features to ClickHouse.
- `technical-analysis`: shared payloads, serializers, and calculation utilities used by the Flink job.
- `platform`: shared envelopes, timestamps, and Kafka configuration.
- `hyperliquid-feed`: the separate Hyperliquid ingestion module.
- [`webull-feed`](webull-feed/README.md): free Webull US stock/ETF ingestion into its own Kafka topic and raw archive.
- `flink-integration`: integration support.

Bayn consumes raw Kafka records and the feature topic. It owns strategy selection, risk, broker orders, accounting,
and reconciliation. Dorvud does not grant trading authority or establish strategy profitability.

## Bayn broker notifications

The separate `bayn-broker-feed` image runs `ai.proompteng.dorvud.ws.BrokerFeedMain` from the websockets module.
It uses Bayn's existing paper account secret and egress proxy. Before opening each socket, it calls Alpaca's account
endpoint with the loaded credentials and requires the returned account ID to match Bayn's configured account.
It then authenticates the socket and verifies the `trade_updates` subscription acknowledgement. The shared session
parser accepts Alpaca's text and binary JSON frames; the original update JSON retains decimal and timestamp precision.

```mermaid
flowchart LR
  A[Verify Bayn account] --> B[Authenticate and acknowledge subscription]
  B --> C[Signed SessionReady and TradeUpdate]
  C -->|direct HTTP plus stable idempotency key| R[Restate durable ingress]
  R --> S[Immutable source ledger]
  S --> O[Immediate order and fill evidence]
  R --> G[Serialized canonical gap reconciliation]
  O --> D[Serialized account decision and execution]
```

Notifications carry a session ID, account identity hash, credential fingerprint, source revision and original receipt
time. HMAC-SHA256 over the exact message bytes uses the existing broker secret. The Kotlin/TypeScript contract is
checked against `fixtures/bayn-broker-notification-v1.json`, which contains synthetic credentials. Bayn verifies and
persists the source before projection; Dorvud cannot grant account, risk or capital authority.

The producer awaits a successful Restate receipt before reading the next update. It retries transient HTTP failures
with the same idempotency key; a terminal response or exhausted connection ends the session and reconnects with a new
verified `SessionReady`, allowing canonical gap repair. Updates can be delivered more than once. Stable update IDs,
Restate receipts, the immutable source ledger and the financial stores retain independent idempotency boundaries.
The same process owns Alpaca Activity SSE. It proves a finite initial publication range through
`BaynBrokerActivities`, then opens the live stream from the durable cursor. Reconnecting reuses the latest stored
ULID. When initial catchup is interrupted, a new finite read includes the full range in its hash and sends only the
unrecorded suffix. Bayn checks this hash independently against PostgreSQL before marking the range complete.

`/readyz` requires the acknowledged trade-update session and a live heartbeat accepted against the durable Activity
cursor. A disconnect clears its lane. `/metrics` exposes lane readiness, publications and failures without account labels.
If logs pair `stage=cursor reason=source_revision_mismatch` with `stage=notify` and HTTP 409, compare the feed's
`DORVUD_SOURCE_REVISION` with the registered Bayn controller's `BAYN_CODE_REVISION` and check the Argo sync waves.
The feed rejects mismatched receipts even when the cursor endpoint returns HTTP 200.

Market-data and trade-update sessions allow up to five seconds for a graceful WebSocket close, then cancel that
session and close both channels. This bounds Ktor's otherwise unbounded close/flush path after a network failure,
so the existing reconnect loop can authenticate and acknowledge a new session. Application cancellation still
propagates immediately; readiness, establishment deadlines, publication acknowledgements and deduplication remain required.

Configuration requires `BAYN_ALPACA_ACCOUNT_ID`, `BAYN_ALPACA_KEY_ID`, `BAYN_ALPACA_SECRET_KEY`,
`BAYN_ALPACA_BASE_URL=https://paper-api.alpaca.markets`,
`BAYN_ALPACA_PROXY_URL=http://bayn-egress-proxy:3128`, the 40-character `DORVUD_SOURCE_REVISION`,
and `RESTATE_INGRESS_URL=http://restate.restate.svc.cluster.local:8080`. Live broker and non-cluster Restate
destinations are rejected.
The existing Torghut collector retains its own account, topics and release path.

Run `./gradlew :websockets:ktlintCheck :websockets:test` for local HTTP, WebSocket and SSE contract tests covering
wrong-account rejection, failed publication, finite replay, inclusive reconnect and the shared signature vector. Deployment and
runtime acceptance follow the [Bayn deployment guide](../../argocd/applications/bayn/README.md).

## Exception tracking

The forwarder, Flink TA and market-data archive report ERROR/FATAL logs and uncaught JVM exceptions to the
`proompteng/dorvud` GlitchTip project using pinned Sentry Java 8.61.0. The shared platform module owns ingestion
configuration and redaction. The forwarder uses its existing Logback logger. Flink uses its existing Log4j2 logger
in both JobManager and TaskManager processes. The image installs the small `dorvud-glitchtip.jar` in Flink's
global `lib/` directory, separate from the user-job jar, so framework failures reach the same reporting boundary.

`DORVUD_GLITCHTIP_DSN` must name the cluster-local GlitchTip web service on port 80 with a hexadecimal public
ingestion key. `DORVUD_ERROR_SERVICE` binds the forwarder, TA or archive role; release tags use the existing
Kargo-written commit variables. Requests, user data, extra values, breadcrumbs, contexts, thread dumps, source
snippets and exception messages are removed before transmission. Exception classes and stack frames remain.
Known component logger names survive as a bounded `logger` tag and part of issue grouping, including logs with no
throwable. Other logger names become `unknown`. Use the component, server and event timestamp to correlate the
redacted event with operational logs; provider messages and identifiers remain withheld.
Tracing, profiles, Sentry logs and automatic session tracking are disabled. Grafana, Loki and Mimir continue to
own operational telemetry. Missing ingestion configuration disables local exception reporting; invalid configured
destinations or roles are rejected.

Build and check the shared integration with:

```bash
./gradlew :platform:ktlintCheck :platform:test :platform:glitchtipJar :websockets:installDist :technical-analysis-flink:uberJar
```

After normal reviewed image publication and Kargo promotion, verify the actual revision and DSN on the forwarder
and both Flink process types. Run the explicit synthetic smoke once in each role and verify its GlitchTip event's
service, release, logger tag and exception stack frames. The smoke also sends a log-only event to verify that errors
without a throwable retain their component. It is never run automatically at service startup. In the forwarder, invoke:

```bash
java -cp '/app/lib/*' ai.proompteng.dorvud.platform.observability.GlitchTipSmoke
```

In each Flink process, invoke:

```bash
java -Dlog4j.configurationFile=/opt/flink/conf/log4j-console.properties \
  -Dlog.file=/tmp/glitchtip-smoke.log -cp '/opt/flink/lib/*' \
  ai.proompteng.dorvud.platform.observability.GlitchTipSmoke
```

Preserve existing checkpoint and savepoint identities, then verify restored jobs, completed checkpoints and fresh BTC/ETH/SOL features.
An SDK flush, healthy Pod or synthetic issue alone does not establish market-data or trading acceptance.

With `ENABLE_BARS_BACKFILL=true`, the WebSocket forwarder reconciles provider bars every minute on a dedicated
single-threaded blocking-I/O dispatcher serialized with trade backfill so historical recovery never competes with live
WebSocket frames or overlaps itself. It waits up to a short startup grace for the primary WebSocket subscription to
settle before starting its first pass, then uses five-minute overlapping windows and repeats the full lookback hourly
or when requested symbols change. Every request page uses the same completed-minute cutoff. Full scans have a
180-second deadline and incremental scans have a 60-second deadline. Backfill and trade recovery publish through a
dedicated `KafkaProducer` (`<clientId>-backfill`, capped at 8 MiB buffer memory) in ack-bounded, paced batches so a
single-partition burst can never saturate the live producer buffer or flip live readiness on a backfill error. REST
recovery requests use `BACKFILL` priority on `AlpacaRestClient`, reserving two HTTP slots for real-time latest polling
while preserving shared 500 ms request spacing and provider rate-limit backoff.

Bar recovery seeds delivered coordinates and full market payloads from a bounded, read-only, group-less
`read_committed` scan of retained Kafka bar history using the existing forwarder identity (never committing offsets).
Exact payload repeats are skipped; genuine provider corrections and missing minutes still publish. A bar whose
acknowledged revision was observed at or after the current scan timestamp is deferred so an older in-flight REST
snapshot cannot overwrite a newer live WebSocket bar. When retained history is unavailable, provider gap recovery
continues and retries seeding on subsequent passes.

Startup trade backfill fetches the full bounded lookback window (`sort=desc`, capped by `TRADES_BACKFILL_MAX_RECORDS`)
so prior crash-loops never skip outage gaps, seeds known identities from a tail-capped `read_committed` scan of retained
Kafka trade history (`ws` and `rest` sources only, strictly excluding `latest_rest` samples), bounds live and backfill
identity tracking in memory, and retries transient failures with exponential backoff even on static-symbol
configurations. Backfill publishes in chronological, ack-bounded, paced chunks of 64 trades. Both bars and trades
recovery keep `source=rest` and their actual recovery `ingestTs`, and neither satisfies live WebSocket freshness gates.

During the regular IEX session, the core forwarder reconnects if no provider market-data event arrives within
`ALPACA_MARKET_DATA_READ_IDLE_TIMEOUT_MS` of the subscription or the last event. This check also runs when the WebSocket
keeps sending control frames. REST recovery cannot reset the provider-event clock.

Each market-data connection has one ten-second establishment deadline covering the HTTP upgrade, authentication and
complete subscription acknowledgement. Expiry cancels that attempt before the feed reconnects. The deadline ends at
authenticated acknowledgement, so healthy streams can continue indefinitely. Crypto publication also requires its
acknowledged channel membership; early frames cannot allocate sequences or enter Kafka.
Startup trade backfill runs alongside acknowledgement processing after the primary subscription settles (or grace
expires). Paginated REST recovery cannot consume the establishment deadline or delay live publication, and session
shutdown cancels its recovery job.

## Crypto source events

The forwarder opens the Alpaca `v1beta3/crypto/{location}` websocket with the same `ALPACA_KEY_ID` and
`ALPACA_SECRET_KEY` used by the equity connection. `ALPACA_CRYPTO_SYMBOLS` supplies unique `BASE/QUOTE` pairs,
`ALPACA_CRYPTO_LOCATION` selects `us`, `us-1`, or `eu-1`, and `TOPIC_CRYPTO_EVENTS` names the Kafka topic.
The committed configuration collects `BTC/USD`, `ETH/USD`, and `SOL/USD` from `us`. It subscribes to trades, quotes,
minute bars, updated bars, and order books. Authentication, subscription acknowledgement, Kafka delivery,
freshness, and reconnect checks run on weekends and holidays. Sparse trades and updated bars require subscription
acknowledgement without inventing a minimum event rate. Quotes, minute bars, and order books require fresh delivery.

Crypto events use their native payload shape, independently of the equity decoder. The decoder validates pair
identity, timestamps, positive prices, fractional quantities, unsigned 64-bit trade IDs, taker side, bar consistency,
and order-book levels. Zero-volume midpoint bars may have zero VWAP. Order-book reset flags and zero-size deletions
remain intact. Numeric JSON literals retain their original text through Kafka serialization, including decimals
that cannot pass through `Double` exactly. Control frames do not advance the provider-event clock.

All crypto channels share one topic keyed by pair. Envelopes bind `provider=alpaca`, the location as `feed`,
`marketSession=continuous`, and `delayClass=real_time_crypto`. Sequence numbers order a pair's events within a process;
Kafka topic, partition, and offset identify retained records across restarts. The producer retains every validated
provider event, including repeated book snapshots. It does not reconstruct a book or supply REST replacements.

The existing archive job consumes this topic through its independent crypto source and checkpoint identities.
`ARCHIVE_CRYPTO_TOPIC`, `ARCHIVE_CRYPTO_LOCATION`, and `ARCHIVE_CRYPTO_SYMBOLS` bind the allowed source.
Its initial read starts at the earliest retained crypto offset. Existing archive sources keep their offsets and
restore identities. The archive revalidates the envelope and native payload before inserting into
`signal.crypto_market_events_v1`. The table stores nanosecond event and ingestion timestamps, native JSON,
sequence, and Kafka coordinates. Use `FINAL` or deduplicate by source coordinates when reading retries from the
at-least-once JDBC sink. Kafka retains seven days; ClickHouse retains thirty days.

Roll out the Kafka topic first. The Torghut schema hook creates the table, and the existing `signal_publisher` user
receives `INSERT` on that table. Reviewed image publication and Kargo promotion then deliver the archive and producer.
The production credentials remain in the existing secret references. To prove ingestion, compare native Kafka
records with ClickHouse rows by source coordinates and check BTC/USD, ETH/USD, and SOL/USD, all channels, exact payloads, and timestamp
precision. Readiness and a completed checkpoint alone do not prove this path.

The shared synthetic fixture is `fixtures/alpaca-crypto-v1.json`. `ForwarderCryptoTest` drives real local equity and
crypto websockets through the production forwarder and checks its Kafka sends and shared authentication.
`CryptoMarketDataArchiveTest` checks source binding, JDBC parameters, and savepoint identities.
`CryptoMarketDataClickhouseIntegrationTest` uses the existing guarded disposable ClickHouse service to exercise
the production schema and JDBC statement, including exact decimal payloads, nanosecond timestamps, and retry deduplication.
The provider contract is [Alpaca's real-time crypto data reference](https://docs.alpaca.markets/us/docs/real-time-crypto-pricing-data).

## Crypto Flink features

The raw crypto archive and derived features have separate contracts. The existing TA Flink job consumes
`bayn.market-data.crypto.v1` through its crypto feature branch. Native minute bars and updated bars drive rolling
price/volume features, EMA 12/26, MACD, RSI 14, Bollinger bands, five- and thirty-minute weighted closes and source VWAP,
and volatility over sixty log returns. Quotes, trades, and order books remain available in the raw archive; this
feature definition does not derive indicators from those channels.

`TA_CRYPTO_TOPIC`, `TA_CRYPTO_LOCATION`, and `TA_CRYPTO_SYMBOLS` bind the source. `TA_CRYPTO_FEATURES_TOPIC` selects
`bayn.market-data.crypto.features.v1`. The branch uses the existing TA Kafka credentials and starts at the retained
beginning on its first deployment. Its own source, keyed state, and sink IDs preserve the currently deployed equity
graph's checkpoint identities. The branch adds no Flink deployment or brokerage account.

`dorvud.crypto-continuous-1m.v2` runs across UTC midnight, weekends, and holidays. Messages use
`dorvud.crypto-market-feature.v2`. Their direct `priceWindow` contains exact decimal price and fractional volume
values from actual observed bars in the latest 30-minute context. The first real completed bar is sufficient;
missing historical minutes do not delay this price feature or create a 30-bar admission requirement.

Recursive indicators keep their
original seed as the bounded bar buffer advances. The last 61 canonical bars remain correctable; older corrections
are rejected and counted, while their raw records remain retained. A missing minute resets recursive warmup and makes
affected optional technical values `WARMING` or `GAP` according to their own lookback. The observed `priceWindow`
remains available through historical gaps. No missing bars are invented. Newer native updated bars replace their minute
by ingestion nanoseconds and then Kafka partition/offset, recomputing the current feature. Checkpoints retain the
recursive seed, canonical bars, hash chain, and last emitted semantic ID.

Feature messages contain readiness for each optional technical value, exact decimal observed price/volume values, technical
scalars in integer-string micros or ppm, actual computation time, producer revision, and raw source references.
Each reference binds nanosecond event/ingestion time, Kafka coordinates, and a native JSON content hash. A history
hash chain binds earlier canonical inputs that contribute to the recursive seed. The feature ID hashes canonical
material and excludes computation time and producer revision, so equivalent recovery produces the same semantic ID.

The archive consumes the derived topic with `ARCHIVE_CRYPTO_FEATURES_TOPIC`, validates its definition, source,
availability, and hashes, and writes the original message to `signal.crypto_market_features_v1`. The existing
`signal_publisher` identity receives only `INSERT` on the new table. Derived Kafka messages retain seven days and
ClickHouse retains thirty days. Readers deduplicate at-least-once retries by derived topic, partition, and offset,
using `FINAL` for the replicated replacing table. The topic and table keep their existing names; their native
feature payload must satisfy v2. Retired v1 feature payloads are not emitted or decoded.

Roll out the feature topic, then the schema/grant, then the Kargo-promoted TA and archive images. Acceptance requires
actual derived Kafka messages for BTC/USD, ETH/USD, and SOL/USD, raw-input joins and feature recomputation, exact ClickHouse payloads
on both replicas, and completed checkpoints after savepoint restore. A ready Pod or raw archive row does not prove
the derived path.

## Latest quote and trade observations

The producer can supply missing IEX quotes and trades with Alpaca's bulk
[latest-quotes](https://docs.alpaca.markets/us/reference/stocklatestquotes-1) and
[latest-trades](https://docs.alpaca.markets/us/reference/stocklatesttrades-1) endpoints. Enable it either with
`ALPACA_LATEST_SYMBOLS` (shared quote/trade list for static equity symbols that have neither quote nor trade WebSocket
subscriptions) or independently with `ALPACA_LATEST_QUOTE_SYMBOLS` and/or `ALPACA_LATEST_TRADE_SYMBOLS` (mutually
exclusive with `ALPACA_LATEST_SYMBOLS`, allowing asymmetric WebSocket quote and trade channel allocations such as 22
bars + 7 quotes + 1 trade within the 30-unit IEX Basic limit). The configuration requires one shard and the existing
IEX feed. Absent symbol lists disable polling.

During IEX premarket and postmarket, the existing latest-quote request can also check quiet WebSocket symbols.
The forwarder reports `market_data_channel_provider_quiet` only when each provider timestamp exactly matches
a WebSocket quote acknowledged by Kafka on this subscription and streamed bars remain current. The comparison
expires after `ALPACA_LATEST_MAX_AGE_MS`. These checks leave the reported quote age and fresh symbol count intact.
They never publish a quote, advance a sequence or relax regular-session readiness. Missing evidence, a changed
quote or an outstanding delivery keeps the stale channel unhealthy.

`ALPACA_LATEST_POLL_INTERVAL_MS` defaults to 2,000 ms and accepts values from 1,000 to 60,000 ms. Each pass requests both
channels and pipelines Kafka sends per channel before awaiting broker acknowledgements; the next pass starts after the
current pass finishes and any remaining interval from pass start elapses. `ALPACA_LATEST_MAX_AGE_MS`
defaults to 10,000 ms and accepts values from 1,000 to 10,000 ms. A five-second deadline bounds each channel's request
and Kafka acknowledgements, including interruption of a blocking Kafka send. The shared REST client waits at least
500 ms after each HTTP request completes before starting another, including every historical recovery page, and
applies provider retry and reset headers. A rate limit without usable headers delays requests for 60 seconds. Each HTTP
request has a ten-second deadline; expiration is a retryable failure, while caller cancellation still propagates.
These are per-process limits; production uses one replica
with a Recreate rollout.

Emitted version-2 envelopes use `source=rest_latest`. They preserve provider event timestamps, numeric values,
exchanges, conditions and trade IDs, and record actual HTTP arrival time in `ingestTs`. Alpaca's latest-trade endpoint
excludes odd lots and other trades that do not update bar prices. Repeated polling also omits intermediate events.
These records are point samples. Both technical-analysis trade-volume aggregators exclude them before creating
microbars. Provider bars continue to supply Bayn's volume and technical features.

The poller validates each response before publication. Missing symbols produce no observation; stale or future events
are omitted; malformed responses fail that channel. It retains deduplication state only after Kafka acknowledges the
record. Failed publication remains retryable, acknowledged observations cannot regress in event time, and shutdown
cancels the polling task. Restarts may republish an equivalent sample with new transport coordinates.

Quote shape, identity, finite nonnegative values and timestamp syntax are validated before age filtering. Stale and
future quotes are then omitted before checking executable prices, so an expired closing quote with a zero ask cannot
discard fresh quotes for other symbols. Quotes within the age bound still require positive, non-crossed prices.

`/readyz` reports `latest_rest_observations` separately from WebSocket gates. It includes configured symbols,
acknowledged provider event times, unavailable symbols and channel errors. An old acknowledged value becomes
unavailable when its provider age exceeds the configured bound, even when HTTP remains successful. REST publication
does not satisfy WebSocket subscription or event-freshness gates. Bayn still applies its own snapshot and Jev pricing
checks. The Kafka record retains sample provenance; Bayn's snapshot binds normalized values and source coordinates.
ClickHouse quote and trade archive rows retain normalized values and Kafka coordinates, but omit the `source`
discriminator and complete provider payload. Preserve the original Kafka envelopes when acquisition provenance is
required beyond Kafka's configured retention period.

Roll out the TA sample exclusions and the producer implementation first. Verify the deployed TA image contains the
exclusion before adding latest REST observation settings through GitOps. The shared IEX plan streams completed bars for all
22 source symbols, plus live WebSocket quotes for `AAPL,AMZN,GOOGL,META,MSFT,NVDA,QQQ` and WebSocket trades for `NVDA`,
within the existing 30-unit admission budget (`22 bars + 7 quotes + 1 trade = 30`). The remaining 15 quote symbols and 21
trade symbols (including benchmark `SPY`) use 1,000 ms split latest REST polling (`ALPACA_LATEST_QUOTE_SYMBOLS` and
`ALPACA_LATEST_TRADE_SYMBOLS`). Bayn's entry candidates and the retained Torghut candidate configuration keep their quote/trade paths. `IWM,SMH,TSLA` retain native streamed bars but receive sampled quotes/trades (`QQQ` streams native quotes and bars with sampled trades);
their trade-derived microbars are no longer populated from the stream, so do not admit them to an execution universe
requiring tick-volume evidence without reviewing this source allocation.

The plan removes completed REST-bar polling from the live decision path. The six additional Bayn equities otherwise
race the two-second minute decision cut when the next poll observes a newly completed provider bar. Streaming their
native bars improves arrival opportunity without revising an immutable cut or extending data/inference deadlines.
The pod-template subscription-plan annotation rolls the env-based configuration through normal GitOps. Activation
requires regular-session proof of subscription acknowledgements, actual bar-to-feature arrival, and candidate coverage.
Access checks and readiness alone cannot establish this. Existing historical captures retain their gaps, and completing
the input stream does not establish a profitable strategy.

Disabling polling does not remove retained sampled records. Keep compatible volume exclusions during rollback, or
verify that restored offsets cannot replay sampled records into an older volume consumer.

`fixtures/alpaca-latest-v1.json` is a shared provider-to-envelope fixture checked by the real producer publication path
and Bayn's immutable snapshot/replay tests. Run producer and consumer checks from this directory:

```sh
./gradlew :platform:test :websockets:test :technical-analysis:test :technical-analysis-flink:test
./gradlew :platform:ktlintCheck :websockets:ktlintCheck :technical-analysis:ktlintCheck :technical-analysis-flink:ktlintCheck
```

See [the Flink guide](technical-analysis-flink/README.md) for contracts, state migration, and validation, and the
[Bayn streaming design](../../docs/bayn/streaming-market-data-design.md) for the consumer and replay architecture.

Run the producer checks from this directory:

```sh
./gradlew :technical-analysis-flink:ktlintCheck :technical-analysis-flink:test :technical-analysis-flink:uberJar
```

Normal deployment uses the repository's reviewed main, image publication, Kargo promotion, and Argo reconciliation.
Checkpoint compatibility and actual source-to-consumer behavior are separate acceptance checks.

## Consolidated SIP shadow forwarder

Run SIP in a separate equity forwarder with `ALPACA_FEED=sip`, one WebSocket owner, and no `ALPACA_LATEST_SYMBOLS`.
Do not add SIP to `ALPACA_OBSERVATION_FEEDS` on the IEX forwarder. Set `SYMBOLS` and `SYMBOLS_ALLOWLIST` to the same
sorted, unique, explicit roster, and set `MARKET_DATA_UNIVERSE_ID` and `MARKET_DATA_UNIVERSE_SYMBOL_HASH` to its
versioned identity and SHA-256 (uppercase symbols joined by commas, without whitespace or a trailing newline).
For the [Wave 4H roster](https://github.com/proompteng/lab/pull/16372), these are `torghut-core-equity-sip-v1` and
`89de937a84155ab0cffdfbc5687edf0ace82f68dcd07ffcdc724c58efb28960b`.

- Set `ALPACA_MARKET_DATA_CHANNELS=bars,quotes,trades` for 219 symbol-channel subscriptions at 73 symbols.
  `updatedBars` counts separately if enabled.
- Declare paid access with `ALPACA_MARKET_DATA_ENTITLEMENT=algo_trader_plus` (local ceiling 400), or set
  `ALPACA_MAX_SYMBOL_CHANNELS=219` against a verified paid account. The explicit limit accepts 1–400 and can tighten
  the Plus ceiling. An undeclared plan defaults to 30, and an explicit `basic` plan cannot exceed 30. These
  settings configure local admission; Alpaca still decides whether the credentials can subscribe.
- Set `TOPIC_BARS_1M`, `TOPIC_QUOTES`, `TOPIC_TRADES`, and `TOPIC_STATUS` to distinct shadow topics, for example
  `bayn.market-data.sip.{bars.1m,quotes,trades,status}.v1`. The existing `torghut.*` and other `bayn.market-data.*` routes
  are reserved. SIP records carry `feed=sip`, `delay_class=real_time_consolidated`, `universe_id`, and
  `universe_symbol_hash`. Optional historical recovery requests `feed=sip` and retains `source=rest`.
- Alpaca [admission errors](https://docs.alpaca.markets/us/docs/streaming-market-data) 405 (symbol limit), 406
  (connection limit), and 409 (insufficient subscription) mark SIP unready and stop its reconnect loop. Correct
  the roster, connection ownership, or account entitlement before restarting the forwarder.

This configuration does not activate a SIP deployment or change what IEX, delayed SIP, or Bayn consume.

## Producer stall diagnostics

Deduplication uses one bounded insertion-ordered store per cache. Expired keys are removed from that store;
duplicate hits neither extend their first-seen TTL nor move them to the back of the eviction order. Kafka delivery
callbacks retain only delivery metadata and an optional bar identity, not the decoded envelope. These bounds keep
normal TTL turnover and stalled broker acknowledgements from retaining obsolete keys or a second payload copy.
They do not make late records fresh or replace Kafka acknowledgement and source-provenance checks.

The websocket process binds Micrometer JVM memory, buffer, GC, and thread meters once at startup. Its GC observer
closes on shutdown, normal completion, and startup failure. Heap and thread gauges are sampled by the existing
`/metrics` scrape; GC pause counters and maxima come from JVM notifications. No new per-record timing or observer
loop runs in Kafka publication. Torghut Alloy retains these meters with the existing `job="torghut"`,
`namespace="torghut"`, `service="torghut-ws"`, and pod labels every thirty seconds.

Missing upstream market events keep readiness false without escalating channel starvation into a process restart.
The existing WebSocket idle watchdog owns reconnection. Authentication, Kafka and trade-update failures retain their bounded
liveness escalation, and market-data freshness checks remain required for readiness.
A completed core market-data proxy CONNECT failure is classified as `alpaca_proxy_tunnel` and refreshes the existing
liveness deadline only while the Kafka and trade-update gates are healthy. It never marks the feed ready. If
retries stop making progress, the same liveness deadline still expires; other failures keep their existing behavior.

During a stall, align `torghut_ws_kafka_send_latency_seconds_{count,sum,max}`, send errors, readiness, pod restarts,
`jvm_memory_used_bytes{area="heap"}`, `jvm_memory_max_bytes{area="heap"}`, `jvm_gc_pause_seconds_{count,sum,max}`,
and `jvm_threads_states_threads` for the same pod and time window. The central collector also retains the producer's
three `container_cpu_cfs_*` counters. Divide the throttled-period rate by the total-period rate only when the
denominator is positive, then compare with CPU use and the configured limit. Do not treat an absent series as zero.
GC pause timers appear after a GC event; their window maximum is not a whole-session percentile. Container working
set includes memory outside the JVM heap. Exit 137 alone does not prove OOM; retain Kubernetes termination reasons,
probe-failure events, and previous-container logs alongside the metrics.

Local WS dev: copy `websockets/.env.local.example` to `.env.local`, fill Alpaca sandbox creds, and run `./gradlew :websockets:run` to stream into a local Kafka; `.env`/`.env.local` are auto-loaded (system env still wins). To get local infra only, run `docker compose -f websockets/docker-compose.local.yml up --build` for Kafka + UI, then start the forwarder separately with your env loaded; use symbol `FAKEPACA` for quick smoke.
