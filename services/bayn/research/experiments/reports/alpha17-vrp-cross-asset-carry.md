# ALPHA-17: VIX carry and volatility-managed cross-asset premia

## Question and preregistration

Can a standalone ETF sleeve earn a net volatility premium without importing the risks of Bayn's promoted 50/50 B0 and Macro V3 allocation? This study trades its own ETF positions. It does not change either baseline's exposure.

The 60 configurations and gates were committed before computing development performance in
[`18aad714f4d579c1f01980f99b2c0949e8fbc57b`](https://github.com/proompteng/lab/commit/18aad714f4d579c1f01980f99b2c0949e8fbc57b).
Canonical grid SHA-256: `d802e0cc0200a6ba622d6c5eb52596f67819aee50b1a863131500c89b8d44ee4`.
The [ledger](../ledger.jsonl) and [ALPHA-13 report](alpha13-exogenous-regime.md) exclude daily SP100 stock selection,
a crisis-timing overlay on Macro V3, and long-only F4-like ETF trend. Auto Ontology's `research_experiments` glossary
lookup returned no terms, and the read-only experiment question timed out. The duplicate screen uses the checked-in
records and report. No ledger or catalog seed changed.

## Research basis and strategy

- [Cheng, _The VIX Premium_, RFS, 2019](https://doi.org/10.1093/rfs/hhy062) defines the VIX futures premium as
  the futures price less the physical expected settlement value. His Equation 4 expresses expected long
  futures return as `(E[VIX_T] / F_t(T))^(21 / trading_days_to_expiry) - 1`. A high VIX level alone does not
  imply a high short premium. [Johnson, JFQA, 2017](https://www.cambridge.org/core/journals/journal-of-financial-and-quantitative-analysis/article/abs/risk-premia-and-the-vix-term-structure/56572D1F060448571BD8F597C732D9C3) tests slope in the
  options-implied VIX term structure as a predictor of volatility asset returns. ALPHA-17 uses two normalized
  spot-index slopes as signals. It does not label those slopes observed futures roll yield.
- [Bollerslev, Tauchen and Zhou, RFS, 2009](https://doi.org/10.1093/rfs/hhp008) study the difference between
  implied **variance** and expected physical variance, with realized variation approximating the latter.
  ALPHA-17 uses a distinct daily-data proxy in **volatility points**: `VIX - 100 sqrt(252 mean(log_return_SPY², 21))`.
  It does not use future realized volatility, reproduce the paper's intraday estimator, or trade variance swaps.
- [Koijen, Moskowitz, Pedersen and Vrugt, _Carry_, JFE, 2018](https://spinup-000d1a-wp-offload-media.s3.amazonaws.com/faculty/wp-content/uploads/sites/3/2019/04/Carry.pdf)
  define futures carry at constant spot as `(S_t - F_t) / X_t` for capital `X_t` and a contract expiring next period.
  Here, observable Treasury slope and Baa spread are carry proxies. The commodity and equity legs below are fixed
  relative-value risk exposures, not dividend or roll-yield estimates. The dollar leg uses US cash yield, not an
  unobserved foreign funding rate.
- [Moreira and Muir, JF, 2017](https://doi.org/10.1111/jofi.12513) scale the next return by `c / variance_t`
  and also examine inverse volatility. [Baltas and Kosowski, _Market Momentum_, 2020](https://doi.org/10.1002/9781119599364.ch3)
  analyze volatility sizing, trading frequency and turnover. Both points motivate the matched inverse-volatility and
  inverse-variance trials below. [Pedersen, Babu and Levine, FAJ, 2021](https://www.aqr.com/insights/research/white-papers/enhanced-portfolio-optimization)
  study instability in conditioning and shrink correlations toward the identity. ALPHA-17 does not fit their optimizer.
  It refuses ill-conditioned ETF hedges rather than tuning a shrinkage coefficient on the evaluation tape.

The contango book takes long VIXM and short VIXY when the two slopes `(VIX3M - VIX)/VIX` and
`(VIX - VIX9D)/VIX` and the SPY volatility gap are positive. It weights the three signals 45/30/25 after scaling
by 0.12, 0.15 and 8 points, clips strength to [0, 1], and discounts strength up to 50% for SKEW between 120 and 155. At `VIX/VIX3M > 1.00` or `1.05`, depending on the configuration, the front short flips to a small VIXY
long. The separate zero-borrow book holds SVXY in contango and VIXM in backwardation, with SHY or TLT and no
negative weights. [ProShares' SEC filing](https://www.sec.gov/Archives/edgar/data/1415311/000119312518059052/d503117dex991.htm)
sets the switch from -1x to -0.5x at the February 27, 2018 close. The model caps SVXY target notional at half the
post-change allowance until that date. P&L retains the actual fund return on both sides of the switch.

The cross-asset book uses seven spreads:

| Risk source           | ETF positions                          | Ex-ante score                                                    |
| --------------------- | -------------------------------------- | ---------------------------------------------------------------- |
| Nominal duration      | TLT vs equal IEF and SHY               | `(T10Y2Y + T10Y3M) / 3`                                          |
| Real vs nominal rates | TIP vs IEF                             | `(T10Y3M - T10Y2Y) / 0.75`                                       |
| Credit                | Equal HYG and LQD vs IEF               | `BAA10Y / 4`; IEF hedge fits the trailing 63-session credit beta |
| Commodities           | Equal GLD and DBC vs equal SLV and USO | Fixed direction; no commodity futures curve supplied             |
| FX                    | UUP vs equal FXE and FXY               | `DTB3 / 4`; a US cash-yield proxy                                |
| Global equities       | Equal EFA and EEM vs SPY               | Fixed direction                                                  |
| US equities and REITs | Equal IWM and VNQ vs QQQ               | Fixed direction                                                  |

Each spread's clipped score is scaled by `min(1, (target_vol / forecast_vol)^p)`, with `p=1` or `2`. Targets
are 4% for the 63-session cross-asset spreads and 40% for the 21-session front-volatility reference. A 126-session
OLS with intercept estimates each leg's exposure to **SPY and the realized Macro V3 replay**. At each decision
date, a minimum-norm SPY/IEF/GLD hedge offsets both estimated betas. Ill-conditioned or rank-deficient hedges
leave the cross-asset book flat. All P&L comes from ETF positions, never from subtracting untradeable benchmark
returns. The blended family averages calendar and cross-asset targets. Unallocated cash earns zero.

The weights trade at the next close after the signal. At that close the previous book first takes its marked
return, then pays for the trade. The new weights earn the subsequent close-to-close return. Routine reviews
occur every 10 or 21 trading sessions. A transition to flat or backwardation can force the next causal
close; ordinary re-entry waits for a scheduled review. Phase sensitivity moves routine reviews to the midpoint
of their cadence. The lag stress delays all executions another session. Fees use full drift-adjusted traded
notional at 2, 5, 10, 15 or 25 bp per side; annual one-way turnover is half of that traded notional × 252.
The common portfolio evaluator charges 200 or 500 bp/year on **every** short, including VIXY. This overstates
the specific VIXY stress for cross-asset hedges, but never understates it. Long-only configurations pay no borrow.

## Development inputs and baseline parity

The admitted tape has all 2,012 exchange sessions from 2016-01-04 through 2023-12-29. All 22 traded ETFs had
an adjusted daily OHLCV bar for each session. Only adjusted closes are needed by the model. Data sources:

- The repository's [ALPHA-14 dev exporter](../../scripts/alpha14-inputs.ts) verified the agents-artifacts S3 SIP
  archive, reproduced the frozen B0 training and validation receipts, and replayed cash Macro V3. This study
  reused its daily bars for 15 ETFs and fetched the verified TIP and DIA/UUP supplements. The supplemental
  `.tsv.gz` files were streamed using `gzip.open`; the combined archive was filtered locally before any
  study features or sealed prices were decoded. The separate sealed B0 tape was never opened.
- Alpaca SIP daily bars and corporate-action announcements supplied VIXM, VIXY, SVXY, FXE and FXY.
  The adjustment starts at the first admitted close and chains
  `adjusted_close_t = adjusted_close_(t-1) * split_ratio_t * (raw_close_t + ex_dividend_t) / raw_close_(t-1)`.
  Apply the same daily adjustment factor to open, high and low and divide volume by the cumulative share ratio.
  the six volatility and currency symbol queries covered 2016–2023 only. The
  [VXZ Series B note](https://www.sec.gov/Archives/edgar/data/312070/000110465918000637/a18-2032_4424b2.htm)
  has 1,498 observations beginning 2018-01-18, including 185 zero-volume bars. It is audit-only. The study
  does not splice it to the first VXZ note or backfill it into the Volmageddon book.
- [Cboe's historical data](https://www.cboe.com/tradable_products/vix/vix_historical_data/) supplied
  [VIX](https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv),
  [VIX9D](https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX9D_History.csv),
  [VIX3M](https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX3M_History.csv) and
  [SKEW](https://cdn.cboe.com/api/global/us_indices/daily_prices/SKEW_History.csv).
  The VIX series covered every exchange session. For SKEW, the previous published close was used only on the
  three isolated gaps (2017-09-14, 2018-12-03, 2019-07-05).
- FRED graph CSVs supplied [T10Y2Y](https://fred.stlouisfed.org/series/T10Y2Y),
  [T10Y3M](https://fred.stlouisfed.org/series/T10Y3M), [BAA10Y](https://fred.stlouisfed.org/series/BAA10Y) and
  [DTB3](https://fred.stlouisfed.org/series/DTB3), bounded at the dev cutoff on request. Coverage on the
  exchange calendar was 1,998/1,998/1,996/1,998 observations. Use at least one trading session of publication
  lag and never carry a print older than five sessions. These are FRED observation histories, not ALFRED vintages.

Both dev B0 tiers use the registered 5 bp **round-trip** frozen control. Macro V3 is independently replayed at
5 and 10 bp per side. The 50/50 composite funds both sleeves at the first close and pays the corresponding L1
cost to reset the drifted weights to 50/50 at later closes. This reproduces the rounded reference values from
ALPHA-13; simply averaging net daily returns would give 1.047819 instead of 1.042334 at 5 bp. The marginal
test funds 37.5% B0, 37.5% Macro V3 and 25% ALPHA-17 with the same accounting.

| Cost tier |        B0 |  Macro V3 |     50/50 |
| --------- | --------: | --------: | --------: |
| 5 bp      | +0.583651 | +1.068713 | +1.042334 |
| 10 bp     | +0.583651 | +1.046320 | +1.025108 |

The Alpaca asset lookup reported VIXM, SVXY, VIXY, VXZ, SHY, TLT and GLD active and tradable, but **VIXY was
not shortable or easy to borrow**. The calendar and blended short-VIXY trials are research counterfactuals, not
deployable orders. The borrow model is not a locate, a recall model, or proof of crisis execution liquidity.

## Validation design

The purged CPCV uses six consecutive groups, three test groups at a time, 20-session purge and five-session
embargo, for 20 combinations. A split passes only if OOS Sharpe meets **both** 1.00 at 5 bp and 0.85 at 10 bp.
PBO ranks each train winner out of sample across the full 60-candidate search, not a filtered set of finalists.
DSR uses the same pool and its cross-trial daily Sharpe dispersion. Low PBO by itself does not establish edge.

Dev requires Sharpe 1.00/0.85, PBO <0.25 and DSR >0 at both costs, and at least 16/20 qualifying splits.
At both costs, the base, 500 bp stress, and delayed stress must keep both absolute baseline correlations below
0.20 and meet the dev Sharpe floors. They must also stay at or below 8x one-way turnover and below 15% drawdown
in February 2018 and February 19 to March 31, 2020, measured at 10 bp. Any eligible config would be selected
before opening the sealed tape by 10 bp Sharpe under lag and 500 bp borrow, breaking ties by config SHA-256.
The Galactic scorer requires replay parity and an exclusive lock before reading holdout observations. It checks
1.10/1.00 Sharpe, absolute correlations below 0.20, and strictly positive paired lift versus 1.924/1.471 at 5/10 bp.

Canonical dev tape SHA-256: `9a57f4192c61d675fc7a75af3df06e14443b5518c81c8c2560f859e00b48bf05`.
Dev NPZ SHA-256: `7f03cc1a2b9fe1d02c799e350b14d2b6ff1419b89ab4a0f4407efb6c02106802`.
The source-only archive, built with `git archive <preregistered-commit> services/bayn/research/src/bayn_research | gzip -n`,
has SHA-256 `681876bbc77cfe9ef7186fd3a029d801fc851686632edb7a086371a9e51e1b72`.

The [receipt](../receipts/alpha17-vrp-cross-asset-carry.json) round-tripped through the
[PostgreSQL experiment adapter](https://github.com/proompteng/lab/pull/16617) using its local DB test fixture.
The adapter preserved the verdict, report digest, and explicit zero sealed looks. No live database write was made.

## Development results

**NO_PROMOTION.** No candidate met the development Sharpe or split floor. The sealed holdout (2024-01-02 to 2026-11-25) was not opened; zero looks were consumed. The result is a development rejection, not evidence about post-2024 decay.

The table reports the strongest base-case development candidate in each family, not a frozen holdout candidate. Cost, duration, regime threshold, safe haven and volatility power were not retuned after measuring the grid.

| Family      | Trials | Cadence / threshold / hedge / power |           DSR 5/10 bp | OOS median 5/10 bp | Split passes | r B0 / Macro V3 (5 bp) | Turnover |
| ----------- | -----: | ----------------------------------- | --------------------: | -----------------: | -----------: | ---------------------: | -------: |
| Calendar    |     24 | 21 / 1.05 / SHY / 1                 |       0.2964 / 0.2225 |    +0.765 / +0.719 |         6/20 |      -0.0557 / +0.0443 |  0.9244x |
| Long-only   |     16 | 21 / 1.05 / SHY / 1                 |       0.119 / 0.08975 |    +0.514 / +0.487 |         1/20 |      -0.0648 / +0.2048 |  0.5809x |
| Cross-asset |      4 | 21 / n/a / OLS / 1                  | 2.425e-07 / 6.739e-08 |    -0.825 / -0.878 |         0/20 |      +0.0244 / +0.0313 |  0.5715x |
| Blended     |     16 | 21 / 1.05 / GLD / 1                 |      0.1295 / 0.09651 |    +0.546 / +0.521 |         1/20 |      -0.0112 / +0.5148 |  0.8863x |

### Trading cost, borrow and execution timing

| Family      | Scenario                |    2 bp |    5 bp |   10 bp |   15 bp |   25 bp | Annual borrow drag |
| ----------- | ----------------------- | ------: | ------: | ------: | ------: | ------: | -----------------: |
| Calendar    | 200 bp borrow           | +0.7855 | +0.7560 | +0.7066 | +0.6572 | +0.5579 |            4.76 bp |
| Calendar    | 500 bp borrow           | +0.7474 | +0.7179 | +0.6685 | +0.6191 | +0.5199 |           11.91 bp |
| Calendar    | 500 bp + one-day lag    | +0.4684 | +0.4401 | +0.3929 | +0.3459 | +0.2519 |           12.02 bp |
| Calendar    | 500 bp + midpoint phase | +0.4547 | +0.4278 | +0.3828 | +0.3378 | +0.2478 |           11.07 bp |
| Long-only   | 200 bp borrow           | +0.5272 | +0.5109 | +0.4837 | +0.4565 | +0.4020 |            0.00 bp |
| Long-only   | 500 bp borrow           | +0.5272 | +0.5109 | +0.4837 | +0.4565 | +0.4020 |            0.00 bp |
| Long-only   | 500 bp + one-day lag    | +0.3128 | +0.2973 | +0.2716 | +0.2459 | +0.1945 |            0.00 bp |
| Long-only   | 500 bp + midpoint phase | +0.3780 | +0.3602 | +0.3306 | +0.3009 | +0.2416 |            0.00 bp |
| Cross-asset | 200 bp borrow           | -0.7884 | -0.8199 | -0.8722 | -0.9240 | -1.0262 |           48.92 bp |
| Cross-asset | 500 bp borrow           | -1.4666 | -1.4980 | -1.5498 | -1.6009 | -1.7009 |          122.31 bp |
| Cross-asset | 500 bp + one-day lag    | -1.4522 | -1.4838 | -1.5362 | -1.5878 | -1.6889 |          122.18 bp |
| Cross-asset | 500 bp + midpoint phase | -1.5929 | -1.6268 | -1.6826 | -1.7377 | -1.8453 |          121.61 bp |
| Blended     | 200 bp borrow           | +0.5620 | +0.5441 | +0.5142 | +0.4844 | +0.4246 |           26.58 bp |
| Blended     | 500 bp borrow           | +0.4275 | +0.4096 | +0.3798 | +0.3499 | +0.2901 |           66.45 bp |
| Blended     | 500 bp + one-day lag    | +0.3248 | +0.3069 | +0.2772 | +0.2476 | +0.1882 |           66.42 bp |
| Blended     | 500 bp + midpoint phase | +0.2855 | +0.2675 | +0.2374 | +0.2074 | +0.1473 |           65.71 bp |

| Search-wide PBO         | 2 bp | 5 bp | 10 bp | 15 bp | 25 bp |
| ----------------------- | ---: | ---: | ----: | ----: | ----: |
| 200 bp borrow           | 0.10 | 0.10 |  0.10 |  0.10 |  0.10 |
| 500 bp borrow           | 0.05 | 0.05 |  0.05 |  0.05 |  0.10 |
| 500 bp + one-day lag    | 0.35 | 0.35 |  0.30 |  0.30 |  0.30 |
| 500 bp + midpoint phase | 0.15 | 0.15 |  0.20 |  0.10 |  0.10 |

The best calendar SHA-256 is `c451266182b22e1208d8f5b0365fd7dd5841b62bcddd00f4db0ebd2065504bc4`. Its base-case CAGR at 5 bp was 1.41% and its maximum drawdown was 2.81%. Its dev 25% allocation lifted Sharpe by +0.0933 at 5 bp and +0.0848 at 10 bp. At 500 bp borrow and the extra lag, the 10 bp uplift fell to +0.0435; OOS passing splits fell to 3/20.
Base-case turnover ranged from 0.4662x to 1.5086x across the grid. No configuration passed both OOS Sharpe floors on more than 6/20 splits.

For the same calendar settings, replacing inverse volatility with inverse variance reduced 5/10 bp Sharpe from +0.7560/+0.7066 to +0.6472/+0.5938. The best long-only variant had exactly zero borrow under both rate assumptions and still missed the return requirement and the 5 bp Macro V3 correlation gate.

### Yearly and crisis attribution

Calendar and zero-borrow columns are fixed configurations, net of 5 bp with the 200 bp scenario.

| Year | Calendar return | Calendar Sharpe | Long-only return | Long-only Sharpe |
| ---- | --------------: | --------------: | ---------------: | ---------------: |
| 2016 |          +0.83% |          +0.432 |           -0.01% |           +0.011 |
| 2017 |          +0.41% |          +0.260 |           +3.50% |           +1.546 |
| 2018 |          +0.16% |          +0.113 |           +0.79% |           +0.559 |
| 2019 |          +3.43% |          +2.968 |           +2.45% |           +1.522 |
| 2020 |          +5.26% |          +1.580 |           +1.55% |           +0.579 |
| 2021 |          +0.82% |          +0.417 |           -1.48% |           -0.579 |
| 2022 |          -1.85% |          -1.616 |           -1.88% |           -1.348 |
| 2023 |          +2.34% |          +1.791 |           +3.83% |           +2.105 |

| 10 bp max drawdown                 | February 2018 | COVID (Feb 19–Mar 31, 2020) |
| ---------------------------------- | ------------: | --------------------------: |
| Calendar / 200 bp borrow           |         1.24% |                       0.88% |
| Calendar / 500 bp + one-day lag    |         1.19% |                       0.99% |
| Long-only / 200 bp borrow          |         0.51% |                       0.73% |
| Long-only / 500 bp + one-day lag   |         0.49% |                       0.73% |
| Cross-asset / 200 bp borrow        |         0.40% |                       2.03% |
| Cross-asset / 500 bp + one-day lag |         0.49% |                       1.97% |
| Blended / 200 bp borrow            |         0.72% |                       2.46% |
| Blended / 500 bp + one-day lag     |         0.79% |                       2.50% |

**Volmageddon.** The adjusted tape retains SVXY's -31.87% on Feb 5 and -83.00% on Feb 6. VIXY gained 33.98% and VIXM gained 13.47% on Feb 5. The two reported configurations had no volatility leg into either mark: their carry condition had already failed. Their February drawdown is therefore not proof of stop-loss execution through the shock. The regression test forces an open carry position into a sudden inversion and verifies that the mark is taken before the exit.

**COVID.** The calendar still held about 3.07% NAV short VIXY into the Feb 24 mark and 3.64% into Feb 25. It lost 29.3 and 15.4 bp net at those closes. The positive front-volatility hedge traded at the Feb 25 close, after the Feb 24 inversion became known. Its 10 bp Feb 19–Mar 31 return was +5.28%. Removing 2020 as a descriptive sensitivity drops calendar 5 bp Sharpe to +0.5576; 2020 was not excluded at any selection step.

## Compute verification and reproduction

The numbers above are a Galactic NumPy CPU diagnostic, not L4 qualification. Colab reported `Precondition check failed.` for the eligible L4 runtime in both the default and pinned images. There is no GPU speedup or parity measurement. No data was sent to Colab. The owned named runtime was absent from `list_runtimes`.

CPU diagnostic JSON SHA-256: `663b7eaa5ea5f90dd8d8e14b0068b5b2336c18b1577fe129c4b80db4e4a51c0f`.

For the exact development inputs, run the ALPHA-14 exporter in `dev` mode with its verified archive identity. Use `netAt(b0[i], 5)` in both replays and `replayCashV3(..., 5)` / `replayCashV3(..., 10)` for the Macro V3 columns. Do not use the ALPHA-14 exporter's default 10 bp B0 round-trip argument. Join the additional SIP and exogenous series by the exported exchange calendar. Keep only the exact declared dev window. Save an NPZ with `dates` (datetime64[D]), `closes` (SYMBOLS order), `cboe` (CBOE order), `fred` (FRED order, NaN for missing), and `baseline` (session × [5,10] × [B0, Macro V3]).

Run the following cell with the frozen research source on the Python path and with the validated NPZ mounted on the owned L4 runtime. Before upload, call `require_dev` on Galactic and independently assert the maximum date. Run the same check in Colab before any CUDA tensor is created.

```python
import json
from pathlib import Path
from bayn_research.models.vrp_cross_asset_carry import Tape, benchmark, develop, require_dev

tape = Tape.load(Path("dev.npz"))
assert str(tape.dates.max()) <= "2023-12-29"
require_dev(tape)
result = develop(tape, device="cuda")
result["benchmark"] = benchmark(tape)
Path("alpha17-dev-result.json").write_text(json.dumps(result, sort_keys=True, allow_nan=False))
```

No execution code, release configuration, or trading authority changed. The scope of this rejection is the 60 registered ETF configurations under the stated dates and costs. It does not reject a strategy using executable futures curves, actual cross-currency funding spreads, or locate-aware intraday marks.
