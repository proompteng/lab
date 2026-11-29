# ALPHA-54: Tail risk, skip-month momentum and original-vintage accounting deltas

**Verdict: `NO_PROMOTION`. Authority: `OBSERVE`. Sealed holdout looks: 0.**

The fixed primary `tail_anchor_xbrl_delta:K4` earned **+0.018414 / -0.098726 Sharpe at 5 / 10 bp**. Its daily return correlation with ALPHA-50 was **+0.266706396648**. Adding it to the existing three sleeves changed annualized MetaAllocator log growth by **-3.116029974 bp**. The correlation exceeded the preregistered 0.20 limit. ALPHA-54 did not provide an orthogonal sleeve. The recursive gate returned `REJECT_CAPACITY`.

[Preregistration](../preregistrations/alpha54.json) · [Bound receipt](../receipts/alpha54-orthogonal-sleeve4-tail-fip-xbrldelta-gpu.json) · [Ontology proposal](alpha54-ontology-delta.json)

## Results

| Fee (bp) | Pooled Sharpe | Pooled PBO | Pooled DSR | Pooled positive splits | Canonical Sharpe | Canonical PBO | Canonical DSR | Canonical positive splits |
| -------- | ------------- | ---------- | ---------- | ---------------------- | ---------------- | ------------- | ------------- | ------------------------- |
| 5        | +0.018414     | 0.600      | 0.187886   | 45%                    | +0.045986        | 0.650         | 0.204597      | 50%                       |
| 10       | -0.098726     | 0.600      | 0.106620   | 35%                    | -0.069649        | 0.650         | 0.110235      | 50%                       |

The primary traded 9.181684× full NAV/year at 5 bp and targeted 100.0000% mean gross. Phase pooling averages independently replayed daily net returns, not Sharpes. The canonical path is phase zero.

Failed canonical gates: `sharpe_5bp`, `sharpe_10bp`, `pbo`, `dsr`, `positive_folds`, `marginal_sharpe_lift`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, `phase_average`.

Failed combined gates: `dsr`, `ex_top_1`, `inverse_vol_20`, `marginal_sharpe_lift`, `one_day_execution_lag`, `pbo`, `phase_average`, `phase_pooled_dsr`, `phase_pooled_orthogonal`, `phase_pooled_pbo`, `phase_pooled_positive_folds`, `phase_pooled_sharpe_10bp`, `phase_pooled_sharpe_5bp`, `positive_folds`, `positive_joint_incremental_log_growth`, `positive_shadow_marginal_log_growth`, `prospective_e_bh`, `sharpe_10bp`, `sharpe_5bp`.

| Stress                  | Sharpe at 5 bp | Sharpe at 10 bp | Canonical gate |
| ----------------------- | -------------- | --------------- | -------------- |
| `ex_top_1`              | -0.031032      | -0.146678       | fail           |
| `inverse_vol_20`        | -0.017397      | -0.162204       | fail           |
| `one_day_execution_lag` | +0.050046      | -0.065559       | fail           |
| `phase_average`         | +0.018414      | -0.098726       | fail           |

### All preregistered arms

| Arm                         | 0 bp Sharpe | 2 bp Sharpe | 5 bp Sharpe | 10 bp Sharpe | 15 bp Sharpe | Traded NAV/year at 5 bp | Recursive verdict |
| --------------------------- | ----------- | ----------- | ----------- | ------------ | ------------ | ----------------------- | ----------------- |
| `tail_only:K1`              | -0.104975   | -0.212402   | -0.373520   | -0.641988    | -0.910369    | 19.044006               | `REJECT_CAPACITY` |
| `tail_only:K4`              | -0.127019   | -0.182722   | -0.266268   | -0.405490    | -0.544683    | 9.864571                | `REJECT_CAPACITY` |
| `anchor_only:K1`            | +0.427857   | +0.335110   | +0.195997   | -0.035833    | -0.267628    | 18.455325               | `REJECT_CAPACITY` |
| `anchor_only:K4`            | +0.502300   | +0.458301   | +0.392306   | +0.282327    | +0.172364    | 9.120240                | `REJECT_CAPACITY` |
| `xbrl_delta_only:K1`        | -0.126445   | -0.172892   | -0.242541   | -0.358560    | -0.474493    | 9.190971                | `REJECT_CAPACITY` |
| `xbrl_delta_only:K4`        | -0.029857   | -0.065256   | -0.118346   | -0.206804    | -0.295229    | 6.915224                | `REJECT_CAPACITY` |
| `tail_anchor:K1`            | +0.333950   | +0.230410   | +0.075112   | -0.183682    | -0.442424    | 19.411972               | `REJECT_CAPACITY` |
| `tail_anchor:K4`            | +0.164317   | +0.114748   | +0.040400   | -0.083499    | -0.207379    | 9.608495                | `REJECT_CAPACITY` |
| `tail_xbrl_delta:K1`        | -0.077492   | -0.175102   | -0.321484   | -0.565362    | -0.809117    | 17.341512               | `REJECT_CAPACITY` |
| `tail_xbrl_delta:K4`        | -0.132733   | -0.185169   | -0.263808   | -0.394832    | -0.525802    | 9.202518                | `REJECT_CAPACITY` |
| `tail_anchor_xbrl_delta:K1` | +0.234586   | +0.141465   | +0.001814   | -0.230851    | -0.463401    | 17.959552               | `REJECT_CAPACITY` |
| `tail_anchor_xbrl_delta:K4` | +0.135587   | +0.088714   | +0.018414   | -0.098726    | -0.215833    | 9.181684                | `REJECT_CAPACITY` |

The 0 bp series still charges 50 bp/year calendar-day short borrow. Every registered arm remains in the PBO and recursive comparison. No other arm replaces the primary.

K4 reduced the primary blend's annual turnover from 17.960× to 9.182×. It still missed the 2–8× target. Anchor-only K4 was the best 5 bp arm but missed the 1.10 Sharpe gate. The blend was weak even at zero fees.

## Orthogonality and allocator shadow

Pearson correlations on the same 1,457 sessions at 5 bp were `rho_B0 = +0.0233085270379827`, `rho_MacroV3 = +0.0487246223306765`, and `rho_ALPHA50 = +0.2667063966483642`. ALPHA-50 was the SHA-256-verified phase-pooled `res_tug_xbrl:K4` from its read-only private index.

| Shadow book                         | Terminal wealth (micros) | Annual log-growth lift vs. B0 + Macro V3 (bp) |
| ----------------------------------- | ------------------------ | --------------------------------------------- |
| B0 + Macro V3                       | 125952800434             | Reference                                     |
| B0 + Macro V3 + ALPHA-54            | 125723353746             | -3.153630659841                               |
| B0 + Macro V3 + ALPHA-50            | 126625864271             | +9.217891813809                               |
| B0 + Macro V3 + ALPHA-50 + ALPHA-54 | 126397939302             | +6.101861840128                               |

Incremental ALPHA-54 lift over **B0 + Macro V3 + ALPHA-50** was **-3.116029973682 bp/year**. The joint book remained above the two-sleeve control because ALPHA-50 offset ALPHA-54's drag. All four runs use the same calendar, B0/Macro V3 returns and SHY carry. Each research sleeve has a 2.5% cap under the unchanged 5% aggregate cap. The joint book allocated to each research sleeve on 1,456 of 1,457 sessions. The ownership labels are allocator inputs, not separate brokerage positions or capital grants.

## Causality and formal checks

The unchanged evaluator ran 23/23 passing fresh price-prefix probes. CUDA separately passed 23/23 price/SPY and 23/23 filing-prefix probes. The three full-review checks shocked distinct suffixes. Each CPCV split repeated the midpoint probe. Filing shocks perturbed original facts and retained the full-session wait. The combined native gate was `True`.

The worker replayed 120 native paths for each of 20 purged/embargoed splits. Minimum train and test fills were 65 and 72. Phase-zero CUDA/host maximum absolute discrepancies were 4.44e-16 for daily returns, 4.44e-16 for turnover and 2.03e-20 for borrow. The evaluator defers the entire pending rebalance across missing opens, including the RTX gap.

The unchanged recursive CLI scored the full retrospective cohort. Primary verdict: `REJECT_CAPACITY`. Retrospective data cannot supply prospective e-BH evidence or live capital authority. The capacity model and the matched MetaAllocator shadow measure different things.

Twenty thousand synchronized CUDA stationary bootstrap draws at 5 and 10 bp tested the full-review paths and every split. The comparison used 25% candidate exposure against an equal-weight B0/Macro V3 benchmark. White Reality Check and Hansen SPA results for both the 12 pooled paths and 120 native paths are retained in the private CUDA receipt.

## Signal design

ALPHA-7 had already tested 52-week highs and quality trends without promotion. This preregistration tests skip-month information discreteness and newly filed accounting changes jointly with higher moments, then compares K1 and K4 at fixed mix weights. It does not retune an earlier losing variant.

- Tail and liquidity inputs draw on [Bali, Cakici and Whitelaw](https://www.sciencedirect.com/science/article/pii/S0304405X1000190X), [Boyer, Mitton and Vorkink](https://doi.org/10.1093/rfs/hhp041), [Frazzini and Pedersen](https://doi.org/10.1016/j.jfineco.2013.10.005), and [Amihud](https://www.sciencedirect.com/science/article/pii/S1386418101000246). The MLP sees return tails, idiosyncratic higher moments, beta changes and liquidity shocks.
- The anchor expert combines [George and Hwang's 52-week-high distance](https://doi.org/10.1111/j.1540-6261.2004.00695.x) with [Da, Gurun and Warachka's Frog-in-the-Pan](https://doi.org/10.1093/rfs/hhu003). Its momentum observations end 21 sessions before the signal. The price anchors still use the current close.
- The parameter-free accounting score uses YoY differences inspired by [Piotroski's financial statement changes](https://www.ivey.uwo.ca/media/3775523/value_investing_the_use_of_historical_financial_statement_information.pdf). It averages available cross-sectional z-scores. It uses no static XBRL level predictors. The ROA surprise uses all finite original-vintage prior surprises instead of ALPHA-50's trailing eight. It still shares ROA facts and a surprise concept; columns being distinct does not imply independent returns.

The two width-16 attention-gated MLPs use seeds 0–4, no macro inputs, no extra turn penalty, a 15 bp initial band and R10 fitting. No ALPHA-50 residual, tug or risk predictor column enters a price expert. The risk model intentionally shares ALPHA-50's sector/SPY nullspace and diagonal repair. The feature warmup is 252 sessions; the independent review starts at session 555 after the causal fit warmup.

## Evidence and reproduction

Google Colab **NVIDIA L4** (L4/SHAPE_STANDARD, Torch 2.14.1+cu130, CUDA 13.0) ran both experts and the native replay in 139.492s including the canonical accounting check. The detached worker used 180 KiB input chunks. The result ZIP was **447,393 bytes** and readback took 28.079s. Cleanup called both Colab deletion endpoints and verified empty scoped runtime inventory. No CPU training ran.

An earlier G4 attempt completed scoring but failed the archive size guard. It returned no accepted result. The L4 run changed only the evidence encoding and readback paging, not the preregistration, model or data.

Source commit: [`920b90d362fc686f150263edc3b779d7ec8226cc`](https://github.com/proompteng/lab/tree/920b90d362fc686f150263edc3b779d7ec8226cc/services/bayn/research). Review: 2018-03-19 through 2023-12-29. The export verified 2,012 equity sessions, 138 stocks and 23 U.S.-listed ETF references. Only SPY and SHY entered the worker as references. No crypto observations or sealed rows entered the payload.

Private SHA-256 readback index: `s3://agents-artifacts/bayn-research-results/ALPHA-54/345656c6aa4fa007f93c9bd577e458b25000f0c87173524e44162f3c651bdafb.artifact-index.json`. ALPHA-50 return vector archive: `d86067e5556eb344ef624c0d97eefc046277747b7380fc467cd91170b49f2c6d`. The index binds the CUDA and canonical receipts, exact compact ZIP, fold and return arrays, checkpoint, preregistration, input digests and all four formal shadow inputs/outputs. Git contains no daily prices, positions, or checkpoints.

Auto Ontology confirmed the incumbent experiment verdicts. Its AgentRun gateway exposes only read tools. The linked delta is a schema-validated proposal for a catalog operator; no live catalog or audit database row was mutated.

Reproduce with the existing archive, Colab and artifact identities. Use a private scratch directory:

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
W=$(mktemp -d)
research() { uv run --directory services/bayn/research "$@"; }
study() { local module="$1"; shift; research python -m "bayn_research.experiments.$module" "$@"; }
research bayn-playground context --format json
(cd services/bayn && bun --no-install research/scripts/alpha14-inputs.ts alpha54 "$W/market.json.gz")
study run_alpha54 fetch-facts "$W/facts"
study run_alpha54 prepare "$W/market.json.gz" "$W/facts" "$W/inputs"
study alpha54_formal register "$W/registry"
study run_alpha54 gpu "$W/inputs" "$W/cuda"
study alpha54_formal evaluate "$W/market.json.gz" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha54_formal publish "$W/inputs" "$W/cuda" "$W/registry" "$W/formal" "$W/artifact.json"
```
