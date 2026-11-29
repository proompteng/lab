# ALPHA-20: B0 conditioning, passive execution, and sleeve allocation

**Decision: `NO_PROMOTION`.** The Galactic CPU replay matched both development baselines. None of the 36
conditioning and allocation candidates cleared every development gate. The SIP bars cannot validate
multi-level book events or PASSIVE_NBBO fills. Colab L4 validation is blocked, not replaced by the CPU run.
The 2024-01-02 through 2026-11-25 sealed holdout remains **untouched, 0 looks consumed**. There is no
change to Bayn orders, positions, account funding, or production code.

## Inputs and registered baseline parity

- Development is 2016-01-04 through 2023-12-29: 2,012 official sessions, 62 symbols, 8,641,719 physical
  bar rows, and 7,829,805 admitted RTH bars. The compressed SIP SHA-256 is
  `b077755a745238dad9e64234e9ca4cde63b08808aeb9fef4cf74210af349b141`. The loader checks the
  complete object but reads only the registered 174,597,176-byte gzip member. It uses `gzip.open`
  line by line, writes float32 arrays in memory, and never writes decompressed rows to disk.
- The [B0 replay](../../../tools/noise-area-study-replay.ts) remains the source of trade sides, whole
  shares, entry and exit prices, the timed exit, and the 0.21 bp sale fee. Only the QQQ and SMH rows
  go to that replay over a local pipe without float32 rounding. The per-session P&L reconstructed
  from those legs agrees within $0.000000001 at all five cost tiers. The frozen 2 and 5 bp USD totals
  match to the cent: training $33,107.45 and $14,806.00, validation $29,982.77 and $23,345.90.
  No entry or exit price was unresolved. One missing bar during a held leg did not remove its exit mark.
- [Cash V3](../../../tools/multi-account-daily-sleeves/walk-forward-v3.ts) runs the registered F4 targets,
  whole-share cash model, and T+1 reinvestment on the two authenticated daily archives. The daily objects
  contain mixed years. The bridge checks their hashes and rejects post-cutoff rows before parsing their
  prices. It does not request the sealed intraday or recent calendar objects.
- All results use B0 round-trip bps and Macro V3 one-way bps, as in the registered baseline. B0 costs
  apply half the tier to each executable side. Portfolio turnover is the sum of absolute buy and sell
  notional divided by sleeve opening capital for B0 and prior equity for Macro V3, annualized at 252
  sessions. The historical 50/50 benchmark is the arithmetic daily blend, with no separate sleeve-transfer
  charge. Dynamic and unequal-weight comparisons pay a two-sided transfer cost at the stated one-way tier.

| Baseline       | Sharpe at 2 bp |     5 bp |     10 bp |     15 bp |     25 bp | 5 bp CAGR | 5 bp MaxDD | 5 bp annual turnover |
| -------------- | -------------: | -------: | --------: | --------: | --------: | --------: | ---------: | -------------------: |
| B0             |       0.962845 | 0.583651 | -0.052337 | -0.690601 | -1.961173 |     4.54% |     10.55% |              208.23x |
| Macro V3       |       1.085707 | 1.068713 |  1.046320 |  1.023271 |  0.971021 |     5.00% |      9.09% |                2.21x |
| 50/50 combined |       1.389215 | 1.047819 |  0.478552 | -0.092497 | -1.231938 |     4.89% |      4.78% |              105.22x |

## Locked development comparisons

The grid in [the study module](../../src/bayn_research/models/b0_intraday_lps_execution.py) specifies 18 size
overlays and 18 allocators. Each policy generates one chronological path without fitted weights or test-fold
labels. Purged combinatorial cross-validation splits six contiguous groups, testing three at a time. It
ranks policies on the remaining dates after a 20-session purge and five-session embargo. Each policy is also
scored on all 20 test sets. The folds overlap and are not 20 independent observations.

The selection statistic is the paired portfolio Sharpe difference. Probability of backtest overfitting
(PBO) compares the train winner's rank on the test set within its family and across both families. The
deflated Sharpe ratio (DSR) uses daily candidate-minus-control returns and all 36 trials. It does not give
a candidate statistical credit for Macro V3's existing Sharpe. These statistics follow the repository's
[PBO and DSR implementation](../../src/bayn_research/validation/cpcv.py), with the usual DSR assumptions about
serial dependence. The reported lead per family maximizes the smaller of its 5 and 10 bp paired lifts.

Both cost tiers must clear the same route: at least +0.15 paired Sharpe or at least +0.25 standalone B0
Sharpe, with non-worse MaxDD and turnover. Also required: PBO below 0.25, DSR above 0.50, at least
16 jointly positive splits (all 20 for 20A), and five jointly positive non-2020 years. Aggregate lifts must
stay positive without 2020 and without March 2020. Track 20A must improve both B0 and the paired portfolio
without raising either risk measure.

## Track 20A: Only discount existing RTH entries

[ALPHA-16](alpha16-intraday-signatures-graph.md) found opposite signs for overnight and intraday returns.
This test uses the [Lou, Polk & Skouras](https://doi.org/10.1016/j.jfineco.2019.03.011) and
[Hendershott, Livdan & Rösch](https://doi.org/10.1016/j.jfineco.2020.06.006) mechanism as a haircut on
the existing intraday side, not a new close-to-close book.

At the first eligible checkpoint (10:00 ET), the size rule has the following evidence:

1. **Clientele.** A 60- or 126-session mean log overnight-minus-intraday return, scaled by its trailing
   volatility and count, through the prior regular close. The rule uses the exact slot-0 open and official
   last slot close. A session with a missing anchor is unavailable. The 46 equities contribute equally
   to breadth after at least 20 names have sufficient history. B0 still trades only QQQ and SMH.
2. **Roughness and Lévy area.** The previous completed session's multiscale return-Hurst and log-volatility
   roughness scores come from the [ALPHA-16 kernels](../../src/bayn_research/kernels/microstructure_ops.py).
   The variance-scaling hypothesis follows [Gatheral, Jaisson & Rosenbaum](https://doi.org/10.1080/14697688.2017.1393551).
   Today's volume-clock Lévy area uses only the first six completed five-minute bars on each path. Volume
   normalization cannot see the final session total. Signed stock breadth is bounded so a single volatile
   name cannot dominate the overlay.
3. **Opening cross-asset state.** SPY, QQQ, and SMH gap versus the prior regular close and signed close
   location inside the opening 30-minute range. The VIX overlay uses the [Cboe daily history](https://www.cboe.com/tradable-products/vix/vix-historical-data)
   opening value versus the previous session close, never today's high, low, or close. It assumes the
   historical opening value was observable by 10:00 ET. There is no intraday VIX high/low or receipt clock
   in this data, so the no-VIX ablation is explicit.

Each of nine signal variants cuts at most 25% or 50% of the original shares, rounds down, and never raises
size, opens another leg, flips sides, or reschedules the exit. Missing overlay evidence leaves the
registered trade unchanged. The registered ETF-only LPS and no-VIX paths separate those inputs from
the breadth and opening-state results.

| Size overlay (50% maximum haircut)        |    B0 lift, 5 / 10 bp | Paired lift, 5 / 10 bp | Jointly positive CPCV splits |
| ----------------------------------------- | --------------------: | ---------------------: | ---------------------------: |
| Opening gap and range                     | +0.011924 / +0.011861 |  +0.014515 / +0.017925 |                        14/20 |
| 126-session clientele plus equity breadth | -0.054263 / -0.025216 |  -0.025265 / +0.005590 |                         5/20 |
| Lagged Hurst                              | -0.018441 / -0.016688 |  +0.002734 / +0.015420 |                        10/20 |
| Opening Lévy area                         | -0.013268 / -0.004872 |  +0.005179 / +0.019978 |                        11/20 |
| Composite with VIX                        | -0.004945 / -0.001562 |  +0.000822 / +0.005946 |                        10/20 |
| Composite without VIX                     | -0.003139 / +0.000096 |  +0.002435 / +0.007297 |                        13/20 |

The lead cut B0 turnover from 208.23x to 204.13x a year and 5 bp B0 MaxDD from 10.55% to
10.26%. Its paired 5 and 10 bp MaxDD was 4.75% and 6.27%, versus 4.78% and 6.31%. Its paired lift
did not meet the minimum in either tier. Family PBO was 0.85 at both tiers. Lead DSR was 0.060565
and 0.211431. Only four of seven non-2020 years improved at both costs. The observed ALPHA-16
tug-of-war does not show useful lift inside these B0 entries.

## Track 20B: Separate quoted depth from bar-based timing

The [production PASSIVE_NBBO policy](../../../src/strategy/execution-model/passive-entry.ts) needs
fresh SIP quotes, five completed minute spread samples, an unchanged adverse price bound, a minimum
dwell, and bounded reanchors. The [ALPHA-5B result](../../../../../docs/bayn/etf-noise-area-activation.md)
was +4.67 bp across **three matched synthetic replay fills**, not observed live savings.

[Cont, Cucuringu & Zhang](https://doi.org/10.1080/14697688.2023.2236159) aggregate signed book
events across levels. Their results are not evidence that an additional cross-asset term improves
contemporaneous impact after observing sufficient own-book depth. [Stoikov's microprice](https://doi.org/10.1080/14697688.2018.1489139)
motivates using the book for near-term price estimates. The shadow rule tests geometrically weighted,
normalized own and peer OFI on at least two book levels. It rejects crossed, out-of-order, late, or
older-than-two-second books at the decision cut. Signed pressure can shorten or extend the escalation
offset within the existing dwell and lease bounds. The opening adjustment decays with elapsed RTH time.
It does not bypass spread checks, widen the collar, price a replacement, or touch exit deadlines.

The dev archive has OHLCV, VWAP, and trade counts, not depths, signed trades, spread snapshots,
queue position, or order outcomes. The checked archive prefix has no dev quote/depth tape. Auto
Ontology was ready, but the account-scoped development matched-markout lookup was not answerable.
There is no authenticated estimate of the incremental live savings or adverse selection of the depth
rule. The offline diagnostics test a different clock:

- Estimate pressure as volume-weighted signed close location over the last 1, 3, and 6 **completed**
  five-minute bars. Use half own pressure and half the SPY/peer ETF average.
- When pressure opposes the B0 side by the cutoff and the latest bar range is at least the opening
  mean range, delay the original next-open reference by one five-minute bar. A price range is not
  an NBBO spread. The five-minute delay is longer than any permitted entry lease.
- Hold the opportunity set, shares, and side fixed. Compare signed price improvement to the common
  arrival mark. Compare negative markout loss using the close of each modeled entry bar. The two
  prices are prints, not passive fills. The same symmetric cost tier on both entries confers no
  incremental benefit. The spread-contraction column is an explicit assumption on delayed legs.

| Signed pressure cutoff | Delay count / 1,649 | Price savings, all / delayed | Delayed adverse loss, before / after | Delayed adverse frequency, before / after | All savings if delayed-leg cost falls 2 bp |
| ---------------------- | ------------------: | ---------------------------: | -----------------------------------: | ----------------------------------------: | -----------------------------------------: |
| 0.10                   |                  24 |     -0.011840 / -0.754125 bp |               5.281616 / 5.648606 bp |                           41.67% / 50.00% |                               +0.019560 bp |
| 0.20                   |                  16 |     +0.039180 / +3.772853 bp |               6.900294 / 6.580437 bp |                           50.00% / 62.50% |                               +0.059950 bp |

Numbers are entry-notional-weighted except counts and frequencies. One decision lacked a complete
pressure observation and left timing unchanged. Every recommended delay had price support. The
0.20 cutoff cuts loss by 0.320 bp among only sixteen delayed legs, while adverse incidence rises.
The all-opportunity sensitivity is under 0.06 bp even with an assumed two-bp cost improvement.
There is no defensible claim of 1–2 bp incremental matched PASSIVE_NBBO savings. Keep this track
out of the promotion gate until a separately authorized replay has synchronized depth, decision
clocks, queue/fill outcomes, and unfilled opportunities.

## Track 20C: Separate lower B0 exposure from timing

The allocator uses realized risk known through the previous close. It tests inverse volatility,
relative inverse variance inspired by [Moreira & Muir](https://doi.org/10.1111/jofi.12513), and a
50/50 blend of equal risk contribution and constrained minimum variance. The two-sleeve equal-risk
solution alone does not depend on correlation. The minimum-variance component shrinks the covariance
off-diagonal by half. It uses the shrinkage principle, not [Ledoit & Wolf's high-dimensional nonlinear
estimator](https://doi.org/10.1214/19-AOS1921).

The grid uses 20, 60, or 126 trailing sessions, a fixed 25–75% exposure band per sleeve, and a
10% or 25% daily move toward the target, following [Gârleanu & Pedersen's partial adjustment](https://doi.org/10.1111/jofi.12080).
Both sleeves remain funded. There is no cash switch. Turnover includes a charge for resetting the
allocation from the previous marked weight after drift, even when the target is unchanged. The
simulation scales the two registered sleeve paths. It is not an executable transfer between
separate broker accounts with settlement and buying-power limits.

| Candidate or diagnostic                         |                 Paired Sharpe, 2 / 5 / 10 / 15 / 25 bp | 5 / 10 bp MaxDD | 5 bp annual turnover |
| ----------------------------------------------- | -----------------------------------------------------: | --------------: | -------------------: |
| 50/50 baseline                                  | 1.389215 / 1.047819 / 0.478552 / -0.092497 / -1.231938 |   4.78% / 6.31% |              105.22x |
| 20A opening gap and range                       | 1.401662 / 1.062334 / 0.496476 / -0.071312 / -1.204767 |   4.75% / 6.27% |              103.17x |
| 20C inverse variance, 20 days, 25% step         |  1.583872 / 1.261273 / 0.724155 / 0.184832 / -0.892378 |   3.94% / 4.26% |               80.90x |
| 20C shrunk covariance, 20 days, 25% step        |  1.547959 / 1.221360 / 0.677701 / 0.132068 / -0.957551 |   4.03% / 4.37% |               82.94x |
| Static one-third B0, transfer-priced diagnostic |  1.468125 / 1.198443 / 0.751915 / 0.304141 / -0.592111 |   5.55% / 5.62% |               71.30x |

The inverse-variance lead lifts paired Sharpe by +0.213455 and +0.245603 at 5 and 10 bp, with 20/20
jointly positive splits and lower drawdown and turnover. It still fails family PBO (0.40 and 0.45),
paired-difference DSR (0.115492 and 0.390275), and the non-2020 year gate (4/7). Pooled PBO across
20A and 20C was 0.15 and 0.05; that does not rescue the unstable choice within 20C. The covariance
lead also fails PBO and DSR, and has only 19/20 jointly positive splits. The fixed heavier Macro V3
diagnostic beats the dynamic lead at 10, 15, and 25 bp. A lower B0 weight captures much of the
benefit without forecasting risk.

### Paired change by calendar year

Each cell is the candidate minus 50/50 Sharpe at 5 and 10 bp, respectively.

| Year                 | 20A opening gap and range | 20C inverse variance | 20C shrunk covariance |
| -------------------- | ------------------------: | -------------------: | --------------------: |
| 2016                 |         +0.0045 / +0.0119 |    +0.5121 / +0.6048 |     +0.5518 / +0.6374 |
| 2017                 |         -0.0385 / -0.0509 |    +0.3971 / +0.4069 |     +0.2844 / +0.2875 |
| 2018                 |         -0.0492 / -0.0498 |    -0.2750 / -0.2276 |     -0.2741 / -0.2384 |
| 2019                 |         +0.0416 / +0.0449 |    +0.4536 / +0.4619 |     +0.4042 / +0.4149 |
| 2020                 |         +0.0072 / +0.0141 |    +0.8284 / +0.8426 |     +0.6994 / +0.7046 |
| 2021                 |         +0.0936 / +0.0945 |    +0.0039 / -0.0560 |     -0.0023 / -0.0574 |
| 2022                 |         +0.0831 / +0.0911 |    -0.3582 / -0.2766 |     -0.3613 / -0.2930 |
| 2023                 |         -0.0405 / -0.0364 |    +0.3689 / +0.4883 |     +0.3135 / +0.4143 |
| Excluding 2020       |         +0.0163 / +0.0189 |    +0.1105 / +0.1438 |     +0.0863 / +0.1135 |
| Excluding March 2020 |         +0.0160 / +0.0190 |    +0.1853 / +0.2206 |     +0.1536 / +0.1812 |

The last two rows omit those returns from the evaluation, without refitting decisions. Removing
March does not erase the allocator's aggregate lift. It also does not fix the losses in 2018 and
2022 or the lack of five jointly positive non-2020 years.

### Out-of-sample CPCV comparisons

Groups are zero-indexed contiguous slices in calendar order. Each cell is the paired lift at 5 and 10 bp.

| Test groups | 20A opening gap and range | 20C inverse variance | 20C shrunk covariance |
| ----------- | ------------------------: | -------------------: | --------------------: |
| 0, 1, 2     |         -0.0151 / -0.0157 |    +0.2171 / +0.2461 |     +0.1933 / +0.2167 |
| 0, 1, 3     |         -0.0009 / -0.0008 |    +0.4561 / +0.4901 |     +0.4037 / +0.4305 |
| 0, 1, 4     |         +0.0174 / +0.0201 |    +0.1527 / +0.1697 |     +0.1407 / +0.1536 |
| 0, 1, 5     |         -0.0210 / -0.0211 |    +0.1798 / +0.2547 |     +0.1623 / +0.2262 |
| 0, 2, 3     |         +0.0164 / +0.0206 |    +0.4299 / +0.4496 |     +0.3656 / +0.3808 |
| 0, 2, 4     |         +0.0333 / +0.0397 |    +0.1190 / +0.1225 |     +0.0960 / +0.0983 |
| 0, 2, 5     |         -0.0043 / +0.0003 |    +0.1557 / +0.2145 |     +0.1260 / +0.1767 |
| 0, 3, 4     |         +0.0415 / +0.0475 |    +0.3542 / +0.3647 |     +0.3042 / +0.3108 |
| 0, 3, 5     |         +0.0077 / +0.0118 |    +0.3875 / +0.4469 |     +0.3312 / +0.3810 |
| 0, 4, 5     |         +0.0236 / +0.0296 |    +0.1047 / +0.1523 |     +0.0866 / +0.1271 |
| 1, 2, 3     |         +0.0055 / +0.0061 |    +0.3204 / +0.3370 |     +0.2590 / +0.2695 |
| 1, 2, 4     |         +0.0218 / +0.0246 |    +0.0381 / +0.0421 |     +0.0153 / +0.0162 |
| 1, 2, 5     |         -0.0137 / -0.0135 |    +0.0613 / +0.1164 |     +0.0324 / +0.0781 |
| 1, 3, 4     |         +0.0313 / +0.0346 |    +0.2600 / +0.2672 |     +0.2110 / +0.2125 |
| 1, 3, 5     |         -0.0008 / +0.0001 |    +0.2819 / +0.3347 |     +0.2270 / +0.2688 |
| 1, 4, 5     |         +0.0144 / +0.0173 |    +0.0217 / +0.0654 |     +0.0030 / +0.0378 |
| 2, 3, 4     |         +0.0435 / +0.0489 |    +0.2398 / +0.2410 |     +0.1815 / +0.1794 |
| 2, 3, 5     |         +0.0116 / +0.0152 |    +0.2687 / +0.3146 |     +0.2038 / +0.2410 |
| 2, 4, 5     |         +0.0262 / +0.0315 |    +0.0028 / +0.0400 |     -0.0253 / +0.0055 |
| 3, 4, 5     |         +0.0352 / +0.0405 |    +0.2168 / +0.2532 |     +0.1639 / +0.1919 |

## Sealed holdout and reproduction

No finalist was frozen and no holdout score was produced. The supplied historical reference
(+1.924 at 5 bp and +1.471 at 10 bp) was not rescored. A future unique dev-qualified configuration
must be frozen as exact canonical JSON with SHA-256 before one Galactic-only look. The untouched
gate still requires a paired lift of +0.10 or more at both cost tiers, non-worse MaxDD and turnover,
and improvement in at least two of the three holdout calendar years. There is no production
integration blueprint for a non-qualifying candidate.

The source for the CPU sweep is `9c93c911a9bc6ec137460fc1f0d8912d57b8bc69`.
Its `dev.npz` (122,012,748 bytes) SHA-256 is
`dc28fa8be898e99f59f5d7f9b7c4d81b912c0aabe55d19eac735e6159e45fb7e`.
The date-filtered Cboe CSV SHA-256 is
`194d4820724faf1a7acbf5418f05412df6e2ff942386a47d574855055974f102`.
Preparation and the CPU sweep reproduced byte-for-byte on a second run. The complete CPU sweep JSON SHA-256 is
`6eba14613c8d6f820bdd80cac276b57e65d6a2371ac19d0c5d06a28762466a8a`.

Stage the three **compressed or metadata-only** dev objects under
`agents-artifacts/bayn-research-datasets/2026-11-27-sip-8yr-5m-unseen-v2/` in a private temporary
directory. The three filenames are `MANIFEST.json`, `calendar_2016_2023.json`, and
`alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz`. Filter the Cboe CSV locally to the calendar
years 2016 through 2023, preserving the header and LF line endings. Run from the lab checkout:

```sh
R=services/bayn/research
M=bayn_research.models.b0_intraday_lps_execution
uv run --directory "$R" --extra dev python -m "$M" prepare-dev "$ABS_DIR" "$ABS_DIR/dev.npz" \
  "$ABS_DIR/vix-dev.csv" "$PWD/services/bayn"
H=$(sha256sum "$ABS_DIR/dev.npz" | cut -d' ' -f1)
uv run --directory "$R" --extra dev python -m "$M" verify-dev "$ABS_DIR/dev.npz" "$H"
uv run --directory "$R" --extra dev python -m "$M" develop "$ABS_DIR/dev.npz" "$H" "$ABS_DIR/cpu.json" --device cpu
```

The CLI emits every candidate's 20 paired test-fold lifts at both gate costs, all eight years,
all five cost tiers, and the exact gate failures. The local tests check the cutoff before loading
prices, the streamed RTH boundary, whole-share economics, same-day and next-day causality, book
ordering and lease limits, drift costs, and gate thresholds.

For L4, use the same source and only the verified `dev.npz` through the approved private transfer
path. Never send the original archives, daily mixed-date objects, or credentials. Run
`python -m bayn_research.models.b0_intraday_lps_execution develop dev.npz "$H" l4.json --device cuda`
in the owned `bayn-alpha20-l4` session. The command rechecks the digest, the development date
ceiling, the parity anchors, the NVIDIA L4 model, and CUDA/Triton availability. The roughness and
Lévy-area functions dispatch to the existing Triton kernels. PyTorch evaluates the masked Sharpe
moments for the full grid. Run the CUDA parity test there and delete the exact owned runtime ID
immediately after copying out aggregate results.

L4 `create_runtime` returned `Precondition check failed.` on retries. An eligible T4 fallback
hit `colab_runtime_limit_reached` (maximum five concurrent runtimes). The owned runtime list had
no `bayn-alpha20-l4`. No runtime was assigned or deleted, and zero bytes were sent to Colab.
An available L4 slot and approved dev-only file transfer are needed to finish GPU validation.
