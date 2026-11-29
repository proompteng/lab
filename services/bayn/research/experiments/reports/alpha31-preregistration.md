# ALPHA-31 dev preregistration

ALPHA-27's learned weekly ETF mixtures failed net Sharpe and deflated Sharpe. ALPHA-31 tests
whether lagged macro betas explain sector dispersion after SIP variance controls, and whether
a crisis collar adds compound growth to a fixed B0 and Macro V3 counterfactual. Neither
track learns a mixture over the ETF universe.

- Use the registered 2,012-session dev pack, 2016-01-04 through 2023-12-29. The model admits only the
  30 daily US ETFs, 16 RTH SIP ETF series, and the equity-only 5 bp B0 and Macro V3 returns. ARKK and XBI
  are intraday-only. Never open the sealed archive. No holdout looks or live capital authority.
- A signal made at close executes at the next open. Use actual drifted traded notional at 0/2/5/10/15 bp
  per side and 50 bp/year calendar-day short borrow. Defer the entire rebalance when an opening quote is
  missing. Use six CPCV groups, three held out (20 splits), 20 sessions of purge and five of embargo.
  Use only train-marked observations inside each strictly trailing 252-session fit.
- Track A uses five-close log price ratio impulses: HYG − LQD, TLT − ½ IEF − ½ SHY, TIP − IEF,
  and ½ USO + ½ GLD − UUP. Regress each sector's completed return against same-row SPY and prior-row
  macro impulses with fixed 0.1 ridge in percentage-point units. Fit before the signal row, with a
  minimum of 126 eligible observations. Forecast with the latest completed macro impulses. Project
  onto the dollar- and SPY-beta-neutral subspace; use the separate unshrunk market slope for neutrality.
  The sector gross cap is 14%. Park leftover margin in SHY; exclude SHY when measuring sector neutrality.
- SIP variation uses same-session adjacent log returns, including the first slot from its own open.
  Keep gaps missing. Use RV, finite-sample BPV, signed semivariance and a tripower-quarticity ratio test.
  The A book clips inverse continuous variance scaling at one, penalizes vol-of-vol and downside
  semivariance, and scales down as the first eigenvalue share of common-slot sector correlation rises.
  Only the six observed sectors enter that calculation. Review every 21 sessions with a 6% L1 target
  deadband, a 42-session expiry, and a forced exit on zero SIP scale at a review.
- Track B reviews weekly (five sessions). A downside jump requires SPY or QQQ jump ratio ≥ 25%,
  ratio-test z ≥ 2.326 and negative signed semivariance. Cover the latest five signals after either such
  a jump with credit impulse ≤ −25 bp or market drawdown ≥ 5%, or credit impulse ≤ −75 bp and the same
  drawdown. Drawdown is relative to the trailing 63 closes. Outside crisis, hold SHY. The two fixed
  hedge recipes are 30/15/10/5/40 TLT/IEF/GLD/UUP/SHY and 20/25/15/40 TIP/GLD/UUP/SHY.
  In adaptive arms choose the basket with largest positive paired log-growth increment over SHY
  in the prior 252 sessions, at least 12 eligible lag-triggered observations. Use the formal
  incumbent-only CPPI opening cap and a single 2.5%-capped experimental stake to price the increment.
  Subtract a fixed 10 bp calibration hurdle from basket return, not a second cost in the final replay.
- Leave out each of the 30 daily ETFs separately in both primary paths. Drop all direct holding,
  input-leg and SIP uses of that symbol, without altering the registered benchmark histories.
  If SPY is omitted, use QQQ for market beta and drawdown. Disable a macro factor if a required
  leg is removed. If SHY is omitted, the margin is cash. Do not score a substituted price.

| Trial             | Frozen role                                                             |
| ----------------- | ----------------------------------------------------------------------- |
| `31a-sip`         | Track A primary: macro betas and SIP defensive scaling                  |
| `31a-macro-only`  | Same book without SIP scale                                             |
| `31b-marginal`    | Track B primary: causal marginal-log choice during credit or SIP crisis |
| `31b-duration`    | Fixed duration/gold recipe during the same crisis                       |
| `31b-real-assets` | Fixed real-asset recipe during the same crisis                          |
| `31b-credit-only` | Adaptive choice with credit/drawdown trigger only                       |

Run the full six-trial family through the canonical evaluator for each primary (phase counts 42 and 5).
Keep PBO, DSR, ex-top-one, inverse-vol, phase average, lag-one and bitwise prefix results. Measure A
turnover against 4×/year **total** traded notional, and B correlations against 0.15 in absolute value
at both fees. For B compare net excess vs SHY on the bottom 5% SPY days and sessions after a downside
jump. Report the unchanged formal recursive verdict for every trial using the complete cohort
and no prospective observations. Charge 5 bp slippage and 15 bp square-root impact at a $250k
scenario using the lowest median dollar-volume proxy among holdings.

For both primaries at 5 and 10 bp, replay the exact TypeScript shadow allocator both without and with
the additional sleeve. Use equal incumbent initial scores, 50% caps per incumbent, 5% aggregate
experiment cap, 2.5% experimental micro cap, SHY carry, a 15% CPPI barrier and 5% assumed step loss.
Returns already include execution costs. Report terminal integer wealth, marginal log growth against
the incumbent-only allocator, and drawdown difference. The actual overlapping symbol rosters must
be checked separately; if the formal ownership guard rejects them, the returns-only calculation with
independent labels is a counterfactual, not a feasible same-inventory deployment.

Time warmed float64 RV/BPV/jump tests on resident CPU and CUDA tensors with synchronization. Measure
numerical parity, use the same fee-aware next-open ledger, score CPCV return arrays in a CUDA batch,
and perturb future daily/RTH/shadow outcomes as well as the execution-day close while holding its
open fixed. Save aggregate evidence in Git and private content-addressed receipts and GPU checkpoints
with readback. No strategy or score can authorize another data window.
