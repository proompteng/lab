# Jev 1.14 AutoResearch: development calibration and replay approvals

**Wave 12-2 · 2026-12-12 · NO_PROMOTION.** Keep the live questions, gates, portfolio and risk settings unchanged.
On 68 walk-forward checks, logistic regression improved Brier over raw Jev support (0.259916 versus 0.292778)
but lost to both a constant 0.5 (0.250000) and the training-fold win rate (0.259068). The only positive
walk-forward Sharpe, CatBoost's, reversed sign under leave-one-session-out. Three check sessions are not enough
to qualify a trading policy.

`BAYN-W12-2-JEV-AUTORESEARCH-20261212` is a CPU study of retained **v44** paper decisions using the **v46 ranking
arithmetic**, not new v46 inference or a v47 backtest. Jev spend was $0. No editor, Jev provider, broker,
deployment, database write or Colab session was started. Both [approval proposals](#operator-approvals) are unexecuted.

## What the obstruction gate changes

The [original calibration audit](jev-v44-calibration.md) counted 707 funded proposals across November 24–25.
The question-contribution receipt independently sums to 82 passes and 283 **sole** obstruction vetoes.
Keep confirmation and stop invalidation at ≥0.70. Replace only `target_obstructed ≤ 0.30` with
[`labelTargetObstruction`](../../services/bayn/tools/jev/target-obstruction-reference.ts) equal to `ABSENT`.
The reference checks for two strict local highs (long) or lows (short) at exactly the same price strictly
between the funded entry and target. Incomplete windows stay unavailable. A broader visual zone may still exist.

| 2026 session      | Evidence                         | Proposals | Old pass | Sole veto | Released | New pass |
| ----------------- | -------------------------------- | --------: | -------: | --------: | -------: | -------: |
| Nov 24            | Sealed native decisions          |       302 |       32 |       124 |      121 |      151 |
| Nov 25            | Proposal projections             |       389 |       47 |       154 |      153 |      200 |
| **Audit overlap** | **Observed**                     |   **691** |   **79** |   **278** |  **274** |  **351** |
| Dec 2             | Separate development projections |       122 |       13 |        65 |       54 |       65 |
| Dec 3             | Separate development projections |       185 |       21 |        79 |       77 |       97 |

- Among the 278 observed sole vetoes the reference releases 274, blocks three and withholds one. Of 79 old
  passes, it blocks one and withholds another. That is **272 more passing proposals**, not 272 additional trades.
- Sixteen of the original 707 lack individual evidence, including five sole vetoes and three original passes
  (reconciled by session and setup). The full-audit bounds are **274–279 releases** and **351–359 new passes**.
  The other eight missing proposals fail at least one unchanged gate. December cannot fill this gap.
- On the 687 complete audit charts the Noul's Brier against this narrow event was 0.145990. Low (≤0.30):
  2 present, 220 absent, 1 unknown. Middle: 10 present, 455 absent, 3 unknown. None scored ≥0.70.
  This measures agreement with a chart definition, not target-first probability.
- Of the 91 eligible **filled** episodes across all four dates, 86 had `ABSENT`, two `PRESENT` and three
  `UNKNOWN`. All five that would be dropped were positive after the estimated fee (21.19 bp summed across
  those fills using each fill's original equity denominator). The released proposals have
  no matched counterfactual exits. Neither count identifies the change in one-position portfolio P&L.

### Evidence boundaries

The Node [audit CLI](../../services/bayn/tools/jev/autoresearch/cli.ts) reproduced all 252 November 24 decision
documents, including the native request, handoff and response bindings. It counted 931 chart and 189 entry
requests; 45 candidates lacked usable completion evidence. The remaining 696 proposals come from read-only
Auto Ontology projections of `public.autonomous_cycle_shadow_decisions`. The adapter verifies proposal IDs and
rebuilds chart hashes from the retained bars, using the original NFLX cut for one incomplete reconstruction.
These projections are **not** complete signed batches. The full evaluation-receipt table was unavailable to
this job. Direct standby and ClickHouse clients could not establish authorized reads; Auto Ontology returned
the SQL and results for both the shadow decisions and the IEX bars.

The [inventory cutoff](../../services/bayn/tools/jev/calibration-inventory.ts) is exclusive: December 7, 2026.
The reader checks archive and member digests, selects just the four development dates before decoding records
and does not use future bars, the later sessions or any sealed panel. Of 100 selected decision records, 96
had fills. Five cuts after 15:40 ET were excluded by clock, leaving 23, 38, 12 and 18 closed, non-overlapping
US equity positions. Every fill and exit must be ordered and inside the same regular session. The join uses
cycle, symbol, selected setup, proposal, side, timestamps and funded gain/loss, plus the native decision hash
where available. **Five of the 91 flattened Noul triples disagreed with the selected setup.** Use the bound
per-setup answers, not the first answer in a map.

## What was fitted

The [feature code](../../services/bayn/research/src/bayn_research/jev/features.py) turns earlier hypotheses into
inputs, not assumed alpha. The six Wave 7–9 experiments returned by the ontology ledger were all `NO_PROMOTION`.
Wave 10's development preregistration supplied the opening dispersion definition:
`s3://agents-artifacts/bayn-research/2026-12-12/wave10/w10-2-dispersion-regime-catchup/prereg.json`
(SHA-256 `04190ea6d155062dcd6c4ea45ab2afa10ecdb1af24ffd90e0e0d31259b07c6fd`). No historical OOS returns
enter this study.

- All four arms use the same observed outcome: gross paper P&L less the recorded estimated regulatory fee,
  positive versus nonpositive. It is not all-cost net P&L or a target-before-stop label.
- Raw support `s = min(setup, stop, 1 − obstruction)` is a structural score. For each arm's probability-like
  output `p`, compute `k = round(10000 p)` and rank by `(k G − (10000 − k) L) / (10000 L)` with positive
  integer-micro gain `G` and loss `L`. This is [the actual ranking term](../../services/bayn/src/jev/decision.ts).
  We also report the requested `p G/L` shorthand separately. Neither unbounded rank belongs in Brier or log loss.
- Linear fits a standardized affine ridge (`α=10`), clipped to [0,1], to nine Jev features: the three setup
  Nouls, support/resistance/base presence and the three Box confidences. Logistic (`C=0.1`) and CPU CatBoost
  (64 trees, depth 3, learning rate 0.05, seed 12) add the code features below. No hyperparameter grid was
  selected on these checks. All-missing training columns drop out. Logistic uses training medians, missingness
  indicators and training scaling; CatBoost handles missing values natively.
- The [signal study](jev-signal-study.md) and full portfolio evaluator have different targets. Here, **kept**
  means positive rank on an already filled row. This is a deletion-only diagnostic, **not** a deployed entry
  rule. Sum kept `net_pnl_usd / equity_usd` by session, including zero days. Do not reroute or replace a fill.
  Sharpe uses sample standard deviation and √252. Calmar divides compounded annual growth by maximum drawdown,
  including starting NAV. A zero drawdown gives no Calmar. Annualization over a few days is unstable.

### Information available at the cut

The 17-symbol bundle universe yielded 26,346 first final IEX bars from `signal.intraday_bars_1m_v2`.
In that universe 81 symbol-minutes had revised values and 1,418 arrived more than two seconds after minute
completion. Use the earliest ingested final version, only once the reported millisecond has elapsed by the
observation and the bar has completed by the decision's range end. This is a database availability proxy, not
proof of worker delivery. The deterministic obstruction label instead uses the original hash-matched chart.

| Code feature                                                        | Definition and coverage out of 91                                                                                                                                                      |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Obstruction, modeled reward/risk                                    | Repeated-level indicator 88; exact funded `G/L` 91                                                                                                                                     |
| [SPY wind](../../services/bayn/src/jev/cross-asset-alpha-signal.ts) | Side-signed completed five-minute return 91; no sizing change                                                                                                                          |
| Catch-up                                                            | Signed 15-minute leader mean minus follower return: `(SMH + NVDA)/2` 57; `(2 TLT + QQQ)/3` 0. Exclude self-leads. No TLT bars returned; no neutral substitution.                       |
| Opening drive, RVOL, VWAP                                           | Signed distance to the five-minute range edge 91; minute volume / mean of five prior minutes 90; signed distance to observed session volume-weighted VWAP now and five minutes back 91 |
| Dispersion                                                          | At or after 09:45 ET, population standard deviation of stock open-to-minute-15 returns with ≥4 endpoints, excluding benchmark ETFs: 90                                                 |
| G1                                                                  | IEX bid size / funded maximum quantity, checked against the recorded coverage: 91. Fourteen shorts were below 90%.                                                                     |
| BE30                                                                | Pre-entry target room ≥30 bp: 12 of 91 true. Realized activation is never an entry feature.                                                                                            |

A separate [BE30](../../services/bayn/src/jev/profitability-policy.ts) path check excluded 76 multi-fill
episodes and five without complete in-position minutes.
None of the ten remaining single-fill paths armed on complete bars. This is **not** a simulated break-even
fill or an estimate of a stop overlay. No overnight return is credited.

### Out-of-fold results

The [calibrator](../../services/bayn/research/src/bayn_research/jev/calibration.py) trains on earlier sessions
only, purging complete decision-to-exit intervals with a 45-minute embargo. November 24 warms up the first
fold; November 25, December 2 and December 3 are disjoint expanding-window checks (68 rows, 35 positive).
LOSO holds out each whole session in turn (91 rows, 49 positive); it can train on later dates and is
**retrospective**, never an acceptance split. Log loss uses natural logs. The archive retains unrounded
predictions, weights, training medians, feature importances and daily paths.

| Split | Arm      | Kept |  Brier ↓ | Log loss ↓ |   AUC(p) | Rank AUC | p G/L AUC |     Sharpe |     Calmar |
| ----- | -------- | ---: | -------: | ---------: | -------: | -------: | --------: | ---------: | ---------: |
| Walk  | Raw      |   16 | 0.292778 |   0.789090 | 0.545455 | 0.271861 |  0.265801 | -23.627618 | -77.031665 |
| Walk  | Linear   |   15 | 0.308616 |   2.819756 | 0.507359 | 0.386147 |  0.279654 | -29.596650 | -77.648129 |
| Walk  | Logistic |    9 | 0.259916 |   0.719488 | 0.592208 | 0.451082 |  0.277056 |  -0.227545 |  -3.220969 |
| Walk  | CatBoost |   15 | 0.268142 |   0.738964 | 0.578355 | 0.453680 |  0.292641 |   2.842369 |  63.211981 |
| LOSO  | Raw      |   25 | 0.283535 |   0.769873 | 0.530855 | 0.308066 |  0.305151 |  -5.132696 | -33.802205 |
| LOSO  | Linear   |    7 | 0.280034 |   1.128610 | 0.452381 | 0.378037 |  0.300777 |  -3.241969 | -39.674142 |
| LOSO  | Logistic |    4 | 0.265385 |   0.740860 | 0.558309 | 0.445578 |  0.313897 |  19.067919 |          — |
| LOSO  | CatBoost |   10 | 0.253794 |   0.705791 | 0.597182 | 0.486395 |  0.327988 | -10.918589 | -60.768330 |

CSCV estimates selection risk for the **four-arm family**, not four independent PBOs. We use
[Bayn's symmetric split statistic](../../services/bayn/research/src/bayn_research/intraday/gates.py) on the
fixed OOF paths. Constant halves score zero and a median tie fails. Flat daily blocks require no additional
cross-day purge. Daily walk-forward PBO is **unavailable** (three days, minimum four groups). Four retrospective
LOSO days give 0/6 failures. A secondary six-group check on consecutive half-days removes one interval
crossing 12:45 ET: walk 1/20 (0.05), LOSO 3/20 (0.15). Same-day halves are dependent; they do not create
independent sessions. CatBoost's three walk returns were +4.6914, −2.6858 and 0 bp. Do not select on this result.

## Operator approvals

### A. Jev feature bank, not a production request

[AutoResearch](https://docs.typesafe.ai/cookbooks/autoresearch_feature_discovery.md) and
[composite scoring](https://docs.typesafe.ai/patterns/composite-scoring.md) motivate one typed answer per
attribute and a separate fitted combiner. The [bank and full rubrics](../../services/bayn/research/src/bayn_research/jev/questions.py)
propose **14** questions. Their predictive value is unmeasured.

| Primitive | Atomic features                                                                                        | Combiner input                            |
| --------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| Score     | Rejection wick, compression, follow-through, volume participation, exhaustion, displayed bid fragility | Five ordered descriptions each; score / 4 |
| Noul      | Defended shelf, failed escape, opening-range retest, VWAP reclaim, leader lag                          | Presence probability                      |
| Choice    | Structural phase, breadth regime, pressure side                                                        | Every named class probability             |

The Python and TypeScript linters share [rules](../../services/bayn/research/src/bayn_research/jev/jaggedness.json)
for the [nine jaggedness modes](https://docs.typesafe.ai/model-jaggedness.md): literal/atomic wording,
arithmetic, time comparison, indirection, excess state, injection cues, contradictory criteria, option order and
generation. These are conservative syntax checks, not a guarantee of semantic correctness. Require ≤32 questions,
≤128,000 UTF-8 bytes, ≤4,096 bytes of semantic state, no hashes or raw numeric dumps in state, and a referenced
PNG asset for Box. The retained builders are audited, not rewritten: all 931 chart and 189 entry requests raised
hash and numeric-state flags. The new bank uses a semantic `completed_candles` reference rather than the native
hash-bearing asset key. It is a **research-only** [image request](https://docs.typesafe.ai/images.md).

**Approval unit:** `plan.json` plus its exact `requests.ndjson` in the private operator archive. Both linters
accepted all 182 requests (91 distinct 640×384 charts × two option orders). The maximum body is 12,201 bytes.
An approved research executor must preserve each line's bytes without LF, include `TypeSafe-Danger-Zone-Images: true`,
send the request body alone, and make no retries. The plan binds each body hash, cache key, proposal and order.
Never submit the plan or analysis data as model state.

At [Jev 1.14 pricing](https://docs.typesafe.ai/models.md) of $0.042/M input and $0 output, the estimate is
**1,205,858 input tokens = $0.050646036** (50,736 microdollars after rounding each call up). Each estimate is the
observed old chart input tokens plus `ceil(new compact non-asset JSON bytes / 4)`. This deliberately counts the
old prompt too; the new image tokenization and actual bill are not known. Budgeting 65,536 input tokens per
request gives $0.500957184 before per-call rounding. No new answers or accepted edits are reported.

After approved inference, supply ordered NDJSON lines `{"requestSha256":"…","response":{…}}`. Use `bind-cache`
below. [Replay](../../services/bayn/research/src/bayn_research/jev/replay.py) checks model, usage, keys,
probabilities, Score legends and expectations. It rejects a changed Choice winner or >0.10 absolute probability
drift on reversal. An exact `cooksafe.JsonCache` miss cannot dispatch. [Discovery](../../services/bayn/research/src/bayn_research/jev/discovery.py)
takes `propose(bank, training_feedback) -> Edit` and an answer resolver. Each add, revise or drop must improve
**all three** of check Sharpe, log loss and Brier strictly on the next disjoint block of at least two sessions.
Ties and undefined metrics fail. No check labels reach the proposer. Reserve fresh development sessions before
starting another search; the dates in this report have been inspected. The GEPA adapter restricts a replayed
`current_candidate` to a single wording revision. It does not expand native editor permissions.

### B. Native GEPA diagnostic, separate approval and budget

`gepa.json` is a concrete `bayn.jev-gepa-study.v1`. It pins the [published Kargo image and revision](https://github.com/proompteng/lab/commit/4cc03272d914ba54b92264cb1f43900c15b49dc8)
and the v46 baseline. The free `opencode-research` editor (`glm-5.3-flash-free`) can edit only `entry`.
It cannot install the new questions or change thresholds. Seed 12, two search evaluations, one editor attempt,
3,600 seconds, 2,048 Jev calls per pass, **10,240 calls total** including later baseline, challenger and
unchanged repeat. At 65,536 input tokens per call that budget represents $28.18572288 before rounding, **not**
the cost of packet A. CPU, data and research allocations are unknown, not zero.

Use the equity-only 2023-11-27 and 2023-11-28 development REST captures, in that order. Each has 11 acquired
symbols, modeled delivery and counterfactual asset eligibility, **not** original live arrivals. The later block
is a diagnostic on previously studied development data, not OOS. Only policy, inference, replicate and build
differ from the retained momentum inputs. The current tariff applies to the replay clock, not a historical invoice.
The mixed-market original capture is not a GEPA input.

From the operator directory, restore the two `arrivalMember` files specified by `PROVENANCE.json` to their relative
`destination` paths. Verify both private tar digests and both compressed member digests. Run the offline freeze
below. Only with separate operator approval use the [native GEPA runbook](jev-optimization.md), from that same
directory, in the pinned image with its exact clean source checkout, isolated accounting, six distinct empty replay
databases (the editor also occupies a reservation ordinal) and the normal signed workflow. Never use production accounting. A failed
reservation is not retryable. No proposal in either packet grants execution authority.

## Reproduction and private receipts

The directory immediately before each filename is the **SHA-256** of the archive or JSON. Authenticated GET
reproduced every digest; anonymous HEAD returned **403** for all three.

- Analysis, inputs, projections, predictions and checks:
  `s3://agents-artifacts/bayn-research/2026-12-12/wave12/w12-2-jev-autoresearch/79c9f83f16e5722d4f883053fea747190db2e9b1d5712d14f3483d1cd552685f/analysis.tar.gz`
- Operator bank, costs, GEPA manifest and source bindings:
  `s3://agents-artifacts/bayn-research/2026-12-12/wave12/w12-2-jev-autoresearch/3dd70e63914459f0504bf54f26fb388a7b00d8995d5878b0d0a4e6a16ba2686b/operator.tar.gz`
- [Auto Ontology review delta](ontology/README.md#agentrun-knowledge-deltas), not a live catalog change:
  `s3://agents-artifacts/bayn-research/2026-12-12/wave12/w12-2-jev-autoresearch/feee89979c5651f5641708803413e4f60d41236541a7235b2c95526d8b590336/knowledge-delta.json`

Use the checkout at `e790f37e25112a9454e360ed78c6888e8446731c`. Prepare a private directory `$W` outside the checkout.
Extract the verified archives separately into `$W/analysis` and `$W/operator`. Restore the three `inputFiles`
from `analysis/PROVENANCE.json` under their listed names in `$W`. The input archives are byte-pinned; do not
unpack the mixed-session bundle manually. Use the Bayn research environment with CPU PyTorch, CatBoost 1.2.8,
cooksafe 0.4.2 and boto3, plus the repository's frozen Bun dependencies. Exact fitted-library versions are in
the analysis provenance. Run from the repository root with Python 3.12, Bun 1.4.2 and Node 24.11.1:

```bash
set -eu
umask 077
export PYTHONPATH="$PWD/services/bayn/research/src"
export PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 MKL_CBWR=COMPATIBLE
A="$W/analysis"
O="$W/operator"
(cd "$A" && sha256sum -c MANIFEST.sha256)
(cd "$O" && sha256sum -c MANIFEST.sha256)
(cd services/bayn && bun build tools/jev/autoresearch/cli.ts --target=node \
  --external tigerbeetle-node --external @platformatic/kafka --outfile="$W/cli.mjs")
python -m bayn_research.jev export "$W/native.zip" "$W/cuda_bundle.tar.gz" "$A/ao.json" "$W/export"
(cd "$W/export" && sha256sum -c "$A/inputs.sha256")
node "$W/cli.mjs" audit "$W/export/decisions.ndjson" "$(jq -r .sha256 "$A/audit.json")" "$W/audit.json"
node "$W/cli.mjs" project "$W/export/projections.ndjson" "$(jq -r .sha256 "$A/projection.json")" "$W/projection.json"
python -m bayn_research.jev study "$W/cuda_bundle.tar.gz" "$W/contributions.tar.gz" \
  "$W/audit.json" "$W/projection.json" "$A/prints.json" "$W/out"
node "$W/cli.mjs" lint "$W/out/requests.ndjson" "$(jq -r .sha256 "$O/plan.json")" "$W/out/lint.json"
cmp "$W/out/study.json" "$A/study.json"
for file in requests.ndjson plan.json lint.json; do cmp "$W/out/$file" "$O/$file"; done
node "$W/cli.mjs" editor > "$W/editor.json"
cmp "$W/editor.json" "$O/editor.json"
(cd "$O" && python -m bayn_research.jev freeze-gepa editor.json blocks.json "$W/frozen.json")
cmp "$W/frozen.json" "$O/gepa.json"
```

Node must reproduce the native PNG bytes. The freeze runs the actual Python study validator, checks the files
and then runs the TypeScript source and backtest validators. It never submits the manifest. The optional
post-approval cache step is `python -m bayn_research.jev bind-cache "$O/requests.ndjson" "$(jq -r .sha256 "$O/plan.json")" "$RECEIPTS" "$RECEIPTS_SHA256" "$W/cache.json"`.
Repeat `study` with a new output directory and `--cache "$W/cache.json" --cache-sha256 <verified-digest>`.
These commands do not contact a provider.

For focused checks, run `bun test tools/jev/autoresearch` from `services/bayn` and
`python -m pytest src/bayn_research/jev` from `services/bayn/research`. The latter is explicit because the
research package's default test path is `tests/`.
