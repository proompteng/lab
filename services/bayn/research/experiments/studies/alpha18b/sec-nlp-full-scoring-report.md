# ALPHA-18B: SEC filing changes, text-network momentum, and XBRL quality

**NO_PROMOTION.** Galactic scored all 13 registered CPU trials on the full development panel. The strongest trial was XBRL quality at a 126-session review cadence. It was below both Sharpe floors. No candidate was frozen, the sealed holdout remained untouched (zero looks), and no execution or capital authority changed.

## Verified development inputs

The [ALPHA-18 study](alpha18-sec-nlp-lazy-prices-tnic.md) verified the inputs but did not score them. ALPHA-18B reconstructed that packet byte for byte and scored the lexical, text-network, and accounting pillars independently of FinBERT.

- **SIP:** 138 stocks, 2,012 sessions, 2016-01-04 through 2023-12-29. The exporter verified the registered calendar and S3 receipts. For the mixed daily objects it discarded post-cutoff rows before decoding price fields. No sealed calendar or intraday replay tape was opened.
- **EDGAR:** 5,955 primary filings (1,488 10-Ks and 4,467 10-Qs) across all 138 issuers, with no ingestion errors. Of those filings, 4,374 aligned to the development calendar and 1,581 supplied prior history. MD&A and Risk Factors were extracted for 5,650 and 5,154 filings, respectively. Missing comparable sections stayed missing. The study did not assume every issuer traded in every trial.
- **XBRL:** 113,803 admitted USD facts across all 138 issuers. Gross profitability, accruals, sequential ROA change, and seasonal SUE were finite on 166,778, 268,923, 268,669 and 265,773 stock-days, respectively. Facts first became usable on the session after the filed date. The scorer retained accession vintages and did not backfill restatements to the fiscal period.

Auto Ontology was ready for `agents` and `bayn`. Exact glossary searches for EDGAR and SIP returned no matches. Catalog columns for Intraday Alpha Baseline Preparation identify a preparation record, not a historical price or filing tape. The metadata question timed out, so input claims come from the verified archive and EDGAR readback. The [ontology delta](alpha18b-ontology-delta.json) is a proposal only. No catalog or research database row was written; this runner had no configured research writer.

## Registered signals and execution

- **A, lexical Lazy Prices:** Average the cross-sectional ranks of pair-local TF-IDF cosine and set Jaccard. Measure both on full extracted MD&A and Risk Factors. Use comparable prior-year 10-Ks and quarterly QoQ/YoY comparisons where available. The name's latest eligible filing replaces its prior signal; body-only comparisons are missing in this arm. This tests the filing-change direction in [Cohen, Malloy and Nguyen (2020)](https://doi.org/10.1111/jofi.12885) with Bayn's section and portfolio rules.
- **B, lexical TNIC:** Fit smooth IDF to the current accepted cross-section of compact 10-K Item 1 business sections. Use reciprocal top-eight positive-cosine peers across different GICS sectors. Subtract the stock's own return from its similarity-weighted peer return over 21 or 63 sessions. A missing or expired description is not carried; descriptions expire after 550 calendar days. The graph had 400 snapshots and peers for 131 of 138 names at least once. This is a Bayn adaptation, not an exact replication of [Hoberg and Phillips (2018)](https://www.cambridge.org/core/journals/journal-of-financial-and-quantitative-analysis/article/textbased-industry-momentum/6E04891A7AD30C24C21CBDE37EC06BF4). The paper compares SIC classifications, uses the TNIC-3 network, and focuses on equal-weighted peer returns. This trial uses GICS, reciprocal truncation, and cosine weights.
- **C, XBRL quality:** Average at least two available ranks: quarterly gross profit/assets, negative accruals `-(net income - operating cash flow) / assets`, sequential ROA change, and seasonal net-income SUE. The SUE denominator uses earlier seasonal surprises, not analyst forecasts. [Novy-Marx (2013)](https://doi.org/10.1016/j.jfineco.2013.01.003) and [Sloan (1996)](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2598) motivate two components; the four-way rank is specific to this trial.
- **Combinations:** A+B, A+C, B+C, and A+B+C are equal averages of constituent ranks. Every constituent must be available. Across all variants, rank eligible stocks within sector to form long and short thirds. Use the ALPHA-18 inverse-GK20 sizing, 5% name cap, lagged 126-session PCA, and three independent review phases.

Signals through session `t-1` set the weights for session `t`. Prior-close marks and gross equity convert those weights to fixed fractional shares before the close. The closing fill prices determine traded notional and P&L, never the quantity. Intended dollar, GICS, and PCA neutrality apply at sizing prices; closing price moves can leave exposure at the fill. Each phase uses a gross sizing book and charges its own costs. Average the three realized payoff paths without assuming internal crosses. Transaction fees are per side, with 50 bp/year borrow charged on held short notional. One-way turnover is half of absolute executed notional divided by prior equity, annualized at 252 sessions.

The archive uses vendor-adjusted prices and a retrospective roster with a fixed GICS map. Share counts are fractional adjusted-price units, not historical broker lots. The replay does not add delisted peers, infer unobserved tags, or assume the graph available before filing acceptance.

## CPU results

Six chronological groups with three test groups give 20 CPCV splits. All 1,300 CPU trial/test-fold/cost Sharpes were finite. The replay scores fixed causal payoff paths with a 20-session purge and a five-session embargo. It neither fits across split boundaries nor restarts the portfolio inside each fold. Net Sharpe below uses the full development path. Fold medians and counts use the test groups. Family PBO was **0.20 at 5 bp** and **0.05 at 10 bp**. DSR is deflated over all 13 CPU trials.

| Trial             | SR 2 bp | SR 5 bp | SR 10 bp | SR 15 bp | SR 25 bp | Turnover/yr | Names |
| ----------------- | ------- | ------- | -------- | -------- | -------- | ----------- | ----- |
| A R21 H21         | -1.161  | -1.698  | -2.550   | -3.331   | -4.640   | 9.24×       | 136   |
| A R63 H63         | -0.551  | -0.888  | -1.441   | -1.978   | -2.984   | 8.33×       | 136   |
| A R63 H126        | -0.614  | -0.928  | -1.441   | -1.940   | -2.876   | 8.45×       | 136   |
| B R63 M21         | -0.093  | -0.210  | -0.403   | -0.594   | -0.966   | 3.57×       | 131   |
| B R63 M63         | -0.071  | -0.161  | -0.312   | -0.462   | -0.756   | 3.67×       | 131   |
| B R126 M21        | -0.067  | -0.146  | -0.276   | -0.406   | -0.661   | 2.18×       | 131   |
| B R126 M63        | +0.060  | -0.005  | -0.111   | -0.218   | -0.428   | 2.28×       | 131   |
| C R63             | +0.438  | +0.359  | +0.226   | +0.094   | -0.166   | 2.38×       | 138   |
| C R126            | +0.684  | +0.640  | +0.567   | +0.493   | +0.345   | 1.24×       | 138   |
| A+B R63 H63 M63   | -0.553  | -0.830  | -1.286   | -1.732   | -2.585   | 7.64×       | 131   |
| A+C R63 H63       | -0.337  | -0.671  | -1.220   | -1.757   | -2.767   | 8.24×       | 136   |
| B+C R63 M63       | -0.077  | -0.177  | -0.345   | -0.510   | -0.834   | 3.58×       | 131   |
| A+B+C R63 H63 M63 | -0.533  | -0.823  | -1.301   | -1.768   | -2.654   | 7.60×       | 131   |

| Trial             | Test median SR, 5 / 10 bp | Positive splits, 5 / 10 bp | DSR, 5 / 10 bp      | ρ B0, 5 / 10 bp | ρ Macro V3, 5 / 10 bp | Lift, 5 / 10 bp |
| ----------------- | ------------------------- | -------------------------- | ------------------- | --------------- | --------------------- | --------------- |
| A R21 H21         | -1.730 / -2.610           | 0/20 / 0/20                | 1.55e-15 / 0        | +0.037 / +0.034 | +0.099 / +0.094       | -0.131 / -0.192 |
| A R63 H63         | -0.885 / -1.452           | 0/20 / 0/20                | 1.7e-08 / 5.55e-17  | -0.003 / -0.003 | -0.006 / -0.006       | -0.099 / -0.155 |
| A R63 H126        | -0.922 / -1.434           | 1/20 / 0/20                | 7.36e-09 / 5.55e-17 | -0.002 / -0.001 | +0.004 / +0.004       | -0.113 / -0.169 |
| B R63 M21         | -0.219 / -0.435           | 9/20 / 7/20                | 0.000168 / 7.58e-08 | +0.021 / +0.023 | -0.063 / -0.062       | -0.035 / -0.056 |
| B R63 M63         | -0.160 / -0.317           | 7/20 / 6/20                | 0.000284 / 3.09e-07 | +0.018 / +0.018 | -0.083 / -0.083       | -0.039 / -0.059 |
| B R126 M21        | -0.150 / -0.276           | 7/20 / 6/20                | 0.000332 / 5.02e-07 | +0.005 / +0.007 | -0.038 / -0.038       | -0.023 / -0.036 |
| B R126 M63        | -0.003 / -0.115           | 10/20 / 7/20               | 0.00131 / 4.6e-06   | -0.004 / -0.003 | -0.093 / -0.093       | -0.005 / -0.019 |
| C R63             | +0.350 / +0.218           | 16/20 / 13/20              | 0.0236 / 0.000247   | +0.045 / +0.048 | +0.004 / +0.004       | +0.032 / +0.022 |
| C R126            | +0.647 / +0.577           | 19/20 / 19/20              | 0.117 / 0.00585     | +0.034 / +0.037 | +0.027 / +0.027       | +0.064 / +0.062 |
| A+B R63 H63 M63   | -0.829 / -1.285           | 1/20 / 0/20                | 4.62e-08 / 4.16e-15 | +0.014 / +0.013 | +0.007 / +0.007       | -0.106 / -0.156 |
| A+C R63 H63       | -0.670 / -1.222           | 0/20 / 0/20                | 4.64e-07 / 1.18e-14 | -0.000 / +0.002 | -0.006 / -0.006       | -0.076 / -0.132 |
| B+C R63 M63       | -0.184 / -0.363           | 7/20 / 7/20                | 0.00024 / 1.89e-07  | +0.041 / +0.041 | -0.056 / -0.056       | -0.040 / -0.058 |
| A+B+C R63 H63 M63 | -0.811 / -1.292           | 0/20 / 0/20                | 3.88e-08 / 1.11e-15 | +0.020 / +0.020 | -0.003 / -0.003       | -0.100 / -0.149 |

`R` is the review cadence, `H` is the filing-signal hold, and `M` is the peer momentum lookback, all in sessions. Unused parameters are omitted. “Names” counts stocks with a finite score at least once, not the roster or the traded count.

### Gate decision

**C R126** had +0.640 / +0.567 Sharpe at 5 / 10 bp versus the required 1.00 / 0.85. It had 19/20 and 19/20 positive splits, DSR 0.1174 / 0.00585, and 1.244× one-way turnover. It passed the split, PBO, DSR, turnover, and baseline-correlation gates. Adding it lifted the aligned dev mix by +0.064 / +0.062, but the 5 bp blend reached only +1.112 against the fixed +1.924 hurdle. No candidate passed all dev gates. A, B, and each combination were net negative at 5 bp.

The 50/50 dev baseline was +1.047819 at 5 bp and +0.478552 at 10 bp, reconstructed from exact-date B0 and Macro V3 returns. B0 uses its registered round-trip fee; Macro V3 and the candidate use fees per side. The lift test uses 37.5% B0, 37.5% Macro V3, and 25% candidate. The published +1.924 benchmark is a separate fixed 5 bp hurdle, not a baseline estimated from this dev window.

The concentration stress excludes the largest contributors by mean squared daily stock P&L and refits the causal portfolio inputs before replay. Both exclusions improved the leader's Sharpe, but neither rerun met the required floors.

| Rerun    | Removed          | SR 5 bp | SR 10 bp | Clears both floors |
| -------- | ---------------- | ------- | -------- | ------------------ |
| Ex top 1 | TSLA             | +0.676  | +0.604   | No                 |
| Ex top 3 | TSLA, NVDA, NFLX | +0.655  | +0.583   | No                 |

## Pre-close causality

On 2020-01-07, each of the 13 CPU trials had at least 13 nonzero submitted orders. The future shock perturbed 1,002 later price sessions, 2,208 later filing signals, and 39,121 later-effective XBRL vintages. Filing signals, XBRL, TNIC graphs and scores, GK20 and PCA matched bit for bit through the 1,010-session prefix. The separate same-bar shock replaced the execution close with the farther of its observed high and low. Both checks re-ran the actual portfolio and compared target and signed order shares through the execution day.

| Shock          | Max target-share change | Max signed order-share change | Max affected daily net-return change |
| -------------- | ----------------------- | ----------------------------- | ------------------------------------ |
| Future bars    | 0.0e+00                 | 0.0e+00                       | 0.027961                             |
| Same-bar close | 0.0e+00                 | 0.0e+00                       | 0.001694                             |

Both share errors were below `1e-12`. The return differences confirm that the shocks affected marks rather than replaying identical prices.

## Optional FinBERT L4

Colab provisioned an NVIDIA L4. Repeated text-batch calls received HTTP 429, so the run transferred a compact, date-checked manifest and paced text batches. The runtime fetched only pinned EDGAR primary URLs using the registered SEC User-Agent and shared limiter. Each rebuilt issuer text batch matched its Galactic content hash. No market rows or XBRL facts went to Colab. Frozen ProsusAI/finbert encoded **5,955 filings** and **16,759 sections** in 44,962 chunks, at 613.9 chunks/s (149,483 tokens/s). Peak allocated CUDA memory was 0.38 GiB. Only dense cosine and sentiment changes returned to Galactic. Throughput comes from one run and includes tokenization and inference, not transfer or model loading. Inference ran on the L4; fixed-share replay and CPCV ran on Galactic.

| Trial            | SR 2 bp | SR 5 bp | SR 10 bp | SR 15 bp | SR 25 bp | Turnover/yr | Names |
| ---------------- | ------- | ------- | -------- | -------- | -------- | ----------- | ----- |
| FinBERT R21 H21  | -0.652  | -1.248  | -2.203   | -3.082   | -4.555   | 9.55×       | 138   |
| FinBERT R63 H63  | -0.245  | -0.587  | -1.149   | -1.697   | -2.728   | 8.51×       | 138   |
| FinBERT R63 H126 | -0.276  | -0.595  | -1.120   | -1.633   | -2.605   | 8.77×       | 138   |

| Trial            | Test median SR, 5 / 10 bp | Positive splits, 5 / 10 bp | DSR, 5 / 10 bp      | ρ B0, 5 / 10 bp | ρ Macro V3, 5 / 10 bp | Lift, 5 / 10 bp |
| ---------------- | ------------------------- | -------------------------- | ------------------- | --------------- | --------------------- | --------------- |
| FinBERT R21 H21  | -1.240 / -2.214           | 0/20 / 0/20                | 7.48e-11 / 0        | -0.006 / -0.007 | +0.008 / +0.005       | -0.087 / -0.154 |
| FinBERT R63 H63  | -0.586 / -1.149           | 0/20 / 0/20                | 1.34e-06 / 1.23e-14 | +0.004 / +0.004 | +0.026 / +0.025       | -0.070 / -0.126 |
| FinBERT R63 H126 | -0.596 / -1.121           | 0/20 / 0/20                | 1.13e-06 / 1.77e-14 | -0.016 / -0.015 | -0.002 / -0.001       | -0.075 / -0.135 |

Joint 16-trial PBO was 0.20 / 0.05 at 5 / 10 bp. FinBERT DSR uses that joint family; it did not change the CPU family or its selection. A second causality run including all 16 trials passed both shocks on 2020-01-07. The Colab session and runtime were deleted, and the final scoped runtime list was empty. Text packet SHA-256: `57273d6ca2a77c80e30b238ec729ec07ae872d3b7bbd33e293d5cad1f56e1bd7`.

## Reproduce and inspect

Start from the verified development market export and SEC collector in the [ALPHA-18 reproduction instructions](alpha18-sec-nlp-lazy-prices-tnic.md#reproduce). The input hash below matches that study's registered development packet. A regenerated corpus with different bytes must not be substituted silently.

```sh
root=/tmp/bayn-alpha18
OPENBLAS_NUM_THREADS=1 uv run --directory services/bayn/research --extra dev \
  python -m bayn_research.models.sec_nlp_full_eval \
  "$root/market.json.gz" "$root/sec" "$root/alpha18b-dev.json" \
  --expected-inputs-sha256 02c75899004bc4062b1fec570cf6302a66e47cc75efed62a67d5d91e049d037d
```

The optional path uses [the FinBERT text-only packer and encoder](../../src/bayn_research/models/sec_nlp_finbert_packet.py). Use `pack SEC_DIR TEXT_DIR SYMBOL...` to create cutoff-checked compressed issuer batches and print the Galactic content digest. On the owned L4, use `encode TEXT_DIR dense.json.gz --expected-sha256 TEXT_DIGEST` with `transformers==4.57.3` and the pinned model revision. Return only `dense.json.gz` and give it to the Galactic scorer with `--finbert`. Use bounded transfers, with no SIP or XBRL data. Delete the session and runtime, then verify the scoped runtime list.

| Identity                              | Value                                                              |
| ------------------------------------- | ------------------------------------------------------------------ |
| Protocol preregistration              | `b227088d92a7962b11dd81fc85d1f4f279343dfa`                         |
| Scoring checkout                      | `c776c6c9dca5c4868e30f91155cc745a7d88b2a4`                         |
| CPU protocol SHA-256                  | `2e9e9dc758da525692e0a594b3310a7004611a159172587938894867367517f7` |
| Verified market + compact SEC SHA-256 | `02c75899004bc4062b1fec570cf6302a66e47cc75efed62a67d5d91e049d037d` |
| Private full metric receipt SHA-256   | `e1bd61ad8ddb8fb1c2b8cfede140a8915520967f384031df48f4c165044f517b` |

The full aggregate metrics are in the private S3 receipt `s3://agents-artifacts/bayn-research-results/ALPHA-18B/e1bd61ad8ddb8fb1c2b8cfede140a8915520967f384031df48f4c165044f517b.json`. Git contains the [ExperimentRecord receipt](../receipts/alpha18b-sec-nlp-full-scoring.json), which hashes this formatted report. No raw prices, filings, or model weights are checked in.
