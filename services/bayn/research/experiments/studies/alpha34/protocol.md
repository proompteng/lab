# ALPHA-34 preregistration

**Question.** Can a low-turnover, beta-neutral US equity sleeve combining betting against beta, downside versus upside
semibeta, and anti-lottery skew add net log growth to B0 and Macro V3? ALPHA-7 rejected a broader SP100 sweep that
included BAB. This test replaces that search with a fixed twelve-arm comparison, causal semibeta and skew, a hard
per-name risk cap, and an explicit incremental allocator test.

## Data and signal

- Only the registered development pack, 2016-01-04 through 2023-12-29 inclusive, 2,012 sessions. Use all 138 stock
  columns and the archived fixed eleven-sector map. SPY is a reference only; SHY is a US-listed cash proxy. Send only
  dates, these equity and ETF opening and closing marks, and the two incumbent equity sleeve returns to Colab. No crypto
  instruments, sealed data, or capital authority.
- Measure stock and SPY returns in units of SHY. Beta is `0.6 × corr252(r5_i, r5_SPY) × vol126(r1_i) / vol126(r1_SPY) + 0.4`.
  Five-session returns overlap. Only contiguous, observed returns enter the pairwise calculation; require at least
  240 correlation observations and 120 volatility observations. This is an adaptation of
  [Frazzini and Pedersen (2014)](https://doi.org/10.1016/j.jfineco.2013.10.005), not a replication of their horizons.
- On the same 252-session daily window, `beta_sign = sum(r_i × r_SPY) / sum(r_SPY²)` separately for negative and positive
  SPY days. Require 30 observed pairs on each side. This is the proposed daily, two-way conditional slope, not the
  four-way high-frequency decomposition in [Bollerslev, Patton, and Quaedvlieg (2022)](https://doi.org/10.1016/j.jfineco.2021.05.056).
  Skew is the centered third moment of `r_i − beta_i × r_SPY` divided by its centered second moment to the power 1.5.
  All inputs to a signal indexed by session `t` end at `t−1`. The signal can first trade at the open of `t+1`. Do not
  backfill or replace missing quotes.

## Fixed grid and sizing

Take the full Cartesian product of `bab_fp`, `semibeta_asym`, and `bab_semibeta_skew`; `R21` and `R63`; and
`beta_only` and `sector_and_beta`. The primary is **`bab_semibeta_skew-R63-sector_and_beta`**, regardless of its dev rank.
Always include all twelve arms in multiple-testing diagnostics. Center the cross-sectional ranks of `−beta`,
`beta_down − beta_up`, and `−residual_skew`. The combined arm is their equal-weight average. Use stable ticker order
for ties. Require positive finite beta and finite features.

Size by inverse volatility. For the market-wide arms, scale the long and short legs by the reciprocal of each
leg's beta, then apply a common gross normalization. For sector-controlled arms, rank within sectors, dollar-balance
the legs in each sector, then remove residual market beta in the sector-dollar-neutral subspace with an
inverse-diagonal-risk projection. Set stock target gross to 75% of opening NAV, park 25% in SHY, and include SHY's
observed volatility when checking the 10% cap on each name's share of diagonal variance. SHY has zero beta by
definition in the excess-return model. An infeasible target sits out rather than taking an unconstrained position.
Beta and gross bounds apply to targets, not subsequent market drift or realized beta. Do not retune gross, signal
direction, cap, sector mapping, cadence, or primary after scoring.

## Required readouts

- Run the batched PyTorch kernels on a live Colab L4. Fall back to T4 only on a definite allocation rejection. Compare
  warmed kernel time and numerical parity on the same Colab host CPU. Use `MAX_CHUNK_BYTES` and verify empty scoped
  runtimes on exit. Keep every checkpoint off Git.
- Use the shared next-open quote-deferred replay, 50 bp annual borrow, and per-side traded-notional fees of
  0/2/5/10/15 bp. Compute twenty CPCV splits (six groups, three test groups, 20-session purge, five-session embargo)
  on all twelve fixed arms. No fit depends on a split. For the primary, rebuild ranks and sizing without each of the
  eleven sectors in turn. Run the canonical evaluator's PBO, DSR, economic gates, concentration, inverse-volatility,
  phase and lag stresses, and fresh future-bar probes. Verify RTX's excluded opening quotes without partial fills.
- Run the unchanged numerical Recursive Discovery gates in retrospective-only mode, with the 0 bp candidate paths
  (borrow remains), 5 bp one-way modeled slippage, 10 bp square-root impact coefficient, hypothetical $250,000 AUM,
  and minimum per-stock median development dollar ADV. Use all twelve arms, SHY-financed 5 bp incumbent returns,
  and no prospective evidence. Separately replay the formal shadow allocator with and without the primary on the
  exact same dated 5 bp return panels, using SHY carry and no duplicate execution charge. Use the demo's opening
  wealth, risk limits, incumbent scores/limits, a 2.5% sleeve micro cap, 5% aggregate experiment cap, a fixed 25%
  return-difference support and 1× decay bet. No actual orders are permitted. Virtual sleeve identifiers only
  identify return series in the shadow comparison; they do not establish instrument ownership.
