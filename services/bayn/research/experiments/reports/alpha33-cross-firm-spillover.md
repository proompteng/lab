# ALPHA-33: Causal cross-firm and sector-leader spillover

**Development verdict: NO_PROMOTION.** The preregistered combined R21 sector-neutral book lost money after costs and
reduced formal shadow log growth alongside B0 and Macro V3. No capital authority, prospective observations, or sealed
holdout access was used.

## Hypothesis and scope

[Cohen and Frazzini (2008)](https://doi.org/10.1111/j.1540-6261.2008.01379.x) and
[Menzly and Ozbas (2010)](https://doi.org/10.1111/j.1540-6261.2010.01578.x) tested delayed returns among economically
related firms and industries. [Hou (2007)](https://doi.org/10.1093/revfin/hhm003) tested the lead of larger firms within
an industry. ALPHA-33 tests a liquidity-ranked sector proxy and price-inferred cross-firm edges. The ridge edges are not
observed supplier or customer relationships. The design is not B0 own-tape momentum, Macro V3 directional trend,
ALPHA-29 short-term reversal, ALPHA-28 XBRL levels, or the ALPHA-16 intraday signature and rough-volatility model.

The verified development pack supplies 2,012 sessions, 2016-01-04 through 2023-12-29. Its stock mask agrees with the
checksum-pinned SIP daily manifest: 138 US equities in 11 GICS sectors, including historical MMC. Each name can
receive a nonzero target. This registered roster is fixed, not a survivorship-free point-in-time index. The study
uses daily stock OHLCV; it does not decode 5-minute candidate bars. Only equities and aligned 5 bp B0/Macro V3 returns
enter the custom Colab payload. The canonical pack is a shared container with other markets; none are candidate
columns and no crypto bars, ETFs, or intraday prices are uploaded. Sealed looks: **0**.

## Registered design

- [Preregistration](../alpha33-preregistration.json) fixes 12 trials before scoring: three signals, R10/R21, and
  dollar/beta or sector/beta neutrality. The primary is `combined-R21-sector_beta`, selected without consulting scores.
- Rank complete trailing 60-session dollar volume within sector as known before decision row `t`. The leading third
  supplies an equal-weighted five-session log-return basket. Followers use basket minus their own five-session return;
  subtracting the same market return from both legs cancels. Leaders receive no follower score.
- Ridge fits a 138 by 138 matrix on the prior 252 labels. Columns are standardized from the fit only, labels are centered,
  and shrinkage is proportional to the admitted pair count. Each pair uses a five-session predictor and a next-session
  label that both matured by `t-1`. The purge mask must admit all seven required bars. There is no carry-forward graph
  if a refit has fewer than 60 admitted observations. Keep the eight largest absolute incoming coefficients after
  zeroing the diagonal. A fixed graph cannot use a receiver's own lagged return in that receiver's forecast.
- The portfolio uses cross-sectional risk-unit scores, an equal blend for the combined trial, inverse GK20 risk, rolling
  60-session market betas, and an L1 target-turnover deadband of 0.10. Reprojection enforces dollar or sector neutrality,
  beta neutrality, and a maximum 10% per-name diagonal variance share. The cap is on targets; executed holdings drift.
  Canonical fills occur at the next quoted open with the whole rebalance deferred if any held or targeted name is unquoted.
- The first development replay exposed a batch-dependent risk projection and different NumPy reduction layouts between the
  mixed and equities-only packs. The corrected replay freezes already-feasible rows and normalizes the OHLCV layout.
  Target and mask bytes then match after fresh future shocks. Although the invalid run was inspected to diagnose the
  defect, no trial, fixed parameter, economic gate, or primary selection changed. The invalid result is not used below.

## Canonical development result

| Fee per side (bp) |       0 |       2 |       5 |      10 |      15 |
| ----------------- | ------: | ------: | ------: | ------: | ------: |
| Sharpe            | +0.0580 | -0.0453 | -0.1996 | -0.4527 | -0.6970 |

At 5 bp, annual traded notional was 13.406 times NAV on both legs. Correlations were +0.0122 with B0 and -0.0030
with Macro V3. The separate fixed 25% addition lowered incumbent Sharpe; low correlation did not offset the cost drag.
Selected test Sharpe was positive in 9 of 20 folds at 5 bp and 5 of 20 at 10 bp. DSR was 0.05014 and 0.00203,
respectively. Canonical PBO is undefined at both costs: four graph-only trial/fold pairs have no out-of-sample
variance after fully causal masked fitting. No folds or trials were dropped or replaced to manufacture a rank.

| Stress                             | 5 bp Sharpe | 10 bp Sharpe |
| ---------------------------------- | ----------: | -----------: |
| Exclude top contributor            |     -0.2273 |      -0.4782 |
| Inverse close-return vol 20        |     -0.2458 |      -0.5246 |
| One-session additional lag         |     -0.1982 |      -0.4463 |
| Average of all 21 rebalance phases |     -0.3154 |      -0.8495 |

The actual canonical evaluator passed 23 of 23 fresh bitwise prefix probes. The selected book held unquoted RTX on
four sessions from 2020-03-31 through 2020-04-03 and traded no names on those stale sessions. There was no scheduled
rebalance in the gap for the primary. The regression also exercises a pending target, the first quoted opening, and a
same-session close surprise that must not change opening orders.

## Formal diagnostics

- `run-recursive-discovery.ts` evaluated the fixed candidate and all 12 family return rows with the registered cohort
  and 20 splits. It returned `REJECT_CAPACITY`: estimated capacity $0 and modeled median out-of-sample Sharpe -0.2037.
  Formal PBO 0.000 ranks a single full-history family path under the formal period-cost model; it is not the undefined
  causal-refit PBO above. Formal DSR and HAC DSR were zero. The formal inputs include exact short borrow and let the
  TypeScript kernel impose its own period slippage and impact, so there is no double charge of canonical entry fees.
  No pre-birth observation became prospective selector evidence.
- `run-meta-allocator-shadow.ts` compared paired 5 bp sleeve-return replays with and without an ALPHA-33 slot. The
  treatment allocated at most 2.5% over 1,753 sessions. Terminal wealth in micros was 117595013105 vs 118880607471.
  The exact wealth ratio gives cumulative log-growth lift -0.01087306, or **-13.62 bp annualized**. Both replays
  satisfied the barrier premises and survived all 2,012 sessions. This is a virtual sleeve comparison with matched
  zero-yield carry, not an instrument-level allocation. The same formal allocator rejected literal shared QQQ ownership
  for B0 and Macro V3. No research output grants capital authority.

## Full family and leave-one-sector-out

| Trial                                | 5 bp Sharpe | 10 bp Sharpe |
| ------------------------------------ | ----------: | -----------: |
| `combined-R10-dollar_beta`           |     -0.3199 |      -0.7770 |
| `combined-R10-sector_beta`           |     -0.4730 |      -1.0062 |
| `combined-R21-dollar_beta`           |     +0.1247 |      -0.0983 |
| `combined-R21-sector_beta`           |     -0.1996 |      -0.4527 |
| `leader_follower-R10-dollar_beta`    |     -0.0720 |      -0.4298 |
| `leader_follower-R10-sector_beta`    |     -0.3263 |      -0.7024 |
| `leader_follower-R21-dollar_beta`    |     +0.1813 |      +0.0009 |
| `leader_follower-R21-sector_beta`    |     -0.0629 |      -0.2518 |
| `sparse_cross_graph-R10-dollar_beta` |     -0.5179 |      -0.9291 |
| `sparse_cross_graph-R10-sector_beta` |     -0.4446 |      -0.9626 |
| `sparse_cross_graph-R21-dollar_beta` |     -0.1597 |      -0.3759 |
| `sparse_cross_graph-R21-sector_beta` |     -0.3730 |      -0.6444 |

All eleven sector omissions refit both the primary graph and its risk estimates without the excluded stocks.

| Excluded sector | 5 bp Sharpe | 10 bp Sharpe |
| --------------- | ----------: | -----------: |
| XLB             |     -0.2263 |      -0.4764 |
| XLC             |     -0.1784 |      -0.4294 |
| XLE             |     -0.1577 |      -0.4009 |
| XLF             |     -0.1262 |      -0.3738 |
| XLI             |     -0.0881 |      -0.3289 |
| XLK             |     -0.0972 |      -0.3536 |
| XLP             |     -0.2077 |      -0.4537 |
| XLRE            |     -0.2188 |      -0.4668 |
| XLU             |     -0.3142 |      -0.5566 |
| XLV             |     -0.1352 |      -0.3845 |
| XLY             |     -0.4084 |      -0.6629 |

Primary targets used 138 names. Maximum per-name diagonal variance share was 9.9899%. Maximum dollar, beta, and sector residuals were 6.94e-17, 8.33e-17, and 3.38e-17.

## Live Colab

L4 `create_runtime` returned `FAILED_PRECONDITION`. The permitted standard Tesla T4 fallback ran on CUDA 13.0
with PyTorch 2.14.1+cu130. The bridge uploaded the 4,900,111-byte equity-only payload in 27 chunks of at most
180 KiB, pausing five seconds after every six chunks with rate-limit backoff enabled. The finalizer and an independent
runtime listing both returned `[]`.

The live run covered all 12 trials, 20 CPCV splits, and 11 sector omissions. The largest absolute CPU/CUDA
differences were 6.42e-17 in graph coefficients, 1.15e-16 in target weights, 4.44e-16 in daily returns, and 3.82e-14
in fold Sharpe. A fresh CUDA rebuild with price shocks starting 2020-01-02 preserved the graph and target prefix
bitwise through that bar. The stored Galactic CPU reference also agreed with the live trial and sector results.

| Workload on Colab                          | Two-thread CPU | Tesla T4 | CPU / GPU |
| ------------------------------------------ | -------------: | -------: | --------: |
| R10 + R21 graph fit, median of 3 warm runs |        0.750 s |  0.686 s |    1.093x |
| Full development sweep, one run            |       93.593 s | 93.150 s |    1.005x |

The graph fit was faster on T4 in this measurement; whole-sweep time was essentially unchanged. The sweep includes
CPU portfolio construction and execution replay. The timings exclude data transfer and bootstrap.

Stationary circular-block bootstrap on CUDA used 2,000 draws per seed and a mean block length of 20 sessions.
The table shows the 2.5th and 97.5th percentiles. The paired lift is cumulative log growth for a fixed 25%
candidate allocation alongside B0 and Macro V3, not the formal shadow allocator result.

| Seed | 5 bp Sharpe      | 10 bp Sharpe     | Paired log-growth lift at 5 bp |
| ---: | ---------------- | ---------------- | ------------------------------ |
|   33 | -0.896 to +0.525 | -1.141 to +0.267 | -0.1142 to +0.0115             |
| 3301 | -0.893 to +0.509 | -1.143 to +0.251 | -0.1158 to +0.0101             |
| 3302 | -0.900 to +0.505 | -1.148 to +0.246 | -0.1143 to +0.0086             |

Every interval includes zero, and every median is negative. The paired lift was positive in 5.15% to 5.35%
of draws across the three seeds.

## Private evidence

Canonical replay source: `8b8ed4cea6591012edb4740c673595edc3d9dcb3`. Live Colab source:
`c03b114d1070ae0a660d6e2c8b2ef011a3e2047c`. All listed objects passed signed GET SHA-256 readback.

- canonical: `s3://agents-artifacts/bayn-research-results/ALPHA-33/295e1fcc4fe17177bf717bcc497a6cd5e7b76cdf2cdbcff0dec53af5c2d7caac.json`
- recursive: `s3://agents-artifacts/bayn-research-results/ALPHA-33/b0665804130761cdd8a861656fe0181958fd0a7a4875d2000f9ec32b065359e2.recursive.json`
- formal-summary: `s3://agents-artifacts/bayn-research-results/ALPHA-33/a76e339b0634b5d24804593e401932ef6da8568981a54232eb09c3a92d09dd4d.formal-summary.json`
- formal-evidence: `s3://agents-artifacts/bayn-research-experiments/alpha33/6bbb5885e0b1f7bbf60a2772d480a83d0f187499b405fcdfcccd34d970c50b71.formal-evidence.json.gz`
- cpu-reference: `s3://agents-artifacts/bayn-research-experiments/alpha33/9e8d6191babf8b505d2d6f816093a5b803d22244a39619c912c5affa41256d82.cpu-reference.json`
- gpu-receipt: `s3://agents-artifacts/bayn-research-experiments/alpha33/27312db5f9a25c88122c296f384373f72d1ae8ec398670c71719fef0d46393f0.gpu-receipt.json`
- gpu-checkpoint: `s3://agents-artifacts/bayn-research-experiments/alpha33/3e7c94adefbabf346a2610597ea4bd631bb5242a752ab0c4fb94d4e5f9416513.gpu-checkpoint.npz`

The Agents memory gateway does not advertise `record_research_experiment`. The Auto Ontology delta is a reviewable proposal only. Neither action changes execution authority.

## Reproduce

From `services/bayn/research`, use the registered `bayn-playground dev-pack` and the daily SP100 manifest with the SHA-256 in the preregistration. Install PyTorch locally or supply the package's GPU extra. Keep the pack, manifest, transcripts, and tapes outside Git.

```sh
mkdir -p .work/alpha33
run=bayn_research.experiments.run_alpha33
work=.work/alpha33
strategy=src/bayn_research/experiments/alpha33_supply_chain_leadlag_gpu.py
uv run python -m "$run" prepare "$PACK" "$SECTOR_MANIFEST" "$work/equities.npz"
mapfile -t symbols < <(uv run python -c 'from bayn_research.experiments.alpha33_supply_chain_leadlag_gpu import SYMBOLS; print(*SYMBOLS, sep="\n")')
uv run bayn-playground evaluate --pack "$PACK" --strategy "$strategy" --symbols "${symbols[@]}" \
  --selected combined-R21-sector_beta --cpcv-test-groups 3 --phase-period 21 --defer-unquoted \
  --experiment-id ALPHA-33 --hypothesis 'Lagged sector-bellwether and off-diagonal cross-firm returns predict net US equity spillover.' \
  --output "$work/canonical.json"
uv run python -m "$run" cpu-reference "$work/equities.npz" "$work/cpu-reference.json"
uv run python -m bayn_research.experiments.alpha33_formal \
  "$work/equities.npz" "$work/canonical.json" "$work"
uv run python -m "$run" gpu "$work/equities.npz" "$work"
uv run python -m bayn_research.experiments.alpha33_publish "$work" "$work/s3-readbacks.json"
```

For numerical reproducibility, fix CPU BLAS and Torch thread counts for both the canonical and formal replays.
The GPU command now delegates allocation to the shared Colab runner in `auto` mode and requires a usable CUDA device.
The timings above describe the original Tesla T4 run, not other accelerator models.
