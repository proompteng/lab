# Signal Publisher

Publishes finalized, content-addressed Alpaca adjusted-daily snapshots and exchange-session manifests to Signal
ClickHouse. The feed, versioned universe ID, and canonical symbol hash are explicit in every V2 snapshot; production
uses delayed consolidated SIP after the session is finalized. It is the only writer for its three current publication
tables, and Bayn consumes them read-only.

The same binary supports `daily` and the explicitly bounded `backfill --start DATE --end DATE` command. Production
runs use immutable promoted images and renders only the scheduled writer. A historical backfill requires a reviewed
one-off Job with a unique name; it is removed after completion and never retained as an inert base manifest. See
[`docs/signal/adjusted-daily-publications.md`](../../docs/signal/adjusted-daily-publications.md) for the data
contract and operating procedure.

```sh
bun run --filter @proompteng/signal-publisher test
bun run --filter @proompteng/signal-publisher tsc
bun run --filter @proompteng/signal-publisher lint
bun run --filter @proompteng/signal-publisher lint:oxlint
bun run --filter @proompteng/signal-publisher lint:oxlint:type
bun run --filter @proompteng/signal-publisher build
```

Quorum inserts group bars and exchange sessions by the tables' yearly `session_date` partition, then split each year
into batches of at most 5,000 rows. Symbol-ordered input therefore does not create a new part for the same year in
each mixed-year batch. Each insert retains deterministic content deduplication, both-replica acknowledgment and
sequentially consistent readback. Finalization still verifies every staged row before appending the manifest.

Each insert derives its quorum wait and server execution limit from the configured client request budget: 80% for
quorum, 90% for server clock time, then the full client timeout. The production 180-second budget therefore allows
144 seconds for quorum and 162 seconds on the server. Query profile counters are enabled for these writes, and each
acknowledged batch logs its query ID, row count and elapsed time. Scheduled and recovery Jobs allow one hour for
bounded retries, preserving exact partial-stage recovery after an unknown write outcome.

## Independent macro swing growth history

The `macro-swing-growth-v1` preset publishes daily data only. It does not schedule a writer, subscribe to a stream,
or select a Bayn strategy. Leave `bayn-universe-v2` and the five-ETF `cross-asset-taa-v1` CronJob unchanged.

In a separate GitOps review, define a new `torghut/signal-macro-swing-growth-publisher` CronJob. Use the
[scheduled writer](../../argocd/applications/torghut/clickhouse/signal-publisher-cronjob.yaml) as the pod template.
Give the new CronJob and pod distinct name labels. Keep the promoted image and matching revision, repository and digest,
ClickHouse settings, Paper credentials, security context and deadlines. Set these fields under `spec`:

```yaml
schedule: '0 21 * * 1-5'
timeZone: America/New_York
concurrencyPolicy: Forbid
```

In the `publish` container, **replace all five** `bayn-universe-v2` environment references with the single ID below.
Keep the other environment entries, including the 90-minute finalization lag and 180000 ms timeout.

```yaml
args: ['daily']
env:
  - name: SIGNAL_UNIVERSE_ID
    value: macro-swing-growth-v1
```

The ID supplies the following defaults. Explicit symbols and hash must match the preset. Neither `SIGNAL_START_DATE`
nor `--start` can precede the first common session.

```text
SIGNAL_SYMBOLS=AMD,AVGO,COHR,CRDO,DBC,EEM,EFA,GLD,IEF,LITE,MRVL,MU,NVDA,SPY,TLT,VNQ,WDC
SIGNAL_UNIVERSE_SYMBOL_HASH=ce9c46af1661add765e94bf82289c389e1e432dda7ddf7a16d6a90a7a47ece2a
SIGNAL_START_DATE=2022-01-27
SIGNAL_ALPACA_FEED=sip
```

The hash is SHA-256 of the sorted, comma-separated symbols, not the Bayn policy hash. The publisher requests
[historical bars](https://docs.alpaca.markets/us/reference/stockbars) with `timeframe=1Day`, `adjustment=all` and
`feed=sip`. The [$0/month Basic plan](https://docs.alpaca.markets/us/docs/market-data-faq) requires an end time at
least 15 minutes old. The preset also rejects finalization lags below 15 minutes. Every returned session needs exactly
one bar per symbol.

For a backfill through the finalized session on 2026-12-11, use the same image and environment in a uniquely named,
reviewed [one-off Job](../../docs/signal/adjusted-daily-publications.md#operator-invocation). Avoid overlap with
either scheduled writer. Set the container arguments to run `node dist/main.js backfill --start 2022-01-27 --end 2026-12-11`:

```yaml
args: ['backfill', '--start', '2022-01-27', '--end', '2026-12-11']
```
