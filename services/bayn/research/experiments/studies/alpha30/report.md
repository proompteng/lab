# ALPHA-30: Point-in-time SEC filing drift

## Question

Do newly filed 10-Qs and 10-Ks contain incremental, tradeable information after the immediate stock-price reaction?
[Bernard and Thomas (1989)](https://www.jstor.org/stable/2491062) study drift after earnings announcements.
[Livnat and Mendenhall (2006)](https://doi.org/10.1111/j.1475-679X.2006.00196.x) distinguish surprises from time-series
forecasts and analyst expectations. ALPHA-30 uses the former and anchors on periodic filings, which can arrive much
later than the actual earnings release. It is not a replication of either study. ALPHA-15 tested event verification with
price and volume proxies; ALPHA-18B and ALPHA-26 used slower fundamental factor books. This study enters only on a new
filing signal and expires each impulse within its registered horizon.

## Preregistered protocol

- **Universe.** The pinned development archive supplied 2,012 sessions from 2016-01-04 through 2023-12-29, with the
  same 138 liquid U.S. stock columns and 11 sector labels as the registered SIP roster. B0 and Macro V3 are aligned
  development comparison returns at 5 bp per side. The registered pack contains other asset classes for other
  studies; no ETF or crypto prices, positions, features, or candidates enter ALPHA-30 or its Colab packet.
  [TradingScope.lean](../../../formal/Bayn/TradingScope.lean) allows equity entries and rejects crypto entries.
- **Filing identity and vintage.** The [SEC Submissions and Company Facts APIs](https://www.sec.gov/search-filings/edgar-application-programming-interfaces)
  bind each report to its CIK, accession, periodic form, filed date, and reporting period. The Company Facts parser
  admits USD values only after checking the filed date against the dev cutoff. No CIK histories are stitched. Only
  the original 10-Q/10-K accession can supply a new reporting-period event. An amendment can update the history
  of a later event but cannot change an earlier impulse or generate an event. Same-day other accessions cannot
  change the original accession's estimate. Conflicting preferred-tag values stay missing.
- **Surprises.** SUE, SURGE, and OCF_SUE are quarterly net-income, revenue, and operating cash-flow differences
  relative to the same fiscal quarter a year earlier. Each is divided by the sample standard deviation of the
  previous eight consecutive quarterly differences. There is no consensus input or minimum-volatility substitute
  for missing or zero variance. Recover a quarterly flow from YTD values only when both reports use the same
  fiscal start and concept alias. Delta gross margin compares quarterly gross margin to the same quarter a year
  earlier. If reported gross profit is missing, use revenue less a compatible reported cost of revenue.
- **Clock.** The filing session must be complete. Use the filing date's close-to-close return as `CAR_0` and first
  allow execution at the following session's open, one trading index later. A same-day close can precede an
  after-hours filing; this is a directional confirmation filter, not proof of a market reaction to filing
  publication. If the filing date is not a trading session, wait through the next session close and leave
  `CAR_0` missing. When a held or desired name has no opening quote, defer the whole rebalance and carry the
  last mark. A later target can supersede a pending one. No fill or return is fabricated across the RTX gap.
- **Signals.** `sue_surge` averages the two soft-clipped signed surprise magnitudes. `sue_surge_cash` also
  requires OCF_SUE and the year-over-year change in gross margin to confirm the SUE direction, then blends in
  OCF_SUE. The cash filter checks contraction for shorts as the mirror of expansion for longs. The primary
  `filing_confirmed_pead` requires SUE and `CAR_0` to agree with the composite direction. All three decay each
  impulse linearly; overlapping impulses add. They use no training labels, neural networks, or fitted weights.
- **Weights.** The nine inverse-GK20 arms cross all three signals with 21, 42, and 63 sessions. The other three
  run each signal at 42 sessions with equal initial gross among active sectors. The prespecified primary is
  `filing_confirmed_pead-42-inv_vol`. Match dollar exposure within each sector and cap gross at 100%.
  Iteratively reduce names above 10% of estimated diagonal portfolio variance, restore sector neutrality, and
  hold cash if the resulting book cannot meet the cap. The hard cap takes priority over equal sector budgets.
  This limit applies to targets under the GK20 diagonal risk model, not to live or drifted risk during a gap.
- **Scoring.** Charge 0/2/5/10/15 bp per side and 50 bp/year on short notional by calendar day. The GPU battery
  uses 20 three-of-six CPCV splits, a 63-session purge, and a five-session embargo. Leave each sector out in turn
  and rebuild the books. In the null for the fixed primary, shuffle 21-session blocks of the joint event impulse
  panel against the unchanged price tape, then rerun the full 5 bp replay (63 permutations, seed 30). This breaks
  alignment without reordering observations inside a block; it does not model year-specific stationarity.
  A robustness addendum, recorded after the canonical CPU replay and before CUDA results, adds seeds 31 and 32
  without changing the trials or primary. It also runs 499 paired draws per seed using the
  [stationary bootstrap](https://doi.org/10.1080/01621459.1994.10476870), with circular geometric blocks averaging
  21 sessions. Resample candidate and incumbent on the same dates, and report 95% percentile intervals for
  Sharpe and exact annual log lift at a fixed 25% candidate share.
  The canonical independent replay uses its registered 20-session purge, 20 splits, five phase offsets, and
  `--defer-unquoted`. Report undefined Sharpe in all-cash folds as missing, never as zero or as a dropped trial.
- **Formal screens.** Run all 12 preregistered candidates through Recursive Discovery in retrospective-only mode,
  with no prospective series.
  Its 5 bp slippage plus square-root impact (10 bp coefficient; $250,000 scenario AUM) is a distinct screen on
  pre-transaction-fee returns after borrow. Reference dollar ADV is the tenth percentile of per-stock median
  daily dollar volume, not a capacity promise. Run the pinned Lean scope and two compounding functions on the
  actual quantized inputs. Separately run the formal shadow allocator twice on net 5 bp return series:
  incumbents alone, and the same incumbents with a candidate capped at 2.5%. The matched-incumbent difference
  is the log of the ratio of terminal integer wealth. The difference relative to a static 50/50 mix also
  includes the allocator's own timing. Both shadow runs assume zero residual cash return and do not model
  additional allocation costs or live order authority.

The fixed roster and vendor-adjusted archive are retrospective. Filing tags, listing transitions, and the strict cash
gate affect coverage. A development verdict does not establish holdout performance or authorize a trade.

## Development readback

The **independent CPU canonical replay returned NO_PROMOTION**. Live CUDA is still required. The scoped Colab
gateway returned `FAILED_PRECONDITION` on both standard L4 and T4 `create_runtime` after the #16665 chunk
correction. That run ended before any upload. The last scoped inventory was empty. No CUDA timing, parity
result, or checkpoint is recorded. The sealed holdout remains unopened (zero looks).

The SEC join admitted 113,803 vintages and 5,955 original filings including warm-up. It produced 4,372 development
events, 3 on non-session dates. Incomplete tags remain missing:

| Feature                | Finite events | Covered stocks |
| ---------------------- | ------------: | -------------: |
| SUE                    |         4,015 |            137 |
| SURGE                  |         3,489 |            132 |
| Change in gross margin |         2,591 |            103 |
| OCF_SUE                |         3,493 |            138 |

The primary Sharpe at 0/2/5/10/15 bp was −0.551 / −0.592 / −0.653 / −0.753 / −0.853. At 5 bp, correlations
were +0.0103 to B0 and +0.0585 to Macro V3. DSR was 0.0000112. Some cash-confirmed paths never opened a position
in one side of a fold, so the canonical full-family PBO is undefined. All 12 trials and 20 splits remain in the
receipt. Excluding the top contributor, averaging five phase offsets, and adding one execution session gave
5 bp Sharpes of −0.619, −0.678, and −0.633. All 23 canonical price-prefix probes passed.

The separate CPU battery confirmed the 10% target variance cap (maximum 9.9997%) and passed three bitwise
pre-open order probes with both price and future filing shocks. All 11 sector exclusions remained negative for
the primary at 5 bp. The original 63-draw permutation test gave one-sided p = 0.9844. The full CPU preflight
completed 63 permutation draws and 499 paired bootstrap draws for each of seeds 30–32 on the same panel.
These diagnostics do not establish CUDA parity or performance.

On the CPU return paths, retrospective-only Recursive Discovery rejected capacity for all 12 trials. The primary's formal PBO
was 0 under its distinct cost model and zero-variance treatment. Its HAC-DSR was 0, and its scalar marginal
log-growth condition was false. Lean 4.35.0 agreed on all 24 quantized function evaluations. No post-birth
observations or authority were supplied.

| Formal shadow scenario, CPU path                 | Terminal wealth |
| ------------------------------------------------ | --------------: |
| B0 and Macro V3 advisor                          | $118,880.607471 |
| Same advisor plus ALPHA-30 at the 2.5% micro cap | $118,813.095363 |

The candidate was allocated on all 2,012 dates in this scenario. Neither replay crossed its drawdown barrier.
The matched difference was −$67.512108, or −0.0005680597 cumulative log growth (−0.7115 bp/year). The
comparison isolates adding the candidate to the same advisor, rather than comparing two different allocator
policies. The shadow replay is hypothetical and cannot grant live capital.

## Evidence and resume

[Experiment receipt](../receipts/alpha30-gpu-pead-filing-drift.json) and [artifact hashes](alpha30-evidence-index.json)
identify the exact development
inputs, canonical output, formal CPU diagnostics, and robustness addendum. These files passed independent
SHA-256 readback in the private `agents-artifacts` bucket. The receipt labels each compute mode. There are no
raw SEC responses, strategy weights, or return tapes in Git. Auto Ontology returned a compiled Bayn catalog
but no matching filing term or experiment analysis. The [knowledge delta](alpha30-ontology-delta.json) is a
review proposal, not a live write. The approved memory gateway did not advertise `record_research_experiment`.

Use the pinned local research environment with PyTorch. To reproduce inputs, open the registered development pack
and read the SHA-256-pinned SIP daily manifest's `sectorMap` using the same read-only archive path as
[ALPHA-26](alpha26-gpu-xbrl-multifactor.md#reproduce). Compile with the
[pinned Lean toolchain](../../../formal/README.md) only for the formal replay. Do not read any five-minute price
data or the sealed tape for this study.

```sh
umask 077
W=$(mktemp -d)
alpha30() { python -m bayn_research.experiments.run_alpha30 "$@"; }
formal() { python -m bayn_research.experiments.alpha30_formal "$@"; }

# PACK is the original verified dev-pack object directory. Restore the content-addressed
# panel.npz, formal/protocol.json and formal/registry.json from the artifact index for an exact resume.
# For a fresh preregistered run instead: alpha30 prepare "$PACK" "$SECTORS" "$W/sec" "$W/panel.npz"
# followed by formal register with the preparation metadata output.
PANEL_SHA=$(sha256sum "$W/panel.npz" | cut -d ' ' -f1)
alpha30 gpu "$W/panel.npz" "$PANEL_SHA" "$W/gpu-study.zip" > "$W/transport.json"
alpha30 canonical "$PACK" "$W/panel.npz" "$PANEL_SHA" "$W/canonical.json"
formal evaluate "$PACK" "$W/panel.npz" "$W/gpu-study.zip" "$W/transport.json" \
  "$W/formal" "$PINNED_LEAN_BINARY" "$W/formal.json"
```

The GPU command first requests L4, falls back to T4 after a definite allocation rejection, uploads 180 KiB raw chunks,
and pauses five seconds after every six execute calls. The shared bridge handles rate-limit backoff and deletes the
session and runtime even on failure. It writes a usable checkpoint only after SHA-256 readback and an empty scoped
runtime list. The formal command refuses GPU evidence without that cleanup receipt.
