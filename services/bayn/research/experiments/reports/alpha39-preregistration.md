# ALPHA-39 preregistration

**Hypothesis.** Point-in-time changes in periodic filing language and neighboring issuers' accounting surprises
add out-of-sample net log growth to B0 + Macro V3 after turnover and short borrow. ALPHA-18B-FORMAL found
that simple XBRL quality reached 0.711 Sharpe at 5 bp without qualifying. ALPHA-18B's FinBERT displacement and
lexical TNIC were negative at 5 bp. This study tests whether supervised interaction and covariance-aware
turnover control improve on those fixed combinations. It does not assume that they do.

## Data and the decision clock

- All 138 stocks in the registered SIP SP100-plus roster and all 2,012 development sessions through 2023-12-29.
  No crypto or ETF in the predictor, graph, or book. B0 and Macro V3 are separate benchmark return streams.
  The roster and sectors are retrospective, not point-in-time index membership.
- All 5,955 periodic filings and 113,803 XBRL facts must match the registered coverage. Use the frozen collector,
  filter by filed date before fetching primary documents, and never open a sealed tape. One full trading-session
  boundary follows the later of SEC filed and New York acceptance dates. No price or label from an execution
  session is used to size its opening trade. No holdout is in scope. Sealed looks must remain zero.
- Encode the retained beginning/middle/end text of risk, MD&A, and annual business sections with pinned
  ModernBERT-base in CUDA BF16. Use the pinned 2023 FinBERT checkpoint for sentiment and entropy.
  Missing sections stay missing. Encode a labelled body sample when neither named comparison section exists.
  Report these counts separately. ModernBERT was released after the dev window; this is a retrospective
  fixed-encoder experiment, not an assertion that its weights were knowable in 2016–2023.
- Compare comparable fiscal periods by year and sequential quarter using only already admitted filings.
  Project risk sections against fixed semantic distress clusters. Use annual, previously filed Item 1 and MD&A
  for the prior-fiscal-year cosine graph. Retain up to eight cosine peers per issuer. Add ticker or named issuer co-mentions near commercial terms from the
  newest admitted periodic filing, a weak same-sector prior, and self-loops. A co-mention does not verify a supplier.
- Compute gross profit/assets, negative Sloan accruals, and standardized seasonal ROA surprise from filed XBRL
  vintages. Restatements cannot rewrite a prior session.

## Frozen family

Three forecast models (nlp_displacement_only, xbrl_plus_nlp_linear, xbrl_plus_nlp_gat_end2end),
two optimizers (rank_neutral, lw_cov_l1_admm) and two review cadences (R63, R126) give 12 trials.
The primary is xbrl_plus_nlp_gat_end2end/lw_cov_l1_admm/R63, selected without scores. No arm is dropped.
Five seeds per arm, not five separately selected trials.

Use expanding 126-session refits after 252 development sessions. Label with the cross-sectional
sector-relative opening return over the next 21 sessions. The complete label path must lie inside
the fit mask and mature before the refit, with a further 20-session gap. Sample training dates every 21 sessions.
Keep simple linear ablations and a regularized two-layer, four-head GAT. Fit all seeds independently.
Replay 42 independent review offsets per arm; calculate the phase mean from the individual net return paths.

Size using trailing 126-session market beta and Ledoit-Wolf covariance estimated on the stock panel.
Every noncash target is dollar-, sector-, and beta-neutral within floating-point tolerance, at most
unit gross and at most 10% diagonal variance share per name. Target around 9% annualized forecast risk,
without leveraging an under-target book. The ADMM term is the L1 norm of the difference from the previous
same-phase target. It is not a smooth penalty. Cap risk and report any observed vol shortfall.
The replay charges actual turnover, not the ADMM estimate, and defers the whole rebalance if any required
open is missing, including the RTX gap.

## Evidence and decision

Record costs at 0, 2, 5, 10, and 15 bp per side with 50 bp/year borrow. Use the canonical 20-fold CPCV,
PBO, DSR, incumbent correlations, four stresses, and fresh-rebuild bitwise prefix tests. The canonical
stress has a 63-offset compatibility requirement for an R63 primary. The study's separate 42-offset run
uses independent optimizer state and is the registered phase average. Use a paired Politis–Romano
stationary bootstrap with 20,000 CUDA resamples, expected block length 21, and White Reality Check and
Hansen SPA against the same B0 + Macro V3 dated benchmark. Use the candidate's marginal 25% blend
log return differential in both family tests.

Report both requested Sharpe comparison floors (1.10 at 5 bp and 0.90 at 10 bp) and the unchanged stricter
canonical 1.00 floor at 10 bp. Use the Formal Recursive Discovery and Shadow Meta-Allocator tools unchanged.
The shadow counterfactual admits the already selected 5 bp sleeve at its first actionable review with a
2.5% cap and compares exact wealth against the same control replays. A positive result cannot grant promotion,
a sealed look, or capital authority.

Provision H100, G4, or A100 high-memory first through the scoped Colab bridge, with the requested
60-minute lease and 180 KiB transport. Record exact device, runtime, transport, input and output hashes,
wall/GPU timing, seed models and cleanup. Private S3 holds large receipts; only verifiable aggregates
and an ontology proposal go into Git.
