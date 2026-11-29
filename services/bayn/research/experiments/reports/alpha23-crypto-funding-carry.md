# ALPHA-23: Crypto funding signals and volatility-managed momentum

**Verdict: NO_PROMOTION.** The registered development grid ran as a local CPU diagnostic. Colab did not
provision an NVIDIA L4, so there is no GPU development result. The best extended Binance trial reached
**+1.5745 / +1.5192** Sharpe at 15 / 25 bp per side, but grid PBO was **0.65**. The strongest trial on
exact Alpaca USD marks reached **+0.5471 / +0.4860**, with PBO **0.70**. No configuration cleared
development on both tapes. The sealed holdout stayed untouched (**0 looks**).

## Motivation and registered design

[ALPHA-21](alpha21-crypto-factors-funding-carry.md) found **+1.2516 / +1.1949** at 15 / 25 bp with
`cmom-28-cash-10-equal` on extended Binance, but only 13/20 splits met its fee-tier floors and PBO was 0.35.
The same configuration earned **−0.2441** at 25 bp on exact Alpaca. ALPHA-23 asks whether settled funding
improves spot selection and whether a volatility overlay and a rebalance band improve net momentum on both tapes.

- [He, Manela, Ross & von Wachter (2023 working paper)](https://arxiv.org/abs/2212.06888v4) motivate the use
  of settled funding as a leverage and crowding signal. It is not a published journal result; the
  [authors list it as a working paper](https://asaf.manela.org/papers/#fundamentals-of-perpetual-futures).
  These tests do not hold perpetuals, collect funding, earn a cash yield, or pay short borrow.
- [Liu, Tsyvinski & Wu (2022, _Journal of Finance_)](https://doi.org/10.1111/jofi.13119) motivate
  ranking relative crypto momentum. ALPHA-23 tests a long-only version with cash, not their long-short factor.
- [Moreira & Muir (2017, _Journal of Finance_)](https://doi.org/10.1111/jofi.12513) motivate reducing risk
  when recent variance is high. The daily overlay multiplies gross exposure by
  `min(1, 0.60² / annualized_BTC_ETH_variance)`. It uses the mean squared daily return of equal-weight
  BTC/ETH over the last 30 completed days and never leverages above one. An equal-weight seed holds up to
  two coins; the 10% or 15% standalone-risk cap scales the seed by the weighted individual trailing volatilities.
  Neither control is a bound on realized risk.

The [pre-registration commit](https://github.com/proompteng/lab/commit/5b3ef5280537772c41fc128ff7be801269779546)
fixed sixteen rules before scoring. Each rule ran on all three tapes (48 trial/tape evaluations; fees are
independent execution paths, not selection trials). Families A and B use 10% standalone risk and the 1.5% band.

- **A: Funding-conditioned momentum (4 rules).** Rank positive 28-day momentum only when BTC/ETH
  28-day momentum is positive. For each pick, compare the 7-day or 14-day mean funding to its trailing
  90-observation 90th percentile, excluding the current reading. A strictly higher reading moves the
  pick's full or half weight to cash. An unavailable funding window or threshold moves its entire weight to cash.
- **B: Low funding with positive trend (4 rules).** Buy the lowest 7-day or 14-day mean funding subject
  to positive 28-day spot momentum. Compare strictly negative funding with a bottom-tercile
  cross-sectional screen. Use cash when mean BTC/ETH funding exceeds its own trailing decile threshold
  or lacks a complete window.
- **C: Volatility-managed momentum (8 rules).** Keep the BTC/ETH trend and positive 28-day asset screens.
  Compare the 28-day rank with the mean of 14/28/60-day cross-sectional percentile ranks, at 10% and 15%
  standalone risk, with zero or a 1.5%-of-NAV per-asset deadband.

Orders for UTC day `t+1` use closes, NAV, and funding settlements from completed day `t` or earlier.
The next opening mark prices or rejects a **fixed unit quantity**; it never sizes the order. Exits bypass the
deadband. The submitted notional is capped at 90% of the 10× annualized turnover cap to leave room for gaps.
A gap that would breach the realized daily cap cancels the basket. Missing held quotes block rebalances and
carry the last mark. Sells settle before buys; a buy basket that cannot be funded after fees is canceled
rather than resized. Fees apply to buys and sells. The fill proxy is the archived daily open, not a guaranteed
executable quote or an MOC fill.

## Data and development boundary

| Tape             | Scored UTC interval      |  Days | Spot marks and funding                                                                              |
| ---------------- | ------------------------ | ----: | --------------------------------------------------------------------------------------------------- |
| Extended Binance | 2018-01-01 to 2023-12-29 | 2,189 | Eleven USDT pairs, price warm-up from 2017-10-01; Binance USD-M funding                             |
| Exact Alpaca USD | 2022-01-01 to 2023-12-29 |   728 | Digest-verified Alpaca marks; same Binance USD-M funding for the corresponding base asset           |
| Matched Binance  | 2022-01-01 to 2023-12-29 |   728 | Binance spot with the same declared Alpaca roster, same cold start and same funding as exact Alpaca |

The Alpaca roster is `BTC/USD`, `ETH/USD`, `SOL/USD`, `AVAX/USD`, `LINK/USD`, `LTC/USD`,
`UNI/USD`, `DOGE/USD`, `AAVE/USD`, and `XRP/USD`. The exact archive has no usable XRP bars in
this interval and only 550/728 SOL days. Those gaps stay unavailable. The other eight Alpaca pairs
have 728/728 spot days. BCH is Binance-only in this study. The matched tape controls the declared
roster and calendar, not quote availability or differences between USD and USDT. The universe is
retrospective, and the listing and missing-data rules do not correct survivorship. This is a spot research
universe, not a statement of current account eligibility. Bayn's production entry scope remains equity-only.

[Binance Vision](https://github.com/binance/binance-public-data/blob/master/README.md) supplied monthly ZIPs of
daily spot bars and settled USD-M perpetual funding without API keys. There were 615 spot and 489 funding
HTTP 200 files (1,605,782 compressed bytes) and 210 spot and 83 funding 404s. Spot bars require a complete UTC
day. A funding day requires distinct 8-hour settlements at UTC 00:00, 08:00, and 16:00, with less than 60
seconds of posting delay per slot. The loader rejects duplicate slots and excludes days with off-schedule
records (101 records on 10 symbol-days). Missing rates are never treated as zero. BTC and ETH first have
admissible funding on 2020-01-01 (1,459 complete days each). A/B can stay in cash for an extended period before
funding windows mature. Raw December 30 and 31 records were seen only as timestamps by the local archive reader:
22 spot and 66 funding records were excluded before parsing values.

The existing [ALPHA-14 dev preparer](../../scripts/alpha14-inputs.ts) verified the pinned Alpaca archive and
rebuilt the Frozen B0 and Macro V3 returns on verified session dates at 5 bp per side. Only crypto open/close
marks, complete-day funding sums, and the two _aggregate_ benchmark return columns are in the compact development
bundle. The three calendars independently end on **2023-12-29**. No data was uploaded to Colab.

Auto Ontology listed the Bayn catalog and mapped the `Daily Execution Fill Slippage` glossary term. Its
experiment metadata query found no mapped `public.research_experiments` relation. This report cites the
checked-in ALPHA-21 evidence. Fee tiers are scenarios, not inferred live fill costs. No catalog change was applied.

## Development scoring

Six consecutive calendar groups, three test groups, all 20 combinations. Purge 20 days before and embargo
5 days after each contiguous test block for train-side selection. Signals are fixed rules. Portfolio state,
including cash and listing masks, replays chronologically across fold boundaries. Grid PBO uses 25 bp train
winners and their relative test ranks. DSR uses the full 16-rule dispersion on each tape and does not adjust for
serial dependence or prior studies. Standalone crypto Sharpe annualizes over 365 days.

The same configuration must have all 20 splits rankable, PBO < 0.25, and at least 16/20 splits positive at both
fees on extended Binance and exact Alpaca. Retaining ALPHA-21's split floors also requires 16/20 splits at
Sharpe ≥ 1.00 / 0.85 at 15 / 25 bp. Full-sample floors are **1.15 / 1.00**, with positive DSR, absolute
correlations below 0.20 at 25 bp against both baselines, and 2022 drawdown below 20%. A fixed 90/10 mix of the
50/50 baseline and the candidate must improve paired Sharpe at both costs. The common calendar compounds crypto
returns through the last midnight **before** each XNYS close, so weekends and holidays are included without a
same-civil-date future crypto close. The +1.924 live benchmark at 5 bp is a separate reference from the sealed
period. We did not rescore it or compare a standalone development Sharpe directly with it.

## Local CPU diagnostic

| Tape and highest 25 bp trial        | SR 5 bp | SR 15 bp | SR 25 bp |  PBO | Positive / floor splits |    DSR | ρ B0 / ρ Macro V3 | Turnover/yr | Paired 25 bp lift |
| ----------------------------------- | ------: | -------: | -------: | ---: | ----------------------: | -----: | ----------------: | ----------: | ----------------: |
| Extended: `c-28d-risk10-band15`     | +1.6297 |  +1.5745 |  +1.5192 | 0.65 |           19/20 · 16/20 | 0.9621 | −0.0484 / +0.0214 |      2.731× |           +0.1620 |
| Exact Alpaca: `c-28d-risk15-band15` | +0.6082 |  +0.5471 |  +0.4860 | 0.70 |           10/20 · 10/20 | 0.2844 | −0.0367 / −0.0440 |      4.314× |           +0.0651 |
| Matched Binance: `b-14d-negative`   | +1.1266 |  +1.0935 |  +1.0603 | 0.55 |           16/20 · 10/20 | 0.7317 | −0.1605 / −0.0270 |      1.141× |           +0.0784 |

The paired 5 bp benchmark Sharpe was **0.6583** on 1,508 XNYS pairs and **0.8618** on 500 overlap pairs.
All twenty splits ranked on all tapes. No tape cleared PBO.

- **Funding-conditioned momentum (A):** `a-14d-half` led this family at 25 bp on all three tapes, with
  **+1.4424 / +0.1777 / +0.7261** on extended, exact, and matched data. The 14-day cash haircut returned
  **+1.3825 / −0.0470 / +0.3867**. The stronger public figures did not carry over to exact Alpaca marks.
- **Low funding and positive trend (B):** `b-14d-negative` reached **+1.0603** at 25 bp on matched Binance,
  but **−0.6013** on exact Alpaca. The highest B Sharpe on Alpaca was `b-14d-low` at **−0.0478**. All
  four B rules were net-negative at 25 bp there.
- **Deadband (C):** At identical 28-day signal and 10% risk, adding the band reduced turnover on extended
  Binance from **3.308× to 2.731×** and raised 25 bp Sharpe from **+1.4174 to +1.5192**. On exact Alpaca
  it reduced turnover from **4.033× to 3.599×** and raised Sharpe from **+0.3675 to +0.4260**, still below
  the floor. The best blended-horizon trial trailed the best 28-day control on both primary tapes.

The extended winner `c-28d-risk10-band15` scored **+0.9867** on matched Binance and **+0.4260** on exact
Alpaca at 25 bp. A public-only nomination would miss that shortfall. These development comparisons do not
identify which venue or coverage difference caused it.

### Quantity causality

For each tape, the audit checked the entire submitted-order prefix through a day with active orders.
The future shock changes later bars and funding. The same-bar shock changes only the execution day's close
and changes its valuation. Both checks must differ by less than `1e-12` units.

| Tape             | Shock date | Active trial/fee books | Maximum unit delta, future shock | Maximum unit delta, same close |
| ---------------- | ---------- | ---------------------: | -------------------------------: | -----------------------------: |
| Extended Binance | 2021-03-07 |                     15 |                                0 |                              0 |
| Exact Alpaca     | 2023-02-21 |                     45 |                        1.665e-16 |                      1.665e-16 |
| Matched Binance  | 2023-02-28 |                     42 |                        1.943e-16 |                      1.943e-16 |

The [pytest checks](../../tests/test_crypto_funding_carry.py) cover both shocks, opening-gap rejection without
resizing, the settlement lag, fee accounting, stale marks, and each of the three cutoff calendars.
In negative controls, using the execution day's close to size units failed the same-bar assertion by
0.2684 units. Reading the next day's aim early failed the future-shock assertion by 0.0404 units.

## Compute, evidence, and reproduction

Colab listed the standard L4 spec as eligible, but four `create_runtime` attempts returned
`Precondition check failed.` across the default and pinned runtime versions. No session opened.
The final `list_runtimes` was empty, so there was no runtime to delete. The CPU diagnostic is not
L4 evidence. To unblock the registered GPU run, the same provider identity needs a working standard
NVIDIA L4 allocation.

NumPy `2.5.5` produced the diagnostic. Source SHA-256:
`2337191280e5163cc26ecfef8fd5bae59b6de83923b54203e604b1ceadfc9c25`.
Registered grid SHA-256: `ebb9a8ff31f6011d89850acc7e1f32640c5f4e2772fb381ffe26a79730224dbe`.
The content-addressed objects are private; both matched their signed readback hashes and rejected anonymous reads:

- Dev input: `s3://agents-artifacts/bayn-research-experiments/alpha23/d13e7ef12a7d255527047642e1b3576aa84637ad3eb487c976d4f57f54ff5acf.npz`
- Aggregate CPU receipt, all trials and folds: `s3://agents-artifacts/bayn-research-experiments/alpha23/fbaac48aded8085711c9514f8737153d387e1f01d730a76d37e4cffdffed9a29.json.gz`

From the registered commit, use the verified private dev input or rebuild it with the existing archive identity:

```sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd services/bayn && bun research/scripts/alpha14-inputs.ts dev "$work/alpaca-dev.json.gz")
uv run --directory services/bayn/research --extra dev python -m bayn_research.models.crypto_funding_carry \
  pack-dev "$work/alpaca-dev.json.gz" "$work/dev.npz"
sha256sum "$work/dev.npz"
uv run --directory services/bayn/research --extra dev python -m bayn_research.models.crypto_funding_carry \
  develop "$work/dev.npz" "$work/cpu-result.json" --device cpu
```

For the L4 run, transfer only the hash-verified compact dev input and the registered research source to an
authorized Colab runtime with PyTorch. Run
`python -m bayn_research.models.crypto_funding_carry develop dev.npz l4-result.json --device cuda`.
The chronological unit replay runs on the host; both training and test CPCV matrices for every trial and fee use
float64 CUDA matrix products. The command refuses a non-L4 CUDA device. Retain the aggregate receipt, delete the
owned runtime, and confirm its absence. Do not upload the upstream archive or the local equity export.

No sealed score was attempted, and no live benchmark return, freeze file, capital grant, or promotion rule was
changed. `BAYN_RESEARCH_DATABASE_URL` was not configured, so there was no PostgreSQL upsert. The versioned
receipt binds this report; the shared ledger remains unchanged. The ontology delta is a proposal for review.
