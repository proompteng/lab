# Bayn quant research machinery

Use [`bayn_research.harness`](../../services/bayn/research/src/bayn_research/harness/) for offline intraday equity
studies. Search earlier results, register the family and costs, score Dev, then freeze **one** decision before
an authorized replay. Nothing here grants trading, spending or deployment authority.

## Search before fitting

From `services/bayn/research`:

```sh
uv run bayn-falsifications --family volatility-scaling --tag w10-01
uv run bayn-falsifications --tag sec --tag costs
uv run bayn-falsifications --include-registry --text "vol"
uv run --extra dev pytest tests/harness -q
```

`ledger.query_prior_falsifications(family, tags)` returns `FALSIFIED` and `NO_PROMOTION` rows matching every tag,
case-insensitively (with optional `--text` filtering, offline only). Pass `--include-registry` (or
`ledger.query_prior_outcomes(include_registry=True)`) to opt into a read-only `public.research_experiments` query via
`bayn_research.experiments.store.load_experiments` (`BAYN_RESEARCH_DATABASE_URL`, no CLI credential flag), emitting
compact provenance-tagged JSONL without converting schemas, conflating `NO_PROMOTION` with `FALSIFIED`, or accepting
unavailable `--family`/`--tag` filters. The [seed](../../services/bayn/research/src/bayn_research/harness/seed.jsonl) records Wave 4–14
evidence and the older SEC Item 2.02 cost failure (ALPHA-15). W14-2 (`a5b4477a`) was **NO_PROMOTION**. W6A and
W13-1 replicated specific computations, not investment performance. Empty fields mean unknown, not zero.
Historical Dev and holdout metrics retain each study's original windows and fee conventions.

Call `ledger.append_record(record)` with an `ExperimentRecord`. The private overlay defaults to
`~/.cache/bayn-research/harness/ledger.jsonl`; use `--ledger` for a shared copy. Identical retries are
no-ops; changed evidence needs a new ID and `parent_ids`. Record failures, next bets and private artifact
URIs with SHA-256s verified on readback. `record.ontology_record(...)` prepares but
does not submit the [existing experiment-store payload](../../services/bayn/research/README.md) for
`NO_PROMOTION` or `PROMOTED`. A rejection before opening the holdout keeps `holdout_metrics={}`.
Supply a measured number in `dev_metrics` and at least one reason in `failure_modes`. The export puts that
evidence in structured notes, leaving the holdout empty. The context digest includes the first reason
and the evidence scope. Read the ledger for all measurements and reasons. Promotion still requires a measured
holdout result.

## Catalog and freeze

[`catalog.CATALOG`](../../services/bayn/research/src/bayn_research/harness/catalog.py) pins the 24-name five-minute
core, 16-name first two hours at one minute, and 25-name five-minute Fresh Sectors panels. The 11 NPZ hashes
match `s3://agents-artifacts/bayn-research/2026-12-12/wave14/w14-2-vol-scaling-regime-cuda/prereg.json`
(SHA-256 `4555da8d8c0f81708d6268012c06bbb08efece37edbd8c7da03336b2df9d98a4`).

| Split       | Sessions                      | Access                                                           |
| ----------- | ----------------------------- | ---------------------------------------------------------------- |
| `HOLDOUT_A` | 2017–18                       | Sealed                                                           |
| `DEV`       | 2019–2024-01-01               | Only whole Dev objects: `core-5m-2019-2022`, `open-1m-2019-2022` |
| `HOLDOUT_B` | 2024-01-02 through 2026-12-11 | Sealed                                                           |

The W7/W8 files named `dev_2023_2025` and the W9 `fresh-5m-2019-2024` file cross the protected
2024-01-02 boundary. All three **whole files** are sealed, as are the W13 parity export and W10-1/W14-2
proofs. Existing historical results retain their original windows; they cannot establish fresh discovery
evidence under the stricter boundary. Fresh Sectors development requires a separately verified pre-cutoff object. Do not download mixed objects and filter them locally. Reuse of previously
consumed holdouts is replication, not fresh discovery evidence.

```python
from bayn_research.harness.catalog import CATALOG, load_dataset

dev = load_dataset(CATALOG["core-5m-2019-2022"])  # verified NumPy members
```

Use the authorized host's S3 identity and `AGENTS_ARTIFACTS_ENDPOINT`. Pass `device="cpu"` for a Torch
`Panel`; proofs return verified bytes without extraction. After selection, pin the decision once:

```python
from bayn_research.harness.catalog import publish_freeze

receipt = publish_freeze(
    experiment_id, frozen_at=utc_time, candidate=decision, family_sha256=family_hash,
    dev_result_sha256=result_hash, holdouts=entries,
)  # create-only bayn-research-results/<id>/freeze.json
```

Retain the returned `Artifact(uri, sha256)`. Retry with the same decision and timestamp.

`load_dataset(entry, freeze_receipt=receipt)` checks the registry and re-reads that canonical receipt. Its hash,
experiment path, UTC decision time, S3 modification time and exact object URI/hash must agree **before** opening
the object. The data hash is checked before decoding. This is a loader boundary, not an S3 ACL or a substitute
for approval. Never send archive credentials to a worker.

## Acquire missing coverage

`acquire.plan_batches(symbols, start, end, feed="sip", symbol_asof="YYYY-MM-DD", minutes=1, opening_minutes=120)` plans
the open (`feed` must be `"iex"` or `"sip"`; `start`, `end`, and `symbol_asof` must be canonical `YYYY-MM-DD` strings with
`start <= end`; omit `minutes` and `opening_minutes` for full-session five-minute bars). It
packs up to 12 symbols per array and the longest window of at most 10,000 scheduled bars using
[XNYS sessions and early closes](https://www.nyse.com/markets/hours-calendars). `symbol_asof` is a required canonical
`YYYY-MM-DD` date string (no today's-date or `"-"` default) forwarded as Alpaca's `asof` parameter across every request,
retry, page, and checkpoint plan/key; all batches in one `acquire(...)` run must share one `feed` and one `symbol_asof`,
and `acquire.alpaca_rest` rejects missing or non-canonical `asof` (including `"-"`), non-mapping requests, and invalid
or duplicate symbols.

`symbol_asof` must be an externally verified date on which the requested ticker(s) identify the intended entities — it
is not a guarantee of historical coverage or survivorship-free listings. Per Alpaca's
[stock bars reference](https://docs.alpaca.markets/us/reference/stockbars), `asof` identifies an entity and its prior
symbols as of that date, `"-"` bypasses lookup, and a symbol absent on the supplied date can still fall back to literal
lookup; pre-known universe membership and symbol availability must be independently verified.

Only for authorized data collection, call `acquire.acquire(run_id, batches, acquire.alpaca_rest(client))` with an
authenticated `httpx.Client`. The REST adapter joins symbols only on the wire, follows page tokens across extended
hours, retries transient errors and keeps only scheduled bars. Missing prints stay missing. Rerun the same plan and ID
to resume SHA-verified private JSON checkpoints whose payload structure, exact symbol roster, and scheduled on-grid
OHLCV bars are revalidated before reuse. They are not automatically cataloged or authorized for Dev.

## Evaluate and challenge

`evaluator.evaluate` requires identical complete XNYS dates and decimal returns shaped `(sessions, trials)`.
**Keep zero returns for inactivity and missed entries.** `cost_grid` deducts half the round-trip (RT) rate
per unit of absolute filled turnover, including liquidation. Do not charge costs already in the input.

```python
from bayn_research.harness.evaluator import DailyGrid, cost_grid, evaluate

trials = DailyGrid(dates, trial_names, cost_grid(gross, turnover))
controls = DailyGrid(dates, ("W10-01", "SPY", "QQQ", "cash"), control_net)
result = evaluate(
    trials, controls, reference="W10-01", audit=audit, exposures=exposures,
    sectors=sectors, n_eff=cumulative_trials, seed=seed, purge=purge, embargo=embargo,
)
comparison = result.tiers[2].matched["W10-01"]
```

- Supply every 0.5/1/2/3/5 bp tier, zero-return cash and at least one of `v47` or `W10-01`. `ExecutionAudit` rejects overnight or
  crypto exposure, IEX peaks above the limit (default 10) and violations of `observed ≤ decided < filled` in UTC
  nanoseconds. Check the underlying rule's causality separately. Use `(sessions, trials, names)` gross exposures
  for concentration and a sector per name.
- Tier metrics, nonzero-day overlap and correlations use candidates then controls. Each matched comparison
  rescales the control to each candidate's sample volatility (cash stays zero) and recomputes risk on that path.
  Sharpe uses 252 sessions. Drawdowns include starting NAV; CVaR uses exact fractional tail mass. Undefined ratios
  are NaN, not a passing score.
- Register cumulative `n_eff`, not just finalists. [DSR](https://davidhbailey.com/dhbpapers/deflated-sharpe.pdf)
  uses daily Sharpe dispersion, skew and kurtosis. Supply `trial_daily_sharpe_std` by tier from Dev for a locked
  selection. [Purged CSCV PBO](https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf) uses the whole family
  (10 groups by default), not a lone winner. Choose gaps for the actual label horizon. All columns share
  10,000 five-session circular draws for Sharpe intervals and [White's Reality Check](https://onlinelibrary.wiley.com/doi/10.1111/1468-0262.00152);
  joint five-session sign flips give family-max and [Romano–Wolf](https://www.ssc.wisc.edu/~bhansen/718/RomanoWolf2005.pdf)
  stepdown p-values versus the named matched reference.
- `capacity_curve` models one signed round trip per session/name at constant NAV from $100k to $1B. Use unimpacted
  entry/exit mids, prior dollar ADV, volatility and full spread. For [SIP depth](live-profitability-audit-runbook.md),
  pass only remaining displayed shares from a strictly earlier quote within two seconds. Use zero if unavailable;
  don't reuse depth across fills.
  This is sensitivity, not a claim of fills. `Costs` charges half-spread, square-root plus linear Kyle impact per
  side, sale-date [SEC](https://www.sec.gov/rules-regulations/fee-rate-advisories) and
  [TAF](https://www.finra.org/rules-guidance/rulebooks/corporate-organization/section-1-member-regulatory-fees)
  rates and caps, and actual Colab and Jev USD once per scenario, in addition to RT stress.
- `adversarial.run_stresses` expects open marks `(sessions, names, bars)`, scheduled lengths, and two independently
  implemented rules returning share targets per initial NAV. A scalar ledger checks baseline positions and cash.
  The last scheduled open liquidates. Challenge each parameter ±10%, costs 2×/3×, delay one extra bar, drop 5%
  of observations and deny 20% of symbol-day short borrows without refitting.

## Future CUDA studies (Wave 17+)

Build the wheel outside Git (`uv build --wheel --out-dir "$WORK"`). Stage the verified wheel, study and approved
inputs separately on an authorized Colab Pro+ CUDA runtime or in a reviewed Turin image. Never assume the
intraday-only Colab bundle includes this package. Use `evaluate(..., device="cuda")`: `verify_cuda_device()`
synchronizes an FP64 product and fails without CUDA. Selection matrix products run on the requested device;
NumPy diagnostics and reporting run on the host. Retain `result.device`, `elapsed_seconds`,
`trial_sessions_per_second`, CPU parity, seed, versions and Git SHA. Clean up any owned Colab runtime.

Render only, **not** a submission command:

```python
import json
import os
from bayn_research.harness.turin_gpu_job import turin_gpu_job

job = turin_gpu_job(
    namespace=os.environ["STUDY_NAMESPACE"], name="bayn-w17-replay",
    image=os.environ["STUDY_IMAGE_BY_DIGEST"], study_module="study.score",
    deadline_seconds=1800,
)
print(json.dumps(job))
```

The [Job](https://kubernetes.io/docs/concepts/workloads/controllers/job/) runs `python -m study.score --device cuda`
on `turin` (RTX PRO 6000 Blackwell), with one [time-sliced slot](../../argocd/applications/nvidia-gpu-operator/turin-nvidia-device-plugin.yaml),
4 CPUs, 16 GiB RAM, 8 GiB ephemeral storage, no service account token, no retries and a 600-second cleanup TTL.
The helper has no Kubernetes client.
