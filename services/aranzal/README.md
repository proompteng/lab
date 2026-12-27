# Aranzal

Aranzal is an Alpaca IEX paper research service. The deployed binary observes market data and records messages. It has no broker order transport. The offline simulator and model trainer use the same ordered deliveries as the observer. No model or return target has been qualified for trading.

```mermaid
flowchart TB
    AP["Alpaca Basic / IEX only<br/>SPY and 15 stocks"] --> WS["WebSocket / full JSON arrays<br/>Record receipt time before decoding"]
    WS --> ACK{"All 6 channels<br/>acknowledged?"}
    ACK -- No --> STOP["Report provider error<br/>No fabricated session"]
    ACK -- Yes --> CHECK["Validate timestamps, venue and sequence"]
    CHECK --> OBS["Rust / single writer in memory<br/>Books, rolling statistics and peers"]
    CHECK --> FILE["Private volume / 52 GiB limit<br/>Raw frames, 1 s checkpoints"]
    OBS --> G{"Fresh books, status,<br/>SPY and 8 peers?"}
    G -- No --> WAIT["Keep recording<br/>No eligible decision"]
    G -- Yes --> STATE["64 inputs / 3 candidate signals<br/>Untrained control only"]
    STATE --> ST["Status and counts<br/>No broker order path"]
    FILE --> R["Offline Rust replay<br/>Fill, delay, risk and cost simulation"]
    R --> P["Offline Python fit<br/>Net and SPY-relative targets"]
    P --> V["Frozen numeric model<br/>Evaluate on later recordings"]
```

## What makes a decision possible

One Rust writer updates the final book, signed prints, rolling history and peer statistics in RAM. It timestamps an entire WebSocket delivery before decoding, processes every event in order, then evaluates each quoting stock at most once. It never executes Python, a database query or a remote model call inside the decision. The recorder streams the original data arrays to a private volume. Its buffered writes and checkpoints can affect subsequent receive latency.

The [IEX feed](https://docs.alpaca.markets/us/docs/about-market-data-api) covers one exchange. Local quote depth and simulated execution on that venue do not establish the national best price or [Alpaca paper fills](https://docs.alpaca.markets/us/docs/paper-trading). Startup requires exact subscription acknowledgments for quotes, trades, statuses, price bands, corrections and cancellations. Every new connection starts cold. Authentication and controls never enter a capture.

SPY serves as the benchmark. A stock requires an affirmative trading status, fresh quotes, current SPY, eight eligible peers and enough directional prints. An acknowledgment alone cannot establish trading status. A quiet or incomplete stream can produce zero decisions. Check status coverage before interpreting any counts. The published 2026–2028 calendar includes shortened days. New entries start six minutes after the open and stop five minutes before the close.

```mermaid
flowchart TB
    A["At the end of one Alpaca IEX delivery"] --> Q["Final valid quote for one stock<br/>Quotes also update SPY and peers"]
    Q --> F1["20 market measurements<br/>Spread, microprice, depth,<br/>trade pressure and 1-10 s returns"]
    Q --> F2["27 relative and flow measurements<br/>8+ peers, breadth, lag, signed volume<br/>and 10-300 s movements"]
    Q --> F3["17 costs and interactions<br/>Round trip cost, requested amount,<br/>depth, bursts and recovery"]
    F1 --> X["64 numbers in memory"]
    F2 --> X
    F3 --> X
    X --> C["Continuation<br/>Rising price and buying pressure"]
    X --> A2["Absorption<br/>Selling meets a replenished bid"]
    X --> R["Catch-up<br/>Lag closes as demand returns"]
    C --> M["Keep overlapping flags<br/>Evaluate each candidate once"]
    A2 --> M
    R --> M
    M --> H["Offline frozen model<br/>Estimate net and SPY excess in bp"]
    H --> G{"Both positive?"}
    G -- No --> N["Abstain"]
    G -- Yes --> L["Check cash, inventory and risk<br/>Simulate at arrival"]
```

[The input order and formulas](src/model.rs) define the 64 measurements. The three overlapping conditions test buying pressure with relative strength, selling absorbed by a replenishing bid, and recovery from a lag behind SPY and peers. Each condition is a hypothesis. `rules` logs candidates with null forecasts. `fitted` tests a pair of linear or boosted predictions. `grid` uses a frozen 4,096-cell, six-axis table at 120 seconds. Both predicted net basis points and matched SPY excess must be positive to admit a scored candidate. Model calibration must end before the test session opens.

## Running and checking the service

`aranzal serve` reads the two required Alpaca paper credentials from the namespace-local Secret. It performs one subscription check outside the capture window and opens a fresh stream from 09:00 New York time through the scheduled close. A failed connection never substitutes another feed. [Provider code 406](https://docs.alpaca.markets/us/docs/streaming-market-data) indicates that the stream limit has been reached. Never evict another service to obtain a connection.

| HTTP endpoint | What it establishes |
| --- | --- |
| `/healthz` | Process can respond |
| `/readyz` | Credentials are configured and there is no terminal service fault |
| `/status` | Revision, subscription preflight, provider error, live frames, status grants, observation counts, model and order flags |

Check `preflight` and `preflight_provider_code` even when readiness passes. During a session also check `subscribed`, `capture_ready`, `warm`, and the last frame and observation times. The observer always reports `model_loaded=false` and `orders_enabled=false`.

One writer owns the capture directory at `/var/lib/aranzal/captures`. The limit is 52 GiB of files on a 64 GiB volume. A failed recording stays partial. Retain private segments with digests before any authorized cleanup. Never join across a disconnect. The regular session coverage check requires a first receipt by the open, a last receipt in the final second and no gap of 90 seconds or more. This checks received data only. An upstream omission can remain undetectable.

## Offline verification

Use private paths outside the checkout for captures, artifacts, reports and build output. Run from this directory. The digest must come from the original recorded bytes.

```sh
export CARGO_TARGET_DIR="$WORK/target"
cargo build --release --locked
bin="$CARGO_TARGET_DIR/release/aranzal"
"$bin" iex "$CAPTURE" "$SHA256" "$WORK/decisions.jsonl" union 120 rules > "$WORK/decisions.json"
"$bin" replay "$CAPTURE" "$SHA256" "$WORK/orders.jsonl" 100000 394 197 1 union 120 rules > "$WORK/report.json"
```

Arguments after the replay output select simulated starting dollars, arrival and reporting delays in milliseconds, cost multiplier, candidate subset, and hold in seconds. Use `union`, `continuation`, `absorption`, `catch_up` or the unfiltered `all` control. Holds are 30, 120 or 300 seconds. Pass `fitted MODEL` or `grid GRID` in place of `rules` to score a later recording. Output files are create-only. Both input and output hashes accompany each successful report.

The simulator uses four cash-backed slots of at most $5,000 each, caps requests at a tenth of displayed size, and maintains reservations until execution reports arrive. Orders crossing the close are refused. The model uses the book observable at simulated arrival, with due timers preceding an equal-time delivery. An incomplete session or nonflat ending gets a null profit and explicit residuals. Compare costs, open exposure, missing marks, matched principal, SPY-relative profit and observed drawdown together. The observed drawdown excludes unavailable marks.

Run `python -m python.fit --help` for the offline calibration command. Supply three chronological, complete, flat rules replays with the same roster. Each `--session` takes capture, capture digest, orders and report. Training labels describe simulated outcomes of admitted rule attempts. A verified depth or price miss contributes zero, while unavailable marks stay missing. This sampling choice cannot establish outcomes of trades that the rules never admitted. Keep later sessions untouched until the policy is frozen.

Run `cargo test --locked`, `cargo clippy --locked --all-targets -- -D warnings`, `python -B -m pytest -p no:cacheprovider tests` and `sh proof/verify.sh`. See [the formal assumptions and limits](proof/README.md). Counterexamples and synthetic tests check mechanics. Only independent observations can test economic performance.
