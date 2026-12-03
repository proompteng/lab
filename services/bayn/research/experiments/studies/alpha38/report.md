# ALPHA-38: MASTER + FactorVAE and differentiable Kelly

**Development complete; no promotion.** The fixed primary, `master_factorvae-10bp-R21_monthly`,
had negative net Sharpe and reduced log growth alongside B0 + Macro V3 in the formal shadow
counterfactual. The twelve preregistered arms and five seeds ran in one owned Colab CUDA runtime.
No CPU training, no crypto, and **zero sealed looks**. No gates were relaxed.

## Scope and causal design

The [preregistration](alpha38-preregistration.md) fixes the 42-session ETF-guided MASTER attention,
training-only FactorVAE posterior, causal prior, and cost-aware Kelly allocation. The panel admits
2,012 sessions from 2016-01-04 through 2023-12-29, all 138 equities and all 30 ETF feature columns
in [TradingScope.lean](../../../formal/Bayn/TradingScope.lean). ETF weights are zero. The RTX
2020-03-31 through 2020-04-03 unquoted gap was not backfilled; point-in-time filings became available
only after the filing date.

The first 566 sessions were reserved for causal fitting, not scoring. The remaining 1,446 sessions
span 2018-04-04 through 2023-12-29. Every CPCV split had a causal initial fit without borrowing
a label from a held-out group. The 504-session minimum, 126-session refits, 20-session purge, and
5-session embargo were retained.
The canonical replay, formal comparisons, and fold calendar use this same scored suffix.

Development pack SHA-256: `760b6df6b3a7d7253a9f726e4b5dbe78360cc665004b7c725768856134d2e2d6`.
Admitted panel SHA-256: `8357875d4c18d959d756157d1f6b07e71950f572843e842fc98b11ef3da4cd82`.
Preregistration SHA-256: `fcb971d0f0bd8761dda0560fd22c6a04b1a4174122b1d69db4db9955e434af1e`.

## Canonical next-open replay

The unchanged `bayn-playground evaluate --defer-unquoted` replay charges fees on actual traded
notional and borrow for elapsed calendar days. It defers an entire rebalance at unquoted opens.
The canonical JSON's generic `local-cpu` field describes its accounting; the separate device receipt
and identical source and path bindings prove that all model training and inference were on CUDA.

| Fee (bp) | Annualized Sharpe | CAGR    | Max drawdown | Traded notional / year (× NAV) |
| -------- | ----------------- | ------- | ------------ | ------------------------------ |
| 0        | -0.3382           | -0.704% | 9.555%       | 4.585                          |
| 2        | -0.3832           | -0.795% | 9.835%       | 4.585                          |
| 5        | -0.4506           | -0.932% | 10.253%      | 4.586                          |
| 10       | -0.5622           | -1.159% | 10.945%      | 4.586                          |
| 15       | -0.6725           | -1.386% | 11.886%      | 4.587                          |

The 5 bp primary's correlations were **0.0156** with B0 and **0.0248** with
Macro V3. Adding a fixed 25% sleeve to the two incumbents changed annualized Sharpe by
**-0.0674** at 5 bp. The four canonical execution stresses were:

| Stress                      | Replay   | Sharpe at 5 bp | Sharpe at 10 bp | Economic gates |
| --------------------------- | -------- | -------------- | --------------- | -------------- |
| `ex_top_1` (excluded SBUX)  | executed | -0.4400        | -0.5509         | fail           |
| `inverse_vol_20`            | executed | -0.4082        | -0.5416         | fail           |
| `one_day_execution_lag`     | executed | -0.4914        | -0.6032         | fail           |
| `phase_average` (21 phases) | executed | -0.3318        | -0.4888         | fail           |

| Fee (bp) | Complete CPCV splits | PBO    | DSR    | Primary positive folds |
| -------- | -------------------- | ------ | ------ | ---------------------- |
| 5        | 20 / 20              | 0.4000 | 0.0213 | 20.0%                  |
| 10       | 20 / 20              | 0.3500 | 0.0090 | 20.0%                  |

CPCV scored every registered arm in all 20 folds. The CUDA primary test Sharpes matched the
canonical replay at 5 and 10 bp. Both PBO values are finite but above the 0.25 gate. All 23
independent future-shock rebuilds reproduced their preceding targets and review masks bitwise.

The paired GPU stationary block bootstrap used 20,000 draws of mean length 20 sessions, testing
all 12 arms versus the 50/50 incumbent control at 5 bp. White Reality Check p = **0.965202**;
Hansen consistent SPA p = **1.000000**. The test covered 1,444 sessions from 2018-04-06.
Neither test supports a family-level advantage.

Passed development gates: `rho_B0`, `rho_MacroV3`, `distinct_trials`, `causality`.

Failed development gates: `sharpe_5bp`, `sharpe_10bp`, `pbo`, `dsr`, `positive_folds`,
`marginal_sharpe_lift`, `ex_top_1`, `inverse_vol_20`, `one_day_execution_lag`, and
`phase_average`.

## Formal retrospective comparisons

`run-recursive-discovery.ts` returned **`REJECT_CAPACITY`** for all 12 registered arms. For the
fixed primary, mean incremental log growth was `-0.0007006833` per session, matrix delta log growth
was zero, and the modeled capacity ceiling was $0 at a $250,000 target. The formal CPCV returned
PBO 0 but median out-of-sample Sharpe -0.3875; HAC DSR was 0. This returns-only formal check uses
its own candidate cost model and is distinct from the retrained canonical CPCV.

`run-meta-allocator-shadow.ts` rejected the actual candidate and incumbent ownership overlap.
The following replay uses disjoint inventory labels as a **returns-only counterfactual**. B0 +
Macro V3 closed at **117,554,618,566 wealth micros**. Marginal log growth
is the natural log of the exact augmented-to-control terminal wealth ratio, not a Sharpe proxy.

| Sleeve fee (bp) | Augmented wealth micros | Delta wealth micros | Marginal log growth | Sessions with sleeve weight |
| --------------- | ----------------------- | ------------------- | ------------------- | --------------------------- |
| 5               | 117,251,245,399         | -303,373,167        | -0.0025840354       | 1,446                       |
| 10              | 117,212,312,682         | -342,305,884        | -0.0029161358       | 1,446                       |

Neither formal evaluation authorizes overlapping ownership, prospective selection, or live capital.

## Compute and verified evidence

After explicit allocation rejections for both A100 tiers and L4, the runner selected **Tesla T4**
(`T4/SHAPE_HIGHMEM/VARIANT_GPU`) with 15,637,086,208 bytes of VRAM, PyTorch `2.14.1+cu130`,
CUDA `13.0`, and device capability `7.5`. This run exercised FP16 CUDA SDPA, not BF16
FlashAttention on a newer GPU. It recorded **2,299.98 CUDA-event seconds** (38.3 minutes) and
used the calibrated four optimizer updates per seed/refit. The result is specific to that
preregistered compute budget.

The runner uploaded 41 chunks of up to 184,320 bytes with a five-second pause every six chunks.
It retained one worker for the sweep, then verified the complete archive and all four file digests
before releasing the single 60-minute lease. Both `delete_session` and `delete_runtime` were
confirmed, and `runtimes_after_cleanup` was `[]`.

Maximum target residuals were 6.59e-17 dollar, 5.55e-17
sector, and 6.94e-17 beta; gross was at most 1.00000000.
The largest name contributed 6.8544% of diagonal variance, and
invalid names had zero target weight. These are target constraints, not claims about drifted fills.

The final checkpoint reproduced 2,760 prior outputs bitwise after
reloading the five seed states. Checkpoint SHA-256:
`45721a97c4e97db7eb54717726ffdd7333ca1c8a9f8e4282a9cb64c82b3ffc0e`.
Source: [`93c7ba05093b8c4ee9fa03ec87efc54bac345c74`](https://github.com/proompteng/lab/tree/93c7ba05093b8c4ee9fa03ec87efc54bac345c74).

Every link below is a private immutable S3 object verified by SHA-256 and byte count on readback.
The lease and GPU receipts bind the unchanged canonical result, trained returns, and checkpoint to
the same admitted bytes and source revision. No data or model weights are committed to Git.

| Artifact                                                                                                                                                | Bytes    | Verified SHA-256                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------ |
| [canonical.json](s3://agents-artifacts/bayn-research-results/ALPHA-38/0a129e5c13cba0c0e3678767d56edd9c04a05429c0a071a5a378ebd970d5fba6.json)            | 32269    | `0a129e5c13cba0c0e3678767d56edd9c04a05429c0a071a5a378ebd970d5fba6` |
| [lease.json](s3://agents-artifacts/bayn-research-experiments/alpha38/e47d222313bc9daccf9b53d8d0f2758d9bd744caa095eee62ed017afb721ca90.json)             | 9832     | `e47d222313bc9daccf9b53d8d0f2758d9bd744caa095eee62ed017afb721ca90` |
| [gpu.json](s3://agents-artifacts/bayn-research-experiments/alpha38/bdad0cefd166ea14f66452c3d8a91a8a574e6267449c0a0b3bf9ab254302cb30.json)               | 4321     | `bdad0cefd166ea14f66452c3d8a91a8a574e6267449c0a0b3bf9ab254302cb30` |
| [checkpoints.pt](s3://agents-artifacts/bayn-research-experiments/alpha38/45721a97c4e97db7eb54717726ffdd7333ca1c8a9f8e4282a9cb64c82b3ffc0e.pt)           | 527407   | `45721a97c4e97db7eb54717726ffdd7333ca1c8a9f8e4282a9cb64c82b3ffc0e` |
| [returns.npz](s3://agents-artifacts/bayn-research-experiments/alpha38/e9e681ca9a70c8f3b98ba007f16f5f7ddec0834a15f8ae2a17531c7a78617f16.npz)             | 600060   | `e9e681ca9a70c8f3b98ba007f16f5f7ddec0834a15f8ae2a17531c7a78617f16` |
| [formal.json](s3://agents-artifacts/bayn-research-experiments/alpha38/53b51969a39fc7da86ca8543755b96e896fe2a1cca37a4fd0cea8a48e176e157.json)            | 26857    | `53b51969a39fc7da86ca8543755b96e896fe2a1cca37a4fd0cea8a48e176e157` |
| [shadow-incumbents.json](s3://agents-artifacts/bayn-research-experiments/alpha38/d6d9d6efcb2d58b9880903028746142e47eb40965a02c1055db0564e373eacba.json) | 4091917  | `d6d9d6efcb2d58b9880903028746142e47eb40965a02c1055db0564e373eacba` |
| [shadow-with-5bp.json](s3://agents-artifacts/bayn-research-experiments/alpha38/d73dd686d289b7136b1ac2ba23337e0ba96c68539920bb855f3e810b7b0dc82e.json)   | 21054128 | `d73dd686d289b7136b1ac2ba23337e0ba96c68539920bb855f3e810b7b0dc82e` |
| [shadow-with-10bp.json](s3://agents-artifacts/bayn-research-experiments/alpha38/484fae66fa545c10ae4f385d82f68a1c586bf1d6445ab4a64e072ea8e2d5da4f.json)  | 21054063 | `484fae66fa545c10ae4f385d82f68a1c586bf1d6445ab4a64e072ea8e2d5da4f` |

The verified result is recorded in Agents Memory (`bayn-research`, note
`11386d5d-ffb5-429a-8bb8-4a6115bf42bc`). The [Auto Ontology delta](alpha38-ontology-delta.json) is
a schema-validated proposal, not a live catalog mutation. The runtime did not advertise
`record_research_experiment`.

## Rerun

On the authorized runner, obtain the registered development pack and the SHA-pinned SP100 sector
manifest. Use the existing point-in-time collector, then run against a new private work directory.
Use the current PyTorch GPU environment for the live job; the local preparation and accounting are
not substitutes for CUDA training.

```sh
# Run from services/bayn/research with the research package, Bun, and PyTorch installed.
bayn-playground context --format json
bayn-playground dev-pack
python -m bayn_research.data.xbrl_payout "$SECTOR_MANIFEST" "$FACTS"
python -m bayn_research.experiments.run_alpha38 prepare "$PACK" "$SECTOR_MANIFEST" "$FACTS" "$WORK"
python -m bayn_research.experiments.run_alpha38 colab "$WORK"
python -m bayn_research.experiments.run_alpha38 formal "$WORK"
python -m bayn_research.experiments.run_alpha38 publish "$WORK"
```

A verified development result does not authorize promotion, live trading, or any sealed opening.
