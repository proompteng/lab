# ALPHA-38 development preregistration

**Hypothesis.** Regime-conditioned attention across U.S. stocks, with or without a causal FactorVAE prior,
can add net-of-cost log growth to B0 and Macro V3 without taking directional market or industry exposure.
The fixed primary is `master_factorvae-10bp-R21_monthly`. No development result may replace it.

## Admitted evidence

- Use the registered Bayn development pack, 2,012 sessions from 2016-01-04 to 2023-12-29, with all
  138 ordered SP100 equities and all 30 macro/sector ETFs. ETFs are features only and have zero target
  weights. Use the SHA-pinned sector map and point-in-time CompanyFacts; release facts at the first
  session close strictly after filing. Missing bars are not backfilled. In particular, RTX is
  unquoted from 2020-03-31 through 2020-04-03. Use no crypto and open no sealed tape.
- At the signal close, construct 42 causal steps of price, volume, risk, and XBRL features. Condition
  their softmax gate on all ETF return, volatility, and availability vectors, credit/term spreads,
  and stock dispersion. Compact valid temporal keys before causal multi-head SDPA, then attend
  simultaneously across all currently quoted stocks with an explicit mask. This adapts
  [MASTER (Li et al., AAAI 2024)](https://doi.org/10.1609/aaai.v38i1.27767);
  the [FactorVAE (Duan et al., AAAI 2022)](https://doi.org/10.1609/aaai.v36i4.20369)
  arm uses six factor portfolios, a training-only return-conditioned posterior, a causal
  diagonal-Gaussian prior, and per-stock factor loadings. Both training Kelly weights and inference
  use the prior mean. The posterior contributes a fixed 0.002 reconstruction term and 0.001 KL.
- Project in a trailing diagonal-risk metric to exact sector and dollar neutrality and 63-session
  causal SPY-beta neutrality. Use gross at most one and at most 10% per-name diagonal variance
  contribution; taper, reproject, and use cash if the cap still fails. Relax halfway toward the
  risk-scaled aim, with a per-name soft deadband of 15 bp for R5 or 5 bp for R21/R63. Review on fixed
  archive-session multiples of 5, 21, or 63, starting no earlier than the first valid refit.
- Train all combinations of `{master_only, master_factorvae} × {10, 20 bp} × {R5, R21, R63}`,
  with seeds 38001–38005. Refit every 126 sessions when at least 504 training sessions are known.
  Purge 20 sessions from each fit cutoff and use a five-session embargo in six-group CPCV with
  three held-out groups (20 splits). Reserve the first 566 sessions for causal fit history only.
  The 1,446 scored sessions start 2018-04-04; the canonical replay, all CPCV groups, and formal
  comparisons use that same suffix. This prevents the earliest test splits from ending before any
  model can be fit. The warmup may enter a fit only before its purge cutoff. A sampled episode contains
  three consecutive reviews; all signal, holding, and terminal opening rows must be training-marked
  and precede the cutoff.
  Each update samples four episodes from the expanding history. Use AdamW (learning rate 0.0007,
  weight decay 0.01, gradient norm cap 1) from seeded initialization at each refit. Fix one step
  budget for all arms before scoring, using synchronized CUDA timing only (4–128 updates, target
  budget 1,650 seconds); disclose measured duration even if outside the 20–45 minute target.
- Optimize next-open to next-open log growth with L1 target turnover and 50 bp/year calendar-day
  short borrow, plus 0.002 times the sum of squared realized correlations with the two paired
  controls. The training loss holds target exposure between reviews and defers at an unquoted
  initial open; the canonical ledger instead tracks real position drift and a pending full-book
  rebalance, never executing partial neutral legs. Clamp only the training log's downside
  singularity at -95%, not realized canonical returns.
- Replay at 0/2/5/10/15 bp on drifted opening traded notional with `--defer-unquoted`. Report
  PBO, DSR, B0 and Macro V3 correlation, ex-top-1, inverse-vol-20, one-day lag, all 21 phases, and
  canonical bitwise future-shock prefix checks. Compare CUDA CPCV Sharpes against the canonical
  retained splits. Use 20,000 paired stationary bootstrap draws, expected block length 20 and
  seed 38038 for White's Reality Check and Hansen's consistent SPA across all 12 arms. The daily
  loss differential is a 25% candidate addition versus the 50/50 incumbent control, at 5 bp
  from the first executable session. This is a multiple-search diagnostic, not sealed evidence.
- Use the exact TypeScript retrospective Recursive Discovery and Shadow Meta-Allocator for the
  fixed primary alongside B0 + Macro V3; retain the complete trial family and the exact integer
  terminal wealth for incumbent-only and augmented replays. Explicitly check actual roster ownership;
  disjoint inventory labels are a returns-only counterfactual if real rosters overlap.
- Use a single scoped 60-minute Colab CUDA lease. For the coordinated regional rerun, skip the
  unavailable H100 and G4 tiers; request A100 HIGHMEM first, followed by A100 STANDARD, L4,
  T4 HIGHMEM, then T4 STANDARD, only after definitive allocation rejection. Keep at least one
  minute between requests and wait two minutes between unsuccessful rounds. Use BF16 CUDA
  FlashAttention for the causal dense attention when supported, and CUDA SDPA with the explicit
  validity mask across stocks. T4 runs FP16 CUDA SDPA, evaluating only the final consumed
  temporal query with the identical causal prefix. Forecasts are reused only for identical fits
  and date ranges on the original panel; future-shock probes still rebuild their forecasts.
  Save and reload the
  five final primary seed states, and require bitwise prediction parity and SHA-256 readback.
  Launch training and finalization once in an independent CUDA worker inside the same runtime.
  A 240-second exit-event wait observes that same worker without restarting training when the
  notebook connection times out. Transfer all four output files losslessly and verify each digest.
  Canonical fill accounting is the unchanged CPU ledger inside that same session; no model
  training or prediction is done on the CPU. Delete the session and runtime and require an
  empty owned-runtime list on exit.

These are development research tests only. No outcome authorizes holding, live capital, promotion,
or an opening of the sealed holdout.
