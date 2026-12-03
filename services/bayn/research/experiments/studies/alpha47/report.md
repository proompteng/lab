# ALPHA-47: Pre-trade expert netting and partial adjustment

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The preregistered primary, `res_tug_xbrl/lam045`, returned **+1.048 Sharpe at 5 bp** and **+0.887 at 10 bp** across ten independent native execution offsets. It traded **3.666× NAV/year** at 5 bp (full notional; 1.833× one-way). The matched MetaAllocator changed annualized log growth by **-0.303 bp**.

The ALPHA-42 residual control at phase zero measured **+1.1165 / +0.8936 / +0.6700** at 0 / 5 / 10 bp. The registered replication check: **pass** against [ALPHA-42's +1.116 / +0.893 / +0.670](alpha42-overnight-intraday-diffkelly-gpu.md). The historical comparison is phase zero, not the native phase average. The maximum absolute daily return difference from the SHA-verified ALPHA-42 control was 5.56e-06 across the three fees.

At the same learned-band rule, three-expert netting changed turnover from 6.747× to 3.459× (reduction 48.7%) and 5 bp Sharpe from +0.872 to +0.988. At the same three-expert mix, `lam045` changed turnover by +6.0% versus the deadband and increased 5 bp Sharpe from +0.988 to +1.048. Bypassing the band therefore did not bring an additional turnover cut at the primary speed. `lam030` traded less and cleared the 0.90 research floor at 10 bp, but not the 5 bp floor; it cannot replace the primary.

## Development results

The live Google Colab **Tesla T4** (`T4/SHAPE_HIGHMEM`) ran PyTorch `2.14.1+cu130` and CUDA `13.0`. The detached worker took 160.4s after input admission, under a 60-minute lease with 180 KiB chunks. The first CUDA sweep stopped at a syntax error in its generated canonical strategy wrapper. Its lease was cleaned up and no figures from that attempt were used. The scored retry fixed only the wrapper and transport, kept the exact preregistration, and verified payload/result hashes. The final session and runtime were deleted; the scoped runtime inventory was empty.

The authenticated tape is 2,012 sessions on 138 registered stocks. The 1,457-session development review runs 2018-03-19 to 2023-12-29. There were 27 mature R10 decisions at the initial fit. The final ten learned bands spanned 26.09–29.23 bp. The pooled primary realized 1.13% annualized volatility and paid 0.101% a year in borrow at 5 bp.

| One-way fee | Pooled primary Sharpe |  CAGR | Max drawdown | Canonical phase-zero Sharpe |
| ----------: | --------------------: | ----: | -----------: | --------------------------: |
|        0 bp |                +1.210 | 1.38% |        1.75% |                      +1.195 |
|        2 bp |                +1.145 | 1.30% |        1.82% |                      +1.129 |
|        5 bp |                +1.048 | 1.19% |        1.94% |                      +1.029 |
|       10 bp |                +0.887 | 1.00% |        2.20% |                      +0.863 |
|       15 bp |                +0.725 | 0.82% |        2.46% |                      +0.698 |

The 0 bp row excludes execution fees but still charges short borrow. The primary hurdles are 1.10 at 5 bp and 0.90 at 10 bp; canonical retains its separate 1.00 floor at 10 bp.

|  Cost | Native pooled PBO | Canonical PBO | Native pooled DSR | Canonical DSR | Positive native test splits |
| ----: | ----------------: | ------------: | ----------------: | ------------: | --------------------------: |
|  5 bp |            +0.550 |        +0.500 |            +0.987 |        +0.980 |                       95.0% |
| 10 bp |            +0.350 |        +0.450 |            +0.963 |        +0.941 |                       75.0% |

`complete_folds = true`; native PBO finite at both fees: **pass**. Native DSR cleared 0.95 at both fees, but pooled PBO exceeded the 0.25 cap at both. Minimum actual fills per native path were 133 full-tape, 60 per training set and 62 per held-out set. Native execution coverage was 100%. The primary's 5 bp correlations were **-0.008** to B0 and **+0.103** to Macro V3, against the absolute 0.20 cap.

Separate price and original-filing probes compared pre-shock targets and masks over the full tape and all 20 splits. Bitwise price/filing prefix: **pass / pass**. The full-tape shocks changed 120 price-sensitive and 40 filing-sensitive paths after admissibility, with 0 changed price-only paths under the filing shock.

Across full-tape and fold target books, maximum dollar and sector/beta basis residuals were 2.79e-08 and 3.32e-09; peak gross was 87.94%, and maximum unquoted weight was 0. The peak diagonal share was 10.00%. Independent phase-zero CUDA/canonical replay agreed to 4.44e-16 in daily returns, 3.33e-16 in turnover, and 1.02e-20 in borrow; stale holding counts matched.

| Canonical stress                   | Sharpe 5 bp | Sharpe 10 bp | Canonical gate |
| ---------------------------------- | ----------: | -----------: | -------------- |
| `ex_top_1`                         |      +0.926 |       +0.753 | fail           |
| `inverse_vol_20`                   |      +1.039 |       +0.843 | fail           |
| `one_day_execution_lag`            |      +0.976 |       +0.811 | fail           |
| `phase_average` (10/10 executable) |      +1.058 |       +0.882 | fail           |

| Full-tape bootstrap family | White RC p, 5 / 10 bp | Hansen SPA p, 5 / 10 bp |
| -------------------------- | --------------------: | ----------------------: |
| 12 pooled arms             |     1.00000 / 1.00000 |       1.00000 / 1.00000 |
| 120 native paths           |     1.00000 / 1.00000 |       1.00000 / 1.00000 |

Failed study gates: `pbo`, `positive_shadow_marginal_log_growth`, `prospective_e_bh`, `sharpe_10bp`, `sharpe_5bp`.

Failed canonical gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `pbo`, `phase_average`, `sharpe_10bp`, `sharpe_5bp`.

Recursive discovery returned `REJECT_CAPACITY` for the fixed primary and no prospective selector e-value. The shadow allocated to the experimental sleeve in 1,456 sessions. The recursive capacity check used reference ADV of $177,775,384 across 137 quoted names before review.

### All preregistered arms

The return columns average native phase returns before calculating Sharpe. No arm or seed can replace the fixed primary after scoring.

| Arm                         |   0 bp |   2 bp |   5 bp |  10 bp |  15 bp | Traded NAV/year, 5 bp | Recursive verdict |
| --------------------------- | -----: | -----: | -----: | -----: | -----: | --------------------: | ----------------- |
| `res_only/lam100_tau25`     | +1.114 | +1.017 | +0.872 | +0.630 | +0.389 |                6.747× | `REJECT_CAPACITY` |
| `res_only/lam065`           | +1.203 | +1.108 | +0.965 | +0.726 | +0.487 |                7.314× | `REJECT_CAPACITY` |
| `res_only/lam045`           | +1.178 | +1.101 | +0.985 | +0.791 | +0.597 |                5.568× | `REJECT_CAPACITY` |
| `res_only/lam030`           | +1.104 | +1.036 | +0.933 | +0.763 | +0.593 |                4.401× | `REJECT_CAPACITY` |
| `res_tug/lam100_tau25`      | +1.205 | +1.111 | +0.970 | +0.736 | +0.503 |                5.367× | `REJECT_CAPACITY` |
| `res_tug/lam065`            | +1.363 | +1.261 | +1.108 | +0.853 | +0.598 |                6.571× | `REJECT_CAPACITY` |
| `res_tug/lam045`            | +1.299 | +1.218 | +1.096 | +0.892 | +0.689 |                4.897× | `REJECT_CAPACITY` |
| `res_tug/lam030`            | +1.204 | +1.135 | +1.032 | +0.861 | +0.689 |                3.706× | `REJECT_CAPACITY` |
| `res_tug_xbrl/lam100_tau25` | +1.153 | +1.087 | +0.988 | +0.823 | +0.659 |                3.459× | `REJECT_CAPACITY` |
| `res_tug_xbrl/lam065`       | +1.211 | +1.130 | +1.009 | +0.806 | +0.604 |                4.893× | `REJECT_CAPACITY` |
| `res_tug_xbrl/lam045`       | +1.210 | +1.145 | +1.048 | +0.887 | +0.725 |                3.666× | `REJECT_CAPACITY` |
| `res_tug_xbrl/lam030`       | +1.186 | +1.134 | +1.055 | +0.924 | +0.792 |                2.717× | `REJECT_CAPACITY` |

## Method and data boundary

The study isolates trading speed from training. It borrows the partial move toward an aim from
[Gârleanu and Pedersen](https://www.nber.org/system/files/working_papers/w15205/w15205.pdf); the registered
constants are a test of that mechanism, not an estimate of the paper's optimal trading rate.

- Train only the ALPHA-42 residual and tug ablations, with their own five fixed seeds, the six risk features,
  and no active macro inputs. The original width of the masked macro layer preserves the CUDA random streams.
  Fitting keeps the ten-session decision clock, 25 bp initial learned band, and one additional notional
  cost penalty. The four execution rules never participate in fitting. Each split carries over only the
  common causal warmup weights and starts with a fresh review optimizer.
- The third expert uses ALPHA-44's original-accession 10-Q/10-K ratios: gross profitability/assets, ROA,
  operating cash flow/assets, negative Sloan accruals, and seasonal ROA surprise. Daily ranks require two
  observed components, with no fitted parameters. A filing is usable only after one full following session.
  Missing quality ranks contribute zero score. Normalizing the available scores by diagonal volatility before
  projecting puts the quality expert on the same aim scale as the neural experts.
- Net the constrained aims within each seed before any trade. Learned bands in the deadband arms are the
  convex average conditional on the two neural weights. For linear arms, the anchor is the previous intended
  seed target projected into the current eligible 11-sector plus SPY-beta nullspace. Trade a fraction
  of the gap, including on first entry from cash. Gross is capped at 100%; the 10% volatility target is a
  downscale, not a leverage floor. The 10% diagonal-variance-share gate can sit out concentrated proposals;
  it does not imply every name always has a position. Average the five seed proposals and trade one ensemble book.
- Each offset has independent anchors and next-open fills. The primary averages the ten net daily return paths,
  not the ten Sharpes or the phase target vectors. Fees apply to every traded leg, in addition to 50 bp/year
  calendar-day short borrow. The entire pending book is deferred at the RTX quote gap, with no fabricated marks.
  The canonical CLI uses every arm's phase-zero targets and its own shifted-mask `phase_average` stress.
- The 555-session warmup precedes all six CPCV groups. Each of the 20 splits with three test groups excludes
  the 20-session purge and five-session embargo from admissible fits. A training interval must be mature and
  quoted end to end. The filing and price probes are separate, and compare the native targets and request masks
  bit for bit before the perturbation. The price shock affects stocks and SPY; the filing shock changes source
  facts before rebuilding snapshots. The canonical price-shock checks also rebuild from scratch.
- Colab receives only the 138 equity series, SPY/SHY references, aligned 5 bp B0/Macro V3, point-in-time
  accounting snapshots and one real intraday timestamp (no intraday prices). No crypto or sealed prices enter
  the workload. White Reality Check and [consistent Hansen SPA](https://doi.org/10.1198/073500105000000063)
  use synchronized 20,000-draw stationary blocks on the full review and every held-out split. Both fee panels
  and every arm/phase use the same indices. Block length has mean 20; source blocks wrap within a contiguous
  sample segment. The paired payoff is the log-growth difference of a 25% candidate allocation versus equal-weight
  B0 and Macro V3 alone.
- Recursive discovery runs all 12 phase-pooled arms, applying its own capacity model to 0 bp returns that already
  charge borrow. MetaAllocator compares the same incumbent/carry data with and without the 5 bp phase-pooled
  primary. Its separate retrospective micro allocation is capped at 2.5% and cannot grant authority.

## Reproduction

Run on the approved development archive identity and Colab bridge. Keep the work directory, data packets, weights
and proof objects private. Set `W` to a private absolute work directory. Use the scored commit below
for an identical CUDA source bundle and the PR revision for formal evaluation. After ALPHA-46 merged,
the branch adopted its shared fitter without changing the registered R10 clock or engine inputs.
A local before/after comparison matched all non-macro features bitwise and 315 full-tape or fold training manifests.

```sh
P=services/bayn/research
baynpy() { uv run --directory "$P" --extra dev python "$@"; }
PACK=$(uv run --directory "$P" bayn-playground dev-pack | jq -r .path)
baynpy -m bayn_research.experiments.run_alpha44 fetch-facts "$W/facts"
baynpy -m bayn_research.experiments.run_alpha44 prepare "$PACK" "$W/facts" "$W/inputs"
baynpy -m bayn_research.experiments.alpha47_formal register "$W/registry"
baynpy -m bayn_research.experiments.run_alpha47 "$W/inputs" "$W/registry" "$W/cuda"
baynpy -m bayn_research.experiments.alpha47_formal evaluate "$PACK" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
baynpy -m bayn_research.experiments.alpha47_formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

## Evidence bindings

- Preregistration commit: `4ad1ce8c0a549be551f2cc48768f450640f707ec`.
- [Preregistration](../preregistrations/alpha47.json): `252654d98f993711840eced052d8bca24cf51999be3d2366979332ddffb7bf56`.
- Scored Git commit: `3d2edc871769a3be19a4c3ba660993536300b8e8`.
- Authenticated dev archive manifest: `d0bd4d869b87ac909254cc395e59a72815beb9e5aeadf2fb969bb44f554c7e68`. Its daily file SHA-256, `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`, matches the privately verified ALPHA-42 receipt.
- Equity and accounting payload: `0a52f75f51a05627309429b4fac4b06a845a6d501dd1c3930b5a0e23d4c7be35`. Colab transfer SHA-256: `63b7bb31dc78b9f90b160fe6d5b5945ec0bd0c81e71ba38eb9af8d5421abb764`.
- Formal cohort: `f2ba0529864b18a2e3fb39f866d8b7e0266e17b27f00797faa70c1b44dcab340`, registered at 2026-11-29T16:05:46.524Z before scoring.

Every private object passed SHA-256 readback:

- `canonical.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/c067a1c0cf0142c4b10028599dcbe04b2afe84b0bcc033c203359a365af1673e.canonical.json`
- `checkpoint.npz`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/0c31f8ac0bc9200c4e39fa8f246b6a73d2439c0231a40e3f1999e660ad7d8749.checkpoint.npz`
- `formal`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/50a9a9da17b021100b1ec86747699b40ac18b19414cbba212592f9cff67fb73f.formal.json.gz`
- `gpu.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/f7fbc3efd11bf6f36d0f35dfc252a442b0289e9a7841b37c37a530faf0288a70.gpu.json`
- `phases.npz`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/ce294b4b3dc7aeb1cf0fc41aef13854f4e1be92181642c2530421cef45bd9311.phases.npz`
- `preregistration`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/252654d98f993711840eced052d8bca24cf51999be3d2366979332ddffb7bf56.preregistration.json`
- `progress.log`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/5fa14a68ad1967f8e7bc7acab395ce3d60ba03b17097286a7a78f84b825016b1.progress.log`
- `transport.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-47/298b6e3d1bba2d0a8b05021a661496b58fb433e3bcf468e2fe1997625a51ac84.transport.json`

The [ontology delta](alpha47-ontology-delta.json) is a schema-validated review proposal, not a catalog mutation. Auto Ontology exposed a baseline-preparation term, not an ALPHA-47 outcome. The Git ledger retains the aggregate research row; no live database writer was configured for this run.
