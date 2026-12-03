# ALPHA-39 — Colab L4 development results

**Verdict: NO_PROMOTION.** The 12-trial, equity-only development sweep completed on a single Colab L4 lease.
The preregistered GAT + XBRL / Ledoit–Wolf ADMM / R63 primary reached **−0.0119 at 5 bp** and **−0.1020 at 10 bp**,
below the 1.10 and 0.90 research floors and the stricter canonical 1.00 floor at 10 bp. Its 42-offset averages
reached +0.1998 and +0.0937. Neither the canonical
incumbent blend nor the formal shadow allocator showed a positive marginal benefit. No alternative trial is
promoted. **Sealed looks: 0.** This is research evidence, not a capital authorization.

[Preregistration](alpha39-preregistration.md) · [Bound receipt](../receipts/alpha39-colab-development.json) ·
[Ontology delta](alpha39-colab-development-ontology-delta.json)

## GPU execution and data checks

The authorized Colab bridge rejected both A100 shapes and then assigned **NVIDIA L4** with 23,659,151,360 bytes of VRAM, PyTorch `2.14.1+cu130`, and CUDA `13.0`. This is the requested fallback evidence, not a run on H100, G4, or A100-HIGHMEM. A gateway disconnect occurred before upload. The resumed launcher verified and reused the same runtime and session; it did not allocate a second GPU. The original lease was 60 minutes.

The pack contained **138 registered equities**, 2,012 sessions (2016-01-04 through 2023-12-29), 5,955 filings
(1,488 10-Ks and 4,467 10-Qs), and 113,803 admitted XBRL facts. The latest filed date was 2023-12-21.
No crypto rows or sealed inputs were used. All 5,955 filings had an encoding; this means full filing coverage
over the registered excerpts, not encoding every filing's full text.

ModernBERT and FinBERT each encoded 12,376 retained sections in BF16: 5,650 MD&A, 5,154 risk, 1,384 business,
and 188 labelled body fallbacks. The graph included 117 issuer mentions near commercial language across 25
filing issuers; these are inferred links, not verified supplier contracts. Re-encoding the edited filing
preserved all 31 earlier issuer filings bitwise. The feature, graph, and GAT audit found 8 earlier refits and
predictions bitwise unchanged and changes in the window starting on the effective date (2020-11-02).

Encoding took 158.613 synchronized CUDA elapsed seconds; the GPU score stage took 67.433 seconds on the same basis. These are stream elapsed times, not summed kernel occupancy. The five-seed checkpoint round trip reproduced predictions bitwise. SHA-256:
`26a28374e818a2ab8d1778daac0fcbd4327041f7ce2ae1c7bc9601de2176a0b0`.

Study pack: `67524a5c75bd49f8a4c6597a6a17cc901881d72e5dffa56d40ed2e31c20dfb3b`. Workload commit: `4aabe19b0d1f8fcee2d1e1f28684653b330df8e5`. Worker ZIP: `5fb13334093797257ed754ebaada75355f6ce7c77991e89587b865e2f0647300`. Preregistration file: `221990be73b2e82ce134b6324add992677f15795f544ebc95aff68fe3ef861bf`.

## All 12 registered trials

Sharpe ratios are annualized; costs are bp per side with 50 bp/year short borrow. The 42-offset column computes Sharpe on the daily mean return across independently sized and replayed offsets. The primary was fixed before scoring. Do not substitute a stronger retrospective arm.

| Model / optimizer / cadence                      | Offset 0, 5 bp | Offset 0, 10 bp | 42 offsets, 5 bp | 42 offsets, 10 bp |
| ------------------------------------------------ | -------------: | --------------: | ---------------: | ----------------: |
| nlp_displacement_only/rank_neutral/R63           |        +0.1779 |         +0.0854 |          +0.4629 |           +0.3684 |
| nlp_displacement_only/rank_neutral/R126          |        +0.4268 |         +0.3832 |          +0.5832 |           +0.5324 |
| nlp_displacement_only/lw_cov_l1_admm/R63         |        +0.2650 |         +0.1729 |          +0.4293 |           +0.3276 |
| nlp_displacement_only/lw_cov_l1_admm/R126        |        +0.0812 |         +0.0383 |          +0.5645 |           +0.5117 |
| xbrl_plus_nlp_linear/rank_neutral/R63            |        +0.1634 |         +0.0713 |          +0.2774 |           +0.1799 |
| xbrl_plus_nlp_linear/rank_neutral/R126           |        +0.2884 |         +0.2432 |          +0.3173 |           +0.2644 |
| xbrl_plus_nlp_linear/lw_cov_l1_admm/R63          |        +0.4815 |         +0.3881 |          +0.3528 |           +0.2490 |
| xbrl_plus_nlp_linear/lw_cov_l1_admm/R126         |        +0.2768 |         +0.2328 |          +0.3305 |           +0.2770 |
| xbrl_plus_nlp_gat_end2end/rank_neutral/R63       |        -0.0664 |         -0.1592 |          +0.1905 |           +0.0868 |
| xbrl_plus_nlp_gat_end2end/rank_neutral/R126      |        -0.1910 |         -0.2353 |          +0.0907 |           +0.0354 |
| **xbrl_plus_nlp_gat_end2end/lw_cov_l1_admm/R63** |        -0.0119 |         -0.1020 |          +0.1998 |           +0.0937 |
| xbrl_plus_nlp_gat_end2end/lw_cov_l1_admm/R126    |        -0.1884 |         -0.2290 |          +0.1105 |           +0.0565 |

The best offset-0 arm at 5 bp was `xbrl_plus_nlp_linear/lw_cov_l1_admm/R63` at +0.4815. The strongest 42-offset arm at 5 bp was `nlp_displacement_only/rank_neutral/R126` at +0.5832. Neither comparison clears the 1.10/0.90 research floors.

The primary's median noncash forecast volatility was 2.39%; realized 5 bp volatility was 2.52%. All 10,584 noncash reviews across the family were below 8% forecast volatility; the largest was 5.51%. The under-target book was not levered up. These observations report attained risk, not a proof that the intended risk target was infeasible for every possible portfolio.

Across the family, the maximum gross was 1.0000000000, the largest diagonal variance share was 6.0000%, and the largest absolute dollar, sector, and beta residuals were `1.200e-15`, `6.444e-16`, and `1.235e-15`, respectively. The primary's maximum ADMM primal residual was `8.682e-04`. At least one primary review discarded the full ADMM step during feasibility repair. This is a feasible fixed-iteration result, not a certificate of an exact numerical optimum.

An independent readback reproduced the GPU primary's returns at every cost and the family zero-fee Sharpes. RTX was held stale on March 31, April 1, April 2, and April 3, 2020. The primary had no scheduled rebalance to execute on those opens and executed no orders on them. The quote-gap regression separately proves that a scheduled complete rebalance defers when a held or targeted name is unquoted.

## Familywise bootstrap

The CUDA stationary block bootstrap drew 20,000 resamples, with a mean 21-session block, from the registered phase paths. White’s Reality Check and Hansen SPA used the paired marginal daily log return of the 25% candidate blend versus B0 + Macro V3.

| bp / side | White Reality Check p | Hansen SPA p |
| --------: | --------------------: | -----------: |
|         0 |                0.8209 |       1.0000 |
|         2 |                0.8287 |       1.0000 |
|         5 |                0.8379 |       1.0000 |
|        10 |                0.8545 |       1.0000 |
|        15 |                0.8682 |       1.0000 |

The familywise tests did not reject at a 5% level at any cost.

## Canonical portfolio evaluation

The equity-only adapter called the unmodified `bayn-playground evaluate` engine with `defer_unquoted=True`.
The ordinary CLI cannot load an archive without crypto members. The adapter kept those members out and supplied
CUDA-built targets for the full registered family and for fresh fits on purged folds. The canonical evaluator's
`compute_target: local-cpu` describes its replay and statistics engine, not a fallback for transformer inference,
GAT, ADMM, or the stationary bootstrap. The canonical stage took 747.113 wall seconds on the same lease.

| bp / side |  Sharpe |    CAGR | Max drawdown | Annual traded notional |
| --------: | ------: | ------: | -----------: | ---------------------: |
|         0 | +0.0789 | +0.167% |       7.760% |                4.5808× |
|         2 | +0.0425 | +0.075% |       7.884% |                4.5814× |
|         5 | −0.0119 | −0.062% |       8.070% |                4.5823× |
|        10 | −0.1020 | −0.291% |       8.379% |                4.5839× |
|        15 | −0.1907 | −0.519% |       8.688% |                4.5855× |

At 5 bp, one-way turnover (half of total traded notional) was 2.2912×/year.
Daily correlations were `rho_B0 = −0.04149` and `rho_MacroV3 = −0.00663`.
A 25% blend lowered Sharpe from +0.4902 to +0.4836 (−0.00657) and CAGR from 2.196% to 1.654%.
All 12 scheduled paths were distinct, and all 23 fresh-rebuild prefix checks were bitwise equal.
The canonical evaluator returned no PBO at either fee: the fold matrices were incomplete, including an undefined
primary test Sharpe on split 0. The primary had 6 positive test splits out of the 20 registered at each fee.

| Diagnostic                                   |          5 bp |         10 bp |
| -------------------------------------------- | ------------: | ------------: |
| Canonical PBO                                | Not estimable | Not estimable |
| Deflated Sharpe probability                  |        0.1403 |        0.0932 |
| `ex_top_1` (JPM removed), Sharpe             |       −0.0165 |       −0.1068 |
| `inverse_vol_20`, Sharpe                     |       +0.2517 |       +0.1577 |
| `one_day_execution_lag`, Sharpe              |       −0.0465 |       −0.1369 |
| `phase_average` (all 63 R63 offsets), Sharpe |       +0.1385 |       +0.0295 |

The canonical phase stress spans all 63 offsets for the selected R63 cadence. The preregistered GPU sweep
averages 42 offsets for **each** arm; its table is separate. Neither phase statistic substitutes for the primary.

## Formal incumbent comparisons

- **Recursive Discovery** (`run-recursive-discovery.ts`): `REJECT_CAPACITY` and an estimated capacity ceiling of
  $0 at the preregistered $250,000 reference AUM. Its retrospective diagnostic on the already generated return
  paths had 20 splits (PBO 0.050; median OOS Sharpe −0.3680), zero DSR and HAC-adjusted DSR probabilities, and mean
  incremental log growth of −0.000653559 per session under that evaluator's cost model. This retrospective PBO is
  not a substitute for the undefined, fresh-refit canonical PBO above.
- **Shadow Meta-Allocator** (`run-meta-allocator-shadow.ts`): same calendar and identical snapshots before
  candidate admission. ALPHA-39 was allocated on 1,759 sessions from its first actionable date, 2017-01-04,
  with a 2.5% maximum weight. Relative to B0 + Macro V3 alone, the exact terminal wealth ratio was
  `118810290844/118880607471`, for marginal cumulative log growth `−0.0005916644646452226523075027502120283975282`
  (about −5.92 bp total in log-wealth units). Both tools returned no live capital authority.

## Verified evidence and cleanup

The bridge used 184,320-byte chunks with a five-second pause every six calls. It confirmed `delete_session`,
`delete_runtime`, then `list_runtimes == []`; a separate readback also found zero scoped runtimes. No H100/G4 was
requested on the steered retry, and neither T4 shape was reached after the L4 succeeded. No CPU modeling fallback ran.

Authenticated S3 GETs matched byte length and the SHA-256 in each object key. Unsigned GETs to the canonical receipt
and checkpoint returned HTTP 403. Git stores only the report and summary metadata, not raw inputs, models, or daily
paths. The versioned ontology delta is a reviewed-data proposal, not a live ontology write. The AgentRun did not
advertise the optional `record_research_experiment` tool, so there is no audit DB write receipt.

- `canonical.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-39/0efbaa24159322fb7af322367a9f49daf9f9c92f60ce524144d61b0ab5ce04c6.json`
- `gpu.json`: `s3://agents-artifacts/bayn-research-results/ALPHA-39/bc33ec0cc20db652ffeda97378c873793ccafde55796eb52682a301f48653a4d.json`
- `private/checkpoint.npz`: `s3://agents-artifacts/bayn-research-experiments/alpha39/26a28374e818a2ab8d1778daac0fcbd4327041f7ce2ae1c7bc9601de2176a0b0.npz`
- `private/diagnostics.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/2e3f12ae5c1c53923eced60357120a223a6b1e13ef518dbc72a8c898b92d554b.json.gz`
- `private/encoding.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/fd538fc9e8b25e5e5305bc159b86ae91229040c335a3b3038464bb5db3a349d9.json.gz`
- `private/family.npz`: `s3://agents-artifacts/bayn-research-experiments/alpha39/4f28bd3fb3a2f28893e1282ed7aa53bf1da31ccfb7e7b5d65534bdadddc2d442.npz`
- `private/gpu.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/9bbd7816d98f74ae4a07df26accb046c45960ff90424be75578321ef4c2be99e.json.gz`
- `private/recursive.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/efe0ba503f323f567a039a58587f547ab1e4a240ad7c33c4c06a7271f9d2841b.json.gz`
- `private/shadow-control.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/d78f54edd28f4c3adf7928aac9d64b3b763f9d6aa112aa7e9274b86e51379f1f.json.gz`
- `private/shadow-with-alpha39.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/5c15082b60bca27634e77ce20a0baf1aa9c7ae979625cb6a3cbab0bff3c92b98.json.gz`
- `private/transport.json`: `s3://agents-artifacts/bayn-research-experiments/alpha39/c2bd6ee0bdd621c9632913d8f70353d4374c6eff7406e488054008bd7962e0e4.json.gz`
