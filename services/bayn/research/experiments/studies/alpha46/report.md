# ALPHA-46: High-deadband R10/R15 differentiable Kelly

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The preregistered primary, `res_tug_xbrl:R10_tau60_pen3`, measured **-0.130 Sharpe at 5 bp** and **-0.237 at 10 bp**. It traded **0.363× NAV per year** using full traded notional (0.182× one-way), versus the registered 2.5–5.0× full-notional target. The matched MetaAllocator shadow changed annualized log growth by **-3.315 bp**. Retrospective recursive discovery returned `REJECT_CAPACITY` for the primary and no prospective e-value.

The primary traded less than the 2.5× lower end of the target and lost money even before execution fees. This is suppression of exposure, not preservation of short-horizon alpha. The series at 0 bp still charges calendar-day borrow. The direct R10 `res_only:R10_tau35_pen2` control measured +0.536 / +0.339 / +0.142 Sharpe at 0 / 5 / 10 bp and traded 6.244× at 5 bp. [ALPHA-42 residual-only](alpha42-overnight-intraday-diffkelly-gpu.md) measured +1.116 / +0.893 / +0.670 on the same daily archive bytes. At the same 35 bp setting, the three-expert blend traded 2.685× and reached +0.473 Sharpe at 5 bp. Netting reduced turnover there, but the return still missed the hurdle. The ALPHA-42 tug-only reference was +0.961 / +0.696 / +0.432. Neither it nor the standalone [ALPHA-18B XBRL quality study](alpha18b-formal-evaluation.md) is a new trial here. The best registered phase-zero arm at 5 bp was `res_only:R15_tau50_pen3` (+0.501); it does not replace the primary.

## Development results

An owned Google Colab **Tesla T4** (`T4/SHAPE_STANDARD`) ran PyTorch `2.14.1+cu130` and CUDA `13.0`. The detached worker took 227.1s after input admission, under a 60-minute lease with 180 KiB chunks. The session and runtime were deleted after the result bytes were read back. The scoped runtime inventory was empty.

The 1,457-session review runs from 2018-03-19 to 2023-12-29. The causal warmup spans 2016-01-04 to 2018-03-16. It admitted 27 R10 and 18 R15 complete training decisions before review. The warmup and CPCV fit masks exclude held-out labels and intervals that have not matured. The two price experts in the primary ended with learned bands from 57.72 to 66.64 bp of NAV per name.

| One-way fee (bp) | Sharpe |    CAGR | Max drawdown | Annual traded NAV | Annual borrow drag |
| ---------------: | -----: | ------: | -----------: | ----------------: | -----------------: |
|                0 | -0.022 | -0.004% |        0.50% |            0.363× |              0.01% |
|                2 | -0.066 |  -0.01% |        0.50% |            0.363× |              0.01% |
|                5 | -0.130 |  -0.02% |        0.51% |            0.363× |              0.01% |
|               10 | -0.237 |  -0.04% |        0.53% |            0.363× |              0.01% |
|               15 | -0.343 |  -0.06% |        0.58% |            0.363× |              0.01% |

At 5 bp, the primary realized 0.17% annualized volatility. Its correlations were -0.003 with B0 and -0.005 with Macro V3. The registered Sharpe floors are 1.10 at 5 bp and 0.90 at 10 bp. The canonical 10 bp floor remains 1.00.

| Cost (bp) | Canonical PBO | Native phase-pooled PBO | Canonical DSR | Positive primary test splits |
| --------: | ------------: | ----------------------: | ------------: | ---------------------------: |
|         5 |     undefined |               undefined |         0.377 |                          40% |
|        10 |     undefined |               undefined |         0.283 |                          35% |

The worker scored 135 native ensemble paths and 675 individual seed-phase paths on the full tape and every split. Native ensemble folds were incomplete: 0/20 had finite Sharpe and at least one actual fill on both the train and test samples at both fees for every phase. The minimum native ensemble fill counts were 0 in train and 0 in test. There were 89 seed-phase paths with no full-tape 5 bp fill and 4,176 held-out seed-phase/cost cells with no fill. The individual seeds are diagnostics, not selectable arms.

The three-expert `R10_tau90_pen4` arm had no phase-zero fills on the full tape, and 8 of its 10 native offsets were all cash on that tape. It missed 190 of 200 held-out phase paths at each fee. The `res_tug:R10_tau90_pen4` arm missed 20 of 200. The primary itself traded in all its held-out offsets, but that does not make the 12-arm PBO defined. No cash path was dropped or given a fabricated Sharpe. The recursive CLI rejected the all-cash phase-zero input with `DSR undefined for zero-variance return series`; its exit status and diagnostic are in the formal artifact. Both CLIs otherwise ran the registered inputs unchanged.

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         -0.158 |          -0.268 | fail |
| `inverse_vol_20`        |         -0.187 |          -0.325 | fail |
| `one_day_execution_lag` |         -0.106 |          -0.214 | fail |
| `phase_average`         |         +0.356 |          +0.219 | fail |

Canonical phase coverage: **pass**. The canonical phase stress shifts the primary decision mask over close-known daily targets. It is separate from the native paths, which maintain their own previous targets and orders.

Canonical bitwise price-prefix check: **pass** across 23 fresh checks. The study also rebuilt all seed and ensemble paths with future stock/SPY price shocks and with altered original accession-matched filing facts dated from 2021-02-08. The native price and filing prefix gate was **pass** across the full tape and all splits (21 masks per shock). Price shocks changed 124 full-tape ensemble paths. Filing shocks changed 36 and left the price-only paths unchanged. The filing probe checks the additional full-session wait.

Across the full tape and splits, the maximum requested-target exposure errors were 1.11e-16 dollars per NAV and 2.17e-17 in the orthonormal sector/beta basis. Peak gross and diagonal variance share were 98.97% and 10.00%. No ineligible name received target weight. These are decision-time targets, not drifted holdings. Phase-zero CUDA/canonical daily replay errors were at most 4.44e-16 for returns, 2.22e-16 for turnover, and 1.02e-20 for borrow. Stale-holding day counts matched.

| Full-tape bootstrap family      | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ------------------------------- | --------------------: | ----------------------: |
| 12 phase-pooled arms            |     0.95250 / 0.96435 |       1.00000 / 1.00000 |
| 135 native ensemble paths       |     0.95465 / 0.96740 |       1.00000 / 1.00000 |
| 675 individual seed-phase paths |     0.95575 / 0.97335 |       1.00000 / 1.00000 |

The study used 20,000 synchronized stationary draw indices at each cutoff, shared by every member and both cost tiers. [White Reality Check](https://onlinelibrary.wiley.com/doi/10.1111/1468-0262.00152) uses the centered maximum. [Hansen's SPA](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=264569) studentizes each member and recenters only the clearly inferior means. The statistic is paired daily log-growth of a 25% candidate plus 75% equal-weight B0/Macro V3 book versus the same baseline alone. Blocks have a mean length of 20 sessions and wrap within contiguous held-out segments.

The shadow ran control and treatment with identical incumbents, SHY carry and the same review dates. It allocated to the candidate on 1,456 sessions. The separate recursive tool uses a capacity cost model; it neither replaces realized fills nor supplies prospective e-BH evidence on reused dev data.

Failed promotion gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `marginal_sharpe_lift`, `native_complete_folds`, `native_phase_pooled_pbo`, `one_day_execution_lag`, `pbo`, `phase_average`, `positive_folds`, `positive_shadow_marginal_log_growth`, `prospective_e_bh`, `research_10bp_floor`, `sharpe_10bp`, `sharpe_5bp`.

### All 12 registered ensembles

| Arm                           | Sharpe 0 bp | Sharpe 5 bp | Sharpe 10 bp | Traded NAV/year at 5 bp | Phase-pooled 5 bp Sharpe | Recursive result  |
| ----------------------------- | ----------: | ----------: | -----------: | ----------------------: | -----------------------: | ----------------- |
| `res_only:R10_tau35_pen2`     |      +0.536 |      +0.339 |       +0.142 |                  6.244× |                   +0.490 | `REJECT_CAPACITY` |
| `res_tug:R10_tau35_pen2`      |      +0.556 |      +0.396 |       +0.237 |                  4.520× |                   +0.550 | `REJECT_CAPACITY` |
| `res_tug_xbrl:R10_tau35_pen2` |      +0.601 |      +0.473 |       +0.344 |                  2.685× |                   +0.408 | `REJECT_CAPACITY` |
| `res_only:R10_tau60_pen3`     |      -0.509 |      -0.759 |       -1.006 |                  3.606× |                   -0.557 | `REJECT_CAPACITY` |
| `res_tug:R10_tau60_pen3`      |      +0.269 |      +0.062 |       -0.144 |                  1.393× |                   -0.445 | `REJECT_CAPACITY` |
| `res_tug_xbrl:R10_tau60_pen3` |      -0.022 |      -0.130 |       -0.237 |                  0.363× |                   -0.155 | `REJECT_CAPACITY` |
| `res_only:R10_tau90_pen4`     |      -0.039 |      -0.196 |       -0.351 |                  0.940× |                   -0.241 | `REJECT_CAPACITY` |
| `res_tug:R10_tau90_pen4`      |      +0.097 |      +0.028 |       -0.041 |                  0.078× |                   -0.303 | `REJECT_CAPACITY` |
| `res_tug_xbrl:R10_tau90_pen4` |   undefined |   undefined |    undefined |                  0.000× |                   -0.687 | `CLI_REJECTED`    |
| `res_only:R15_tau50_pen3`     |      +0.732 |      +0.501 |       +0.269 |                  3.330× |                   -0.524 | `REJECT_CAPACITY` |
| `res_tug:R15_tau50_pen3`      |      -0.118 |      -0.299 |       -0.479 |                  2.028× |                   -0.224 | `REJECT_CAPACITY` |
| `res_tug_xbrl:R15_tau50_pen3` |      -0.061 |      -0.199 |       -0.337 |                  0.827× |                   +0.043 | `REJECT_CAPACITY` |

## Protocol and data

The hypothesis was that independently trained R10/R15 residual and session-spread Kelly experts could retain short-horizon alpha with wide proximal bands, stronger cost penalties and pre-trade netting with original-vintage quality.

- The only learned inputs are the ALPHA-42 residual or tug feature columns plus the shared risk columns. The price experts have independent parameters and attention. Macro masks are false and the macro layer has no inputs or parameters. SPY is a structural factor, not a macro regime input.
- The parameter-free quality expert uses centered ranks of original-quarter gross profitability/assets, ROA, operating cash flow/assets, negative Sloan accruals and seasonal ROA surprise. ALPHA-44's issuer/accession/filing/period matcher drops restatements and later comparatives. Use starts only after a full subsequent trading session.
- The policy combines each seed's stock aims before applying the shared proximal update. Quality has no learned deadband. The weight-normalized price mix sets the shared band. As in ALPHA-42, the five constrained proposals average before the ensemble's single fill. All paths retain the 138 continuous stock columns.
- Each cadence fits the original differentiable next-open net-log-growth plus Sharpe objective on labels from its own phase-zero grid. A fit requires a mature, fully quoted interval wholly in that split's permitted training mask. Every other execution offset uses that model and independently walks its own proximal state. The 20 CPCV splits use six groups, three test groups, 20-session purge and a five-session embargo.
- The daily SHA-256 matches the original ALPHA-42 and ALPHA-44 private CUDA receipts. The registered archive and accounting panel were checked before transfer. Colab received only 138 stocks, SPY, SHY, baseline returns and dev-only accounting snapshots. No crypto, intraday prices, credentials or sealed observations were sent. The stock-only canonical CLI still uses `--defer-unquoted`, including the RTX quote gap.

## Reproduce

Run from the repository root on Galactic with the authorized archive, S3 and Colab accounts. Use an absolute private work directory. The worker is a detached subprocess polled at 60-second intervals. Training, native replays and bootstrap require CUDA. The unchanged canonical CLI provides independent reference accounting and the formal TypeScript tools run on the host.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
research bayn-playground context --format json
PACK=$(research bayn-playground dev-pack | jq -r .path)
research python -m bayn_research.experiments.run_alpha46 fetch-facts "$W/facts"
research python -m bayn_research.experiments.run_alpha46 prepare "$PACK" "$W/facts" "$W/inputs"
research python -m bayn_research.experiments.alpha46_formal register "$W/registry"
research python -m bayn_research.experiments.run_alpha46 gpu "$W/inputs" "$W/cuda"
research python -m bayn_research.experiments.alpha46_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
research python -m bayn_research.experiments.alpha46_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

The formal runner invokes `services/bayn/tools/run-recursive-discovery.ts` for all 12 cohort members and `services/bayn/tools/run-meta-allocator-shadow.ts` for the matched portfolios. No live or sealed endpoint is used.

## Evidence bindings

- Scored commit, including the final prescore [preregistration](../preregistrations/alpha46.json): `8ea0eaa45af8b3e0998e3744ce4c5d9b21714ca4`.
- Preregistration SHA-256: `75e60720f09dd90ac8f4905f6635d2d316d32fc90c0335ca41b548c3577730a4`.
- Registered archive manifest and daily file: `d0bd4d869b87ac909254cc395e59a72815beb9e5aeadf2fb969bb44f554c7e68` and `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`.
- Equity and original-vintage accounting payload: `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`.
- Formal cohort digest: `251c5679e14d61454613d2aace5b88ed2c6dceba7f779f729213a68b1c21a5ef`, registered at `2026-11-29T15:06:25.630Z` before scoring.

Each private object passed SHA-256 readback:

- `canonical.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/26837b6547423a32d683d6fa12cf1a42dc3ab6d0f54ab86397885257a9f87d6b.canonical.json`
- `checkpoint.npz`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/a1eddc660b80569dc59bbc72a63be2bab848842c3ea00fbd997eb5cefd5bcfd6.checkpoint.npz`
- `formal`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/fd4f1125906573870bea9aa91109a924b16edbba973216ef049e3e95d21a507a.formal.json.gz`
- `gpu.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/44417aa4be0c312d4d9155a26423498b20ef24028a633c919c4147e1a658b6ec.gpu.json`
- `phases.npz`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/5bbecae984c33aa5353703f6d4d0d5f7c19fc2a25ef1c8e11df6e7b707c050a3.phases.npz`
- `preregistration`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/75e60720f09dd90ac8f4905f6635d2d316d32fc90c0335ca41b548c3577730a4.preregistration.json`
- `progress.log`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/1e30f72a2697bbfa7ca1cd2952651decd92107d3570ee9e8ab4956b2bda176d6.progress.log`
- `transport.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-46/4101b4b93d4be5b5b4807b4e57311badbf9014209061b60503987994ebe550cd.transport.json`

The [ontology delta](alpha46-ontology-delta.json) is a schema-validated proposal for review. It does not change the live catalog or execution authority. The AgentRun memory gateway did not advertise the optional research-database writer; the Git ledger retains the aggregate research row.
