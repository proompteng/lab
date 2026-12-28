# Bayn live profitability and execution audit

Use this read-only audit to investigate an equity session on one Bayn account. It is not a strategy qualification,
capital authorization, broker settlement certificate, or instruction to trade. It makes no calls to the broker.

## Connect to the standby

From the repository root, install dependencies with `bun install --frozen-lockfile`. Verify the Kubernetes context and
identity using the [cluster access runbook](../runbooks/galactic-kubernetes-access.md).

Build the auditor with the repository toolchain:

```sh
nix develop --command bun run --filter @proompteng/bayn build:research
```

Run database audits with the Nix Node and shared zlib used for Bayn's production chart renderer.
Both Bun and Node builds with a bundled zlib can generate different chart bytes and reject the original
Jev inference receipts.

Use the CNPG-managed `bayn_audit_ro` login, not the application writer or `bayn_research`. Before rollout, provision
`bayn/bayn-audit-ro-db` through the approved secret-sync path as a `kubernetes.io/basic-auth` Secret with username
`bayn_audit_ro`, its dedicated password, and label `cnpg.io/reload: "true"`. Confirm that CNPG reconciles the role
before Bayn runs [migration 0226](../../services/bayn/migrations/0226_audit_reader_grants.ts) and
[migration 0227](../../services/bayn/migrations/0227_audit_reader_view_grant.ts). If either
migration was recorded before the role existed, have the database owner apply its guarded SQL block on
the primary through the approved administration path. Do not edit migration history. Verify the role can read
`public.orders` but has no write privileges on Bayn tables, and wait for the standby to catch up before running the audit.

Run this in a separate terminal:

```sh
kubectl -n bayn port-forward --address 127.0.0.1 service/bayn-db-ro 55432:5432
```

Through the approved credential path, export `BAYN_POSTGRES_URL` for user `bayn_audit_ro`, database `bayn`, and
host/port `127.0.0.1:55432`. Use a PostgreSQL URI with URL-encoded credentials and no TLS query options. Do not put
the URI or password in CLI arguments, shell history, or an incident report. Export `BAYN_AUDIT_ACCOUNT_ID` for the
verified Alpaca account. Select `--broker-environment sandbox` for Paper or `--broker-environment live` for a live
account. Use an approved copy of the CNPG server CA, or extract only the public `ca.crt` if
authorized to read the CA Secret:

```sh
export BAYN_POSTGRES_TLS=true
BAYN_POSTGRES_CA_PATH=$(mktemp)
export BAYN_POSTGRES_CA_PATH
kubectl -n bayn get secret bayn-db-ca -o jsonpath='{.data.ca\.crt}' | base64 --decode > "$BAYN_POSTGRES_CA_PATH"
export BAYN_POSTGRES_TLS_SERVERNAME=bayn-db-ro.bayn.svc.cluster.local
```

TLS defaults to enabled, with CA path `/var/run/secrets/bayn/postgres/ca.crt` when not set. For a direct standby
connection, leave `BAYN_POSTGRES_TLS_SERVERNAME` unset if the URL host matches the certificate's DNS SAN. With
port-forwarding, the URL still dials localhost, but the TLS name must be a DNS SAN on the CNPG certificate, not
`127.0.0.1`. An unreadable or invalid CA file, an untrusted chain, or a mismatched name fails the audit; never
disable TLS or verification to work around it. If the standby or the audit login is unavailable, stop or replay an
approved offline fixture. Each read uses a bounded repeatable-read, read-only transaction.
The audit freezes each session cut, rechecks the decision inventory in the ledger snapshot, and reads the
exact retained controller and market observations by their recorded identities.

## Monday 2026-11-30: verify the opening cut

Shortly after 09:30 ET, after the first Monday reconciliation and before interpreting any new entries:

```sh
nix develop --command node services/bayn/dist/research/audit-bayn-live-profitability.js --session 2026-11-30 --broker-environment sandbox --format markdown
```

- Compare Monday's **opening ledger quantity** (start of the New York date) and latest ledger/broker quantities for
  GOOGL. Zero at the latest cut does not erase an opening carry. If a later flatten occurred, confirm the canonical
  fill and its accounting receipt. A missing or stale broker snapshot is not a flat snapshot.
- Check that the reconciliation is exact, the broker positions snapshot is at or after the regular open, and no later
  order/fill evidence invalidates it. The scorecard includes the reconciliation timestamp, working orders, and
  unresolved fill counts. A verified zero broker position count means there are no equity positions in that snapshot. An early or missing cut normally yields `INSUFFICIENT_EVIDENCE`, not an EOD failure.
- Rerun Friday independently to check for late fee posting or retained evidence before closing the incident:
  `nix develop --command node services/bayn/dist/research/audit-bayn-live-profitability.js --session 2026-11-27 --broker-environment sandbox --format markdown`.
  Friday's regular close was 13:00 ET (18:00Z). Check for `NON_FLAT_EOD`, `REGULAR_CLOSE_BREACH`, the GOOGL
  $275.31 stop / $275.58 limit, and the controller counts. The
  [recorded Black Friday incident](incidents/2026-11-27-black-friday-googl-unclosed-exit.md) occurred on Alpaca Paper.
  Its regression fixture models that failure for the live auditor; read back the actual paper account separately
  with the existing [paper session audit](intraday-v2-1-execution-upgrade.md#post-close-paper-promotion-separate-reviewed-change). An unmatched fee activity count of zero only describes
  retained activities; verify cash settlement with the authorized broker/accounting readback before declaring it final.
- If positions, working orders, fees, or reconciliation disagree, attach the redacted scorecard to the existing
  incident and escalate to the Bayn operator. Do not cancel, liquidate, rearm, or change authority from this tool.

## Daily after the regular close

Wait for a post-close exact reconciliation covering that day's fills and order events, and for the standby to catch up.
Set `SESSION` to the New York session date (not the invoking machine's UTC date):

```sh
nix develop --command node services/bayn/dist/research/audit-bayn-live-profitability.js --session "${SESSION:?set YYYY-MM-DD}" --broker-environment sandbox --format markdown
```

Use `--from 2026-11-27 --to 2026-11-30 --format json` for per-date machine-readable results (inclusive, up to 31
calendar dates). A date without retained calendar or execution evidence cannot pass. Future dates have no database
cut. Exit status zero means a report was produced, **not** that any session passed; automation should inspect
`sessions[].verdict` and `sessions[].slippageGate.promotion`.

Check `controller.window` before interpreting a quiet day. `controller.passes` counts the full New York date, including
overnight reconciliation. Within the window the audit counts unique completions from the start up to, and excluding,
the end. `longestGapMs` includes the opening and closing gaps, stops at the report time and stays null before the
window starts. A closed window with zero completions triggers `NO_SESSION_CONTROLLER_PASSES`, even if the day
includes overnight checks. A controller can complete passes without finding an eligible trade.

The audit uses retained regular hours when available. If a decision or preparation never recorded those hours,
the audit checks the active controller schedule for that date, including the last observation before the day began.
This covers `firstObservationAt` through `submissionCutoffAt`. The schedule cannot establish closing inventory or
validate exchange hours. Without either source the window is null. Conflicting schedules prevent a schedule-only
audit. A gap measures missing completions. Use broker, network and controller evidence to identify its cause.

| Signal                    | Interpretation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Economics                 | Realized P&L comes from receipt-bound accounting. Direct fees come from fills; posted session-dated regulatory fees are account-only, not guessed by symbol or sleeve.                                                                                                                                                                                                                                                                                                                                              |
| Stranded P&L and exposure | Unrealized P&L is the broker mark in a post-close bound reconciliation that agrees with reconstructed inventory. No valid mark is reported as unknown, not zero.                                                                                                                                                                                                                                                                                                                                                    |
| Turnover                  | Two-sided traded notional divided by opening account equity, multiplied by 252. Each row is a one-session annualized contribution, not a measured annual turnover.                                                                                                                                                                                                                                                                                                                                                  |
| Entry slippage            | Positive is adverse for either side. Quantity-weight fill prices within each intended entry leg, then report leg mean/median separately vs signal, reference, limit.                                                                                                                                                                                                                                                                                                                                                |
| Entry / collar miss       | Rates divide by verified dispatchable entry legs. A collar miss requires zero fills, cancellation or expiration, and a witnessed submit start. The latest IEX quote within one second must have been ingested by then. All quotes tied at that event time must show the opposite side outside the limit.                                                                                                                                                                                                            |
| Protective stop-limit     | Full fills divided by stops with a fill or an observed executable-side crossing. An unfilled remainder when the opposite side crosses the stop and is past the limit is flagged even if the order later fills. A position mark beyond both prices is separately labeled, non-executable evidence. Neither input proves the broker's trigger state.                                                                                                                                                                  |
| Controller and close      | Counts use unique completed controller receipts. The timed-exit clock starts at first fill using its entry plan's maximum hold. Inventory and activity are checked at the provider's regular close independently of later recovery.                                                                                                                                                                                                                                                                                 |
| B0 slippage budget        | Includes flat-to-flat, uniquely attributed Noise Area QQQ/SMH trades; other sleeves do not vote. Sum signed entry and exit bps vs their own benchmarks (signal close or planned entry reference; planned exit reference or precommitted protective price). Both unrounded mean and median must be strictly below **2.5 bp**. The **11.2 bp** full-period and **15.6 bp** recent research breakevens are diagnostic comparisons, not a looser live gate or proof the live policy matches the research configuration. |
| IEX vs SIP                | On completed regular-session minutes matched by symbol and minute start: `10,000 × (IEX close − SIP close) / SIP close`. Report signed and absolute dispersion and unmatched/conflicting minute counts. This measures price drift, not fill slippage or a reconstructed SIP signal.                                                                                                                                                                                                                                 |

`PASS` requires positive net realized P&L, a passing B0 check, timely and exact position evidence, and no known
execution failures or evidence gaps that block those checks. `FAIL` identifies a measured breach or loss;
`INSUFFICIENT_EVIDENCE` is not a pass. Carry-ins/reversals are not invented into closed trips, and missing exit
benchmarks remain unmeasured. The report covers retained Bayn evidence only: a zero count is not proof that a feed,
broker trigger, cash settlement event, or code path without retained receipts was healthy.

## Check how much the result depends on execution prices

Regenerate audits with the current tool before using the scorecard, weekly report or graduation gate. The session field
`decisionPriceSensitivity` holds quantities, fill times, fees and uncovered fills fixed. It replaces only
matched entry and exit prices with their verified target-plan quotes. A signal close, limit, protective
trigger or child order never supplies a missing quote. Compare `coveredFills` and `coveredTradedNotionalMicros`
with the session's fill count and traded notional.

Positive `referenceSlippageMicros` means the observed executions cost more than the quotes. Add that signed
amount once to session net realized P&L to get `repricedNetRealizedMicros`. For buys the difference is fill
minus quote. For sells it is quote minus fill. The calculation weights each difference by its filled quantity,
sums before converting to micros and keeps account fees at the session level.

A missing quote on every fill leaves both dollar measures unavailable. Repriced net also requires complete
fill accounting, verified decisions, settled fees, no working orders, a flat start and an exact, flat end-of-day
reconciliation. This sensitivity cannot predict fills, capacity or live profit. It does not change the verdict.

## Test how much extra cost each session can absorb

`extraCostSensitivity` divides settled net realized profit by two-sided filled notional and expresses the result
in basis points per side. A negative value measures how much cost would have to fall to reach zero. The one-basis-point
stress deducts one part in 10,000 of the full traded notional, rounding the total charge up to a microdollar once.
These figures include posted broker fees and exclude inference and infrastructure. Missing settlement or zero volume
leaves both fields unavailable.

## Compare fills with the consolidated quote

`sipFillSensitivity` replaces each covered buy with the ask and each covered sell with the bid. It uses the latest
supplied SIP quote for that symbol strictly before the fill, up to two seconds old. Both events must be inside the
regular session. A locked, withdrawn or conflicting last quote leaves the fill uncovered. Identical duplicates
share one displayed quantity. When another fill uses the same side of the same quote, only the remaining shares
count toward its size. A new timestamp starts a new quote. This cannot establish actual replenishment.

A positive `touchSlippageMicros` measures how much more the fills cost than those quoted prices.
`repricedNetRealizedMicros` changes only the covered prices, keeps the other fills at their recorded prices, and
requires the same settlement evidence as the decision-price calculation. Each sensitivity starts from the original
session net. Never add the two price effects together.

Always report coverage. Check `outsideRecordedLimitFills` for quoted prices beyond the initial recorded order limit
and `overdrawnQuoteSides` for displayed size exhausted across fills. `excessNotionalMicros` values the excess shares
at the quoted price. The price calculation includes these cases to show sensitivity. Neither the quoted prices nor the
displayed sizes establish that a replacement order would execute. A resting limit can fill without an immediately
marketable quote. Supplying additional quotes can independently reveal stop-limit gaps in the existing audit.

## Offline replay and optional market data

```sh
nix develop --command node services/bayn/dist/research/audit-bayn-live-profitability.js --session 2026-11-27 --format json --fixture /secure/session-evidence.json
```

The audit groups long and short entries by their verified protocol as `JEV_V44`, `JEV_V45`, `JEV_V46` or `JEV_V47`.
Rerun older database audits before comparing versions. Earlier reports grouped v44 through v46 under `JEV_V44`.
Session totals deduct posted fees. The per-sleeve rows deduct only fees attached to individual fills. Execution costs and
timed exits use the same signed accounting as the equity alpha entries. The B0 slippage gate applies to
its registered QQQ and SMH cohort.

Regenerate older audit reports. Each input session requires `expectedSession`. Set it to null when the regular
calendar is known or no active schedule was retained. Otherwise supply the recorded `date`, `submissionOpenAt`,
`firstObservationAt` and `submissionCutoffAt` for the same date.

The input schema is `bayn.live-profitability-evidence.v3` in
[`evidence.ts`](../../services/bayn/tools/reports/live-profitability/evidence.ts). Supply normalized
per-date session rows with fixed `asOf` cut times, canonical UTC timestamps, decimal integer strings for price,
quantity, and dollars, and explicit nulls for unknowns. Quantity/price atoms have nine decimals; money and
reference-price micros have six. The auditor never connects to Postgres in fixture mode. The report schema is
`bayn.live-profitability-audit.v4`. Use the evidence schema for input fixtures.

Postgres reads retained candidate quotes, final bars, and broker position marks. Candidate data is often sparse and
IEX-only. To enrich either mode,
add `--market-evidence /secure/market.json` with normalized rows exported from an authorized read-only archive
(e.g. ClickHouse). Supply real-time IEX/SIP records, not delayed bars or out-of-session last trades. Bar timestamps
are minute **starts**. Supply `bidShares` and `askShares` in whole shares. Use zero shares with a null price
on a withdrawn side and a positive size with a positive price otherwise. Preserve withdrawals so an older quote
cannot appear current. For IEX collar attribution, include `ingestedAt` in UTC alongside the exchange event time `at`.
Quotes without an arrival timestamp remain usable for market reconstruction. Preserve nanosecond timestamps when available.
[Alpaca quotes](https://docs.alpaca.markets/us/reference/stockquotesingle-1) used round lots before November 3, 2025. Normalize those with verified lot sizes before import. Regenerate older input fixtures and market files.
The following example uses normalized prices in microdollars.

```json
{
  "bars": [
    { "symbol": "QQQ", "at": "2026-11-27T15:00:00.000Z", "feed": "iex", "closeMicros": "600012000" },
    { "symbol": "QQQ", "at": "2026-11-27T15:00:00.000Z", "feed": "sip", "closeMicros": "600000000" }
  ],
  "quotes": [
    {
      "symbol": "QQQ",
      "at": "2026-11-27T15:00:59.812345678Z",
      "feed": "sip",
      "bidMicros": "600000000",
      "askMicros": "600010000",
      "bidShares": 200,
      "askShares": 100
    }
  ]
}
```

No pairs means drift is unavailable. A live Postgres read without retained quotes or position marks at the time of a stop crossing
cannot confirm or rule out a gap-through; supply the archived quotes, rather than treating OHLC extremes as an
executable price. Stop the port-forward and remove the temporary CA file when finished. Store outputs only in
approved incident/evidence storage.
