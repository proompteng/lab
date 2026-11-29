# ALPHA-26: point-in-time SEC XBRL multifactor evaluation

**NO_PROMOTION.** Colab and Galactic scored all nine trials. All 138 stocks and all 20 walk-forward splits were included. The sealed holdout remains untouched (zero looks). No strategy was frozen and no execution or capital authority changed.

[ALPHA-18B](alpha18b-sec-nlp-full-scoring.md)'s four-factor C R126 result motivated the study. Its +0.640 Sharpe at 5 bp did not pass that study's dev gate. Comparing the candidate Sharpe with a correlation against one sleeve is not a Lean gate result: the scalar test uses correlation against the combined incumbent on the same return path, and does not guarantee positive realized lift at a fixed allocation.

## Protocol

### What entered the study

The verified Galactic SIP dev pack supplies the 138 U.S. stocks, 11 fixed GICS sectors, and 2,012 sessions from 2016-01-04 through 2023-12-29. The ALPHA-18B receipt fixes the stock roster. The SHA-256-pinned SIP manifest supplies sector labels. ETF and crypto prices are not candidate features or positions. Colab receives an allowlisted source bundle, the 138-stock OHLC panel, the derived XBRL features, and two incumbent return columns. No credentials, raw SEC responses, intraday tape, or sealed observations go to Colab. The candidate book is equity-only under [TradingScope.lean](../../../formal/Bayn/TradingScope.lean).

Galactic fetched SEC [Company Facts](https://www.sec.gov/search-filings/edgar-application-programming-interfaces) with the registered User-Agent and shared rate limiter. The cumulative endpoint has no as-of query, so ingestion filters on the SEC `filed` field before reading values or periods. It admitted 307,937 USD 10-K/10-Q and amendment vintages filed through 2023-12-29. No later filer facts were used or persisted. Each vintage can first affect a decision after one complete trading session following its filing date. A Friday filing before a normal Monday therefore first contributes to Tuesday's close decision, for execution at Wednesday's open. Amendments update only subsequent decisions. Conflicting same-day values at the preferred tag stay missing. CIK histories are never stitched and a balance period expires after 183 calendar days.

### Factors and portfolio

| Family                    | Registered features                                                                                                                                                                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quality and profitability | Trailing-four-quarter gross profit and EBIT over assets, trailing EBIT minus operating accruals over average assets, after-tax EBIT over average book invested capital, gross margin and four-quarter margin stability, low liabilities/assets, interest coverage, and a partial Piotroski-style nine-check score |
| Accruals and investment   | Low trailing net income minus operating cash flow over average assets or absolute net income, low year-over-year asset/PPE/CapEx growth, and trailing net common-stock repurchases divided by book equity                                                                                                         |
| Fundamental momentum      | Seasonal net-income SUE, seasonal revenue SURGE, operating cash-flow surprise, and second difference of quarterly operating margin                                                                                                                                                                                |

These are accounting proxies. Cash-based EBIT follows the intuition in [Ball et al.](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2587199), not their exact accrual-component construction. Net repurchases over book equity are not a market-cap buyback yield. SUE and SURGE compare against the same quarter a year earlier, not consensus. Each surprise scales the seasonal delta by the sample standard deviation of up to eight earlier seasonal deltas, with at least four required. Quarters use directly tagged values when available. A missing quarter may be inferred only from current and prior YTD reports with the same fiscal start and concept alias. Missing inputs are not treated as reported zeros. [Novy-Marx (2013)](https://doi.org/10.1016/j.jfineco.2013.01.003) motivates the gross-profitability arm; [Novy-Marx (2015)](https://www.nber.org/papers/w20984) motivates fundamental momentum.

Each date ranks available factors within sector, with average ties. QMJ, accruals/investment and momentum average at least three, two and two available ranks respectively. The fixed composites compare each family, QMJ+momentum, and an equal-family prior. The four learned arms add ridge, elastic net, pairwise within-sector Residual-RankNet, or rank-three bilinear interactions to that prior. Only the learned terms impute a missing centered rank as zero. Every book uses trailing GK20 inverse volatility, matched long and short gross in each sector, a 100% gross limit and a 5% name cap.

Rebalance every 21 sessions at the next open. Each model refits every 63 sessions, using up to 32 prior nonoverlapping 21-session labels. A fit requires eight labels. If fewer have matured, the model uses the registered equal-family prior. A CPCV refit admits a label only after its exit and only if every session from signal through exit is an allowed training session. The training objective uses open-to-open log lift at a fixed 25% candidate allocation with 5 bp traded-notional fees, drifted weights, and 50 bp/year short borrow. The [scorer](../../src/bayn_research/experiments/alpha26_eval.py) independently replays fractional-share fills, charges the full cost surface and calendar-day borrow, and computes exact daily log lift from actual portfolio returns. If an existing or intended position lacks an opening quote, it defers the whole rebalance and carries the last mark until a quote returns. This preserves the explicit RTX archive gap without pre-excluding the name using future observations. It does not model queueing, locate availability, or live fills.

All nine registered trials remain in the family. Bilinear is the preregistered primary. Six chronological groups with three test groups yield 20 splits, with 20-session purge and five-session embargo. Concentration stress measures mean squared daily stock P&L at 5 bp and replays the full path with the largest one or three names removed, recomputing the sector ranks, risk book, and fits. The archive is retrospective, vendor-adjusted, and maintains a fixed GICS map. These choices do not remove survivorship, tag-coverage differences, or corporate-action effects.

## Development results

Tesla T4 scoring completed all 1,080 trial/split/cost combinations. All fees are per side, with 50 bp/year borrow. Annual log lift is measured versus the verified pack's aligned 50/50 B0 + Macro V3 at 5 bp, with Sharpe +0.490. It stays fixed across the candidate cost surface. This is not the +1.924 historical hurdle or ALPHA-18B's separately costed incumbent. The playground's B0 baseline charges 10 bp round trip at its 5 bp per-side setting.

| Trial                | SR 0 bp | SR 2 bp | SR 5 bp | SR 10 bp | SR 15 bp | SR 25 bp | One-way turnover/yr at 5 bp | Log lift at 5 bp, bp/yr |
| -------------------- | ------: | ------: | ------: | -------: | -------: | -------: | --------------------------: | ----------------------: |
| qmj                  |  -0.507 |  -0.528 |  -0.560 |   -0.613 |   -0.666 |   -0.771 |                       1.69× |                  -96.88 |
| accruals-investment  |  +0.131 |  +0.102 |  +0.059 |   -0.012 |   -0.083 |   -0.225 |                       1.93× |                  -48.27 |
| fundamental-momentum |  -0.118 |  -0.161 |  -0.226 |   -0.333 |   -0.440 |   -0.648 |                       3.35× |                  -70.24 |
| qmj-momentum         |  -0.345 |  -0.374 |  -0.418 |   -0.491 |   -0.563 |   -0.706 |                       2.68× |                  -90.99 |
| equal-families       |  -0.292 |  -0.329 |  -0.384 |   -0.476 |   -0.567 |   -0.746 |                       2.72× |                  -80.98 |
| ridge-log            |  +0.439 |  +0.394 |  +0.327 |   +0.214 |   +0.102 |   -0.120 |                       2.84× |                  -31.98 |
| elastic-log          |  +0.394 |  +0.349 |  +0.282 |   +0.169 |   +0.056 |   -0.167 |                       2.84× |                  -34.94 |
| residual-ranknet     |  +0.465 |  +0.422 |  +0.355 |   +0.245 |   +0.135 |   -0.084 |                       2.80× |                  -30.03 |
| bilinear-log         |  +0.334 |  +0.278 |  +0.195 |   +0.055 |   -0.084 |   -0.358 |                       3.65× |                  -39.84 |

residual-ranknet led at 5 bp with Sharpe +0.355. Its correlations were -0.026 to B0 and +0.201 to Macro V3. Even its 0 bp annual log lift was -23.02 bp. At 5 bp none of the nine improved the incumbent's exact log growth. The preregistered primary remained bilinear, regardless of the ranking.

Family PBO at 0/2/5/10/15/25 bp was 0.40 / 0.40 / 0.45 / 0.35 / 0.35 / 0.35. DSR uses the complete nine-trial family. Concentration columns show refitted 5 bp stress Sharpe; the full receipt retains all fees and exclusions.

| Trial                | Median test SR, 5 / 10 bp | Positive splits, 5 / 10 bp |  DSR, 5 / 10 bp | Ex top 1 SR | Ex top 3 SR |
| -------------------- | ------------------------: | -------------------------: | --------------: | ----------: | ----------: |
| qmj                  |           -0.559 / -0.612 |                0/20 / 0/20 | 0.0008 / 0.0007 |      -0.588 |      -0.698 |
| accruals-investment  |           +0.060 / -0.011 |               11/20 / 9/20 | 0.0853 / 0.0680 |      +0.073 |      +0.110 |
| fundamental-momentum |           -0.235 / -0.344 |                5/20 / 4/20 | 0.0136 / 0.0072 |      -0.226 |      -0.192 |
| qmj-momentum         |           -0.423 / -0.493 |                3/20 / 1/20 | 0.0029 / 0.0019 |      -0.440 |      -0.561 |
| equal-families       |           -0.401 / -0.477 |                2/20 / 0/20 | 0.0038 / 0.0021 |      -0.438 |      -0.373 |
| ridge-log            |           +0.550 / +0.445 |              14/20 / 13/20 | 0.2696 / 0.1974 |      +0.179 |      +0.155 |
| elastic-log          |           +0.440 / +0.345 |              14/20 / 13/20 | 0.2291 / 0.1635 |      +0.188 |      +0.102 |
| residual-ranknet     |           +0.567 / +0.461 |              14/20 / 13/20 | 0.2971 / 0.2225 |      +0.226 |      +0.163 |
| bilinear-log         |           +0.349 / +0.232 |              14/20 / 13/20 | 0.1617 / 0.0966 |      +0.229 |      +0.038 |

### Factor diagnostics

Rank IC measures association with next-open 21-session returns across the sector-normalized cross-section on rebalance dates. The Sharpe column replays each factor alone at 5 bp. These are diagnostics, not additional selection trials.

| Factor                             | Finite stock-days | Stocks with any value | Mean rank IC | SR 5 bp |
| ---------------------------------- | ----------------: | --------------------: | -----------: | ------: |
| cash based operating profitability |           181,645 |                   105 |      -0.0278 |  -0.889 |
| cash flow surprise                 |           265,710 |                   138 |      +0.0116 |  +0.035 |
| gross margin                       |           153,805 |                    99 |      -0.0156 |  -0.837 |
| gross margin stability             |           153,805 |                    99 |      +0.0087 |  -0.387 |
| gross profitability                |           158,237 |                   100 |      -0.0002 |  -0.117 |
| interest coverage                  |           157,872 |                    89 |      -0.0274 |  -0.899 |
| low asset growth                   |           273,610 |                   138 |      -0.0124 |  -0.685 |
| low capex growth                   |           219,092 |                   121 |      +0.0283 |  +0.473 |
| low leverage                       |           187,484 |                    97 |      +0.0054 |  +0.253 |
| low operating accruals             |           245,851 |                   138 |      +0.0119 |  +0.218 |
| low percent operating accruals     |           245,851 |                   138 |      +0.0185 |  +0.471 |
| low ppe growth                     |           235,740 |                   133 |      -0.0099 |  -0.432 |
| net buyback yield on equity        |            49,424 |                    40 |      +0.0171 |  -0.017 |
| operating margin acceleration      |           186,763 |                   103 |      +0.0023 |  -0.395 |
| operating profitability            |           200,616 |                   105 |      -0.0183 |  -0.886 |
| piotroski                          |           213,631 |                   125 |      -0.0072 |  -0.815 |
| roic                               |            29,429 |                    34 |      +0.0095 |  +0.257 |
| sue                                |           265,288 |                   138 |      -0.0132 |  -0.747 |
| surge                              |           241,801 |                   132 |      +0.0201 |  -0.001 |

## Replay, causality and Lean checks

The canonical `bayn-playground evaluate` built fresh models for all 20 folds. The primary had Sharpe +0.195 / +0.055 at 5 / 10 bp, below the 1.10 / 1.00 floors. It passed all 23 canonical future-price probes but failed the required Sharpe, PBO, DSR, positive-fold and stress gates. Its 5 bp fixed-allocation Sharpe improved while CAGR and exact log growth fell.

On 2020-01-03, each trial submitted nonzero orders. The future shock changed later OHLC, factors and incumbent returns. The same-bar shock changed only the execution session's close. The target prefixes applicable before the affected executions and signed share orders through the audit session matched bit for bit in all 18 probes. Maximum share change was 0, below `1e-12`. The shocks changed actual replay returns.

Recursive discovery ran all nine candidates through the registered cohort. This separate screen uses returns after borrow but before transaction fees. It deducts a constant modeled daily fee rather than the canonical replay's realized fees, using 5 bp slippage, 10 bp impact, $250,000 scenario AUM and $197.590 million reference ADV (the 10th percentile of per-stock median dollar volume). It is not a live capacity estimate. The primary returned `REJECT_CAPACITY`, PBO 0.00, HAC-DSR 0, `hasPositiveMarginalLogGrowth = false`, and `capacityAdjustedNetReturnMicros = -500`. A PBO of zero does not offset negative economic and capacity gates. Lean 4.35.0 executed both functions on the actual quantized inputs for all nine candidates. All 18 results agreed with the TypeScript screen. The Lean scope check allowed equity entries and rejected crypto entries. No prospective series were supplied.

## Compute and persistence

Colab fell back to a Tesla T4 after L4 provisioning failed. It used Torch 2.14.1+cu130 and CUDA 13.0.
Scoring took 75.60 s, of which 28.86 s was model fitting, prediction and parameter readback. Transfer time is excluded.

Peak allocated CUDA memory was 346.6 MiB. The Colab session and runtime were removed and the scoped runtime list was empty.
The independent CPU run took 42.99 s end to end. The largest absolute difference in daily 5 bp returns across the nine trials was 2.31e-05. The hosts and Torch versions differ; these are single-run timings, not a controlled speedup benchmark.

Auto Ontology reported a compiled semantic layer for Bayn and Agents, with no SEC glossary entry or matching research experiment analysis. The baseline preparation term describes metadata rather than a price tape. The [knowledge delta](alpha26-ontology-delta.json) is a validated proposal, not a catalog write. No research database writer was configured in this runner.

- Private canonical receipt: `s3://agents-artifacts/bayn-research-results/ALPHA-26/5c12ff77e1ff1bd4a00730bdaf829b00ab00c97db3ff99c64c3307043464c5e5.json`.
- Private feature summary and 84 GPU checkpoint sets, one per learned arm for the full path and each split: `s3://agents-artifacts/bayn-research-experiments/alpha26/7c497d4072e9d15af05614ae6711c5a5f7c8ffa9939e9b47a5863532e20eee1e.json.gz`.
- Both objects were read back and matched their SHA-256 content addresses. No raw inputs or weights are in Git.

| Identity                     | Value                                                              |
| ---------------------------- | ------------------------------------------------------------------ |
| Scoring checkout             | `b743b5b5b5eee4903b1648f4c2793721fcd8505c`                         |
| Transport checkout           | `8f53f0abc68cbb743f8828ea3096c7e87fc44a23`                         |
| Verified SIP dev pack        | `748db57846091a41ae99930acf159acb52c02763437eb1976584f7b0a7ba0339` |
| Point-in-time stock packet   | `31997722588409e673cbbd65185c4ddf22f5d7f63f8d2d2b84d624b6c9925c27` |
| Admitted SEC issuer manifest | `c0f251a421af2fea3388b4e14e85dbf26d275a8c1f265339ce37b2941a15bbf6` |
| Sector map                   | `3de4c709a612104af103aa6fd88602ff1f63aa31f4030dd41f9693207c4c3731` |
| Canonical preregistration    | `cf390bb2d968ca527bf3cd539cd3da7653da81b31ac3276c8cc3137197b35bfb` |
| Recursive cohort             | `b2aed60ac88826a042d87575086ee8e28d3abfb8f48979da958c0ba47ce553ac` |

Next hypothesis: preregister a slower accruals/CapEx composite against ALPHA-18B C R126 on one common baseline and execution clock. The individual CapEx-growth and percent-accruals results make that a narrower test than adding further nonlinear interactions. Do not open the holdout to choose the next variant.

## Reproduce

On Galactic, use the approved archive identity. The compact SEC cache, packet and outputs belong in a private scratch directory. A fresh Company Facts response is not an archival snapshot; compare the resulting issuer manifest and packet hashes before treating it as the same input.

```sh
umask 077
W=$(mktemp -d)
playground() { uv run --directory services/bayn/research bayn-playground "$@"; }
alpha26() { uv run --directory services/bayn/research python -m bayn_research.experiments.run_alpha26 "$@"; }
playground dev-pack
# Set PACK to the object directory printed by dev-pack.
(
  cd services/bayn
  bun --no-install -e '
    import { Effect } from "effect"
    import { receipts } from "./tools/research/etf/pure-etf-dual-horizon-data"
    import { withS3Archive } from "./tools/research-lib/s3-archive"
    const { prefix, manifestSha256 } = receipts.datasets.daily
    const manifest = await Effect.runPromise(withS3Archive((archive) =>
      archive.readJson(prefix + "/MANIFEST.json", manifestSha256)))
    process.stdout.write(JSON.stringify(manifest.sectorMap))
  '
) > "$W/sectors.json"
alpha26 prepare "$PACK" "$W/sectors.json" "$W/sec" "$W/panel.npz"
# Set PANEL_SHA to the panel_sha256 printed by prepare.
```

Before scoring, use `bun services/bayn/tools/run-recursive-discovery.ts --register-cohort` to create a private registry with all nine `TRIAL_NAMES`, cohort ID `alpha26-xbrl-v1` and alpha 1/40. Record the actual registration time. Use a later birth timestamp for the manifest and pass no prospective observations. Both the registry and the timestamp stay on Galactic.

```sh
alpha26 gpu "$W/panel.npz" "$PANEL_SHA" "$W/gpu.json.gz"
alpha26 recursive "$PACK" "$W/gpu.json.gz" "$W/registry.json" "$BORN_AT" "$W/recursive" > "$W/recursive.json"
```

The GPU command chooses L4 directly on this gateway. A failed A100 create can occupy an unobserved admission slot. Only the verified dev-only packet goes to Colab. The runner paces six-call batches, resumes throttled calls with the same execution ID, verifies the returned SHA-256, deletes the session and runtime in a finalizer, and requires an empty scoped runtime list. The `cpu-diagnostic` command runs the same study locally with CPU PyTorch. It is diagnostic evidence, not GPU evidence; use `recursive --cpu-diagnostic` to label that boundary.

For the independent canonical replay, create a source adapter containing:

```python
from pathlib import Path
from bayn_research.experiments.run_alpha26 import strategy

TRIALS = strategy(Path(__file__).with_name("panel.npz"), "VERIFIED_PANEL_SHA256")
```

With PyTorch available locally, set `SYMBOLS` to the packet's ordered `symbols` and run:

```sh
playground evaluate --pack "$PACK" --strategy "$W/strategy.py" --symbols $SYMBOLS \
  --selected bilinear-log --experiment-id ALPHA-26 --cpcv-test-groups 3 --defer-unquoted \
  --hypothesis 'Filed-date quality, accruals and accounting surprises add net log-growth beyond B0 and Macro V3.' \
  --output "$W/playground.json"
```

The full evidence includes the integer arguments used for [CompoundingKernel.lean](../../../formal/Bayn/CompoundingKernel.lean). To audit them independently, compile that module and TradingScope with the pinned Lean toolchain, then use `public meta import` and `#eval` on the recorded input vectors.
