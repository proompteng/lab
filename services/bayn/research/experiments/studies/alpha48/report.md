# ALPHA-48: Smooth partial adjustment and four-pillar pre-trade netting

**Decision: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The preregistered `four_pillar/gp_lam040_l2_05` earned **+0.471 at 5 bp** and **+0.336 at 10 bp** across all ten native phases. It realized 1.20% annualized volatility and 3.23× annual traded notional at 5 bp. The matched MetaAllocator shadow changed annualized log growth by **-4.255 bp**. The best 5 bp arm, `res_tug/gp_lam055_l2_02` (+1.000), does not replace the primary.

[Preregistration](../preregistrations/alpha48.json) · [Bound receipt](../receipts/alpha48.json) · [Ontology proposal](alpha48-ontology-delta.json)

## Development gates

| Metric                                              |        Measured | Required        |
| --------------------------------------------------- | --------------: | --------------- |
| 5 bp Sharpe (phase average / canonical phase zero)  | +0.471 / +0.553 | ≥ 1.10          |
| 10 bp Sharpe (phase average / canonical phase zero) | +0.336 / +0.416 | ≥ 0.90 / ≥ 1.00 |
| Native PBO (5 / 10 bp)                              |   0.400 / 0.300 | ≤ 0.25          |
| Native DSR (5 / 10 bp)                              |   0.480 / 0.334 | ≥ 0.95          |
| Canonical PBO (5 / 10 bp)                           |   0.250 / 0.200 | < 0.25          |
| Canonical DSR (5 / 10 bp)                           |   0.432 / 0.292 | ≥ 0.95          |
| Native 5 bp correlation against B0 / Macro V3       | -0.007 / +0.116 | each abs < 0.20 |
| Matched MetaAllocator shadow marginal log growth    |  -4.255 bp/year | > 0             |

Native and formal failed gates: `native_dsr`, `native_pbo`, `phase_sharpe_10bp`, `phase_sharpe_5bp`, `recursive_retrospective`, `shadow_positive`. Canonical failed gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `pbo`, `phase_average`, `positive_folds`, `sharpe_10bp`, `sharpe_5bp`.

Both native and canonical CPCV had complete folds at both fees. The native panel computed 20 fresh CPCV splits (six groups, three held out, purge 20, embargo 5) after 555 warmup sessions. Every split scored all 12 arms at 5 and 10 bp. The smallest number of actual opening trades in any arm/phase was 47 in the marked training rows and 46 in the test rows. The native and canonical PBOs rank different paths: a daily net mean of independent offset books versus phase zero. The largest CUDA-versus-canonical difference in phase-zero daily returns was 3.02e-13.

| Canonical stress        | Sharpe, 5 / 10 bp | Economic gate |
| ----------------------- | ----------------: | ------------- |
| `ex_top_1`              |   +0.443 / +0.300 | fail          |
| `inverse_vol_20`        |   +0.399 / +0.230 | fail          |
| `one_day_execution_lag` |   +0.487 / +0.351 | fail          |
| `phase_average`         |   +0.544 / +0.398 | fail          |

All ten canonical stress offsets executed. The shifted-mask phase stress is separate from the ten independently initialized CUDA books. These checks do not waive the nominal canonical thresholds. The synchronized GPU bootstrap used 20,000 shared stationary resamples with 20-session expected blocks across all 12 arms and both fees. White Reality Check p-values at 5/10 bp: 0.89501/0.92050; Hansen SPA p-values: 1.00000/1.00000. Both compare the returns from a fixed 25% candidate share against the 50/50 B0 and Macro V3 incumbent mix.

## All twelve fixed arms

Each price expert averages all five seeds before the mix and trade. Scores are on the average of fully costed daily phase returns, not an average of Sharpes. Even the 0 bp tier charges 50 bp/year short borrow on calendar days. Turnover is full traded notional across the ten books.

| Arm                            |   0 bp |   2 bp |   5 bp |  10 bp |  15 bp | Annual vol, 5 bp | Turnover, 5 bp |
| ------------------------------ | -----: | -----: | -----: | -----: | -----: | ---------------: | -------------: |
| `res_only/gp_lam055_l2_02`     | +0.480 | +0.392 | +0.259 | +0.037 | -0.185 |            1.66% |          7.36× |
| `res_tug/gp_lam055_l2_02`      | +1.203 | +1.122 | +1.000 | +0.798 | +0.595 |            1.47% |          5.97× |
| `res_tug_xbrl/gp_lam055_l2_02` | +0.940 | +0.882 | +0.794 | +0.648 | +0.502 |            1.47% |          4.29× |
| `four_pillar/gp_lam055_l2_02`  | +0.641 | +0.575 | +0.475 | +0.309 | +0.143 |            1.21% |          4.01× |
| `res_only/gp_lam040_l2_05`     | +0.383 | +0.304 | +0.185 | -0.012 | -0.210 |            1.45% |          5.71× |
| `res_tug/gp_lam040_l2_05`      | +1.154 | +1.089 | +0.991 | +0.829 | +0.667 |            1.46% |          4.75× |
| `res_tug_xbrl/gp_lam040_l2_05` | +0.883 | +0.836 | +0.766 | +0.649 | +0.531 |            1.47% |          3.44× |
| `four_pillar/gp_lam040_l2_05`  | +0.606 | +0.552 | +0.471 | +0.336 | +0.202 |            1.20% |          3.23× |
| `res_only/gp_lam030_l2_10`     | +0.445 | +0.380 | +0.281 | +0.117 | -0.047 |            1.38% |          4.53× |
| `res_tug/gp_lam030_l2_10`      | +1.037 | +0.985 | +0.907 | +0.777 | +0.646 |            1.47% |          3.82× |
| `res_tug_xbrl/gp_lam030_l2_10` | +0.944 | +0.901 | +0.837 | +0.731 | +0.624 |            1.38% |          2.95× |
| `four_pillar/gp_lam030_l2_10`  | +0.591 | +0.545 | +0.475 | +0.360 | +0.244 |            1.15% |          2.67× |

| Regime            | Final residual speed, mean of 5 | Final tug speed, mean of 5 |
| ----------------- | ------------------------------: | -------------------------: |
| `gp_lam055_l2_02` |                           0.522 |                      0.522 |
| `gp_lam040_l2_05` |                           0.377 |                      0.378 |
| `gp_lam030_l2_10` |                           0.287 |                      0.287 |

The fixed four-pillar mix turned over less than the residual+tug mix in all three regimes, but its Sharpe was lower at both fee tiers in every regime. This compares fixed mixes, not the isolated effect of either filing pillar. The test avoided empty folds, but the primary's 1.20% realized volatility was far below the 10% ex-ante sizing target.

## Method and falsification

ALPHA-45 is a historical comparison, not a matched control: its cadence, features, and objective also differ. ALPHA-48 holds the smooth execution rule fixed across its preregistered mixes and penalty regimes. Following the partial-adjustment idea of [Gârleanu and Pedersen (2013)](https://onlinelibrary.wiley.com/doi/10.1111/jofi.12080), the discretionary trade has Jacobian λ times the eligibility and sector/beta projector at a fixed date and anchor. Along feasible directions it is positive even at a zero desired change. The full model can still have zero gradients in masked or risk-rejected directions; finite PBO is an empirical check rather than a theorem. The loss charges both drift-aware linear trading costs and squared changes in submitted intent, without a training deadband.

The exact 138-stock tape spans 2016-01-04–2023-12-29; no intraday, crypto or sealed prices entered the worker. The residual and tug experts use separate ALPHA-42 signal families and shared risk inputs without macro states. The two unfitted pillars use ALPHA-44 original filing vintages and ALPHA-39 frozen ModernBERT/FinBERT embeddings. The text score compares only paired MD&A and Risk Factors, retains separate annual and quarterly filing states, and refreshes its opinion every 126 sessions; the portfolio still trades on the ten-session clock. This zero-fit score is not the historical ALPHA-39 ridge path. Both filing pillars let a full following session pass before using an event.

Each aim stays in the 11-sector and causal SPY beta nullspace. The four aims net before one adjustment, with the speed averaged from the exposed price experts. Internal opposing orders are never sent as separate legs. Forced re-hedging, realized drift, and actual transaction costs still apply to the net book. The final risk gate and gross/volatility caps can bind. Across full and fold native targets, maximum absolute dollar and sector/beta residuals were 2.98e-08 and 3.43e-09, maximum gross 0.876372409, and maximum diagonal variance share 9.999965%. The unchanged opening replay deferred unquoted rebalances, including the RTX merger gap.

Price shocks: 23/23 fresh rebuilds left the pre-shock weights and review masks bitwise equal across all arms and phases. Original-vintage XBRL shock: first admissible 2021-08-25; SEC text shock: 2020-11-03; 31 earlier issuer embeddings were bitwise unchanged after re-encoding. Full and fold path gates for XBRL and SEC shocks, including suffix response and unchanged unexposed arms: **pass / pass**.

## Formal comparison and compute evidence

The unchanged Recursive Discovery CLI scored all 12 registered retrospective members using their 0 bp phase-averaged paths. The primary verdict was `REJECT_CAPACITY` (CPCV/PBO failed (pbo=0.350, medianOosSharpe=-0.5167); DSR/HAC failed (dsr=0.000, hacDsr=0.000, trials=12); Incremental log-growth below hurdle (-0.000641 < 0.00005); Insufficient marginal portfolio log-growth (deltaG=0.00e+0, ortho=false); Capacity exhausted at targetAumUsd=250000 (ceiling=0)). Its separate capacity and retrospective checks do not supply prospective e-BH evidence. The unchanged MetaAllocator shadow CLI used the same dates and SHY carry in both scenarios. The primary had a nonzero candidate allocation on 1,456 sessions after first exposure on 2018-03-20, capped at 2.50%. The exact terminal wealth ratio is `120798519053/121096061186` with marginal cumulative log growth `-0.002460098798150447042828146709964726765433`. Neither CLI grants capital authority.

Live Google Colab assigned **NVIDIA L4** (`L4/SHAPE_STANDARD`, Torch `2.14.1+cu130`, CUDA `13.0`). The detached worker ran for 304.6s, including 168.5s encoding and re-encoding. Both frozen models encoded the 5,955 registered filings on GPU using bfloat16. Neural training, native scoring, and bootstrap stayed on CUDA. The unmodified canonical evaluator ran on the same lease in its host process as an independent reference, not a compute fallback. The runner used a 60-minute lease, 180 KiB upload chunks and 60-second polls. The runner verified the worker ZIP by SHA-256. Explicit session deletion returned `colab_tool_error`; parent runtime deletion succeeded, which terminates its session. The launcher and an independent scoped readback both confirmed an empty runtime inventory.

- Scored commit: `93cc0ff3c8f3501d8bf1f1ff19cd4e62a3bb5e08`
- Preregistration SHA-256: `beeb2a71440f7ad9df30de40c34dd49d114e7a9bfc6244041f7812bc43bbaee0`
- Source ZIP SHA-256: `138bd6caa8da72e993a15f1fee0bc27234d6711b990e449288958e7b2dd03d52`
- Registered development manifest SHA-256: `d0bd4d869b87ac909254cc395e59a72815beb9e5aeadf2fb969bb44f554c7e68`
- SEC ZIP SHA-256: `57df950d4f4eb1bd81c982d9fec3cdd485a9c3d4ef07e32a820e0dc32a9da82e`
- Original-vintage issuer digest: `4f0d16fb2290772c8d6c57e52d02af25204b339b55171f2870f07f4a9bda4254`
- Staged supplement SHA-256: `7f0c73f81ab0256e45315fab8170cc060a292433e002aa6736cd5b86301f4469`

Each private S3 object was read back and verified against its SHA-256:

- binding.json: `s3://agents-artifacts/bayn-research-results/ALPHA-48/3d8bbec8a0cf2c64892727e314a765498f6c7b1cb96ff8774d727d3de52cd7d7.binding.json`
- canonical: `s3://agents-artifacts/bayn-research-results/ALPHA-48/bd70cded99f7e6da37dac6a65127d9a800a23047c2a31c26f58d4f65113e0223.json`
- checkpoint.npz: `s3://agents-artifacts/bayn-research-results/ALPHA-48/a0b2b1445e5e37a1fad764cf8845d14e0b22814c7f220490f0b8b68c2658c253.checkpoint.npz`
- formal: `s3://agents-artifacts/bayn-research-results/ALPHA-48/c479ad09a5609099e8e667c945cb605d3c4f7bbbb83e54861a18b95798700bc7.formal.json.gz`
- gpu.json: `s3://agents-artifacts/bayn-research-results/ALPHA-48/87ac2453beb6a75f21f19e67eef14d04382ad5d0562a76214e73d86a439737ad.gpu.json`
- progress.log: `s3://agents-artifacts/bayn-research-results/ALPHA-48/cd2daca5dc6be91c7926496dff10bef199ceb9011057b8d7d479a943cdf50a3d.progress.log`
- returns.npz: `s3://agents-artifacts/bayn-research-results/ALPHA-48/9e68a3b75c98641d56cf4c0e195236df95317cc74d754c343483f089692d0459.returns.npz`
- transport.json: `s3://agents-artifacts/bayn-research-results/ALPHA-48/d8ca0e36ba2c10251611c5235442eeffb6382fb77516673605e6964d2bfbc631.transport.json`

The schema-validated ontology delta is a proposal in Git, not a catalog write. This AgentRun's memory gateway did not advertise the optional experiment writer, so the checked-in ledger is the record of this run; no live audit row was written.

## Reproduce

Use a fresh private `WORK` directory and the existing archive and Colab identities. From the scored commit, build the registered `PACK` with `bayn-playground dev-pack`; place the digest-pinned SEC study ZIP at `$WORK/study.zip` using the approved private S3 client (prior asset `s3://agents-artifacts/bayn-research-experiments/alpha43/staged/57df950d4f4eb1bd81c982d9fec3cdd485a9c3d4ef07e32a820e0dc32a9da82e.study.zip`). The score launch verifies all staged hashes.

```sh
bayn() { uv run --directory services/bayn/research "$@"; }
bayn python -m bayn_research.experiments.run_alpha48 fetch-facts "$WORK/facts"
bayn python -m bayn_research.experiments.run_alpha48 register "$WORK/registry"
bayn python -m bayn_research.experiments.run_alpha48 stage "$PACK" "$WORK/facts" "$WORK"
bayn python -m bayn_research.experiments.run_alpha48 launch "$WORK"
# From the review branch, consume the verified score bundle:
bayn python -m bayn_research.experiments.alpha48_formal evaluate "$WORK"
bayn python -m bayn_research.experiments.alpha48_formal publish "$WORK"
```
