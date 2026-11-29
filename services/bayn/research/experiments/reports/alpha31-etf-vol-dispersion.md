# ALPHA-31: Macro-neutral sector dispersion and SIP crisis collar

**No promotion.** The six preregistered ETF trials did not clear the development gates. The two
primary sleeves cut modeled drawdown at the formal 2.5% shadow stake, but neither separated from
Macro V3 or beat SHY on standalone compound growth at 5 or 10 bp. The sealed holdout stayed
untouched, with zero looks. No capital authority changed. The archive CUDA benchmark remains blocked
at scoped Colab runtime allocation.

## Method

The [preregistration](alpha31-preregistration.md) and complete trial list were committed as
[`2eb8d27af`](https://github.com/proompteng/lab/commit/2eb8d27affffe4eb8401dc0c87dfc459c05a696f)
before looking at candidate scores. Galactic scored
[`791891cf6`](https://github.com/proompteng/lab/commit/791891cf621bbde9136c1ddfa025c5440663acdf).
The development window has 2,012 sessions from 2016-01-04 through 2023-12-29, 30 daily US ETF columns,
and 2,469,742 observed adjacent log returns in 16 RTH SIP series. ARKK and XBI have intraday series
but cannot be held. The study and its transfer do not include crypto, stock returns, or post-cutoff
prices. The canonical playground pack is shared infrastructure; this study selects its ETF panel and
the exact 5 bp equity-only B0 and Macro V3 replays.

[Barndorff-Nielsen and Shephard](https://doi.org/10.1093/jjfinec/nbh001) and
[Andersen, Bollerslev and Diebold](https://www.nber.org/papers/w11775) motivate the realized variance
and bipower separation. The SIP calculation treats each session independently. No difference crosses
the overnight seam or a missing 5-minute slot. Signed semivariance is RS+ minus RS−, not an estimate
of jump direction in isolation. The downside jump trigger also requires the [Huang and Tauchen](https://doi.org/10.1093/jjfinec/nbi025)
tripower-quarticity ratio statistic. Cross-sector absorption uses the largest eigenvalue share of
the common-slot correlation matrix for the six sectors with SIP coverage.

Track A projects causal rolling macro forecasts onto two simultaneous constraints. Across the grid and
training worlds, the largest sector-dollar residual was 3.63e-16 of NAV and the largest
estimated sector-beta residual was 3.42e-16. SHY is separate funded margin. Those
constraints apply to target weights, not realized net return correlations or holdings after price drift.

Track B selects a fixed defensive recipe only when the strictly prior estimated log-growth increment
over SHY clears the preregistered hurdle. The calibration uses an incumbent-only formal opening cap and
a single fixed micro stake. The final log-growth comparison uses the exact TypeScript allocator, not
the fit proxy. It has the same dates, funded SHY carry, and already-net sleeve returns in both replays.

## Development evidence

Canonical evaluation used all six trials in the 5 and 10 bp cross-trial folds and evaluated both
primaries at 0/2/5/10/15 bp. The canonical report contains net Sharpe, DSR, PBO, B0 and Macro V3
correlations, ex-top-one, inverse-volatility, phase-averaged and one-session-lag stresses.

| Trial             | 5 / 10 bp net Sharpe | 5 bp ρ B0 / Macro V3 | 5 / 10 bp cumulative log growth over SHY |
| ----------------- | -------------------: | -------------------: | ---------------------------------------: |
| `31a-sip`         |        0.648 / 0.618 |      −0.021 / +0.244 |                      −0.00324 / −0.00683 |
| `31a-macro-only`  |        0.737 / 0.667 |      −0.039 / +0.195 |                      +0.01048 / +0.00177 |
| `31b-marginal`    |        0.651 / 0.638 |      −0.016 / +0.245 |                      −0.00025 / −0.00195 |
| `31b-duration`    |        0.290 / 0.119 |      −0.021 / +0.209 |                      +0.00596 / −0.04872 |
| `31b-real-assets` |        0.370 / 0.106 |      +0.015 / +0.407 |                      −0.00645 / −0.06113 |
| `31b-credit-only` |        0.219 / 0.208 |      −0.008 / +0.250 |                      −0.04957 / −0.05123 |

The 5 bp total traded notional was 0.900× NAV/year for 31A and 0.426× for 31B. Track 31A stayed below
4× but did not survive the net performance screen. The SIP scale lowered turnover without improving
net Sharpe over the macro-only control. Track 31B exceeded the Macro V3 correlation limit at both
fees. Its mean excess return over SHY was indistinguishable from zero at floating-point precision on
the bottom 5% SPY days and on sessions after a detected downside jump. The adaptive collar therefore
did not establish downside convexity. The tape contained 89 downside-jump signal dates.

The family PBO was 0.35 at 5 bp and 0.30 at 10 bp. The DSRs were 0.851 / 0.772 for 31A and
0.853 / 0.789 for 31B. Positive test folds numbered 16/20 for 31A and 15/20 for 31B at both fees.
The folds share returns and do not represent independent replications. Neither primary passed any of
the four canonical portfolio stresses. Both primaries were rebuilt after each of 30 single-ETF
omissions without replacing any quote. Those 60 diagnostics do not alter the preregistered selection.

All 23 canonical prefix comparisons per primary passed. In the separate sized-order test, future
daily bars, RTH returns, and shadow outcomes were shocked at three nonzero opens. The price at each
execution open stayed fixed while its close changed. All six CPU trial order prefixes remained
bitwise equal at both 5 and 10 bp, and the perturbed execution-session return changed.

## Formal development gates

The [recursive CLI](../../../tools/run-recursive-discovery.ts) returned `REJECT_CAPACITY` for all six
candidates at the registered $250,000 scenario. It used the zero-fee, borrow-inclusive replay paths
and its own conservative 5 bp slippage and 15 bp square-root impact model. The CLI evaluated all six
peers without prospective e-values. A capacity rejection is not evidence of a live execution cost.

The [shadow CLI](../../../tools/run-meta-allocator-shadow.ts) rejected the actual overlapping
incumbent inventories with `Symbol QQQ already owned by B0; cannot also assign Macro V3`. The
table below is a returns-only counterfactual with independent inventory labels. It holds the
incumbent scores, caps and carry rules constant, and compares each addition to the same exact
incumbent-only formal run. The latter closed at 118,880,607,471 wealth micros with a 6.27% max drawdown.

| Added sleeve |  Cost | Terminal wealth micros | Cumulative marginal log growth |       Drawdown reduction |
| ------------ | ----: | ---------------------: | -----------------------------: | -----------------------: |
| 31A          |  5 bp |        119,121,079,943 |                      +0.002021 | 0.2234 percentage points |
| 31A          | 10 bp |        119,110,121,619 |                      +0.001929 | 0.2234 percentage points |
| 31B          |  5 bp |        119,133,787,973 |                      +0.002127 | 0.2233 percentage points |
| 31B          | 10 bp |        119,128,783,442 |                      +0.002085 | 0.2205 percentage points |

All four formal cases used the capped 2.5% experiment tier and had no barrier breach. Positive lift
against the incumbents does not isolate active hedge alpha from substituting funded SHY-heavy
exposure. The scope proof in [TradingScope.lean](../../../formal/Bayn/TradingScope.lean) allows the
equity market class; it does not resolve inventory overlap, certify ETF borrow, or authorize a trade.

## Reproduction

Run on Galactic with the approved archive identity and PyTorch available. The work directory must
be private and new. Run `colab` only under the authorized AgentRun bridge.

```sh
cd services/bayn/research
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bayn() { uv run --extra gpu --extra dev "$@"; }
pack=$(bayn bayn-playground dev-pack | jq -er .path)
alpha31() { bayn python -m bayn_research.experiments.run_alpha31 "$@"; }
alpha31 prepare "$pack" "$work"
alpha31 colab "$work/alpha31.npz" "$work/gpu.json.gz"
alpha31 score "$pack" "$work" "$work/gpu.json.gz"
```

For a separate CPU reference, run `alpha31 reference "$work/alpha31.npz" "$work/cpu.json.gz"`
and pass that checkpoint to `score`. Do not report the CPU run as a CUDA run.

## Compute and publication

The first attempt tried the original large chunks. T4 allocated after a definite L4 rejection,
but the first bulk `execute_code` failed. Scoped probes received
`The service is currently unavailable.` at 4,177,920 and 1,048,576 code bytes while a small execution
succeeded. A later L4 allocation reproduced the bulk failure.

The [#16665 correction](https://github.com/proompteng/lab/pull/16665) superseded the large-chunk plan.
The launcher now uses 184,320-byte raw chunks, sleeps five seconds after each six uploads, and uses
the bridge's backoff for HTTP 429. The reruns could not reach the first upload. Standard L4 and T4
returned `FAILED_PRECONDITION`, and the eligible high-memory T4 request ended
`colab_runtime_creation_unconfirmed` after a precondition rejection during retries. The final scoped
inventory was empty. A confirmed L4 or T4 allocation on the existing bridge is needed to finish the
archive CUDA sweep, timing, parity, and GPU checkpoint. A CPU receipt does not satisfy that requirement.

The supplemental stationary bootstrap ran locally on CPU as a reference only. It used three fixed
seeds, two mean block lengths and 512 paired draws per configuration. For 31B at 5 bp, all six
central 95% intervals for annualized marginal log growth versus the static 50/50 book included zero.
The medians ranged from −0.277% to −0.247% per year. This comparison is not the formal allocator
counterfactual. The Turing-compatible batched ridge solver passed an independent LAPACK parity test,
but it and the bootstrap remain unverified on the archive GPU workload.

| Private artifact                                                                                                                                                            | SHA-256                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Track 31A canonical receipt](s3://agents-artifacts/bayn-research-results/ALPHA-31/6a51a8af40bed0ab894d3f56101210a8f6d5d83ac4cbc96f1575487bbbcd9d4b.json)                   | `6a51a8af40bed0ab894d3f56101210a8f6d5d83ac4cbc96f1575487bbbcd9d4b` |
| [Track 31B canonical receipt](s3://agents-artifacts/bayn-research-results/ALPHA-31/3dd6d2f9397ca04782049381681b9f632d24aca187f4995bc7c1268ad8f4a75d.json)                   | `3dd6d2f9397ca04782049381681b9f632d24aca187f4995bc7c1268ad8f4a75d` |
| [Recursive and shadow summary](s3://agents-artifacts/bayn-research-experiments/alpha31/b5c7d22e1d18a6189f82839c246915ae28615a99262e888190ad75cc75ea94be.json)               | `b5c7d22e1d18a6189f82839c246915ae28615a99262e888190ad75cc75ea94be` |
| [Formal shadow snapshots](s3://agents-artifacts/bayn-research-experiments/alpha31/7ac892b5112fad3319ff4c6942d13fc89b10d1f1154a2482c0b3380471996a6d.json.gz)                 | `7ac892b5112fad3319ff4c6942d13fc89b10d1f1154a2482c0b3380471996a6d` |
| [CPU sweep and leave-one-out checkpoints](s3://agents-artifacts/bayn-research-experiments/alpha31/7e28108109446bd6ffa7a0653bb2c4b0d46e77598d00ec9bafa3b5e041d94c37.json.gz) | `7e28108109446bd6ffa7a0653bb2c4b0d46e77598d00ec9bafa3b5e041d94c37` |
| [CPU stationary-bootstrap reference](s3://agents-artifacts/bayn-research-experiments/alpha31/94eda90b2524421466e7bf61a4b6614b65ac5786b408e8140720c1791ac0db4b.json.gz)      | `94eda90b2524421466e7bf61a4b6614b65ac5786b408e8140720c1791ac0db4b` |

All six signed S3 readbacks matched the SHA-256 keys. All anonymous GETs returned 403. The registered
pack SHA-256 was `8b18bbb186cc5401d5da6f6cbc385efb8e1eef215a9702ed477b820249160a00`.
The admitted tensor SHA-256 was `3b5560eb040d0e93bad59ec05577f031229cf43a9b0f9118c02420c16bfdf84c`.
The cross-trial reference ran PyTorch 2.10.0+cpu; the canonical scores reproduced its primary and
fold Sharpe values with the 2.15.0 CPU build. No weight matrices, bars or sealed data are in Git.

Auto Ontology reported a ready Bayn catalog and execution-slippage metadata. It returned no mapped
research analysis, and the aggregate experiment question timed out. The
[schema-validated delta](alpha31-ontology-delta.json) is a proposal, not a live catalog change.
The authenticated Agents memory gateway did not advertise `record_research_experiment`.
No research database write was attempted.
