# ALPHA-51: Soft-sparse four-pillar equity tranches

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The preregistered `four_pillar:conc` returned **+1.366 Sharpe at 5 bp** and **+1.250 at 10 bp**.
Soft-sparse conviction raised annualized volatility from 3.27% to **3.39%** in the matched four-pillar comparison,
short of the 5.0–6.5% target. The MetaAllocator shadow changed annualized log growth by **+8.297 bp**.
Phase-pooled PBO passed at both fees. Canonical PBO and both DSR tests failed their gates.
No alternate arm replaces the primary.

[Preregistration](../preregistrations/alpha51.json) · [Bound receipt](../receipts/alpha51-concentrated-vol-4pillar-ktranche-gpu.json) · [Ontology proposal](alpha51-ontology-delta.json)

## Registered family

Every arm uses R10 decisions and four overlapping tranches. The results below average the daily returns from all
ten independently initialized execution phases. Turnover is full traded notional, not its one-way half.
Requested gross is averaged across the daily targets, not inferred from returns or marked holdings.

| Arm                  | Sharpe 0 bp | Sharpe 5 bp | Sharpe 10 bp | 5 bp vol | Full NAV/year | Mean target gross |
| -------------------- | ----------: | ----------: | -----------: | -------: | ------------: | ----------------: |
| `res_only:broad`     |      +1.156 |      +1.057 |       +0.957 |    3.62% |        7.207× |            99.99% |
| `res_only:conc`      |      +1.021 |      +0.916 |       +0.811 |    3.75% |        7.880× |            99.91% |
| `tug_only:broad`     |      +1.104 |      +0.996 |       +0.888 |    3.68% |        7.942× |           100.00% |
| `tug_only:conc`      |      +1.022 |      +0.904 |       +0.786 |    3.89% |        9.192× |           100.00% |
| `xbrl_only:broad`    |      +0.347 |      +0.278 |       +0.209 |    3.82% |        5.259× |           100.00% |
| `xbrl_only:conc`     |      +0.322 |      +0.248 |       +0.175 |    3.94% |        5.823× |           100.00% |
| `nlp_only:broad`     |      -0.508 |      -0.642 |       -0.776 |    2.60% |        6.988× |           100.00% |
| `nlp_only:conc`      |      -0.376 |      -0.507 |       -0.638 |    2.83% |        7.424× |           100.00% |
| `three_pillar:broad` |      +1.634 |      +1.528 |       +1.422 |    3.27% |        6.949× |           100.00% |
| `three_pillar:conc`  |      +1.607 |      +1.492 |       +1.378 |    3.39% |        7.751× |           100.00% |
| `four_pillar:broad`  |      +1.478 |      +1.368 |       +1.259 |    3.27% |        7.126× |           100.00% |
| `four_pillar:conc`   |      +1.482 |      +1.366 |       +1.250 |    3.39% |        7.877× |           100.00% |

The primary averaged 49.2 names above its threshold before projection. The sector/beta projection can add weights,
so this is not a count of final positions. No tranche in the full review or the 20 folds needed a lower threshold.
The concentrated four-pillar arm traded 7.877× NAV per year versus 7.126× for the broad arm. The pair changes both
the threshold and the exponent, so it does not isolate the threshold.

The parameter-free NLP arms were negative even at zero trading fees. The three-pillar arms beat their respective
four-pillar matches at 5 and 10 bp. That comparison changes the weights of all pillars, so it does not isolate
the effect of adding NLP alone.

| Primary fee per side | Sharpe |  CAGR | Max drawdown |
| -------------------: | -----: | ----: | -----------: |
|                 0 bp | +1.482 | 5.09% |        5.43% |
|                 2 bp | +1.436 | 4.93% |        5.54% |
|                 5 bp | +1.366 | 4.68% |        5.74% |
|                10 bp | +1.250 | 4.27% |        6.11% |
|                15 bp | +1.134 | 3.86% |        6.67% |

All costs include the 50 bp annual calendar-day short borrow. The pooled primary correlations at 5 bp
were +0.017 with B0 and +0.065 with Macro V3.

## Causality, folds and stress

The unchanged `bayn-playground evaluate --defer-unquoted` replay preserves the RTX opening quote gap.
Its phase-zero primary Sharpes at 5 and 10 bp were +1.443 and +1.327. The CUDA worker compared every phase-zero arm against the
canonical replay and checked the primary's 5 and 10 bp phase average against the canonical phase stress.

|   Fee | Pooled PBO | Pooled DSR | Positive pooled splits | Canonical PBO | Canonical DSR | Positive canonical splits |
| ----: | ---------: | ---------: | ---------------------: | ------------: | ------------: | ------------------------: |
|  5 bp |      0.150 |      0.618 |                    85% |         0.400 |         0.614 |                      100% |
| 10 bp |      0.200 |      0.504 |                    80% |         0.350 |         0.502 |                       90% |

| Canonical stress        | Sharpe at 5 bp | Sharpe at 10 bp | Gate |
| ----------------------- | -------------: | --------------: | ---- |
| `ex_top_1`              |         +1.364 |          +1.247 | Pass |
| `inverse_vol_20`        |         +1.228 |          +1.080 | Pass |
| `one_day_execution_lag` |         +1.486 |          +1.370 | Pass |
| `phase_average`         |         +1.366 |          +1.250 | Pass |

All 20 purged CPCV splits were complete across 12 distinct arms and 10 phases at both fees.
The smallest train and test fill counts were 65 and 72.
All 23 independent canonical prefix checks passed.
The full review and all splits passed bitwise price/SPY, original XBRL, and separate 10-K and 10-Q text shocks.
The first usable shocked text dates were 2020-11-03 for 10-K and 2020-01-31 for 10-Q. The NLP and XBRL counterfactuals did not change arms
with zero weight on those pillars.

The largest requested gross was 1.0000000000, diagonal variance share was 9.999998%, and forecast volatility was 10.000000%.
The largest absolute dollar and sector/beta errors were 1.18e-16 and 2.61e-17. No requested target collapsed to cash.
Maximum daily CUDA/canonical replay errors were 4.44e-16 for returns, 2.78e-16 for turnover and 1.69e-20 for borrow.

## Familywise tests and allocator

White Reality Check and Hansen SPA use 20,000 synchronized CUDA stationary draws with mean 20-session blocks.
The test compares the daily log growth of a 25% candidate blend with the 50/50 B0 and Macro V3 benchmark alone.
Both complete families were tested on the review and in each split's test sample.

| Full review family           | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| ---------------------------- | --------------------: | ----------------------: |
| 12 phase-pooled arms         |     0.43703 / 0.52222 |       0.39073 / 0.47133 |
| 120 individual native phases |     0.33173 / 0.41048 |       0.31278 / 0.38653 |

The 5 bp paired annual log-growth 95% interval was [-0.66%, +1.36%]. Neither familywise test rejected at 5%.
Recursive Discovery scored all 12 arms and returned `REJECT_CAPACITY` for the primary. Its separate cost model
estimated zero capacity at the registered $250,000 reference AUM. The retrospective replay supplies no prospective
e-BH evidence. The matched MetaAllocator treatment allocated to ALPHA-51 on 1,456 of 1,457 dates. Marginal log growth
was +0.004797 over the review and +8.297 bp annualized.

Failed gates: `dsr`, `pbo`, `phase_pooled_dsr`, `prospective_e_bh`.

## Data, compute and evidence

The exact 138-stock SP100 development archive spans 2016-01-04 to 2023-12-29. After 555 warmup sessions,
the review spanned 2018-03-19 to 2023-12-29. The SEC corpus contained 5,955 filings (1,488 10-Ks and 4,467 10-Qs). The prior ALPHA-39 result used a fitted ridge forecast for its NLP-only arm.
ALPHA-51 reuses its pinned ModernBERT and FinBERT weights, not the ridge forecast or the earlier Sharpe.
MD&A and Risk Factors contribute comparable YoY/QoQ semantic similarity and sentiment change, with no parameters fitted on returns.
The ALPHA-44 XBRL panel uses original filings and matches the previously retained ALPHA-49 panel digest.

Colab assigned **NVIDIA L4** (`L4/SHAPE_STANDARD`) after two full ladders returned `FAILED_PRECONDITION` on all seven
eligible shapes. No other accelerator was used to score the study.
Worker time was 312.884s, including inference and canonical replay.
Encoding and text verification took 171.377s with CUDA `bfloat16`. The worker used Torch `2.14.1+cu130` and CUDA `13.0`. No CPU encoding, training or scoring substituted for CUDA.
The canonical implementation is the independent same-runtime replay oracle.

The detached worker used `/tmp/work/progress.log`, a 60-minute lease, 180 KiB upload chunks, and 60-second
status polls. The readback passed SHA-256 validation before teardown. The scoped runtime inventory was empty.
`delete_session` returned `colab_tool_error`; deleting the verified parent runtime ended the session.

The scored source and preregistration were committed as `f83a301d08af113fbf27109c63db3db9170b0cd4` before scoring.
Private S3 index: `s3://agents-artifacts/bayn-research-results/ALPHA-51/72bcee9a90897706605d6bd0746e2f195e3603ce5dfd297af86601b38dacae83.artifact-index.json`.
Each indexed object and the index passed signed SHA-256 readback. Unsigned GETs to the index and canonical receipt returned HTTP 403.
Only aggregate evidence is in Git. The Auto Ontology delta is a proposal, not a live catalog write.
The AgentRun memory gateway did not expose the optional Bayn audit DB writer.

| Input or artifact                  | SHA-256                                                            |
| ---------------------------------- | ------------------------------------------------------------------ |
| Admitted archive daily panel       | `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b` |
| Original-vintage XBRL/equity panel | `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958` |
| ALPHA-39-format SEC corpus         | `57df950d4f4eb1bd81c982d9fec3cdd485a9c3d4ef07e32a820e0dc32a9da82e` |
| canonical.json                     | `7bea3ab53f769e6e92b7900c04f80334ce9237379356780d393148cfd743dec3` |
| gpu.json                           | `8042ec408d3923c6f5a73874a74e535c601a962fe2d221b8394587ef8216cc89` |
| phases.npz                         | `c376615999e20d3e5c6570d1e208f8f41459cfc1c35e860ef2f9e83a6b7ac13b` |
| checkpoint.npz                     | `ea524ae212a195698b6f87517f5ffd5772c79fb92ee1a71e80f526fd55164e9e` |
| transport.json                     | `7a67474e9487db93dcf95d6ed19a3c91cda90fa2553189a4b335c86f1d8d4763` |
| formal                             | `d72467fe18c67c893c2cb1b0430e3ecacdcac88df3a359fdf5ba3930d1caa027` |
| preregistration                    | `6bcc113154902188371d5b0db8fc2045ad1782843cb8a38400c62682a9841fc8` |

## Reproduction

Run from the repository root with the registered archive, artifact and Colab identities. Use the exact private
`study.zip` from the [ALPHA-43 staged input evidence](alpha43-allocation.md#resume-with-the-exact-staged-inputs).
Place it in a private work directory. Commit the protocol and source, and register the whole retrospective cohort
before scoring.

```sh
umask 077
W=$(mktemp -d)
# Restore the exact study.zip into "$W" and verify it against the preregistration.
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground context --format json
research bayn-playground dev-pack > "$W/pack.json"
PACK=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["path"])' "$W/pack.json")
study run_alpha51 fetch-facts "$W/facts"
study run_alpha51 prepare "$PACK" "$W/facts" "$W/study.zip" "$W/inputs"
study alpha51_formal register "$W/registry"
study run_alpha51 gpu "$W/inputs" "$W/study.zip" "$W/cuda"
study alpha51_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha51_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/index.json"
```
