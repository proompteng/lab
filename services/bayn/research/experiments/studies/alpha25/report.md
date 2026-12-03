# ALPHA-25: Differentiable intraday log-growth

**No promotion.** The full development grid scored on Galactic CPU. Colab denied the final A100, L4 and T4 allocations, so this report does not establish a CUDA training result or GPU speedup. The sealed holdout stayed untouched: **0 looks**. No result grants capital authority.

## Data and execution

- The registered [playground dev pack](../../README.md#use-the-archive-and-evaluate-a-candidate) ends on **2023-12-29**. Its manifest SHA-256 is `748db57846091a41ae99930acf159acb52c02763437eb1976584f7b0a7ba0339`. It contains 2,012 equity sessions starting 2016-01-04, 138 stocks and 30 ETFs in the daily panel, and **7,829,805** SIP RTH bars for 59 observed names from the registered 62-symbol intraday roster. Three names have no dev bars. No prices were backfilled.
- The equity-only transfer payload excludes the pack's crypto panel and any post-cutoff calendar row. Wire prices are float32; volume counts and daily bars retain their source types. Byte shuffling and LZMA preserve all staged bits. The complete encoded input is 58,736,456 bytes, SHA-256 `20b37ea29b09b0005870bab23d85e085779a20ed3969a42a5456eae0a732bed1`. The runner and worker verify the digest and the calendar before using the file.
- The full tape supplies the kernel workload. The native strategy uses ALPHA-16's fixed 27-stock comparison roster, plus SPY for Track B. The registered daily breadth control excludes MSTR, TSLA and NVDA for every trial. The `ex-mstr` and `ex-top3` trials also exclude those names from eligible stock orders and peer diffusion before fitting, not just from returns after fitting.
- Both tracks size fractional target shares from the last complete bar at 10:00 ET, using pre-fill marked equity. They fill at the close of the 10:00–10:05 bar. Track A holds across ten-session rebalance intervals. Track B opens every tenth session and closes at the actual RTH end, with a trailing SPY beta hedge. Missing fills remain unfilled and are counted; a carried position uses the last observed mark until another quote arrives. Borrow and each traded leg enter the cash replay.

## Kernels and fitting

The [Triton kernel](../../src/bayn_research/kernels/intraday_loggrowth_ops.py) uses a parallel last-valid scan and two volume prefix scans for the depth-2 Lévy areas. It also reduces opening-30m imbalance, opening-to-mid-session reversion, closing-30m volume and VWAP, and the 30m/5m realized-variance ratio. Decisions lag full-session functions and use only the completed opening prefix on the current day. On CPU, PyTorch matched the legacy NumPy signature over the full `2012 × 59 × 78` tape to **8.88e-16** maximum absolute error. The session and log-growth kernels compiled offline for A100, L4 and T4 targets. Neither check measures live GPU execution.

The [model](../../src/bayn_research/models/intraday_deep_loggrowth.py) uses inverse lagged GK20 volatility and caps any name at 20% of predicted **diagonal** variance, including after ensemble averaging. That cap is not a guarantee about realized covariance. Track A uses lagged path, rough-volatility and peer-diffusion features. Track B uses trailing 126-session overnight and intraday returns, their divergence, and opening context. A fused CUDA forward reduction and analytic backward implement `log1p` of gross portfolio return minus traded-weight L1 charges and short borrow. Nonpositive gross wealth is not clipped. The optimizer uses interval returns; the separate replay uses actual fractional units, price drift and cash.

The registered grid is two tracks × three architectures × three exclusion sets. Each fit uses a three-seed ensemble, an L2 penalty, a 756-session rolling window and a 126-session refit cadence. The six-group CPCV holds out three groups at a time: 20 masks, 20-session purge and five-session embargo. A training label is eligible only when its entire interval belongs to the current train mask and ends before the walk-forward cut. Early folds with too little history stay in cash. All 18 trials were retained, including losers.

## Galactic CPU diagnostic

The native replay results below charge fees per side at the shown tiers plus short borrow. Turnover is annual **full traded notional**, not half-L1. The table is CPU evidence, not a claim about the economics of a completed Colab run.

| Trial                   | Native SR, 5 bp | Native SR, 10 bp | Annual turnover at 5 bp | Positive test folds at 5 bp |
| ----------------------- | --------------: | ---------------: | ----------------------: | --------------------------: |
| `25A-linear-all`        |          +0.136 |           -0.007 |                   8.25x |                       13/20 |
| `25A-linear-ex-mstr`    |          +0.588 |           +0.436 |                   9.08x |                       14/20 |
| `25A-linear-ex-top3`    |          +0.097 |           -0.036 |                   7.57x |                        8/20 |
| `25A-bilinear-all`      |          -0.379 |           -0.508 |                   5.46x |                        8/20 |
| `25A-bilinear-ex-mstr`  |          -0.147 |           -0.295 |                   5.25x |                       10/20 |
| `25A-bilinear-ex-top3`  |          +0.007 |           -0.162 |                   4.30x |                        9/20 |
| `25A-attention-all`     |          +0.003 |           -0.139 |                   9.26x |                       13/20 |
| `25A-attention-ex-mstr` |          +0.314 |           +0.161 |                   9.62x |                       16/20 |
| `25A-attention-ex-top3` |          +0.544 |           +0.396 |                   7.90x |                       11/20 |
| `25B-linear-all`        |          -1.069 |           -1.936 |                   6.52x |                        1/20 |
| `25B-linear-ex-mstr`    |          -0.607 |           -1.339 |                   5.62x |                        1/20 |
| `25B-linear-ex-top3`    |          -1.153 |           -1.851 |                   6.21x |                        1/20 |
| `25B-bilinear-all`      |          -0.517 |           -1.121 |                   2.70x |                        2/20 |
| `25B-bilinear-ex-mstr`  |          -0.709 |           -1.413 |                   3.95x |                        2/20 |
| `25B-bilinear-ex-top3`  |          -0.683 |           -1.278 |                   2.95x |                        0/20 |
| `25B-attention-all`     |          -1.386 |           -2.030 |                   6.17x |                        1/20 |
| `25B-attention-ex-mstr` |          -1.386 |           -2.001 |                   6.32x |                        0/20 |
| `25B-attention-ex-top3` |          -1.303 |           -2.006 |                   6.74x |                        0/20 |

The Track A leader, linear ex-MSTR, had native correlations of **−0.023** with B0 and **+0.044** with Macro V3 at 5 bp. Its largest realized diagonal contribution share was 6.44%. The best ex-top-three result was attention at **+0.544** at 5 bp, below [ALPHA-16's +0.648](alpha16-intraday-signatures-graph.md) reference on that roster. The clocks and risk rules differ, so this is not a matched estimator comparison. The Track B leader reduced turnover to 2.70x/year, but its 5 bp Sharpe was **−0.517**. Sparse entry did not recover the gross overnight/intraday effect.

- **Native CPCV.** The family had 19/20 rankable folds at each fee tier. PBO for the full set is undefined. Conditional PBO on rankable folds was 0.105 at 5 bp and 0 at 10 bp. The missing fold is not treated as a pass.
- **Canonical `bayn-playground evaluate`.** All 18 CPU-fitted target paths were projected onto the actual 18-stock daily overlap plus SPY and scored on 20 masks. This is a next-open stress, not a replay of Track B's intraday exit. The selected trial had Sharpe **−0.196 / −0.329** at 5 / 10 bp, 5 bp DSR **0.00767**, and a 25%-allocation marginal Sharpe change of **−0.030**. No candidate was selected for sealed evaluation.
- **Recursive discovery.** The registered cohort contained all 18 trials. The CLI used the native 5 bp return paths and applied a separate capacity stress of 0.5 bp per session plus square-root impact at $100,000 AUM. It ran 20 historical CPCV splits over those paths; it did not refit them again. All 18 returned `REJECT_CAPACITY`. The selected trial failed the Lean-conformant `hasPositiveMarginalLogGrowth` check, had **−1.20 bp/session** capacity-adjusted net expected return, HAC-DSR of **0** and median out-of-sample Sharpe of **−0.082** under that stress. Zero capacity-stress PBO is not evidence of an edge in an all-losing search. No retrospective development return was submitted as prospective e-process evidence.
- **Causality.** The native future-bar and same-bar execution-close shocks were both non-vacuous. On 2019-12-23 (Track A) and 2020-03-06 (Track B), each shock changed realized returns but left target weights through the decision, pre-close target units and signed order units bitwise identical. Maximum unit difference was **0.0**, below `1e-12`. The canonical next-open replay also passed 23 daily prefix checks: three full paths and one per fold.

## Colab blocker and reproduction

The gateway admitted paced data chunks on a scoped T4, but the observed rate would not finish the original payload within its 30-minute lease. That allocation was closed. The larger request failed with `Streamable HTTP error: Error POSTing to endpoint`; the merged 4 MiB gateway change was not established live on this runner. A later attempt encountered the shared five-runtime cap. The final attempt on the smaller lossless payload returned `FAILED_PRECONDITION` for all three accelerator specs. Each owned session and runtime was cleaned up and the final scoped list was empty. No completed upload reached CUDA training, so kernel speedups, CUDA parity and GPU checkpoints are **unmeasured**.

Use an allocatable scoped GPU with a supported transfer limit. The launcher tries A100, L4 and T4 in that order. The default chunk setting fits the 256 KiB gateway. Use `--chunk-bytes 2949120` only when the live 4 MiB gateway has been verified. Without bulk transfer, allow a bounded lease long enough for the observed rate using `--lease-minutes`. The launcher paces six calls at a time, reuses the execution ID on retries, and verifies cleanup before returning.

```sh
# Run from the Lab checkout with the registered archive and authorized Colab identity.
uv run --directory services/bayn/research bayn-playground dev-pack
# PACK is the absolute path printed above; REGISTRATION and RUN are new private directories.
uv run --directory services/bayn/research --extra gpu python -m bayn_research.experiments.alpha25_score \
  register --registration "$REGISTRATION"
uv run --directory services/bayn/research python -m bayn_research.experiments.alpha25_colab \
  --pack "$PACK" --output "$RUN"
uv run --directory services/bayn/research --extra gpu python -m bayn_research.experiments.alpha25_score \
  score --pack "$PACK" --data "$RUN" --results "$RUN" --registration "$REGISTRATION"
```

The next research comparison should match the exact fill clock and stock roster between a simple risk-balanced baseline and the learned policy. It should isolate the effect of broader _observed_ 5m coverage from the effect of the model before changing the grid.

## Evidence

The [checked-in receipt](../receipts/alpha25-gpu-intraday-loggrowth.json) binds this report. The private S3 sweep includes the complete native grid, all 20 fold score matrices, canonical receipt, 18 formal evaluations and the committed cohort record. The separate checkpoint is **CPU-only**. Both object hashes were verified on S3 readback.

- Sweep: `s3://agents-artifacts/bayn-research-experiments/alpha25/260a2a124c3a76b31e87f82e9fbde457668175c176670840769ade85fad31e2c.json.gz`
- CPU checkpoint: `s3://agents-artifacts/bayn-research-experiments/alpha25/d34b711061894b62711cc8d3fcb70d873b151beb14a8ef8e1649b863fbd22be3.npz`
- The [ontology delta](alpha25-ontology-delta.json) is a schema-validated proposal. Auto Ontology reported a ready catalog; its research aggregate query returned `upstream_timeout`. The AgentRun's memory gateway did not advertise the audit-database writer, so no database or live catalog write was claimed.
