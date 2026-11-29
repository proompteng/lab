# ALPHA-27: Intraday ETF regimes and exponentiated-gradient allocation

**NO_PROMOTION on the CPU reference. Colab GPU scoring was blocked.** The full learned policy cleared the two
correlation limits but failed the return and robustness gates. The sealed holdout (`2024-01-02..2026-11-25`) stayed untouched, with zero looks. No capital authority changed.

## Design

ALPHA-24's daily paired trends did not separate from Macro V3. ALPHA-27 tests whether a dollar- and
SPY-beta-neutral sector book or a signed-jump-conditioned cross-asset book can earn distinct net returns.
The daily-only arms and the learned policy without an orthogonality loss are fixed ablations. The full
learned policy was selected for the canonical screen before scoring; reported scores do not change that choice.

The archive supplies 2,012 equity sessions from 2016-01-04 through 2023-12-29, 30 daily US ETFs, and
2,469,742 usable adjacent 5-minute returns from 16 RTH SIP ETFs. The Colab launcher admits only the derived
ETF tensor and the two registered benchmark return columns. It checks the calendar before decoding
market arrays and rechecks the exact locally admitted bytes in Colab. The full RTH and daily tapes stay
on Galactic.

The 11 daily GICS sector ETFs are XLB, XLC, XLE, XLF, XLI, XLK, XLP, XLRE, XLU, XLV and XLY. Five do not
have 5-minute bars in the pack: XLB, XLC, XLP, XLRE and XLU. ARKK and XBI contribute to the realized
regime but cannot be held because they are outside the 30-ETF daily roster. XLC enters only after
63 completed daily returns; the two early XLRE gaps are in warm-up. The 16-ETF correlation gate uses 10
trailing sessions of common observed slots. If the window has fewer than 36 common returns per session on
average or an ETF has no variation, that window carries no protected exposure. ARKK's early coverage
limits joint support; the protected arms can trade on 1,625 signal dates, before the review schedule.

[Patton and Sheppard](https://public.econ.duke.edu/~ap172/Patton_Sheppard_REStat_2015.pdf) motivate
separating squared positive and negative intraday log returns. Triton reduces RV+, RV-, adjacent absolute
bipower products and slot counts together. Returns do not span gaps or nights. PyTorch computes rolling
volatility-of-volatility and cross-ETF realized correlation from common-slot Gram matrices. The
[Kritzman et al.](https://globalmarkets.statestreet.com/research/service/public/v1/article/insights/pdf/v2/275a6997-b913-47da-b487-948d83f7765e/jpm_principal_components_as_a_measure_of_systemic_risk.pdf)
diagnostic here takes the leading three eigenvalues of the realized **correlation** matrix as a fraction of
its trace. Downside jump variation, rising vol-of-vol, mean correlation and absorption reduce exposure.
This is a symmetric risk cap on signed positions, not a calibrated crash forecast.

| Registered trial    | Targets                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| sector-daily        | 21-session trend with inverse-volatility sizing and dollar and beta neutrality |
| sector-protected    | Same sector targets scaled by the completed intraday regime                    |
| cross-daily         | 21-session trend relative to SHY, with inverse-volatility sizing               |
| cross-jump          | Cross-asset trend plus trailing signed semivariance pressure and regime cap    |
| eg-full             | Exponentiated-gradient simplex mix of the four arms and cash                   |
| eg-no-orthogonality | Same learner without the B0/Macro V3 correlation penalty                       |
| eg-daily            | Same learner with just the two daily arms and cash                             |

Volatility and SPY beta use 63 completed close-to-close log returns; no prices are filled. Precision is
inverse volatility with a 25 bp volatility floor. A weighted projection makes sector aims dollar-neutral
and SPY-beta-neutral on observable exposures. It does not equate realized risk contributions, keep weights
neutral after price drift, or imply return orthogonality. Gross targets never exceed 65% of NAV.

Review every five sessions and execute fractional shares at the next open. The canonical replay sizes
shares at that open with the prior close's target. It charges actual drifted L1 notional at 5 and 10 bp
per side and 50 bp annualized calendar-day short borrow; idle cash earns zero. The differentiable weekly
replay solves its fee recurrence and checks the residual rather than charging target-weight changes.
The learner maximizes the mean exact `log(1 + net return) - log(1 + SHY return)` at 5 bp, with an extra
turnover penalty above 15% L1, a soft cost-reserved CPPI exposure penalty, and separate squared correlations
against B0 and Macro V3. The SHY total-return hurdle is an opportunity cost, not interest credited to cash.
The CPPI term uses a 10% drawdown barrier, 15% assumed step loss and 20 bp cost reserve; it is not a
guarantee or a hard rule that can veto a portfolio order.

The learner takes 64 exponentiated-gradient steps per fit, with a small exploration floor. It refits
every 125 sessions after at least 120 eligible labels. Each fit holds out future labels and the last five
sessions before the refit. Six groups and two test groups define the 15 CPCV train masks, with a
20-session purge and five-session embargo. Only complete eligible review blocks contribute to gradients.
Training starts flat after gaps in membership. The canonical evaluator scores continuous paths;
CPCV paths share observations and are not independent samples. Leave-one-ETF-out reruns the chosen policy
without that holding and without that symbol's intraday input when present. SPY and SHY remain reference
series when excluded as holdings.

## Scope and capacity

The median adjusted close × volume proxy exceeds $500 million for 19 of 30 ETFs, not all 30.
The lowest is UUP at $24.53M; the lowest sector proxy is XLRE at $113.76M. Both are liquidity
proxies, not raw point-in-time ADV or order-interaction measurements. Recursive discovery takes
the lower proxy in each candidate universe and evaluates a $250,000 scenario. It applies 5 bp
slippage and 15 bp square-root impact to the zero-fee, borrow-inclusive paths. This is its own
conservative flat per-period model, not the canonical per-trade fee calculation. Its separate CPCV
uses 2-bar purge and embargo on the already walk-forward paths, and its HAC-DSR counts all seven
registered candidates. It receives no prospective e-values and grants no authority.

[`TradingScope.lean`](../../../formal/Bayn/TradingScope.lean) permits the equity market class;
[`Valuation.lean`](../../../formal/Bayn/Valuation.lean) marks signed positions with the appropriate
quote. Neither proves ETF borrow, account permissions, order types, or fill availability. The
research simulator does not submit brackets or OCOs. Recursive discovery calls the TypeScript integer
functions corresponding to [`CompoundingKernel.lean`](../../../formal/Bayn/CompoundingKernel.lean).
The differentiable solver uses a floating-point exponentiated update, not the rounded first-order
score update in [`MetaAllocator.lean`](../../../formal/Bayn/MetaAllocator.lean). It does not implement
production allocation, inventory, or capital controls.

## Development results

These results are from AArch64 CPU with PyTorch `2.10.0+cpu`. They are not CUDA parity or speed results.
The code and trial list were registered in [`2d91e58e2`](https://github.com/proompteng/lab/commit/2d91e58e247d727c6a8451c7ab60692f03ff5009).
The scored source is [`71ab4a638`](https://github.com/proompteng/lab/commit/71ab4a638ac948ed02b83959c069f966c6ff92d4).

| Trial                 | Net Sharpe, 5 / 10 bp | 5 bp ρ B0 / Macro V3 | 10 bp ρ B0 / Macro V3 | Log growth over SHY, bp/session, 5 / 10 bp |
| --------------------- | --------------------: | -------------------: | --------------------: | -----------------------------------------: |
| `sector-daily`        |       -0.828 / -1.163 |      -0.022 / +0.030 |       -0.022 / +0.032 |                            -1.517 / -1.967 |
| `sector-protected`    |       -0.584 / -0.887 |      -0.028 / +0.033 |       -0.028 / +0.034 |                            -0.725 / -0.894 |
| `cross-daily`         |       -0.284 / -0.448 |      -0.020 / -0.088 |       -0.020 / -0.087 |                            -1.157 / -1.553 |
| `cross-jump`          |       -0.121 / -0.274 |      -0.010 / -0.077 |       -0.010 / -0.076 |                            -0.531 / -0.680 |
| `eg-full`             |       -0.753 / -1.034 |      -0.030 / -0.082 |       -0.030 / -0.080 |                            -0.688 / -0.796 |
| `eg-no-orthogonality` |       -0.628 / -0.877 |      -0.006 / -0.038 |       -0.006 / -0.036 |                            -0.678 / -0.788 |
| `eg-daily`            |       -1.206 / -1.437 |      +0.001 / +0.027 |       +0.002 / +0.028 |                            -0.648 / -0.698 |

All 30 leave-one-ETF-out refits failed the combined return and decorrelation screen. At 10 bp, their
Sharpe range was −1.164 to −0.961. Removing the orthogonality loss improved the full policy's net
Sharpe and lowered both absolute correlations on the full walk-forward paths at both fees. A training
penalty is not evidence of achieved diversification. Intraday conditioning improved the two fixed arms
relative to their daily-only versions but did not make either net-positive.

Canonical PBO was **0.200 / 0.133** at 5 / 10 bp.
The selected DSR was **0.000204883 / 3.37368e-06** with
**2 / 0** positive test folds of 15. The policy also failed each stress gate, including inverse-volatility
reweighting, and reduced the paired book's 5 bp Sharpe. Both fee tiers use the exact 5 bp benchmark paths
from the pack. The portfolio's 5 bp one-way turnover was 2.72× per year.
A low PBO did not make this losing family investable.

Recursive discovery rejected all seven candidates on capacity. For `eg-full`, `hasPositiveMarginalLogGrowth`
returned false, its HAC-DSR was 0, and the
capacity-adjusted expected return at $250,000 was
-6.692 bp per session.
Recursive PBO was 0.000 with negative median out-of-sample Sharpe.
This is evidence against the tested rules and costs, not a calibrated executable capacity estimate.

## Causality and compute

The differentiable replay agreed with the independent `OpeningReplay` ledger in returns and turnover to
6.66e-16. The canonical evaluator passed all 18 future-bar probes.
At three nonzero review opens, reversing future bars and independently changing the execution session's
close left signed order prefixes bitwise identical for all seven trials at both fees. The maximum order
change was exactly zero. Same-close shocks did change realized valuations. This verifies the open-sized
research orders, not a fixed-share, quote-level trading adapter.

The scoped gateway denied A100 with `colab_runtime_limit_reached`. L4 returned `FAILED_PRECONDITION`
even when requested alone after the 65-second cooldown, and T4 returned `colab_runtime_limit_reached`.
The owned runtime inventory was empty after cleanup, and no market payload entered Colab. No CUDA kernel
benchmark or GPU checkpoint is claimed. Completing the GPU run requires an available L4 allocation under
the existing gateway identity. The launcher now starts with L4, uses a bounded retry on gateway contention,
and backs off rate-limited execution calls without changing their execution IDs.

## Evidence

| Artifact                               | SHA-256                                                            |
| -------------------------------------- | ------------------------------------------------------------------ |
| Registered development pack            | `748db57846091a41ae99930acf159acb52c02763437eb1976584f7b0a7ba0339` |
| Admitted 30-daily / 16-intraday tensor | `99b3257e7ce0f8ece7bdb8cc480f9481e5d3cf80d95003cf846354ffae710b7b` |
| Canonical preregistration              | `a907593a7b10cec590660caa053f223d43a994834f338b2f6ba690d8147b6ed4` |
| Recursive cohort                       | `6051125b7721d7eddf635fcaed3a3ac9d2d27cf143879553a1aa3aa3cfb6d8ea` |

The [canonical receipt](s3://agents-artifacts/bayn-research-results/ALPHA-27/a8a0ea8b1de6417ca8a0a7ffe101bb4af2e79924d3e38efdcf709ee0b48f7dde.json) contains both evaluator results and the gate verdicts.
The [CPU reference sweep](s3://agents-artifacts/bayn-research-experiments/alpha27/806070b9529f5e73a601e38f543df08569ebf8977b9f91b6aa3c7621879a84cc.json.gz) contains trial and leave-one-out results and fitted coefficients.
Both objects are private and content-addressed. Signed readbacks matched their SHA-256 keys; anonymous
GET returned HTTP 403. No weights, bars or sealed evidence are in Git.

Auto Ontology reported a ready Bayn catalog and returned execution-slippage metadata. No mapped research
experiment analysis was available. The [ontology delta](alpha27-ontology-delta.json) is a schema-validated
proposal only. No catalog, research database, freeze, or shared ledger was changed.

The next useful diagnostic is the unchanged L4 run for kernel parity and timing when capacity is available.
A new economic hypothesis needs a new registration; lowering the gates or retuning the same grid after
these results would not be a replication.

## Reproduce

Use the scored revision, the existing dev archive identity, a Python environment with the `dev` and
`gpu` extras (CPU PyTorch suffices locally), and the existing authorized Colab gateway.

```sh
root=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bayn() { uv run --directory "$root/services/bayn/research" --extra dev --extra gpu "$@"; }
pack=$(bayn bayn-playground dev-pack | jq -er .path)
bayn python -m bayn_research.experiments.run_alpha27 prepare "$pack" "$work/dev.npz"
bayn python -m bayn_research.experiments.run_alpha27 colab "$work/dev.npz" "$work/sweep.json.gz"
export BAYN_ALPHA27_INPUT="$work/dev.npz" BAYN_ALPHA27_SWEEP="$work/sweep.json.gz"
symbols=$(bayn python -c 'from bayn_research.data.etf_regime import ETFS; print(" ".join(ETFS))')
bayn bayn-playground evaluate --pack "$pack" \
  --strategy "$root/services/bayn/research/scripts/alpha27-strategy.py" \
  --selected eg-full --phase-period 5 --symbols $symbols --experiment-id ALPHA-27 \
  --hypothesis "Causal sector dispersion and signed intraday variation improve net ETF log growth over SHY without meaningful overlap with B0 or Macro V3." \
  --output "$work/canonical.json"
```

Recreate the cohort with the seven trial IDs in the order of `TRIAL_IDS`, cohort ID
`alpha-27-regime-dev-v1`, alpha 1/40 and the registration commit time as `committedAt`. The
`recursive` subcommand calls the recursive CLI once per trial with the full, exact-date peer matrix.

```sh
bun services/bayn/tools/run-recursive-discovery.ts --register-cohort "$work/cohort.json" "$work/registry.json"
bayn python -m bayn_research.experiments.run_alpha27 recursive \
  "$work/dev.npz" "$work/sweep.json.gz" "$work/cohort.json" "$work/registry.json" "$work" > "$work/recursive.json"
bayn python -m bayn_research.experiments.run_alpha27 gates \
  "$work/sweep.json.gz" "$work/canonical.json" "$work/recursive.json"
```

For the separately labeled CPU reference, replace the `colab` subcommand above with `reference`. It runs the same tensor, grid and evaluator bridge without allocating a runtime.
