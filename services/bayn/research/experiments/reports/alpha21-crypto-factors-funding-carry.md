# ALPHA-21: 24/7 crypto factors, funding and BTC/ETH spillover

**Verdict: NO_PROMOTION.** No candidate cleared both development gates. The best extended spot trial,
`cmom-28-cash-10-equal`, earned **+1.251552 / +1.194892** at 15 / 25 bp, but
cleared only **13/20** folds and the grid PBO was **0.35**.
The strongest exact Alpaca spot trial earned only **+0.432021 / +0.377919**.
The Galactic holdout remained untouched (**0 looks**); no Sleeve #3 was approved.

## Question

Does a cash-or-long crypto sleeve still add value at 15–25 bp **per side**, once it has to survive listing masks,
imperfect execution, the 2022 bear market, and exact Alpaca USD overlap? This extends
[ALPHA-14](alpha14-codex-ml-ontology.md), whose best 42/84-day spot trial earned 0.389 Sharpe at 25 bp on
development with 5.39× turnover and correlations of −0.013 to B0 and +0.110 to Macro V3. Low correlation alone
was not evidence of positive marginal Sharpe.

The grid was committed at [`a6e3ea0`](https://github.com/proompteng/lab/commit/a6e3ea024ca4f789b47765bb0d2ecfe512e1d2c6)
before observing any sweep results. Auto Ontology reported a compiled Bayn catalog and defined the
benchmark-notional denominator for fill slippage. Its account-scoped crypto fill-aggregate request timed out
(`upstream_timeout`); no realized cost was inferred from that response. The registered 5/10/15/25/35 bp tiers are
execution assumptions, not observed live fees or quotes.

## Evidence and boundaries

| Track                  | Scored UTC dates         |  Days | Marks                                                                                                |
| ---------------------- | ------------------------ | ----: | ---------------------------------------------------------------------------------------------------- |
| Extended development   | 2018-01-01 to 2023-12-29 | 2,189 | Eleven Binance USDT spot pairs; pre-2018 bars seed indicators and portfolio state but are not scored |
| Alpaca overlap         | 2022-01-01 to 2023-12-29 |   728 | Exact ten Alpaca USD symbols and archive OHLCV/VWAP; no pre-2022 price warm-up                       |
| Matched public overlap | 2022-01-01 to 2023-12-29 |   728 | Same start, cold state, ordered roster and sidecars as Alpaca; Binance USDT marks                    |

- The existing [ALPHA-14 preparer](../../scripts/alpha14-inputs.ts) authenticated the Alpaca manifest, compressed
  object and decompressed stream (`45e52815557ae52c85ecabf275c978da3621e7f57d1e12fea90c6f3583903f35` is the
  compressed object SHA-256). The object is
  `bayn-research-datasets/2026-11-27-crypto-3yr/alpaca_crypto_1d_10sym_20220101_20261126.tsv.gz`.
  The `dev` preparer checks the stream hash without decoding out-of-window prices. It rebuilds the
  date-verified Frozen B0 and Macro V3 baselines at 5 bp per side. Only the two aggregate return columns,
  not the equity bars, leave Galactic. The Alpaca tape contains **XRP instead of BCH**. BCH was evaluated on Binance only;
  XRP participates in the cross-section but is not substituted into the registered spillover followers.
- [Binance Vision](https://github.com/binance/binance-public-data/blob/master/README.md) spot hours were assembled
  in memory into complete days and session windows. 225 incomplete or off-grid historical hourly bars were
  excluded, not rolled onto nearby timestamps. USDT is not USD; venue mix, liquidity, stablecoin and
  price-feed differences survive roster and calendar matching. The modern roster is retrospective and omits
  delisted coins; the listing mask prevents trading before observed history but does **not** remove
  survivorship bias or backdate Alpaca eligibility to Binance's listing.
- Binance USD-M monthly funding, mark and index files returned HTTP 200 where available. BTC's
  September–December 2019 monthly funding files returned **404**, despite the earlier launch of the
  contracts; BTC/ETH funding coverage starts 2020-01-01 in the admitted files. The bounded Binance funding REST
  probe returned **451**, Bybit's returned **403**, and the bounded OKX probe returned **200**. None
  furnished a verified 2019 series for this tape. Those endpoints were not used or merged. Daily rates sum distinct observed
  settlement intervals only when their reported durations cover 24 hours. No missing rate is filled with zero.
  Quarterly BTC/ETH COIN-M coverage comes from archived delivery and USD index closes, not assumed from a perpetual premium.
- The local authenticated and compacted dev bundle is 1,449,177 bytes (SHA-256
  `5a451ba17e7271da94688ebd6d5bd1d55bd066aeb225b58279677653922c206e`). Public archive reads totaled
  24,566,382 compressed bytes locally, with no raw archive retained. The loader rejects any later date
  independently in the public, Alpaca and baseline calendars.

## Fixed design and ablations

The [implementation](../../src/bayn_research/models/crypto_risk_factors.py) scored 55 fixed, deterministic trials.
Nothing was fit using a test block.

- **21A — Common factors, liquidity and managed trend.** [Liu, Tsyvinski & Wu (2022)](https://doi.org/10.1111/jofi.13119)
  motivate the 7/14/21/28/60-day cross-sectional momentum grid. The liquidity ablation adds relative traded
  notional and signed close-location volume. The trend arm ranks return divided by forecast volatility and
  reduces exposure when the BTC/ETH variance rises, adapting [Moreira & Muir (2017)](https://doi.org/10.1111/jofi.12513).
  Each cash strategy is risk-on only with positive BTC/ETH momentum at its registered horizon; residual
  allocation is zero-yield USD. There are equal-weight and inverse-volatility comparisons and 10%/15% risk
  targets. The aim caps the sum of absolute weighted standalone ex-ante volatilities (maximum of recent
  close-return RMS and Garman–Klass volatility). It is not a bound on realized vol after price gaps, missing
  quotes or gradually filled exits. The hedged ablation uses top/bottom ranked tails and an equal BTC/ETH
  overlay to cancel trailing 60-day beta at target; it need not be dollar-neutral after the overlay.
- **21B — Funding/carry regime.** [Ackerer, Hugonnier & Jermann (2024 working paper; journal version in _Mathematical
  Finance_)](https://doi.org/10.1111/mafi.70018), and the [He, Manela, Ross & von Wachter research](https://asaf.manela.org/papers/#fundamentals-of-perpetual-futures)
  motivate separate tests for funding and basis (the latter is a working paper, not presented as published).
  Seven-day observed funding and perpetual mark–index spreads enter a trailing standardized crowding haircut;
  confirmed positive three-day returns can partly restore exposure after negative funding. A separate market
  haircut uses annualized close basis for the nearest observed BTC/ETH quarterly with at least 14 days
  remaining; a combined arm uses both. Pure carry separately ranks low observed funding and low perpetual
  basis, not traded futures. The volume-skew/Garman–Klass fast-to-slow-volatility arm is the spot-only
  alternative. Missing derivative data leaves the trend haircut neutral and makes the pure carry rank
  unavailable. Funding receipts and basis convergence P&L are never credited to spot.
- **21C — Lead-lag and session origin.** [Guo et al. (2024)](https://doi.org/10.1016/j.jedc.2024.104863) motivate
  lagged BTC/ETH shocks less the altcoin's own standardized response. [Hansen, Kim & Kimbrough (2024)](https://doi.org/10.1093/jjfinec/nbac034)
  motivate checking clock-time periodicity separately. The signal takes the prior UTC
  day or fixed 00–08 (Asia), 08–14 (Europe) or 14–21 (US) UTC window; these are session-origin ablations
  at daily execution, not intraday fills or DST-adjusted opening hours. Breakout uses the prior 20-day
  high; a blended arm needs both a positive catch-up score and a breakout. Alpaca executions use
  Binance session signals on aligned days because the verified Alpaca tape is daily only. Its
  daily-signal ablations use Alpaca marks, not Binance substitutes.
- **Execution.** A completed day's aims are eligible at the next UTC open. The stress delays entries and
  exits by one additional day. Per [Gârleanu & Pedersen (2013)](https://doi.org/10.1111/jofi.12080), trade
  halfway toward the drifted aim outside a 1.5%-NAV band; all-cash aims bypass the band but not the budget.
  Every change in notional is charged, including buys, sells and the hedge, at each fee tier on its own
  NAV path. The daily budgets imply at most 10× annualized traded NAV for 21C and 12× elsewhere. Missing
  held quotes block rebalances and carry the last mark until the next observation; no listing is filled
  from a synthetic return. The short book is a diagnostic with an illustrative 5% per year borrow cost:
  it is not executable on Alpaca spot. The spot targets require no short borrow, but research is not an
  entry authorization; the current Bayn production entry scope remains equity-only.

## Pre-registered scoring

Six consecutive groups, three test groups, all 20 combinations, 20-day purge before and five-day embargo
after each contiguous test block. For these fixed rules, purging governs train-side model selection;
causal market history, portfolio state and inventory continue chronologically. PBO ranks each 25 bp
train winner on that split's test side across the full grid. DSR counts all 55 trials and uses the
observed daily Sharpe dispersion, skew and kurtosis; it is not a serial-dependence or prior-study correction.
Both are development diagnostics, not an independent estimate of live discovery probability.

The _same_ spot trial must clear the gate on extended public **and** exact Alpaca prices: SR ≥1.00 at
15 bp and ≥0.85 at 25 bp, PBO <0.25, DSR >0, and both Sharpe floors on at least 16 test splits.
The 25 bp correlations must each be |ρ| <0.20, turnover ≤12× (≤10× for 21C), 2022 drawdown <20%,
and each stress (one extra execution day, ex-BTC, ex-SOL) must retain positive Sharpe and <20% MaxDD
at 25 bp. Removals rebuild ranks, market inputs and any hedge; they do not subtract a coin from an
already-selected return path. Crypto Sharpe uses 365 days. For correlations, roll intervening UTC
returns into the last crypto midnight **before** each verified XNYS close and drop the first unpaired
interval. Friday through Sunday compound into Monday when there is no holiday; a same-civil-date UTC
close that occurs after New York's close is not included.

## Colab L4 results

PyTorch `2.14.1+cu130`, CUDA `13.0`, NumPy `2.4.6`, NVIDIA L4
(23,034 MiB VRAM); **23.129 s** for the bitwise audit, feature/replay stress sweeps and
CPCV across all three tracks (not including transport). GPU input SHA-256: `508ebd80fd38744c6a837c3ec8f5fdabb7fa006d3d2807b32ee90d5cd379db8a`;
registered grid SHA-256: `e0005a61ed7486abb42bf5c7b50b5a59abd854d97cebaf0ab7fd155a56f07cea`. Before transfer, Galactic verified each date
column was at most 2023-12-29. The gateway omits direct proxy credentials, so the owned
session read only the public prefix through November 2023 (24,115,681 compressed bytes) and received the verified overlap,
benchmark returns and December prefix (through December 29) via bounded MCP cells under 4 KB.
The assembled array manifest matched the local bundle
(`d035a8dd0b76332ea94190248c46e321dd7cc7e553fa00cafa71b4fdcf655d0c`).
The Colab loader then independently asserted that the latest observation was 2023-12-29. The returned
aggregate gzip SHA-256 was `5124e2b2fbf67396af06546261712d77f893c7cb53699621e885be81c913ae3b`.

Changing future OHLCV/VWAP, funding, basis and session inputs after 2020-11-14 left every aim,
net-return and turnover bit through the cut unchanged for all 55 trials on L4.
The CPU diagnostic independently reproduced the grid PBOs and all displayed vetoes; the maximum absolute
CPU/CUDA Sharpe difference across 825 fee/portfolio observations was 7.77e-14. This is an implementation
cross-check, not a speed comparison.

After returning the aggregate results, the owner-scoped Colab MCP reported successful
`delete_runtime` for `runtimes/run-e9a3b8997a16-bayn-alpha21-l4`; a follow-up `list_runtimes`
confirmed that exact ID was absent. No other runtime was targeted.

### Best cash-or-long trial on each tape

| Tape / trial                                      |      5 bp |     10 bp | **15 bp** | **25 bp** |     35 bp |  PBO |      DSR | Passing splits |      ρ B0 | ρ Macro V3 |   TO/yr | XNYS pairs |
| ------------------------------------------------- | --------: | --------: | --------: | --------: | --------: | ---: | -------: | -------------: | --------: | ---------: | ------: | ---------: |
| Extended Binance: `cmom-28-cash-10-equal`         | +1.313017 | +1.284711 | +1.251552 | +1.194892 | +1.138175 | 0.35 | 0.333823 |          13/20 | -0.042565 |  -0.000672 | 2.6904× |       1508 |
| Exact Alpaca: `lead_breakout-28-cash-10-equal`    | +0.485990 | +0.459023 | +0.432021 | +0.377919 | +0.323697 | 0.75 | 0.027076 |           3/20 | -0.006807 |  -0.023295 | 0.7505× |        500 |
| Matched Binance: `lead_breakout-28-cash-10-equal` | +1.142877 | +1.101472 | +1.059971 | +0.976696 | +0.893073 | 0.60 | 0.475248 |          11/20 | -0.019771 |  -0.015652 | 1.3037× |        500 |

The exact same `cmom-28-cash-10-equal` configuration was **-0.244069**
at 25 bp on Alpaca, versus **+0.916014** on matched Binance and **+1.194892** on extended Binance.
Matching the sample and roster did not close the gap; the data do not identify the cause. The Alpaca winner,
`lead_breakout-28-cash-10-equal`, missed both Sharpe floors and cleared only 3/20 splits.
All 20 splits were rankable on all three tapes. Changing the selection fee after seeing these results would
not waive the registered vetoes.

### 28-day ablations (net SR at 25 bp)

| Fixed spot design                | Extended Binance | Exact Alpaca | Matched Binance |
| -------------------------------- | ---------------: | -----------: | --------------: |
| `cmom-28-cash-10-iv`             |        +1.169853 |    -0.357047 |       +0.838744 |
| `liquidity-28-cash-10-iv`        |        +1.106937 |    -0.473455 |       +0.596739 |
| `trend-28-cash-10-iv`            |        +1.013809 |    -0.395593 |       +0.455902 |
| `funding_filter-28-cash-10-iv`   |        +0.783255 |    -0.594706 |       +0.139189 |
| `term_filter-28-cash-10-iv`      |        +0.870417 |    -0.274969 |       +0.411481 |
| `funding_term-28-cash-10-iv`     |        +0.807479 |    -0.481875 |       +0.219526 |
| `funding_carry-28-cash-10-iv`    |        +0.706044 |    +0.277718 |       +0.383265 |
| `perp_basis-28-cash-10-iv`       |        +1.004264 |    -0.183498 |       +0.462823 |
| `spot_proxy-28-cash-10-iv`       |        +0.832172 |    -0.547005 |       +0.262825 |
| `lead-28-cash-10-iv`             |        +0.898679 |    -0.276923 |       +0.645347 |
| `lead_asia-28-cash-10-iv`        |        +0.329075 |    -0.971862 |       -0.149019 |
| `lead_eu-28-cash-10-iv`          |        +0.636468 |    -0.312890 |       +0.087469 |
| `lead_us-28-cash-10-iv`          |        +0.819937 |    -0.087757 |       +0.777571 |
| `breakout-28-cash-10-iv`         |        +1.152260 |    -0.206570 |       +0.700638 |
| `lead_breakout-28-cash-10-iv`    |        +0.659848 |    +0.346003 |       +0.962388 |
| `cmom-28-cash-10-equal`          |        +1.194892 |    -0.244069 |       +0.916014 |
| `trend-28-cash-15-iv`            |        +1.036161 |    -0.390876 |       +0.435290 |
| `lead_breakout-28-cash-10-equal` |        +0.654082 |    +0.377919 |       +0.976696 |

On exact Alpaca, the funding crowding filter degraded managed trend from −0.395593 to −0.594706
at 25 bp. The dated-basis filter made it less negative (−0.274969), and the pure funding rank was positive
(+0.277718); neither cleared the gate. The US-origin lead signal was the least weak session-only arm on
Alpaca (−0.087757). The blended daily lead/breakout did better than daily lead or breakout alone on that
tape, but its +0.377919 Sharpe was below the 0.85 floor.

Best BTC/ETH-beta-hedged diagnostics, same fee and 5%/yr illustrative borrow:

| Tape / trial                                  |     15 bp |     25 bp |   TO/yr |
| --------------------------------------------- | --------: | --------: | ------: |
| Extended Binance: `liquidity-28-hedged-10-iv` | +0.350142 | +0.122871 | 4.1060× |
| Exact Alpaca: `funding_carry-28-hedged-10-iv` | -0.240776 | -0.439743 | 5.2352× |
| Matched Binance: `liquidity-28-hedged-10-iv`  | +0.840911 | +0.541669 | 7.6630× |

### 25 bp PBO split selections

Out-of-sample relative ranks below 0.5 count toward PBO; test groups are zero-indexed.

| Test groups |            Extended train winner | Extended OOS rank |              Alpaca train winner | Alpaca OOS rank |
| ----------- | -------------------------------: | ----------------: | -------------------------------: | --------------: |
| 0+1+2       |          `cmom-28-cash-10-equal` |            0.8929 | `funding_carry-28-cash-10-equal` |          0.3571 |
| 0+1+3       |          `cmom-28-cash-10-equal` |            0.5536 | `funding_carry-28-cash-10-equal` |          0.8214 |
| 0+1+4       |             `cmom-28-cash-10-iv` |            0.6429 |      `term_filter-28-cash-10-iv` |          0.2857 |
| 0+1+5       |          `cmom-28-cash-10-equal` |            0.8571 | `lead_breakout-28-cash-10-equal` |          0.3571 |
| 0+2+3       | `lead_breakout-28-cash-10-equal` |            0.3571 | `funding_carry-28-cash-10-equal` |          0.2857 |
| 0+2+4       |          `lead-28-cash-10-equal` |            0.4107 |    `funding_carry-28-cash-10-iv` |          0.0893 |
| 0+2+5       |       `perp_basis-28-cash-10-iv` |            0.5000 |          `lead-28-cash-10-equal` |          0.2857 |
| 0+3+4       |         `trend-28-cash-10-equal` |            0.5536 | `funding_carry-28-cash-10-equal` |          0.7500 |
| 0+3+5       |          `cmom-28-cash-10-equal` |            0.9643 |          `trend-14-hedged-10-iv` |          0.0714 |
| 0+4+5       |            `trend-28-cash-15-iv` |            0.6071 | `lead_breakout-28-cash-10-equal` |          0.3214 |
| 1+2+3       | `lead_breakout-28-cash-10-equal` |            0.3571 | `funding_carry-28-cash-10-equal` |          0.6786 |
| 1+2+4       |       `perp_basis-28-cash-10-iv` |            0.5179 |             `trend-7-cash-10-iv` |          0.1071 |
| 1+2+5       |       `perp_basis-28-cash-10-iv` |            0.4464 |  `funding_carry-28-hedged-10-iv` |          0.1429 |
| 1+3+4       |          `cmom-28-cash-10-equal` |            0.7857 | `funding_carry-28-cash-10-equal` |          0.9107 |
| 1+3+5       |          `cmom-28-cash-10-equal` |            0.9107 |    `lead_breakout-28-cash-10-iv` |          0.4821 |
| 1+4+5       |       `perp_basis-28-cash-10-iv` |            0.3571 | `lead_breakout-28-cash-10-equal` |          0.2500 |
| 2+3+4       |          `lead-28-cash-10-equal` |            0.4464 | `funding_carry-28-cash-10-equal` |          0.4464 |
| 2+3+5       |    `lead_breakout-28-cash-10-iv` |            0.3750 |     `perp_basis-28-hedged-10-iv` |          0.1071 |
| 2+4+5       |       `perp_basis-28-cash-10-iv` |            0.5000 |             `trend-7-cash-10-iv` |          0.4107 |
| 3+4+5       |            `trend-28-cash-15-iv` |            0.6607 | `lead_breakout-28-cash-10-equal` |          0.7857 |

### Calendar attribution, bear stress and execution delay

| Year | Extended winner return | Extended MaxDD | Alpaca winner return | Alpaca MaxDD |
| ---- | ---------------------: | -------------: | -------------------: | -----------: |
| 2018 |                -3.006% |         5.146% |                    — |            — |
| 2019 |                 1.686% |         4.623% |                    — |            — |
| 2020 |                18.091% |         2.257% |                    — |            — |
| 2021 |                 6.777% |         1.309% |                    — |            — |
| 2022 |                -3.083% |         4.416% |               0.364% |       0.989% |
| 2023 |                15.558% |         2.997% |               0.657% |       0.824% |

Realized 25 bp path inside the registered 2022 event windows (return / local MaxDD):

| Tape / trial                                      | Terra (May 7–16) |   FTX (Nov 6–15) |
| ------------------------------------------------- | ---------------: | ---------------: |
| Extended Binance: `cmom-28-cash-10-equal`         | -0.000% / 0.000% | -1.930% / 2.337% |
| Exact Alpaca: `lead_breakout-28-cash-10-equal`    | -0.000% / 0.000% | -0.792% / 0.817% |
| Matched Binance: `lead_breakout-28-cash-10-equal` | -0.000% / 0.000% | -0.804% / 0.830% |

25 bp sensitivity by replayed portfolio (Sharpe / MaxDD):

| Tape / trial                                      | One extra execution day |             ex-BTC |             ex-SOL |
| ------------------------------------------------- | ----------------------: | -----------------: | -----------------: |
| Extended Binance: `cmom-28-cash-10-equal`         |      +1.126449 / 5.711% | +0.858391 / 5.883% | +1.099757 / 5.730% |
| Exact Alpaca: `lead_breakout-28-cash-10-equal`    |      +0.479317 / 1.129% | +0.823382 / 0.840% | +1.106042 / 0.948% |
| Matched Binance: `lead_breakout-28-cash-10-equal` |      +0.899317 / 1.138% | +1.159124 / 0.988% | +0.860887 / 0.918% |

### Listing-date and input coverage

| Symbol | First Binance spot day | First exact Alpaca day | Binance funding days | Perp basis days | Dated basis days |
| ------ | ---------------------: | ---------------------: | -------------------: | --------------: | ---------------: |
| BTC    |             2017-10-01 |             2022-01-01 |                 1459 |            1442 |             1293 |
| ETH    |             2017-10-01 |             2022-01-01 |                 1459 |            1456 |             1250 |
| SOL    |             2020-08-12 |             2022-01-01 |                 1200 |            1195 |                0 |
| AVAX   |             2020-09-23 |             2022-01-01 |                 1193 |            1176 |                0 |
| LINK   |             2019-01-17 |             2022-01-01 |                 1442 |            1434 |                0 |
| LTC    |             2017-12-14 |             2022-01-01 |                 1450 |            1448 |                0 |
| BCH    |             2019-11-29 |                      — |                 1459 |            1456 |                0 |
| UNI    |             2020-09-18 |             2022-01-01 |                 1198 |            1190 |                0 |
| DOGE   |             2019-07-06 |             2022-01-01 |                 1267 |            1265 |                0 |
| AAVE   |             2020-10-16 |             2022-01-01 |                 1169 |            1167 |                0 |
| XRP    |             2018-05-05 |                      — |                 1453 |            1446 |                0 |

## Sealed evaluation

**Not opened; `sealed_holdout.status = "untouched"`, `looks_consumed = 0`.** No config was frozen,
no Galactic sealed replay was invoked, and no data from 2024-01-02 through 2026-11-25 was admitted to Colab.
Had exactly one admissible candidate cleared development, the local-only gate would have required its
frozen configuration SHA-256, SR ≥1.10 / ≥1.00 at 15 / 25 bp, both |ρ| <0.20 and strictly positive
marginal Sharpe lift over the 50/50 Frozen B0 + Macro V3 combination. The supplied combination references
(+1.924 at 5 bp / +1.471 at 10 bp) are not recalculated here. No holdout standalone or marginal lift is estimated.

## Reproduce

From the registered source using the existing read-only evidence identity:

```sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd services/bayn && bun research/scripts/alpha14-inputs.ts dev "$work/alpaca-dev.json.gz")
uv run --directory services/bayn/research --extra dev python -m bayn_research.models.crypto_risk_factors \
  pack-dev "$work/alpaca-dev.json.gz" "$work/dev.npz"
```

For an authorized L4, run `python -m bayn_research.models.crypto_risk_factors develop dev.npz result.json --device cuda`
after verifying the dev-only payload and source; remove the owned runtime after evidence capture. The same
command with `--device cpu` is a diagnostic, not CUDA evidence. Re-fetching public archives can change inputs;
compare the reported manifest before comparing results.

## Complete net Sharpe surface by trial

An em dash marks a degenerate no-risk Sharpe, not a measured zero.

<details>
<summary>Extended Binance — all 55 trials</summary>

| Trial                             |      5 bp |     10 bp | **15 bp** | **25 bp** |     35 bp |
| --------------------------------- | --------: | --------: | --------: | --------: | --------: |
| `cmom-7-cash-10-iv`               | +0.989112 | +0.939220 | +0.889314 | +0.789461 | +0.689565 |
| `cmom-7-hedged-10-iv`             | +0.162517 | +0.000822 | -0.160862 | -0.484024 | -0.806611 |
| `cmom-14-cash-10-iv`              | +1.093019 | +1.054853 | +1.016671 | +0.940267 | +0.863813 |
| `cmom-14-hedged-10-iv`            | +0.303862 | +0.182801 | +0.061736 | -0.180325 | -0.422157 |
| `cmom-21-cash-10-iv`              | +1.004536 | +0.970616 | +0.936739 | +0.868958 | +0.801144 |
| `cmom-21-hedged-10-iv`            | +0.048201 | -0.058909 | -0.165989 | -0.379993 | -0.593682 |
| `cmom-28-cash-10-iv`              | +1.289168 | +1.259363 | +1.229542 | +1.169853 | +1.110106 |
| `cmom-28-hedged-10-iv`            | +0.306569 | +0.213874 | +0.121136 | -0.064424 | -0.250011 |
| `cmom-60-cash-10-iv`              | +0.959378 | +0.936688 | +0.913986 | +0.868549 | +0.823070 |
| `cmom-60-hedged-10-iv`            | +0.230982 | +0.160337 | +0.089708 | -0.051472 | -0.192500 |
| `liquidity-7-cash-10-iv`          | +0.950090 | +0.898701 | +0.847292 | +0.744421 | +0.641488 |
| `liquidity-7-hedged-10-iv`        | +0.030629 | -0.127613 | -0.285845 | -0.602116 | -0.917854 |
| `liquidity-14-cash-10-iv`         | +1.113935 | +1.074272 | +1.034594 | +0.955195 | +0.875743 |
| `liquidity-14-hedged-10-iv`       | +0.358890 | +0.228784 | +0.098636 | -0.161688 | -0.421884 |
| `liquidity-21-cash-10-iv`         | +0.975879 | +0.940645 | +0.904357 | +0.831746 | +0.759093 |
| `liquidity-21-hedged-10-iv`       | +0.112563 | -0.013949 | -0.140490 | -0.393567 | -0.646476 |
| `liquidity-28-cash-10-iv`         | +1.241640 | +1.207988 | +1.174320 | +1.106937 | +1.039497 |
| `liquidity-28-hedged-10-iv`       | +0.577041 | +0.463648 | +0.350142 | +0.122871 | -0.104618 |
| `liquidity-60-cash-10-iv`         | +0.905398 | +0.875682 | +0.845951 | +0.786446 | +0.726885 |
| `liquidity-60-hedged-10-iv`       | +0.441041 | +0.338546 | +0.236021 | +0.030948 | -0.173509 |
| `trend-7-cash-10-iv`              | +1.083246 | +1.036522 | +0.989775 | +0.896217 | +0.802582 |
| `trend-7-hedged-10-iv`            | +0.355486 | +0.193419 | +0.031340 | -0.292664 | -0.616145 |
| `trend-14-cash-10-iv`             | +1.187556 | +1.149195 | +1.110815 | +1.033999 | +0.957117 |
| `trend-14-hedged-10-iv`           | +0.533815 | +0.408393 | +0.282884 | +0.031704 | -0.219533 |
| `trend-21-cash-10-iv`             | +0.926294 | +0.888836 | +0.851365 | +0.776384 | +0.703452 |
| `trend-21-hedged-10-iv`           | +0.402382 | +0.288438 | +0.174464 | -0.053487 | -0.281311 |
| `trend-28-cash-10-iv`             | +1.142685 | +1.110497 | +1.078288 | +1.013809 | +0.949256 |
| `trend-28-hedged-10-iv`           | +0.152423 | +0.048895 | -0.054633 | -0.261623 | -0.468414 |
| `trend-60-cash-10-iv`             | +0.868924 | +0.842660 | +0.816383 | +0.763789 | +0.711143 |
| `trend-60-hedged-10-iv`           | +0.103345 | +0.022243 | -0.058826 | -0.220828 | -0.382580 |
| `trend-28-cash-15-iv`             | +1.149400 | +1.121011 | +1.092973 | +1.036161 | +0.979305 |
| `trend-28-hedged-15-iv`           | +0.126381 | +0.044579 | -0.037216 | -0.200756 | -0.364184 |
| `funding_carry-28-cash-10-iv`     | +0.833034 | +0.803700 | +0.764831 | +0.706044 | +0.647234 |
| `funding_carry-28-hedged-10-iv`   | -0.534315 | -0.634793 | -0.735164 | -0.935505 | -1.135191 |
| `perp_basis-28-cash-10-iv`        | +1.139899 | +1.107409 | +1.069323 | +1.004264 | +0.939157 |
| `perp_basis-28-hedged-10-iv`      | -0.140605 | -0.256165 | -0.371691 | -0.602541 | -0.832961 |
| `lead-28-cash-10-iv`              | +1.143391 | +1.082303 | +1.021152 | +0.898679 | +0.775999 |
| `lead-28-hedged-10-iv`            | +0.509762 | +0.251847 | -0.006284 | -0.522240 | -1.036212 |
| `funding_filter-28-cash-10-iv`    | +0.926477 | +0.890704 | +0.854908 | +0.783255 | +0.711527 |
| `term_filter-28-cash-10-iv`       | +1.019441 | +0.982224 | +0.944981 | +0.870417 | +0.795760 |
| `funding_term-28-cash-10-iv`      | +0.951523 | +0.915547 | +0.879547 | +0.807479 | +0.735327 |
| `spot_proxy-28-cash-10-iv`        | +0.977791 | +0.941418 | +0.905023 | +0.832172 | +0.759244 |
| `lead_asia-28-cash-10-iv`         | +0.581394 | +0.518355 | +0.455286 | +0.329075 | +0.202791 |
| `lead_eu-28-cash-10-iv`           | +0.858526 | +0.803062 | +0.747562 | +0.636468 | +0.525266 |
| `lead_us-28-cash-10-iv`           | +1.041838 | +0.986427 | +0.930971 | +0.819937 | +0.708758 |
| `breakout-28-cash-10-iv`          | +1.300954 | +1.263864 | +1.226717 | +1.152260 | +1.077594 |
| `lead_breakout-28-cash-10-iv`     | +0.767809 | +0.740874 | +0.713902 | +0.659848 | +0.605660 |
| `cmom-28-cash-10-equal`           | +1.313017 | +1.284711 | +1.251552 | +1.194892 | +1.138175 |
| `liquidity-28-cash-10-equal`      | +1.269209 | +1.237119 | +1.205014 | +1.140760 | +1.076452 |
| `trend-28-cash-10-equal`          | +1.209680 | +1.178924 | +1.148146 | +1.086529 | +1.024833 |
| `funding_filter-28-cash-10-equal` | +0.959428 | +0.925617 | +0.891783 | +0.824049 | +0.756529 |
| `funding_carry-28-cash-10-equal`  | +0.785238 | +0.756974 | +0.728705 | +0.672153 | +0.615586 |
| `perp_basis-28-cash-10-equal`     | +1.016964 | +0.984214 | +0.951450 | +0.885879 | +0.820259 |
| `lead-28-cash-10-equal`           | +1.123623 | +1.063276 | +1.002869 | +0.881886 | +0.760703 |
| `lead_breakout-28-cash-10-equal`  | +0.754626 | +0.729537 | +0.704417 | +0.654082 | +0.603631 |

</details>

<details>
<summary>Exact Alpaca — all 55 trials</summary>

| Trial                             |      5 bp |     10 bp | **15 bp** | **25 bp** |     35 bp |
| --------------------------------- | --------: | --------: | --------: | --------: | --------: |
| `cmom-7-cash-10-iv`               | -0.048544 | -0.103715 | -0.158877 | -0.269168 | -0.379402 |
| `cmom-7-hedged-10-iv`             | -1.352792 | -1.527610 | -1.702407 | -2.051827 | -2.400828 |
| `cmom-14-cash-10-iv`              | -0.323237 | -0.364603 | -0.405957 | -0.488631 | -0.571251 |
| `cmom-14-hedged-10-iv`            | -0.615665 | -0.760138 | -0.904605 | -1.193442 | -1.482027 |
| `cmom-21-cash-10-iv`              | -0.513750 | -0.551796 | -0.589839 | -0.665912 | -0.741961 |
| `cmom-21-hedged-10-iv`            | -1.246022 | -1.365246 | -1.484481 | -1.722933 | -1.961278 |
| `cmom-28-cash-10-iv`              | -0.202861 | -0.241400 | -0.279945 | -0.357047 | -0.434158 |
| `cmom-28-hedged-10-iv`            | -0.622415 | -0.732286 | -0.842197 | -1.062091 | -1.282006 |
| `cmom-60-cash-10-iv`              | -0.463944 | -0.488638 | -0.513332 | -0.562719 | -0.612102 |
| `cmom-60-hedged-10-iv`            | -1.742594 | -1.823185 | -1.903719 | -2.064594 | -2.225168 |
| `liquidity-7-cash-10-iv`          | -0.217721 | -0.274738 | -0.331730 | -0.445633 | -0.559415 |
| `liquidity-7-hedged-10-iv`        | -1.101147 | -1.277142 | -1.453221 | -1.805527 | -2.157850 |
| `liquidity-14-cash-10-iv`         | -0.391956 | -0.434786 | -0.477600 | -0.563173 | -0.648666 |
| `liquidity-14-hedged-10-iv`       | -0.946091 | -1.092422 | -1.238812 | -1.531692 | -1.824582 |
| `liquidity-21-cash-10-iv`         | -0.409408 | -0.449093 | -0.488764 | -0.568063 | -0.647297 |
| `liquidity-21-hedged-10-iv`       | -1.088025 | -1.215799 | -1.343602 | -1.599238 | -1.854819 |
| `liquidity-28-cash-10-iv`         | -0.309795 | -0.350718 | -0.391636 | -0.473455 | -0.555243 |
| `liquidity-28-hedged-10-iv`       | -1.154228 | -1.276010 | -1.397829 | -1.641529 | -1.885225 |
| `liquidity-60-cash-10-iv`         | -0.483366 | -0.515653 | -0.547926 | -0.612423 | -0.676851 |
| `liquidity-60-hedged-10-iv`       | -1.760244 | -1.878898 | -1.997501 | -2.234504 | -2.471150 |
| `trend-7-cash-10-iv`              | +0.054028 | -0.001015 | -0.056052 | -0.166100 | -0.276101 |
| `trend-7-hedged-10-iv`            | -1.732735 | -1.910411 | -2.088008 | -2.442836 | -2.796970 |
| `trend-14-cash-10-iv`             | -0.287541 | -0.328511 | -0.369470 | -0.451352 | -0.533179 |
| `trend-14-hedged-10-iv`           | -0.491599 | -0.641257 | -0.790954 | -1.090373 | -1.389677 |
| `trend-21-cash-10-iv`             | -0.559016 | -0.598725 | -0.638420 | -0.717769 | -0.797054 |
| `trend-21-hedged-10-iv`           | -1.146978 | -1.283825 | -1.420643 | -1.694114 | -1.967236 |
| `trend-28-cash-10-iv`             | -0.233213 | -0.273813 | -0.314410 | -0.395593 | -0.476752 |
| `trend-28-hedged-10-iv`           | -0.744112 | -0.852973 | -0.961840 | -1.179543 | -1.397136 |
| `trend-60-cash-10-iv`             | -0.381416 | -0.408597 | -0.435773 | -0.490105 | -0.544410 |
| `trend-60-hedged-10-iv`           | -1.508281 | -1.591869 | -1.675422 | -1.842398 | -2.009157 |
| `trend-28-cash-15-iv`             | -0.254887 | -0.288902 | -0.322905 | -0.390876 | -0.458798 |
| `trend-28-hedged-15-iv`           | -0.734416 | -0.825037 | -0.915669 | -1.096944 | -1.278199 |
| `funding_carry-28-cash-10-iv`     | +0.403585 | +0.372115 | +0.340647 | +0.277718 | +0.214801 |
| `funding_carry-28-hedged-10-iv`   | -0.041591 | -0.141207 | -0.240776 | -0.439743 | -0.638432 |
| `perp_basis-28-cash-10-iv`        | -0.028471 | -0.067250 | -0.106015 | -0.183498 | -0.260913 |
| `perp_basis-28-hedged-10-iv`      | -0.068607 | -0.210413 | -0.352232 | -0.635840 | -0.919298 |
| `lead-28-cash-10-iv`              | -0.029035 | -0.091042 | -0.153027 | -0.276923 | -0.400697 |
| `lead-28-hedged-10-iv`            | +0.153252 | -0.205263 | -0.563827 | -1.280279 | -1.994474 |
| `funding_filter-28-cash-10-iv`    | -0.400172 | -0.448811 | -0.497448 | -0.594706 | -0.691931 |
| `term_filter-28-cash-10-iv`       | -0.087556 | -0.134397 | -0.181248 | -0.274969 | -0.368706 |
| `funding_term-28-cash-10-iv`      | -0.291125 | -0.338811 | -0.386499 | -0.481875 | -0.577240 |
| `spot_proxy-28-cash-10-iv`        | -0.369064 | -0.413568 | -0.458061 | -0.547005 | -0.635886 |
| `lead_asia-28-cash-10-iv`         | -0.724075 | -0.786131 | -0.848116 | -0.971862 | -1.095290 |
| `lead_eu-28-cash-10-iv`           | -0.111527 | -0.161911 | -0.212267 | -0.312890 | -0.413383 |
| `lead_us-28-cash-10-iv`           | +0.139322 | +0.082546 | +0.025772 | -0.087757 | -0.201244 |
| `breakout-28-cash-10-iv`          | -0.020674 | -0.067161 | -0.113642 | -0.206570 | -0.299429 |
| `lead_breakout-28-cash-10-iv`     | +0.457808 | +0.429907 | +0.401971 | +0.346003 | +0.289917 |
| `cmom-28-cash-10-equal`           | -0.097707 | -0.134205 | -0.170713 | -0.244069 | -0.317189 |
| `liquidity-28-cash-10-equal`      | -0.168096 | -0.206888 | -0.245681 | -0.323468 | -0.401169 |
| `trend-28-cash-10-equal`          | -0.241300 | -0.281229 | -0.321161 | -0.401030 | -0.480896 |
| `funding_filter-28-cash-10-equal` | -0.371969 | -0.419034 | -0.466106 | -0.560260 | -0.654418 |
| `funding_carry-28-cash-10-equal`  | +0.410391 | +0.379906 | +0.349426 | +0.288485 | +0.227570 |
| `perp_basis-28-cash-10-equal`     | +0.003710 | -0.033672 | -0.071044 | -0.145755 | -0.220416 |
| `lead-28-cash-10-equal`           | -0.046241 | -0.105896 | -0.165532 | -0.284733 | -0.403822 |
| `lead_breakout-28-cash-10-equal`  | +0.485990 | +0.459023 | +0.432021 | +0.377919 | +0.323697 |

</details>

<details>
<summary>Matched Binance — all 55 trials</summary>

| Trial                             |      5 bp |     10 bp | **15 bp** | **25 bp** |     35 bp |
| --------------------------------- | --------: | --------: | --------: | --------: | --------: |
| `cmom-7-cash-10-iv`               | +0.447512 | +0.379372 | +0.311229 | +0.174940 | +0.038661 |
| `cmom-7-hedged-10-iv`             | +0.465426 | +0.254117 | +0.042827 | -0.379622 | -0.801763 |
| `cmom-14-cash-10-iv`              | +0.769406 | +0.722679 | +0.675947 | +0.582473 | +0.488991 |
| `cmom-14-hedged-10-iv`            | +0.749055 | +0.595288 | +0.441520 | +0.134018 | -0.173375 |
| `cmom-21-cash-10-iv`              | +0.920997 | +0.881412 | +0.841816 | +0.762597 | +0.683345 |
| `cmom-21-hedged-10-iv`            | +0.583950 | +0.452737 | +0.321471 | +0.058810 | -0.203965 |
| `cmom-28-cash-10-iv`              | +0.985154 | +0.948563 | +0.911964 | +0.838744 | +0.765500 |
| `cmom-28-hedged-10-iv`            | +0.741985 | +0.629255 | +0.516473 | +0.290782 | +0.064967 |
| `cmom-60-cash-10-iv`              | +0.486490 | +0.457148 | +0.427802 | +0.369102 | +0.310394 |
| `cmom-60-hedged-10-iv`            | +0.256521 | +0.153814 | +0.051112 | -0.154245 | -0.359491 |
| `liquidity-7-cash-10-iv`          | +0.434355 | +0.364308 | +0.294257 | +0.154155 | +0.014063 |
| `liquidity-7-hedged-10-iv`        | +0.466312 | +0.250486 | +0.034655 | -0.396948 | -0.828336 |
| `liquidity-14-cash-10-iv`         | +0.740571 | +0.690103 | +0.639627 | +0.538652 | +0.437653 |
| `liquidity-14-hedged-10-iv`       | +1.055296 | +0.880934 | +0.706504 | +0.357490 | +0.008359 |
| `liquidity-21-cash-10-iv`         | +0.867189 | +0.823698 | +0.780183 | +0.693084 | +0.605899 |
| `liquidity-21-hedged-10-iv`       | +0.911681 | +0.759321 | +0.606850 | +0.301617 | -0.003932 |
| `liquidity-28-cash-10-iv`         | +0.778022 | +0.732720 | +0.687405 | +0.596739 | +0.506030 |
| `liquidity-28-hedged-10-iv`       | +1.139734 | +0.990380 | +0.840911 | +0.541669 | +0.242101 |
| `liquidity-60-cash-10-iv`         | +0.384375 | +0.344376 | +0.304382 | +0.224410 | +0.144467 |
| `liquidity-60-hedged-10-iv`       | +0.840198 | +0.685422 | +0.530540 | +0.220515 | -0.089767 |
| `trend-7-cash-10-iv`              | +0.613914 | +0.544977 | +0.476026 | +0.338091 | +0.200124 |
| `trend-7-hedged-10-iv`            | +0.109935 | -0.118241 | -0.346339 | -0.802190 | -1.257394 |
| `trend-14-cash-10-iv`             | +0.716456 | +0.666142 | +0.615822 | +0.515168 | +0.414500 |
| `trend-14-hedged-10-iv`           | +0.515678 | +0.358231 | +0.200763 | -0.114186 | -0.429076 |
| `trend-21-cash-10-iv`             | +0.664510 | +0.618206 | +0.571887 | +0.479211 | +0.390814 |
| `trend-21-hedged-10-iv`           | +0.367181 | +0.230755 | +0.094338 | -0.178430 | -0.451050 |
| `trend-28-cash-10-iv`             | +0.631340 | +0.587494 | +0.543639 | +0.455902 | +0.368137 |
| `trend-28-hedged-10-iv`           | +0.019412 | -0.098417 | -0.216264 | -0.452549 | -0.688254 |
| `trend-60-cash-10-iv`             | +0.632076 | +0.605138 | +0.578194 | +0.524288 | +0.470361 |
| `trend-60-hedged-10-iv`           | +0.517848 | +0.414538 | +0.311223 | +0.104605 | -0.101947 |
| `trend-28-cash-15-iv`             | +0.585902 | +0.548254 | +0.510603 | +0.435290 | +0.359967 |
| `trend-28-hedged-15-iv`           | +0.162685 | +0.068674 | -0.025329 | -0.213301 | -0.401210 |
| `funding_carry-28-cash-10-iv`     | +0.558763 | +0.514894 | +0.471020 | +0.383265 | +0.295504 |
| `funding_carry-28-hedged-10-iv`   | -0.177869 | -0.325162 | -0.472425 | -0.766816 | -1.060957 |
| `perp_basis-28-cash-10-iv`        | +0.652660 | +0.605206 | +0.557748 | +0.462823 | +0.367893 |
| `perp_basis-28-hedged-10-iv`      | +0.488653 | +0.313395 | +0.138078 | -0.212675 | -0.563505 |
| `lead-28-cash-10-iv`              | +0.926781 | +0.856471 | +0.786127 | +0.645347 | +0.504464 |
| `lead-28-hedged-10-iv`            | +0.741777 | +0.334089 | -0.073651 | -0.888776 | -1.702584 |
| `funding_filter-28-cash-10-iv`    | +0.346247 | +0.294506 | +0.242748 | +0.139189 | +0.035582 |
| `term_filter-28-cash-10-iv`       | +0.630657 | +0.575904 | +0.521123 | +0.411481 | +0.301748 |
| `funding_term-28-cash-10-iv`      | +0.430918 | +0.378109 | +0.325272 | +0.219526 | +0.113692 |
| `spot_proxy-28-cash-10-iv`        | +0.462765 | +0.412787 | +0.362804 | +0.262825 | +0.162839 |
| `lead_asia-28-cash-10-iv`         | +0.141161 | +0.068608 | -0.003942 | -0.149019 | -0.294044 |
| `lead_eu-28-cash-10-iv`           | +0.348318 | +0.283111 | +0.217899 | +0.087469 | -0.042954 |
| `lead_us-28-cash-10-iv`           | +1.029607 | +0.966649 | +0.903655 | +0.777571 | +0.651373 |
| `breakout-28-cash-10-iv`          | +0.934987 | +0.876486 | +0.817925 | +0.700638 | +0.583157 |
| `lead_breakout-28-cash-10-iv`     | +1.131617 | +1.089452 | +1.047190 | +0.962388 | +0.877235 |
| `cmom-28-cash-10-equal`           | +1.069788 | +1.034543 | +0.986474 | +0.916014 | +0.845521 |
| `liquidity-28-cash-10-equal`      | +0.883429 | +0.839545 | +0.795648 | +0.707817 | +0.616637 |
| `trend-28-cash-10-equal`          | +0.835839 | +0.793118 | +0.750385 | +0.664893 | +0.579369 |
| `funding_filter-28-cash-10-equal` | +0.504299 | +0.453791 | +0.403265 | +0.302164 | +0.201009 |
| `funding_carry-28-cash-10-equal`  | +0.609725 | +0.567314 | +0.524898 | +0.440053 | +0.355194 |
| `perp_basis-28-cash-10-equal`     | +0.677329 | +0.629137 | +0.580940 | +0.484531 | +0.388111 |
| `lead-28-cash-10-equal`           | +0.989710 | +0.920479 | +0.851211 | +0.712578 | +0.573831 |
| `lead_breakout-28-cash-10-equal`  | +1.142877 | +1.101472 | +1.059971 | +0.976696 | +0.893073 |

</details>
