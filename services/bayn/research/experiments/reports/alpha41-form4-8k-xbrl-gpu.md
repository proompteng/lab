# ALPHA-41: SEC ownership, material events, and first-reported accounting quality

**NO_PROMOTION.** The fixed primary `form4-8k-xbrl:kelly-mlp:R21` returned **+0.1228 / +0.0816** annualized net Sharpe at 5 / 10 bp.
The best 5 bp arm was `form4-8k-xbrl:kelly-mlp:R10` at **+0.3094**; it does not replace the primary. There were no sealed looks and no execution or capital grants. Authority remains `OBSERVE`.

## Development results

The 546-session warmup ends on 2018-03-05. The evaluated calendar is **2018-03-06 to 2023-12-29** (1,466 sessions).
Turnover below is all traded notional per year, not half-L1. Borrow is 50 bp/year on calendar days.

| Arm                                     | Sharpe @ 5 bp | Sharpe @ 10 bp | Realized vol @ 5 bp | Turnover/year @ 5 bp |
| --------------------------------------- | ------------: | -------------: | ------------------: | -------------------: |
| `form4:ridge:R10`                       |       -0.2372 |        -0.2883 |               3.34% |                3.42x |
| `form4:ridge:R21`                       |       -0.0697 |        -0.1142 |               3.31% |                2.95x |
| `form4:kelly-mlp:R10`                   |       -0.2088 |        -0.2606 |               2.68% |                2.78x |
| `form4:kelly-mlp:R21`                   |       +0.0344 |        -0.0194 |               2.55% |                2.74x |
| `form4-8k:ridge:R10`                    |       +0.0823 |        +0.0039 |               2.97% |                4.66x |
| `form4-8k:ridge:R21`                    |       +0.2030 |        +0.1340 |               3.08% |                4.25x |
| `form4-8k:kelly-mlp:R10`                |       +0.1470 |        +0.0893 |               2.83% |                3.26x |
| `form4-8k:kelly-mlp:R21`                |       -0.1392 |        -0.2081 |               2.58% |                3.54x |
| `form4-8k-xbrl:ridge:R10`               |       +0.1006 |        +0.0505 |               4.24% |                4.25x |
| `form4-8k-xbrl:ridge:R21`               |       +0.1421 |        +0.0999 |               4.31% |                3.64x |
| `form4-8k-xbrl:kelly-mlp:R10`           |       +0.3094 |        +0.2692 |               3.98% |                3.20x |
| `form4-8k-xbrl:kelly-mlp:R21` (primary) |       +0.1228 |        +0.0816 |               3.88% |                3.20x |

Primary correlations at 5 bp were **+0.0141** with B0 and **+0.1395** with Macro V3.
The primary forecast median was 3.24%; the realized result was 3.88%.
Maximum scheduled absolute dollar/sector/SPY-beta residuals were 6.94e-17, 3.47e-17, and 6.94e-17.
Maximum primary gross was 100.00% and maximum diagonal risk share was 9.99%.
All arms met the 2–6x annual turnover band, but none reached 8% realized volatility.
The controller did not solve the low-volatility bottleneck within the registered limits.

|  Cost | CPCV PBO | Primary DSR | Minimum executed trades over every arm and OOS fold | White RC p | Hansen SPA p |
| ----: | -------: | ----------: | --------------------------------------------------: | ---------: | -----------: |
|  5 bp |   0.6000 |      0.3507 |                                                  34 |     0.9444 |       1.0000 |
| 10 bp |   0.5500 |      0.3119 |                                                  34 |     0.9530 |       1.0000 |

All 20 warm-started splits had non-cash executions in every arm at both scored costs.
The original CUDA CPCV and unchanged canonical next-open evaluator agreed on PBO and the primary test-fold Sharpes.
The paired stationary bootstrap used 20,000 draws per cost and mean block length 21 sessions.
The full 12-arm White and Hansen tests used the dated 50/50 B0 + Macro V3 benchmark.

| Canonical stress        | Sharpe @ 5 bp | Sharpe @ 10 bp | Passes canonical economic gate |
| ----------------------- | ------------: | -------------: | ------------------------------ |
| `ex_top_1`              |       +0.0097 |        -0.0337 | No                             |
| `inverse_vol_20`        |       +0.2252 |        +0.1579 | No                             |
| `one_day_execution_lag` |       +0.1102 |        +0.0692 | No                             |
| `phase_average`         |       +0.1078 |        +0.0588 | No                             |

The canonical phase average was executable in 21/21 phases.
All 23 canonical price-shock probes and all 12 multi-input CUDA prefix checks were bitwise equal,
including 6,328 nonzero primary signed asset orders before the mixed-input shock.
The mixed shocks changed later weights and realized P&L. The canonical evaluator retains its stricter 1.00-at-10-bp standard.

Failed registered or canonical gates: `canonical_ex_top_1`, `canonical_inverse_vol_20`, `canonical_one_day_execution_lag`, `canonical_phase_average`, `dsr_ge_0_95_both_costs`, `pbo_le_0_25_both_costs`, `positive_shadow_log_growth`, `sharpe_10bp_ge_0_90`, `sharpe_5bp_ge_1_10`, `volatility_target`.

## Formal checks

The preregistered twelve-member cohort was evaluated by `run-recursive-discovery.ts` in retrospective-only mode.
All twelve arms returned **REJECT_CAPACITY**. The screen uses the dated family paths and its own modeled costs;
its PBO diagnostic is distinct from the warm-started, refitted CPCV above. Primary rejection reasons:

- CPCV/PBO failed (pbo=0.000, medianOosSharpe=-0.1586)
- DSR/HAC failed (dsr=0.000, hacDsr=0.000, trials=12)
- Incremental log-growth below hurdle (-0.000650 < 0.00005)
- Insufficient marginal portfolio log-growth (deltaG=0.00e+0, ortho=false)
- Capacity exhausted at targetAumUsd=250000 (ceiling=0)

No genuine post-birth series was supplied to prospective e-BH. The retrospective screen did not qualify
the candidate for prospective promotion and did not grant trading authority.

`run-meta-allocator-shadow.ts` replayed the same 1,466 dates in control and treatment.
The treatment allocated the candidate on 1,465 sessions at a 2.5% cap.
The formal capacity reference used observed warmup volume for 137 of the 138 roster names.
Terminal wealth moved from 125854031486 to 125728531771 USD micros.
The matched marginal log-growth was **-0.00099768**, or **-1.7150 bp/year**.

## Compute, evidence, and coverage

- Live **Tesla T4** with Torch `2.14.1+cu130` and CUDA `13.0`. Training plus CUDA sweep took
  195.6 s; the full worker took 354.2 s including the canonical replays.
  The scoped lease was 60 minutes; transfer took 35 chunks of at most 180 KiB.
  The worker used no CPU training or GPU-sweep fallback. The separate canonical replay used NumPy.
  Both session and runtime were deleted, and the scoped runtime inventory was empty.
- A diagnostic T4 run passed the mixed-input and signed-share probes but failed ten canonical probes
  when odd batch lanes were compared with lane zero. The final run compared each rebuild in its original
  lane without an epsilon. Both runs returned the exact same checkpoint SHA-256, confirming the verifier fix
  did not change the scored paths.
- Filings: 131,670 original Form 4 records, 3,231 original XML checks,
  and 3,730 admitted trades from 1,836 Form 4 filings.
  Distinct buyer clusters occupied 20, 80, and 240 stock-days on the 5-, 20-, and 60-session windows.
  Ranked flow was nonzero on 1,619 stock-days.
- 8-K item events: 1.01: 1322, 2.02: 4668, 4.02: 1, 5.02: 2947, 7.01: 2972, 8.01: 4148.
- CUDA source: [`8284b67928c951d6e8615a1cbdf69e44244d8061`](https://github.com/proompteng/lab/commit/8284b67928c951d6e8615a1cbdf69e44244d8061).
  Formal adapter SHA-256: `cfcc9805a48aeb2dacd93ead7cea2510962194b9b0f5225f97edfc5ea487a2ca`.
- Auto Ontology returned the prior ALPHA-18B and ALPHA-35 research records. The validated
  [ontology delta](alpha41-ontology-delta.json) is a proposal, not a live catalog write.
  The scoped memory gateway did not advertise `record_research_experiment`.

Private artifact URI names contain the SHA-256 of the exact bytes; all were checked by authenticated readback.

| Artifact               | Private URI                                                                                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full aggregate receipt | `s3://agents-artifacts/bayn-research-results/ALPHA-41/50a20f90d8ce7ada45fc27d4c563f3f02d6f6ed46eb60676fbeaecd32b1c202a.json`                             |
| cohort                 | `s3://agents-artifacts/bayn-research-experiments/alpha41/preregistration/9e80d8776e04a2e8d1aabd28317fec5f447b79213d030dcae655c8936086ed29.registry.json` |
| diagnostic             | `s3://agents-artifacts/bayn-research-experiments/alpha41/diagnostic/8cb7f7fbd825dceeb1623515956534a3f7551b47c47ae0b5c82b29d234e0db67.evidence.zip`       |
| panel                  | `s3://agents-artifacts/bayn-research-experiments/alpha41/inputs/7d4f4435234a637a3bee50f8ef503f79f1389bddf492cefd9b0ad9862de17748.panel.npz`              |
| protocol               | `s3://agents-artifacts/bayn-research-experiments/alpha41/preregistration/3b87649bd80c42467d19ffe784c7f201031dddcfa5ce61a90a998a277c6ec63d.protocol.json` |
| replay                 | `s3://agents-artifacts/bayn-research-experiments/alpha41/outputs/8f1cbf794b73e12027893cf07d9fe44f4dcb2e1cb4eef6b41f33eb77435e2a2d.evidence.zip`          |

## Design and data

The registered dev pack contains 138 SP100 US equities and 2,012 sessions from 2016-01-04 through 2023-12-29. The study
used the stock roster, the SPY risk reference, the SHY shadow-carry reference, and the dated B0 and Macro V3 series.
The transmitted packet contains no crypto fields or intraday bars. No sealed prices, filings, labels, or outcomes were
admitted. This is a fixed historical roster study, not a survivor-free estimate for the broader US equity universe.

The [preregistration](../preregistrations/alpha41.json) fixes all twelve arms and names the full-fusion R21 residual MLP
as primary. The 546-session warmup is available to fit models but is excluded from every reported CPCV train and test
metric. Each fold refits only on the warmup and its admitted training sessions. A next-open label is usable only if
every session from signal through exit belongs to the fit mask and the exit open precedes the fit decision. The first
evaluation row is a close anchor, with trading starting at the next open.

- **Form 4.** The SEC [ownership XML extracts](https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets)
  established the as-disclosed prior history. Each year, the study required P/S activity in all three prior years and
  excluded issuer/owners with a month common to those years, following the routine-trader definition in
  [Cohen, Malloy and Pomorski](https://doi.org/10.1111/j.1540-6261.2012.01740.x). Every accession admitted to
  scoring was checked in its original XML. The check excluded
  indicated 10b5-1 plans, plan references in filing prose, derivatives, swaps, ambiguous joint owners, and unpriced
  transactions. The [SEC checkbox](https://www.sec.gov/resources-small-businesses/small-business-compliance-guides/insider-trading-arrangements-and-related-disclosures)
  was added during the sample. Before it existed, plan exclusion depends on disclosures in the filings and does not
  identify undisclosed plans. Form P/S codes do not separate open-market from private purchases or sales. The study
  does not infer the execution venue. It counts distinct C-suite/director buyers in the 5/20/60-session windows and
  interacts decayed rank-weighted flow with trailing high-distance and idiosyncratic volatility.
- **8-K.** The [issuer submissions API](https://www.sec.gov/search-filings/edgar-application-programming-interfaces)
  supplies original 8-K acceptance instants and Item 2.02, 1.01, 5.02, 4.02, 7.01, and 8.01. Releases at or after
  the New York close, including early closes, wait until the next eligible decision close. A recent 4.02 removes the
  issuer from the 8-K arms' tradeable set for 20 sessions.
- **XBRL.** Match the first 10-K/10-Q vintage by entity, accession, filed date, and report period. Do not use later
  comparatives or amendments. Let one full following session elapse before a fact is used, then execute next open.
  The model receives gross profitability, ROA, seasonal SUE_ROA, negative operating accruals, and asset growth.
  A missing fact gets a neutral feature rank, not a substituted financial statement value.

The ridge and residual MLP both use three fixed seeds. The MLP fits log growth over contiguous sequences of
next-open returns, less L1 turnover and calendar-day short borrow. The two schedules use an L1 deadband and
[Gârleanu–Pedersen](https://doi.org/10.1111/jofi.12080)-style partial trades, with 8% and 12% forecast-volatility
targets, a 100% gross cap, and a 10% diagonal risk-share cap. Realized volatility and traded notional are measured,
not assumed from those settings. A held or targeted name with no opening quote defers the entire pending book,
including the RTX merger gap. The canonical phase check averages the **return paths**, not their Sharpe ratios.

## Reproduce

Run inside a Galactic runner with the approved read-only archive identity and an authorized scoped Colab bridge.
Use an isolated private working directory. `PACK` is the verified registered object emitted by
`bayn-playground dev-pack`. Obtain the exact sector map from the pinned daily S3 manifest as in the
[ALPHA-26 reproduction](alpha26-gpu-xbrl-multifactor.md#reproduce). Set `W`, `PACK`, and `SECTORS` to absolute paths.

```sh
R=services/bayn/research
alpha41() {
  module=$1
  shift
  uv run --directory "$R" --extra dev python -m "bayn_research.experiments.$module" "$@"
}
uv run --directory "$R" --extra dev python -m bayn_research.models.alpha41_edgar "$SECTORS" "$W/sec"
alpha41 run_alpha41 prepare "$PACK" "$SECTORS" "$W/sec" "$W/inputs"
alpha41 alpha41_formal register "$W/cohort"
alpha41 run_alpha41 gpu "$W/inputs" "$PWD/$R/experiments/preregistrations/alpha41.json" "$W/gpu"
alpha41 alpha41_formal evaluate "$W/inputs" "$W/gpu" "$W/cohort" "$W/formal"
```

Compare panel and preregistration SHA-256 before computing. A fresh SEC response can differ from the exact input even
at the same cutoff. The scored bundle includes the canonical evaluation receipt, full fold
matrices, formal inputs/outputs, the preregistered study cohort, and replay paths. Do not transfer the original SEC
archives or a mixed or sealed pack to Colab.
