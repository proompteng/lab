# Bayn tools

Keep existing operator commands, maintained research harnesses, and their shared helpers here. Put all new ML, GPU,
and CUDA quant experiments and their evaluators in [`services/bayn/research/`](../research/), not `tools/`.

## Live CronJob Runners

- `bayn-daily-scorecard` runs [`bayn-daily-scorecard.ts`](reports/scorecard/bayn-daily-scorecard.ts) to read the intraday audit and
  same-day shadow receipts.
- `bayn-macro-daily-sleeves` runs [`run-macro-etf-core-rebalance.ts`](macro-etf-core-runner/run-macro-etf-core-rebalance.ts) for F4 and
  [`run-macro-canary-etf-rebalance.ts`](macro-canary-runner/run-macro-canary-etf-rebalance.ts) for O1 in shadow mode.

See the [GitOps guide](../../../argocd/applications/bayn/README.md#daily-shadow-sleeves-and-scorecard) for the deployed
commands and account boundaries. Runner helpers live in [`macro-etf-core-runner/`](macro-etf-core-runner/) and
[`macro-canary-runner/`](macro-canary-runner/).

## Live Profitability & Ops Audits

- [`audit-bayn-live-profitability.ts`](reports/live-profitability/audit-bayn-live-profitability.ts) and
  [`audit-intraday-alpha-session.ts`](reports/intraday-alpha/audit-intraday-alpha-session.ts) audit execution and costs.
  [`bayn-weekly-attribution-report.ts`](reports/weekly-attribution/bayn-weekly-attribution-report.ts) checks and combines retained receipts.
- [`evaluate-live-graduation.ts`](reports/live-graduation/evaluate-live-graduation.ts), [`verify-sip-vs-iex-shadow.ts`](market-data/verify-sip-vs-iex-shadow.ts),
  and [`verify-monday-cutover.ts`](operations/cutover/verify-monday-cutover.ts) validate qualification and cutover evidence. A passing
  report does not grant trading authority.
- [`run-multi-account-daily-sleeves.ts`](multi-account-daily-sleeves/run-multi-account-daily-sleeves.ts) is the operator CLI for the separate Paper
  sleeves. Follow the [multi-account runbook](../../../docs/bayn/multi-account-sleeve-architecture.md).

## Active S3 Research Harnesses & Colab Exporters

- [`export-dev-cube.ts`](research/dev-cube/export-dev-cube.ts) exports only the development split for the existing
  [Colab GPU harness](../colab/README.md). Do not export the sealed holdout.
- [`research-macro-portfolio-v3.ts`](research/etf/research-macro-portfolio-v3.ts) is an offline portfolio replay, not a CronJob.
  The [F4 dual-horizon study](research/macro-etf-core/macro-etf-core-dual-horizon.ts) and
  [O1 replay](research-etf-canary-macro-v2.ts) retain their own inputs and protocols.
- [`research-8yr-unseen-intraday-oos.ts`](research/intraday/research-8yr-unseen-intraday-oos.ts),
  [`research-10yr-16etf-noise-area.ts`](research-10yr-16etf-noise-area.ts), and
  [`research-10yr-pure-etf-dual-horizon.ts`](research/etf/research-10yr-pure-etf-dual-horizon.ts) replay archived equity and ETF data.
  The [volatility-regime study](research-10yr-vol-regime-carry.ts) remains available.
- [`research-lib/`](research-lib/) owns archive digest checks, calendars, and shared statistics.
  [`history.ts`](market-data/history.ts), [`backfill.ts`](market-data/backfill.ts), and [`history-store.ts`](market-data/history-store.ts) support the
  [offline history workflow](../README.md#historical-data-workflow). [`equity-edge-screen.ts`](research/equities/equity-edge-screen.ts)
  screens archived candidates.

Use [`package.json`](../package.json) for build and CI commands. Reproduce retired studies at the exact revisions
linked in their [evidence reports](../../../docs/bayn/README.md#research-evidence), not on current
`main`. The retired [calendar-event schedule](https://github.com/proompteng/lab/blob/4b25eaee338c3c4766360108733da2f266dff493/services/bayn/tools/research/event-calendar-etf-calendar.ts)
is also archived there. Keep sources for maintained studies at their recorded paths.

## Historical acquisition benchmark

[`benchmark-history-acquisition.ts`](benchmarks/benchmark-history-acquisition.ts) compares end-to-end acquisition
against the serial implementation with the same two-session synthetic fixture: 26 pages and 420 rows. It uses
cold directories, simulates 160 ms per bar response and 40 ms per quote or trade response, and checks identical
request URLs, page and chunk hashes, and manifest bytes. It does not contact Alpaca or time replay export.

Run from the repository root after installing Bayn dependencies. The temporary modules use the two acquisition
sources from the serial revision so no branch switch is needed:

```bash
(
  set -euo pipefail
  serial=66b8c4ed47b181e236c1da020b04dfea07a0ec84
  client=services/bayn/src/market-data/alpaca-history/client.ts
  backfill=services/bayn/tools/market-data/backfill.ts
  serial_client=$(mktemp "${client%.ts}.serial.XXXXXX")
  serial_backfill=$(mktemp "${backfill%.ts}.serial.XXXXXX")
  trap 'unlink "$serial_client"; unlink "$serial_backfill"' EXIT
  mv "$serial_client" "$serial_client.ts"
  serial_client+=.ts
  mv "$serial_backfill" "$serial_backfill.ts"
  serial_backfill+=.ts
  git show "$serial:$client" > "$serial_client"
  git show "$serial:$backfill" |
    sed "s|alpaca-history/client'|alpaca-history/$(basename "${serial_client%.ts}")'|" > "$serial_backfill"
  bun services/bayn/tools/benchmarks/benchmark-history-acquisition.ts "$serial_backfill"
)
```
