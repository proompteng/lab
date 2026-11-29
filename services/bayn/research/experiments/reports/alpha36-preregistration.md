# ALPHA-36 preregistration

**Question.** Can a cost-aware residual PCA controller retain ALPHA-29's orthogonal development return and
reduce the all-legs annual turnover from 76.46 times NAV to 6–15 times NAV? Performance can fail as well as
succeed. The primary must improve upon ALPHA-29's -0.648 Sharpe at 5 bp and -1.938 at 10 bp; turnover alone
is not evidence of investability. Apply the unchanged Bayn Sleeve #3 economic and robustness gates.

## Fixed universe and clocks

All 138 stocks from the SIP SP100+ roster used by ALPHA-29, 2016-01-04 through 2023-12-29, 2,012 sessions.
The registered development pack supplies the daily tape and aligned net B0 and Macro V3 return streams.
The model and the Colab payload use only those stocks' open/close marks. No crypto, ETF marks, sealed access,
execution or capital authority. The historic roster and sector labels are fixed, not point-in-time memberships.

At each close, use a trailing 252-session correlation matrix ending at the prior close. PSD covariance uses centered
observations with missing values excluded and at least 126 observations per name. Compute 10 eigenvectors; only
K3 and K5 are trial inputs. Hedge the equal-weight equity market beta and the K price-factor exposures. Fit AR(1)
with an intercept to the cumulative residual through the previous session. Use equal-weight 60- and 126-session
estimates with 70% observed pairs, both endpoints on the assigned training mask. Risk transforms can use lagged
market observations even in test blocks, but do not learn from unmarked AR outcomes. Start from cash. Keep only
5–42 day half-lives; this excludes both faster signals and drifts over 63 days. Expected total reversion must
exceed two times the registered fee before it enters the forecast. A contemporaneous return shock over 3.5 times
lagged volatility gets 25% weight; three-day residual momentum away from equilibrium halves the forecast.

## Fixed grid and controller

All 12 members of K3/K5 × L1 ADMM 10 bp/L1 ADMM 20 bp/GP aim deadband 10 bp × daily/weekly are registered.
The primary is **k3-l1_admm_kappa10bp-r5**. Do not promote a different arm after the sweep. Every arm has a daily
shadow target; R5 may only submit on its registered five-session clock. A repeated target is not an order.
At the next open defer the whole order until both held and targeted names have quotes. New scheduled orders
may replace pending orders, as in the canonical evaluation. A cash or unchanged target can remain in the family.

ADMM jointly optimizes three cadence-length holding intervals. Only the first trade is submitted. Future alphas
are the sum of the expected discrete OU moves over the interval. Risk is 30 times the daily covariance over the
interval. The registered covariance is the lagged diagonal plus the retained risk-factor directions, whose quadratic
term is zero under exact factor neutrality. Penalize every change by its L1 fee and 0.02 times half its squared
weight norm. Previous weight means the last executed target; drift and calendar borrow are charged in the replay.

Require dollar, market-beta and eigen-factor neutrality, and at most 1.0 all-legs gross. The 10% per-name
diagonal variance-share set itself is nonconvex; opposite feasible directions can average to a concentrated
portfolio. When the prior is feasible and the full no-trade certificate holds, return it exactly. Otherwise solve
a convex inner restriction in volatility units: each absolute risk coordinate is at most sqrt(0.10) times its
projection onto a deterministic diversified, neutral unit direction. Cauchy–Schwarz proves the original risk-share
bound. Record the solver residuals and feasibility correction; do not claim a global optimum of the nonconvex set.
The GP comparator uses geometrically weighted causal Markowitz aims, proportional-cost screening, and a scalar
quadratic adjustment rate with effective impact calibrated to the OU decay and 10 bp cost.

## Registered evaluation

- Use the canonical evaluator at 0/2/5/10/15 bp per traded leg plus 50 bp annual calendar-day short borrow.
  Record B0 and Macro V3 correlations, ex-top-one, inverse-vol-20, one-day execution lag, phase averaging,
  and fresh bitwise prefix probes.
- Run all six-group, three-test-group CPCV combinations, with 20-session purge and five-session embargo.
  Keep all 12 arms at both 5 and 10 bp, including degenerates; report undefined PBO or DSR without imputation.
  Repeat the same primary optimization in every fold with Gaussian ADMM initializations using seeds 36037 and 36053. These are solver stability checks, not additional strategy trials.
- Remove each of the 11 sectors in turn and refit all 12 arms from the remaining stocks. Record Sharpe at 5 and 10 bp.
- Run 20,000 paired stationary block bootstrap draws on CUDA, average length 10 sessions, seed 36029.
  Report White's Reality Check and Hansen's consistent SPA over the full family at 5 and 10 bp for both net
  log returns versus cash and incremental net log returns with a 25% funded sleeve versus 50/50 B0 + Macro V3.
  Tests are development diagnostics, not prospective alpha evidence.
- Record mean all-legs turnover ×252, the five-cost net Sharpe frontier and the finite difference in net Sharpe
  per bp from 5–10 bp. Compare the matched CUDA and two-thread CPU build on the first 640 sessions across
  all 12 arms. Include CUDA elapsed timing for the full production-size research run, not a CPU substitute.
- Run Formal Recursive Discovery and two identical Shadow Meta-Allocator replays apart from simulated
  candidate admission. Report exact terminal wealth ratio and cumulative marginal log growth. No admission
  into a real account and no sealed look regardless of verdict.
