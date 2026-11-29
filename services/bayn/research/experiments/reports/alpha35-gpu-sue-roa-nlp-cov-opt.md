# ALPHA-35: Development-only CUDA XBRL and SEC filing changes

**NO_PROMOTION.** The preregistered filing-aware R63 ADMM candidate led all 12 trials with
**+0.503 Sharpe at 5 bp** and **+0.425 at 10 bp**. It fell short of ALPHA-18B-FORMAL's +0.711
at 5 bp, a historical reference with a different signal and schedule, not a paired control.
ALPHA-35 used zero sealed looks and grants no live-capital authority.

## Registration and inputs

- The [12-trial preregistration](../preregistrations/alpha35.json) fixes the signal mix, solver, cadence,
  and primary before scoring (pre-scoring S3 JSON snapshot SHA-256:
  `0a123cd7629529580c8f4e53517a89d577d0a9b8d3d71bac1e5c85c42c40ed51`).
- The official SIP development pack (`1908634610ef2fa1c50ee2069a0a2f95f63fd9e5a29dfd8cd04cc5f9762aa5f3`) has 2,012 sessions
  (2016-01-04 to 2023-12-29) and 138 stocks in the pinned ALPHA-18 GICS roster. The
  [formal market scope](../../../formal/Bayn/TradingScope.lean) permits equity entries only.
  SPY is the causal beta reference; SHY is the cash reference. Neither enters the stock book.
  No crypto or holdout rows went to Colab.
- Original accession/period matches exclude subsequent comparative or amended XBRL values.
  The model uses seasonal net-income and ROA innovations divided by trailing firm-level seasonal
  volatility, gross profits/assets with operating-income fallback, margin trend and negative
  operating accruals. Missing fields receive neutral ranks; no accounting or executable price is backfilled.
- Frozen FinBERT scored 5,955 original 10-K/10-Q filings and
  16,759 sections. The latest admitted filing supplies the historical
  comparison's cosine similarity and sentiment change. A full following session elapses
  before a filing is usable at the close, and execution is at the next quoted open.
  The future-filing shock preserved weights through 2020-01-06 bit for bit and changed
  later weights by up to 4.767e-02.

## Live GPU results

| Signal mix                     | Optimizer | Cadence |  0 bp |  2 bp |  5 bp | 10 bp | 15 bp | 42-phase 5 bp |
| ------------------------------ | --------- | ------- | ----: | ----: | ----: | ----: | ----: | ------------: |
| `xbrl_sue_roa`                 | Rank      | R63     | 0.256 | 0.227 | 0.184 | 0.111 | 0.039 |         0.128 |
| `xbrl_sue_roa`                 | Rank      | R126    | 0.187 | 0.171 | 0.148 | 0.109 | 0.071 |         0.189 |
| `xbrl_sue_roa`                 | LW ADMM   | R63     | 0.298 | 0.269 | 0.225 | 0.153 | 0.080 |         0.426 |
| `xbrl_sue_roa`                 | LW ADMM   | R126    | 0.224 | 0.210 | 0.188 | 0.151 | 0.115 |         0.532 |
| `xbrl_4factor`                 | Rank      | R63     | 0.541 | 0.515 | 0.477 | 0.412 | 0.348 |         0.429 |
| `xbrl_4factor`                 | Rank      | R126    | 0.413 | 0.399 | 0.378 | 0.344 | 0.309 |         0.411 |
| `xbrl_4factor`                 | LW ADMM   | R63     | 0.520 | 0.491 | 0.447 | 0.374 | 0.301 |         0.556 |
| `xbrl_4factor`                 | LW ADMM   | R126    | 0.339 | 0.325 | 0.302 | 0.265 | 0.228 |         0.453 |
| `xbrl_4factor_plus_filing_nlp` | Rank      | R63     | 0.554 | 0.528 | 0.489 | 0.423 | 0.358 |         0.438 |
| `xbrl_4factor_plus_filing_nlp` | Rank      | R126    | 0.451 | 0.437 | 0.417 | 0.382 | 0.347 |         0.364 |
| `xbrl_4factor_plus_filing_nlp` | LW ADMM   | R63     | 0.580 | 0.549 | 0.503 | 0.425 | 0.347 |         0.447 |
| `xbrl_4factor_plus_filing_nlp` | LW ADMM   | R126    | 0.194 | 0.178 | 0.155 | 0.116 | 0.077 |         0.239 |

Every arm ran on CUDA over the entire calendar, including the 252-session warm-up,
all 20 purged CPCV splits (5/10 bp), three seeded four-window walk-forward screens,
42 independent phase schedules (5/10 bp), and 11 refitted sector omissions (5 bp).
The signal rules are fixed, so folds select and score candidates without fitting labels.
Each phase has its own previous target; execution charges actual traded notional and
calendar-day borrow, with the entire pending rebalance delayed across an unquoted name.

The float64 [Ledoit-Wolf covariance](https://doi.org/10.1016/S0047-259X%2803%2900096-4)
shrinks to scaled identity on trailing 252-session risk, does not fill executable prices,
and estimates beta on the same window. ADMM penalizes changes from the prior target
for that cadence. The risk budget caps gross at 1 and forecast volatility at 9%.
The primary realized 3.16% annualized volatility (median forecast 2.52%), short of the
8–10% target. The study did not relax the gross cap to reach the target.
Carrying uninvested exposure in SHY separately gave primary 5 bp Sharpe +0.530.

All emitted targets obeyed the constraints. The maximum absolute residuals for dollars,
sectors, and beta were 4.16e-16, 2.91e-16, and 5.55e-16,
respectively. Maximum gross was 1; maximum diagonal variance share was
9.999127%. The relative diagonal share uses realized portfolio diagonal risk
in its denominator, so the full feasible set is **not convex**. The convex relaxation supplies
an objective upper bound. 9,700 ADMM target solves bound on concentration and were handled with a separate
projection before feasibility verification. The worst relaxed upper-bound gap was 1.086e-03 in annual
objective units. These gaps are not a claim of exact global optimality on binding dates.

For all 12 5 bp paths, 20,000 synchronized [stationary-bootstrap draws](https://doi.org/10.1080/01621459.1994.10476870)
used circular blocks with expected length 21 and seed 35. Tests compare the entire family against
the daily 50/50 B0 and Macro V3 return: [White Reality Check](https://doi.org/10.1111/1468-0262.00152)
`p=0.84276`; [Hansen consistent SPA](https://doi.org/10.1198/073500105000000063)
`p=1.00000`. Primary bootstrap Sharpe 5th/50th/95th percentiles were
-0.026, 0.506, 1.040, with maximum drawdown percentiles
3.71%, 5.83%, 10.39%. Repeating 512 CUDA draws on the same real inputs
returned bitwise-identical statistics.

## Canonical and formal readback

The unchanged canonical evaluator ran all 12 arms at 0/2/5/10/15 bp with `--defer-unquoted` and 20 CPCV splits.
For the R63 primary it requires at least 63 phase offsets; the preregistered CUDA stress is separately
42 offsets. All 23 fresh price-prefix probes were bitwise equal. The canonical opening replay reproduced
all 12 GPU cost paths from their targets to a maximum absolute daily return difference of
4.441e-16.

| Stress                  | Sharpe at 5 bp | Sharpe at 10 bp |
| ----------------------- | -------------: | --------------: |
| `ex_top_1`              |         0.5356 |          0.4569 |
| `inverse_vol_20`        |         0.5497 |          0.4654 |
| `one_day_execution_lag` |         0.5301 |          0.4528 |
| `phase_average`         |         0.4068 |          0.3254 |

PBO was 0.4000 at 5 bp and 0.5500 at 10 bp. Selected 5 bp DSR was 0.7761;
signed 5 bp benchmark correlations were +0.02390 (B0) and +0.00624 (Macro V3).
Both cost Sharpe gates, PBO, DSR, and all four stress gates failed.
The 42 registered CUDA phase schedules did not start a pending order on 2020-03-31. An independent
probe ordered the last causal CUDA book at that actual unquoted RTX open. It verified zero trades
for four consecutive missing sessions and 137 orders at the fully quoted 2020-04-06 open.
This probe is not an extra scored trial.

`run-recursive-discovery.ts` screened all 12 dated checkpoint series after booked borrow
and before its own modeled cost, using a separate retrospective cohort and no prospective series.
The primary verdict was **REJECT_CAPACITY**, with daily incremental log growth
-0.0005513 and scalar orthogonality `false`.

`run-meta-allocator-shadow.ts` replayed the same 2,012 dates twice, with identical B0, Macro V3,
SHY and portfolio limits. Adding the candidate at a 2.5% micro-sleeve ceiling changed terminal wealth
from 128688006532 to 128857058142 USD micros.
The log of that terminal wealth ratio was **+0.00131279**, or **+1.6443 bp/year**.
The candidate was allocated on 1,759 sessions. The matched advisor control isolates the allocation
effect; the advisor versus a static 50/50 comparator does not. Ownership markers in this shadow scenario
are for notional sleeves, not evidence of disjoint underlying ETF holdings or a live trading grant.

## Compute and provenance

- The scoped gateway advertised Pro+ but rejected both Highmem and all advertised Standard GPU allocations.
  The connected Colab MCP admitted one owned Standard T4. The exact equity-only payload used 119 chunks
  of at most 180 KiB, with 5 seconds after every six and jitter on throttling. The installed CUDA 13
  batched LU kernel failed on this GPU. The same session verified the SPD Cholesky operations, then reran
  the unchanged study equations with the corrected solver. The runtime inventory after cleanup was empty.
- Device: **Tesla T4**; Torch **2.14.1+cu130**; CUDA **13.0**.
  The synchronized numerical stage took 379.87 s; numerical work
  plus measured FinBERT inference took **507.85 s**.
  These exclude transfer, dependency installation and model loading, and are not hardware utilization metrics.
- A matched, warmed 32-date covariance/optimizer benchmark on the Colab host took
  0.49197 s on GPU and 0.99839 s on its two-thread CPU
  (CPU/GPU ratio **2.03x**, median of three). Largest absolute numerical difference:
  **4.025e-16**. The CPU work is an independent check, not a scoring fallback.
- The exact run checkout was `50fd5ea0ce2f81340b901ab2381b277d716aeb82`.
  The [published source commit](https://github.com/proompteng/lab/commit/7abfe29862e08152ceb327fbd1f460e22703f9c3)
  has the identical Git tree. The private Git bundle preserves the exact tested identity.
- Auto Ontology was compiled for Agents and Bayn; its aggregate question timed out. The validated
  [knowledge delta](alpha35-ontology-delta.json) is a proposal, not a live catalog write.
  `record_research_experiment` was not advertised by the scoped memory endpoint.

All artifact paths are private and content-addressed. Their bytes were read back and verified by SHA-256.

| Evidence                               | Private artifact                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical receipt                      | `s3://agents-artifacts/bayn-research-results/ALPHA-35/0c63184a6a7008e20bf70afa253afedd27faa1c0968cf966c9154d0eab1de1da.json`                      |
| Formal evaluation                      | `s3://agents-artifacts/bayn-research-results/ALPHA-35/c07c1e775c01812fc6b7eacb8314f9bd71ea6817f24af01ad36a255d3374ac39.formal-eval.json`          |
| Formal input and checkpoint readbacks  | `s3://agents-artifacts/bayn-research-results/ALPHA-35/588a18f3f1cab28f284f7105d5968e883f8e72590853bca7df31326b59d78932.formal-checkpoints.tar.gz` |
| CUDA checkpoint and FinBERT deltas     | `s3://agents-artifacts/bayn-research-experiments/alpha35/d55b155693aa69fa2986de858535e997896c832e3020e86ee3d8137a0d749924.colab-checkpoint.zip`   |
| GPU receipt and transport verification | `s3://agents-artifacts/bayn-research-experiments/alpha35/1e4e9b19705999839e45b25ff13ee28177189a5d19f99f6af1d3eb6a6fbdb37f.gpu-evaluation.json`    |
| Preregistration                        | `s3://agents-artifacts/bayn-research-experiments/alpha35/0a123cd7629529580c8f4e53517a89d577d0a9b8d3d71bac1e5c85c42c40ed51.preregistration.json`   |
| Exact scoring source                   | `s3://agents-artifacts/bayn-research-experiments/alpha35/d6d12d3ef22b1bc333b7d2c3ec73ef2ebcd67c9872ebb3f77b4024c0dfc82d86.source.bundle`          |
| Registered formal cohort               | `s3://agents-artifacts/bayn-research-experiments/alpha35/e394825fe472ea4f15198ddf715abe78231339e8038018a7619e24ee6e391803.cohort.json`            |

## Reproduce

Use the pinned Bayn tooling and the existing read-only archive and SEC identities. Run these commands from
`services/bayn/research`. The compact filing cache, facts, panel, and checkpoints remain private. The setup
uses CPU PyTorch only for the independent canonical replay; Colab supplies the CUDA build and frozen FinBERT.

```sh
umask 077
export OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2
uv sync --locked --inexact --extra dev
uv pip install --python .venv/bin/python --index-url https://download.pytorch.org/whl/cpu torch==2.15.0
uv pip install --python .venv/bin/python lxml
PY=.venv/bin/python
W=$(mktemp -d)
PACK=$(.venv/bin/bayn-playground dev-pack | jq -r .path)
REG=experiments/preregistrations/alpha35.json
sha256sum "$REG"
```

Get the verified 11-sector map into `$W/sectors.json` as in the [ALPHA-26 reproduction](alpha26-gpu-xbrl-multifactor.md#reproduce).
Use the existing SEC loaders with that exact roster, and preserve their request limits:

```sh
cat >"$W/sec.py" <<'PY'
import json
import sys
from pathlib import Path

from bayn_research.kernels.xbrl_factor_ops import fetch_company_facts
from bayn_research.models.sec_nlp_lazy_prices import prepare_sec_inputs

if __name__ == "__main__":
    w = Path(sys.argv[1])
    sectors = json.loads((w / "sectors.json").read_bytes())
    prepare_sec_inputs(sectors, w / "sec")
    fetch_company_facts(sorted(s for names in sectors.values() for s in names), w / "xbrl")
PY
"$PY" "$W/sec.py" "$W"
"$PY" -m bayn_research.experiments.run_alpha35 prepare "$PACK" "$W/sectors.json" "$W/sec" "$W/xbrl" "$W/inputs"
"$PY" -m bayn_research.experiments.alpha35_formal register "$W/registered"
"$PY" -m bayn_research.experiments.run_alpha35 gpu "$W/inputs" "$REG" "$W/gpu"
```

On a connectable Colab MCP when the scoped bridge rejects allocation, use the same runner's `emit` command
instead of `gpu`. Send the numbered chunks in order with one execution UUID per chunk, pause 5 seconds after every
six, and retry a throttled call with the same UUID and jittered backoff. Run `launcher.py` in that same kernel. Read
back its `result.zip` and verify the launcher descriptor SHA-256. Delete the owned session and runtime in a finalizer,
verify an empty runtime list, then pass the ZIP, emitted input manifest, and observed transport receipt to
`run_alpha35.accept_readback`. Do not use a CPU runtime or change any trial after hashing the registration.

```sh
cat >"$W/alpha35_strategy.py" <<'PY'
from pathlib import Path

from bayn_research.experiments.run_alpha35 import canonical_trials

w = Path(__file__).parent
TRIALS = canonical_trials(w / "inputs", w / "gpu")
PY
mapfile -t SYMBOLS < <(jq -r '[.[][]] | sort[]' "$W/sectors.json")
.venv/bin/bayn-playground evaluate --pack "$PACK" --symbols "${SYMBOLS[@]}" \
  --strategy "$W/alpha35_strategy.py" --selected xbrl_4factor_plus_filing_nlp:lw_cov_l1_admm:R63 \
  --phase-period 63 --cpcv-test-groups 3 --defer-unquoted --experiment-id ALPHA-35 \
  --hypothesis 'First-reported earnings, cash profitability and filing changes improve a beta-neutral XBRL sleeve.' \
  --output "$W/canonical.json"
"$PY" -m bayn_research.experiments.alpha35_formal evaluate "$PACK" "$W/inputs" "$W/gpu" "$W/registered" "$W/formal"
```
