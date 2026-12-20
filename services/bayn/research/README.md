# Bayn Offline ML Quant Research (`bayn-research`)

First-class Python/PyTorch/CUDA/Triton quantitative alpha research package for Bayn. All autonomous `codex-agent`, `agy-ultra`, and `anypi-agent` alpha studies build reusable kernels, feature transforms, purged CPCV validators, and versioned experiment ledger entries here rather than scattering loose scripts in `/tmp` or `services/bayn/tools/`.

## 30-second quickstart

From the Lab checkout, use this synthetic smoke to learn the workflow without reading market archives:

```sh
bayn() { uv run --directory services/bayn/research bayn-playground "$@"; }
bayn context --format markdown
bayn dev-pack --synthetic
bayn evaluate --synthetic
# Run only on a provider already authorized for Colab:
bayn colab-kit --synthetic --accelerator L4
```

The first three commands need no network on a standard runner with the baked CPU environment. Colab provisioning is
separate. The kit checks the accelerator, retries transient failures with the same request IDs, and verifies
`delete_runtime` and an empty `list_runtimes` before reporting success. Never reuse someone else's runtime. If using
`--emit <new-directory>` with manual MCP calls, upload the numbered Python chunks in order, run `launcher.py`, then
call `delete_session` and **always** call `delete_runtime` and confirm `list_runtimes == []`, even after an error.
Do not move credentials into Colab. The Agents gateway expires kit-owned leases after 30 minutes if the client
cannot clean up, for example after pod eviction. Do not rely on expiry for normal cleanup.

### Use the archive and evaluate a candidate

1. Run `bayn context --format json` before picking a hypothesis. It reads aggregate experiment rows using
   `BAYN_AUDIT_DATABASE_URL` when available; otherwise it uses the reviewed ledger and ontology. The baseline comparison
   figures are historical references, not live trading evidence.
2. Run `bayn dev-pack` on Galactic with the existing read-only Agents archive identity. The cold build streams the
   pinned Alpha 14 inputs. It stores the daily OHLCV and VWAP for 138 stocks, 30 cross-asset ETFs and 10 crypto pairs,
   plus aligned 5 bp B0 and Macro V3 daily returns. It also writes the registered 5-minute RTH Parquet file.
   Its exact-62 source has 59 observed development symbols, **not 138**. Missing symbols are not backfilled.
   The command returns the object path, its SHA-256, and actual coverage. It does not open the separate sealed
   replay tape or decode post-cutoff prices from mixed archives.
3. Use the returned object path as `PACK` and absolute paths for other files.
   `bayn colab-kit --pack "$PACK" --program "$COLAB_PROGRAM"` runs a **source-only** Python file defining
   `run(daily, device)`. It receives the verified daily tensors and must return
   the same finite result on CPU and CUDA. It reports warmed, synchronized timings, versions, and parity. Use
   `--repetitions 1` for a long candidate test. The full RTH tape stays local. The launcher independently parses
   both actual calendars and checks the digest before importing Torch. Use Colab's preinstalled CUDA PyTorch and
   Triton; do not replace them just to run the kit.
4. Write a Python file exposing `TRIALS = {"label": builder, ...}`. A builder takes
   `(dates, symbols, bars, train_mask)` and returns daily target `weights[T,A]` and a boolean `rebalance_mask[T]`.
   Keep the full set of trials, including losers. Fit only on marked rows with labels that have matured before each
   signal. Return the shadow target every day so the phase check can reschedule trade days. Use
   [the synthetic example](src/bayn_research/playground/demo.py) as a starting point.

   ```sh
   bayn evaluate --pack "$PACK" --strategy "$STRATEGY" --selected "$TRIAL" \
     --experiment-id "$EXPERIMENT_ID" --hypothesis "$HYPOTHESIS" \
     --output "$RECEIPT"
   ```

   Use `--symbols` to name the exact ordered columns and `--weights` to verify a precomputed NPZ with
   `weights` and `rebalance_mask` against the rebuilt path. Targets have at most 100% gross exposure. The replay
   trades at the next open, charges every traded leg at 0/2/5/10/15 bp per side and 50 bp/year calendar-day short borrow,
   and refuses missing execution marks for positions it must price. It runs 15 independently rebuilt purged/embargoed
   folds, PBO, DSR, paired lift at 5 bp with a 25% candidate allocation, and all four portfolio stresses. The causality
   check perturbs three full-sample cut points and each selected CPCV fold, then compares prior weights and masks bit for bit.
   That check catches common leaks; it does not prove what arbitrary model code did during fitting.

   Use `--cpcv-test-groups 3` for a registered 20-split study. The default remains 15 splits. For a neutral stock book
   with documented archive quote gaps, `--defer-unquoted` keeps the old book and delays the entire pending rebalance
   until all held and targeted names have an opening quote. The default still rejects missing execution marks.

5. Publish only the aggregate receipt and reviewed facts. Upload the exact receipt bytes to the existing Bayn
   research results path in `agents-artifacts`, under `<experiment-id>/<sha256>.json`. Verify that hash on readback.
   An AgentRun should use [`record_research_experiment`](#3-record-experiment-outcome-in-postgresql-publicresearch_experiments)
   to write both the experiment and its memory summary without a database credential. The operator CLI can record
   the receipt separately when run with the approved writer connection:

   ```sh
   HASH=$(sha256sum "$RECEIPT" | cut -d ' ' -f1)
   URI="s3://agents-artifacts/bayn-research-results/$EXPERIMENT_ID/$HASH.json"
   aws --endpoint-url "$AGENTS_ARTIFACTS_ENDPOINT" s3 cp "$RECEIPT" "$URI"
   test "$(aws --endpoint-url "$AGENTS_ARTIFACTS_ENDPOINT" s3 cp "$URI" - | sha256sum | cut -d ' ' -f1)" = "$HASH" &&
     bayn store "$RECEIPT" --artifact-uri "$URI"
   ```

   Use the approved upload client and archive identity on Galactic; the AWS CLI example requires the CLI to be
   installed. The CLI uses the existing `public.upsert_research_experiment` function and refuses to replace an
   experiment ID with different evidence. Do not commit packs, notebooks, model outputs, or logs to Git.

The pre-registration hash binds the strategy bytes, candidate paths, dev pack, dates, and exact tests. A dev pass is
not promotion or capital authority. Only an approved Galactic scorer may open the sealed 2024–2026 holdout once,
after registering the selected strategy and claiming that scorer's exclusive lock. The playground has no holdout
command.

### Flat-overnight US equity studies

Use `bayn_research.intraday` for physically separate Dev and OOS panels, not for a playground daily pack.
Local scoring requires PyTorch. Use the runner's CPU build or install the `gpu` extra. Keep data, scripts and
receipts in private scratch space outside the checkout. From the checkout root:

```sh
intraday() { uv run --directory services/bayn/research python -m bayn_research.intraday.cli "$@"; }
intraday validate-dataset "$DEV" --sha256 "$DEV_SHA"
intraday eval-local "$DEV" "$WORK/weights.npy" --sha256 "$DEV_SHA" --device cpu
intraday eval-fills "$WORK/fills.npz" --sha256 "$FILLS_SHA" --device cpu
# On an authorized Colab provider only:
intraday run-colab "$WORK/study.py" --npz "$DEV" "$DEV_SHA" --fetch freeze.json "$WORK/freeze.json"
```

Use an absolute path or a pinned `s3://bucket/key` for `DEV`. The compact NPZ stores strictly increasing
`dates[T]` (YYYY-MM-DD), unique `symbols[N]`, scheduled `max_bars[T]` (int16), `open_px[T,N]` (float32),
`rel_ohlcvw[T,N,B,5]` (float16, open/high/low/close/VWAP divided by the session open **minus one**) and
`log1p_vol[T,N,B]` (float16). Use NaN for absent prices, including all bars from `max_bars` onward.
For five-minute bars the scheduled counts are 78 and 42. Do not derive them from observed prints.

`gates.evaluate(panel, weights)` takes finite close decisions of shape `[T,N,B]`. An order fills at the next open.
The last scheduled close liquidates the book. Set targets to zero from `max_bars - 1` through padding.
Daily turnover is the full sum of absolute target changes. Each leg costs half the modeled 1/2/3/5 bp round-trip
rate. These are sensitivity cases, not measured spreads. A reversal starts another trade, but resizing does not.
The three-channel budget counts simultaneous positions, not extra watchlist subscriptions.

Use `eval-fills` for multiple strategies trading the same account. Supply a pinned NPZ with `dates` (strictly
increasing ISO dates including idle sessions), `symbols` (unique uppercase names) and `session_minutes`
(390 or 210 per session). Each fill contributes one row across five equal-length vectors. Integer `day` and
`symbol` index the two lists from zero. Integer `minute` counts minutes since the open. `price` is the common
execution mark and `shares` is signed quantity divided by that session's opening dollar NAV. Compute
fractional quantities in float64 from the start. Include partial exits and hedge fills. For example, buying 30 shares with $100,000 opening NAV gives `shares=0.0003`.

`fills.evaluate_fills` nets simultaneous orders at one print per symbol before charging both sides on traded
notional. It rejects inconsistent prints, positions open after the last fill, fills after the five-minute cutoff
and more than ten concurrent positions. Use this model only where orders cross internally before execution.
Charge separate external fees and operating costs in the strategy study. The study must also verify decision
timestamps, capacity reserved for working orders and watches, price availability and missed fills.

Use `quotes.TopOfBook.from_quotes(timestamp_ns, bid_price, ask_price, bid_size, ask_size, shares_per_unit=...)`
for causal as-of full-size top-of-book matching across proposal, control, and latency sweeps. All timestamps are
nonnegative `int64` exchange nanoseconds, prices are integer units, and `shares_per_unit` / `max_age_ns` are
caller-supplied with no time or ticker defaults. `book.match(target_ns, signed_shares, max_age_ns=..., limit_price=...)`
routes `+` buys to the ask and `-` sells to the bid, marks conflicting same-timestamp rows `AMBIGUOUS` regardless
of row order, never rewinds past stale/ambiguous/invalid books, and sets unsupported `price` entries to `-1` so
unfiltered arrays fail closed in `fills.evaluate_fills`. For opt-in bounded post-request lookup (with no default
recovery), `book.match_first_after(after_ns, signed_shares, deadline_ns=...)` finds the first valid full-size update
strictly after `after_ns` up to and including `deadline_ns`, skipping ambiguous, invalid, and insufficient-size quotes,
reporting elapsed `quote_ns - after_ns` in `age_ns`, and returning `MatchStatus.MISSING` with `-1` price/timestamps and
`0` depth when unfilled.

Use `history.trailing_history_windows(source_dates, decision_dates, window=..., lag=..., eligible=..., era_reset=...)`
to align scored `YYYY-MM-DD` decision dates onto an ordered unique `source_dates` calendar (`Panel.dates`) without
hard-coded row offsets or cross-era leakage. It returns safe `int64` `indices` (`0` on holes, never `-1`), `bool`
`valid` masks, and exact `decision_index` positions for trailing scheduled sessions `[t - lag - window + 1 .. t - lag]`,
resetting at every `era_reset` boundary and leaving pre-era or ineligible sessions as uncompacted holes.

1. Load Dev with `dataset.load_dataset(path, sha256, device="cuda")`. Check each deterministic signal with
   `gates.verify_signal_causality(signal_fn, panel)` on a small panel or pass explicit `cuts=[(day, bar), ...]`.
2. Pass every ordered Dev specification and corresponding evaluation to
   `freeze.write_freeze(path, specs, evaluations, selected)`. It computes purged CSCV and the joint block-sign
   null over the full family, plus the selected arm's circular bootstrap. The calendar must align across arms.
   At each cost, `family_max_pvalues` compares each arm's observed Sharpe with the maximum across the family
   in each shared sign draw. The v2 freeze records the chosen arm's adjusted `perm_p`, even when another arm
   has the highest Sharpe at that cost. Pin the returned SHA-256 independently. Keep earlier freezes immutable.
   New studies require a v2 freeze and produce v2 receipts. Prior v1 results used the best Sharpe in the family
   and cannot establish the selected arm's significance on their own.
3. Only in an authorized OOS step, call `u = freeze.unlock_oos_after_freeze(path, freeze_sha, oos_path, oos_sha)`.
   Evaluate `u.candidate` once on `u.panel`. Call `freeze.write_receipt(directory, u, u.candidate, result)` for
   `intraday_receipt.json` and `oos_returns.json`. The latter pairs `dates` with decimal net `returns["2"]`, etc.
   Verify the returned hashes on private storage readback. A passing gate confers no trading authority.

`run-colab` transfers only the script, digest-verified NPZ files and intraday scoring modules. Repeat
`--npz PATH SHA256` for multiple inputs. The script receives their basenames as arguments in order unless you
override them with repeated `--arg`. Do not include a sealed input in a Dev run. The default GPU order is L4,
T4 HighMem, T4. Use `--accelerator T4` for eligible T4 GPUs only (T4 HighMem then T4, skipping L4 and premium GPUs),
or `--accelerator auto` for all eligible GPUs. The runner returns stdout, stderr and device
evidence. Request each output with `--fetch NAME LOCAL_PATH` before the runner deletes the runtime.
Each result uses one execution per 512 KiB page. The first page includes the remote size and SHA-256.
The runner checks every page length and the full digest before writing the requested file.

### Replay a frozen five-minute stock panel

This offline command scores already funded proposals. It can flag a prior selection for omission.
Every rejected proposal stays rejected. It has no broker adapter.

```bash
uv run --directory services/bayn/research python -m bayn_research.intraday.lagged_study \
  "$PANEL_JSON" --sha256 "$PANEL_SHA256" > "$WORK/forecasts.json"
```

Use only a development panel prepared before joining realized outcomes; never load or supply protected historical data.
Before scoring any session, the full panel (session `open`, `close`, and `labels_at`, plus nested decision, signal, and
training clocks) is validated against both sealed holdout windows: `HOLDOUT_A` (`2017-01-01` UTC through
`2018-12-31 23:59:59` `America/New_York` / `2019-01-01T05:00:00Z` exclusive) and `HOLDOUT_B` (`2024-01-02T00:00:00Z`
onward). Mixed panels or panels spanning `HOLDOUT_A` are rejected atomically, and the CLI rejects non-canonical or
sealed catalog SHA-256 digests before reading or JSON-decoding input bytes. This offline study is separate from
operational PAPER observation; it must not train on prospective or protected session panels.
All clocks are integer UTC nanoseconds,
prices are integer microdollars, sizes are shares, and spreads, fees and forecasts use basis points.
See `tests/test_intraday_lagged_study.py` for a complete input example.

- Supply `universe` and chronological `sessions`, including empty sessions. Keep SPY and QQQ out
  of the equity roster. Each session has `open`, `close`, `fee_bp` from charges posted before open,
  `labels_at` for the latest label availability, `training` and `decisions`.
- Compute each `Signal` with `lagged.measure` on the symbol's session tape. Both event and ingest time
  must precede the cut. Exclude prints ingested more than five seconds after the event. This allows
  for the historical two-second polling cadence and filters late backfills. The archive lacks venue
  IDs. Distinct trades can share time, price and size, and repeats inside the limit can still count
  twice. Rebuild panels from raw tapes after a filter change. Signed prints use strictly earlier
  quotes. Treat polled symbols as samples. Check feed, selection, receipt and eligibility against
  the original decision. Carry missing evidence as a gap.
- Each decision has `cycle`, `cut`, `as_of`, `created`, `candidates` (funded `Candidate` records),
  `signals` by symbol and `gaps` by symbol. The rank requires every same-side alternative to be scored.
- Build training pairs of `Example` and forward five-minute midpoint return using `lagged_replay.label`.
  Use `lagged.cross_section` for the seven raw features and their equity ranks. Context is the lagged
  return and risk for SPY followed by QQQ. The fit requires six earlier sessions and omits the prior session.
- Freeze forecasts before scoring against actual closed trades. Use `lagged_replay.mark` separately
  to check crossing at request and fill and available exit depth. An exit gap leaves shares unpriced.
  These marks omit protective exits, order queuing and capacity freed by an omitted trade.

### Compare a lagged turnover warning

Use `bayn_research.intraday.turnover.turnover_signal` to test an omitted trade offline. Pass the frozen equity
`universe`, a `lagged.Tape` for each equity and for QQQ and SPY, plus `open_ns`, `close_ns`
and the original observation time `as_of_ns`. Use exchange and ingestion times from the same
session and feed. Provider OHLC bars lack the receipt clock. Retain empty streams explicitly.

At minute 50 and every 15 minutes thereafter, rank on 30 minutes of traded dollars, compare
the following 15-minute returns of the highest and lowest three names, then wait five minutes.
The last grid point must leave 15 minutes for the outcome. `through_ns` is the exclusive end of
the measurement. Any print received at or after `available_ns`, or delayed over five seconds,
is excluded. The high-risk label uses SPY's five-minute RMS return above 10 bp during ranking.

Require complete context and 80% equity coverage. Missing follow-through in a ranked name
raises `Gap` without reranking. Record gaps separately and keep the control slot unchanged.
On a valid window, `signal.adverse(side)` flags a differential of at least 10 bp against an
existing long (+1) or short (−1). Freeze flags before joining fills and fees. The comparison
cannot authorize an entry, free capital for a replacement or alter protection.

### Compare filters against the same Jev fills

Use `bayn_research.intraday.paired.compare` offline, once per reconciled session.
Freeze each filter's decisions before joining outcomes. The function accepts data only.
It cannot run a strategy, create a trade or change a protection.

1. Build a `Slot` for every original selection using its `Candidate`, observation time in UTC
   nanoseconds and verified decision SHA-256. Keep pre-selection rejected alternatives
   (`selected=False`) out of `paired.compare` and in the ranking study. No filter may substitute one.
2. Map each slot to either an `Approval` or a `RiskRejection`. Use `Approval` with the final share
   count, limit in microdollars and time-ordered verified `Fill` records (empty tuple only for a
   confirmed nonfill). Use `RiskRejection` only for an original selection with verified terminal
   `BLOCKED_RISK` evidence bound to the same cycle and decision digest, with integer zero intents
   and zero orders. Withhold the session for an unresolved order or nonterminal cycle.
   Supply charges and signed net in microdollars from the same settled ledger.
3. For each named filter, map those same slots to `Vote` records. Set availability to the later
   of the feature cutoff and actual receipt. Keep the original expiry exclusive, at most 15 minutes
   after availability. For a turnover signal use the next scheduled cut as expiry. A delayed read
   never extends a signal. Leave unavailable evidence out of the map.

Read `risk_rejected` separately from `kept`, `omitted` and `gaps`. Votes on a verified rejection
are optional and have no economic effect. Missing, late or stale votes on approved slots leave
`shadow` unavailable. A foreign slot, a malformed map or an invalid vote withholds that filter’s
full score and bounds. Compare `paired_delta_micros` only on common timely cycles. Retain all
posted costs even if every selection was rejected. `Book.stressed(5)` deducts five additional
basis points on each retained fill. Freed cash, different orders, queue position and replacement
fills are outside this comparison.

Use `comparison.net_bounds(bp)` to test whether missing decisions could change a daily conclusion.
It returns the worst and best net in fractional microdollars across all keep-or-omit choices for
missing, stale or late votes. Timely votes are fixed. The calculation preserves posted fees and
applies the extra cost in basis points on both legs before finding the range. An invalid vote or
foreign slot returns `None`. If the upper endpoint is below the daily goal, even hindsight on those
gaps cannot reach it with these fills. A narrow range can still hide missing evidence. Only
`shadow` reports a complete comparison.

### Runner and cache behavior

The standard Agents runner image supplies a Nix-pinned CPU environment with NumPy, SciPy, scikit-learn, statsmodels,
PyArrow, jsonschema, pytest, and Ruff. The default `uv run --directory services/bayn/research` command uses the baked
environment when the checkout's manifest and lock match the image and no explicit environment is selected. On an
unmatched checkout or custom image, normal uv resolves the checked-in lock. Use `--extra gpu` for Torch/Triton or
`--extra hf` for transformers outside the baked CPU environment.

Standard jobs with the default disk budget get an 8 GiB cache volume for uv, pip, Hugging Face and Bayn. The cache is
outside the container's writable layer but still counts toward the pod's disk limit. The project consumes
`BAYN_RESEARCH_CACHE_DIR` for writes. If a trusted publisher has placed the same `sources/` and `objects/` entries
under `BAYN_RESEARCH_SHARED_CACHE_DIR`, the kit verifies and reads them without copying or writing to the node cache.
The runner does not publish research data or grant archive access to the shared cache. Do not make the node cache
writable by job containers. Outside an AgentRun, use the default user cache or set `--cache-dir` explicitly.

## Non-Negotiable Guardrails

1. **Strict production separation:** `services/bayn/research/` is **offline research ONLY** (Google Colab GPUs/TPUs and Galactic Blackwell GPUs). It must **never** be imported by `services/bayn/src/` or packaged into `bayn-execution-controller`.
2. **Immutable frozen receipts and capital authority:** Never modify committed `freeze.json` files, frozen receipts, migrations, or live capital authority from research code.
3. **Fail-closed Dev vs. Sealed Holdout barrier:** `bayn_research.data.dev_cube` refuses any `bayn.colab-dev-cube.v1` manifest or row dated past `CANONICAL_DEV_CUTOFF = "2023-12-29"` or entering `CANONICAL_HOLDOUT_START = "2024-01-02"` before any data leaves Galactic or enters GPU memory.
4. **Zero-lookahead causality:** Every feature, residualization, volatility, neutralization, and rebalance kernel in `bayn_research.kernels.gpu_ops` is strictly causal—perturbing future bar `t + 1` leaves all outputs at `<= t` bitwise identical.

## Research-to-Production Lifecycle

```text
Galactic S3 archive (2016-01-04 .. 2023-12-29)
  -> export-dev-cube.ts (bayn.colab-dev-cube.v1, SHA-256 MANIFEST.json)
  -> bayn_research kernels & models on Colab H100/A100/L4/G4 or Galactic 8x Blackwell GPUs
  -> verified receipt in private object storage
  -> single-shot sealed holdout check on Galactic (--develop -> --score <receipt>)
  -> compile winning deterministic strategy into services/bayn/src/strategy/<sleeve>/
```

### 1. Export Dev-Split Cube on Galactic

```sh
bun services/bayn/tools/research/dev-cube/export-dev-cube.ts \
  --out-dir /tmp/bayn-dev-cube \
  --dev-cutoff 2023-12-29 \
  --format jsonl.gz
```

### 2. Run GPU/CPU Research & CPCV Sweeps

Install with `uv` locally or on Colab / Galactic Blackwell:

```sh
# CPU / CI dev environment
uv sync --directory services/bayn/research --extra dev

# GPU environment (Colab H100/A100/L4/G4 or Galactic 8x Blackwell)
uv sync --directory services/bayn/research --extra gpu --extra dev
```

Load and verify the dev cube, extract causal alpha features, run Purged + Embargoed CPCV (`k=6`), and check PBO / DSR / multi-cost surface (`2/5/10/15/25 bp` + short borrow) and correlation vs live `B0` / `Macro V3` / `F4` / `O1`:

```python
from pathlib import Path
from bayn_research.data import verify_and_load_dev_cube
from bayn_research.kernels import (
    garleanu_pedersen_rebalance,
    garman_klass_vol,
    neutralize_weights,
    rolling_pca_residuals,
    vwap_imbalance_features,
)
from bayn_research.validation import evaluate_cpcv, simulate_cost_surface

cube = verify_and_load_dev_cube(Path("/tmp/bayn-dev-cube"))
ohlcv_vwap = cube.to_ohlcv_vwap_tensor()  # shape (T, A, 6)
residuals, loadings = rolling_pca_residuals(cube.returns, window=60, n_components=3, return_loadings=True)
gk_vol = garman_klass_vol(cube.opens, cube.highs, cube.lows, cube.closes, window=20)
imbalance = vwap_imbalance_features(cube.closes, cube.vwaps, cube.volumes, cube.highs, cube.lows, window=20)
```

### 3. Record Experiment Outcome in PostgreSQL (`public.research_experiments`)

If the gateway advertises `agents_memory/record_research_experiment`, pass the verified aggregate
`ExperimentRecord` fields directly, with a full 40-hex `git_commit` and optional `artifact_s3_uri`. Use the verified
private S3 receipt URI and its 64-hex `artifact_sha256`. Include nulls for unmeasured PBO, DSR and correlations.
Use new experiment IDs for independent receipts. Upserting an existing ID changes the research row; it does not
change Bayn execution or capital authority.

The tool returns the experiment ID and the `bayn-alpha-research` memory note ID only after both stores acknowledge.
The two databases commit independently. `research_write_unconfirmed` means the gateway did not attempt a memory save;
`research_memory_unconfirmed` means Bayn acknowledged the upsert but the note save was not confirmed. Before retrying,
check the current experiment: repeat the exact input only if it is still current or no row exists. The same AgentRun
and note inputs reuse a memory note ID. The tool validates the schema, not the underlying metrics or receipt bytes.
Only URI references in the approved memory buckets are eligible for the memory note's artifact metadata.

**Optional gateway setup.** Provision the dedicated experiment writer in two staged GitOps layers so CNPG's
asynchronous role reconciliation completes before grants apply:

1. **CNPG role and sealed login (Layer 1):**
   [`argocd/applications/bayn/bayn-research-writer-db-sealedsecret.yaml`](../../../argocd/applications/bayn/bayn-research-writer-db-sealedsecret.yaml)
   supplies the namespace-scoped `bayn/bayn-research-writer-db` `kubernetes.io/basic-auth` Secret (encrypted `username`
   `bayn_research_writer` and `password` only, `cnpg.io/reload: "true"`, sync-wave `-6`, `wait-for-sealed-secret: "true"`)
   before CNPG reconciles the managed `bayn_research_writer` login role declared in
   [`argocd/applications/bayn/postgres-cluster.yaml`](../../../argocd/applications/bayn/postgres-cluster.yaml) with no
   role memberships or elevated attributes and `connectionLimit: 6`. Verify CNPG `managedRolesStatus` and live
   `pg_roles` (reconciled login, least privilege) before merging Layer 2.
2. **Forward grant migration (Layer 2):** [Migration 0234](../migrations/0234_research_writer_role.ts) skipped when the
   production `bayn_app` owner lacked `CREATEROLE`; narrow forward
   [migration 0238](../migrations/0238_research_writer_grants.ts) hardens `public.upsert_research_experiment(...)`
   (`SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`, `PUBLIC` execute revoked) and grants
   `bayn_research_writer` only `CONNECT` on `bayn`, `USAGE` on `public`, `SELECT` on `public.research_experiments`, and
   `EXECUTE` on `public.upsert_research_experiment(...)` once during `PgMigrator.run`. Because Layer 1 ensures
   `bayn_research_writer` exists before Layer 2 rolls out, `0238` applies deterministically without manual SQL
   reapplication or trader restarts; if the role is absent in a non-CNPG database, `0238` emits a notice and never
   blocks Bayn startup.

After both layers are verified on `bayn-db`, provision the separate gateway-namespace writer URL Secret through the
approved secret-management path. Supply its TLS PostgreSQL URL (`sslmode=verify-full` with the `bayn-db-ca` root
certificate) via `memoryMcpGateway.researchWriterSecretRef` (`BAYN_RESEARCH_WRITER_DATABASE_URL`) only on
`agents-memory-mcp-gateway`, paired with gateway-only egress and `bayn-db` primary (`cnpg.io/instanceRole: primary`)
TCP 5432 ingress NetworkPolicies. Do not allow AgentRun Pods to reach `bayn-db`, and do not substitute `bayn_app` or
`bayn_audit_ro`. This opt-in exposes the write tool to the gateway's authenticated AgentRuns; leave it unset on
memory-only gateways.

For direct, operator-managed Python use, `bayn_research.experiments.record_experiment(...)` remains available:

- Set `BAYN_RESEARCH_DATABASE_URL` (or pass `database_url=...`, `artifact_s3_uri="s3://..."`) to upsert directly into PostgreSQL. When no database target is configured, `record_experiment(...)` falls back to local JSONL recording for offline tests.
- Required fields: `experiment_id`, `date`, `git_commit`, `compute_target`, `hypothesis`, `universe`, `dev_cpcv_pbo`, `dev_dsr`, `holdout_cost_surface`, `corr_vs_b0`, `corr_vs_macro_v3`, `verdict` (`"PROMOTED"` or `"NO_PROMOTION"`), and `artifact_sha256`.
- Record actual holdout metrics by cost tier in `holdout_cost_surface`. For a development-only rejection, use
  `NO_PROMOTION`, `holdout_cost_surface={}` and JSON text in `notes` containing `evidence_scope="development"`,
  a flat `dev_metrics` object with at least one finite number, and a nonempty `failure_modes` list of reasons.
  The [harness](../../../docs/bayn/quant-research-machinery.md) builds these notes from the measured results.
  Promotion requires at least one numeric holdout result. A status label alone is insufficient.
- Seeded with verified institutional memory from `ALPHA-5A` through `ALPHA-16`.

### 4. Single Sealed Holdout Check & Production Compilation

The recursive discovery file CLI and playground `formal-eval` accept development inputs. Prospective qualification
requires the frozen candidate and dated observations from an independently committed source. The file commands reject
caller-supplied prospective observations and peer e-values until that evidence is available.

Both discovery commands require `candidateDailyTurnover` and `familyDailyTurnoverMatrix`. For each development
session supply total traded notional across all legs divided by pre-cost NAV. Include zero on idle sessions.
Pair each turnover row with its own zero-execution-fee returns, retaining borrow. The candidate must match a
single family row on both arrays. The scorer charges slippage and market impact once.

Add `--formal-input "$BIRTH" "$REQUEST"` to `bayn evaluate` to export these arrays during replay. The private
birth JSON contains only `manifest` and `totalTrialsEvaluated`. Match the candidate ID to `--experiment-id` and
the universe to the ordered symbols. Include all trials in the count. The receipt records the SHA-256 of the
separate request. Run `bayn formal-eval "$REQUEST" --output "$RESULT"` against its committed cohort.

Replay historical studies lacking daily turnover at their registered revision. Annual turnover cannot recover
the timing of trades needed for nonlinear impact.

Only candidates that clear dev CPCV PBO, DSR, plateau stability, cost resilience, and decorrelation vs `B0`/`Macro V3`/`F4`/`O1` earn a single sealed holdout check on Galactic (`2024-01-02` onward). Winning rules are compiled into pure, deterministic TypeScript under `services/bayn/src/strategy/<sleeve>/` with colocated unit tests—never loaded from Python or JSON at runtime.

### Load institutional context before a sweep

Use the reviewed ledger and catalog, not old prompts or raw live rows:

```python
from bayn_research.experiments.ontology_bridge import build_research_context_digest

context = build_research_context_digest()
```

The JSON-ready digest has verified experiment outcomes, catalog definitions, and evidence links. It omits executable
SQL. Before choosing the cost surface, use the Auto Ontology MCP readiness, analysis listing, glossary searches, and
an account-scoped aggregate question. Record nulls or unavailability explicitly. After recording the experiment,
`build_knowledge_delta(...)` produces a proposal validated against the checked-in
[knowledge delta schema](../../../docs/bayn/ontology/knowledge-delta.schema.json). It never writes to the live
catalog. Verify and review the proposal, then update the Git seed and run the ontology dry-run.

### Reproduce ALPHA-14

Start at the study revision cited in the archived ALPHA-14 report.
On Galactic, with the read-only archive identity and the `gpu` extra installed:

```sh
mkdir -p services/bayn/research/.work
(cd services/bayn && bun research/scripts/alpha14-inputs.ts dev research/.work/dev.json.gz)
uv run --directory services/bayn/research --extra gpu python -m bayn_research.experiments.run_alpha14 \
  pack .work/dev.json.gz .work/dev.npz --source-commit "$(git rev-parse HEAD)"
```

The preparer authenticates both archived daily tapes and reconstructs exact-date B0 and Macro V3 returns with the
registered replays. `pack` verifies both calendars before serializing the tensor archive. Upload only the verified
`dev.npz` and the research source to an authorized Colab L4 or T4, never the original archives. Verify the input
SHA-256 on receipt. With the project and CUDA PyTorch installed, run:

```sh
python -m bayn_research.experiments.run_alpha14 develop dev.npz dev-receipt.json models.json --device cuda
pytest tests/test_walk_forward_ridge.py -v
```

Return only aggregate diagnostics and fitted parameter files. Keep their original bytes: the development
receipt hashes the parameters and the ledger hashes the receipt. Delete the session and runtime and verify
`list_runtimes` is empty. Use `--device cpu` for a separately labeled local diagnostic, not as GPU evidence.

`score` is local-only and refuses to open the sealed tapes without a CUDA dev receipt and a dev-gated finalist.
It binds the model and dev tensor hashes, claims an exclusive score lock in `.work`, removes the local sealed
export, and writes aggregate results. Never remove the score lock to retry. Persist the freeze receipt, lock, and
aggregate score in Git if a sealed evaluation ran. Leave `services/bayn/src/` untouched unless a candidate passes
the frozen holdout gates. Do not commit the tensor archive or raw prices.

```sh
uv run --directory services/bayn/research --extra gpu python -m bayn_research.experiments.run_alpha14 \
  score .work/dev.npz .work/dev-receipt.json .work/models.json
```

## Reproduce ALPHA-39 on Colab

Start from the source revision in the archived ALPHA-39 development receipt and read its preregistration.
Use an authorized Colab bridge and
the registered SIP development export and EDGAR collector. Do not use the generic multi-asset pack for this study:
the stock-only input contains all 138 equity columns, no crypto rows, and two aligned incumbent return streams.
The separate sealed tape is not an input. The initial archived Colab conformance report
records input and encoder checks. The archived development report
records the complete L4 fallback sweep and the no-promotion decision.

1. From the Bayn service directory run
   `bun --no-install research/scripts/alpha14-inputs.ts alpha28 "$WORK/market.json.gz" "$WORK/rth.tsv"`.
   The daily export includes the exact RTX gap. The exporter requires a dev RTH output path, but ALPHA-39 does not
   read that output. Retain the registered SIP daily manifest and build the compact SEC cache as in the
   archived ALPHA-18 reproduction instructions.
2. Run the following in `services/bayn/research` using a private, fresh working directory:

   ```sh
   uv run python -m bayn_research.data.alpha39 \
     "$WORK/market.json.gz" "$WORK/market-manifest.json" "$WORK/sec" "$WORK/study.zip"
   uv run python -m bayn_research.experiments.run_alpha39 stage "$WORK"
   uv run python -m bayn_research.experiments.alpha39_colab "$WORK"
   uv run python -m bayn_research.experiments.run_alpha39 formal "$WORK"
   uv run python -m bayn_research.experiments.run_alpha39 publish "$WORK"
   ```

The Colab command binds the source and input hashes, uses native CUDA BF16, and tears down the owned session and
runtime even after an error. Allocation eligibility is not a precision guarantee: the hardware probe rejects
devices without native BF16 before uploading inputs. Use no CPU scoring substitute. The stock-only adapter
supplies verified data to the unmodified `bayn-playground evaluate` engine with quote deferral. The ordinary CLI pack contract requires crypto
members and cannot directly load this equity-only archive. The GPU phase replay and canonical replay use the same
next-open fee, borrow, and deferral policy and compare their selected paths. No run grants capital authority.

## Reproduce ALPHA-43 on Colab

Start from the source revision in the archived ALPHA-43 development receipt and follow its preregistration.
Use a private scratch directory
`$WORK`, the registered SIP daily manifest as `$WORK/daily-manifest.json`, and the cutoff-checked
archived ALPHA-18 SEC collector instructions with output `$WORK/sec`.
The exporter authenticates the development SIP inputs and omits crypto, sealed and intraday data from its output.
Keep the market, filing and weight artifacts out of Git.

```sh
bun --no-install services/bayn/research/scripts/alpha14-inputs.ts alpha43 "$WORK/alpha43-market.json.gz"
baynpy() { uv run --directory services/bayn/research python "$@"; }
baynpy -m bayn_research.data.alpha43 "$WORK" > "$WORK/inputs.json"
baynpy -m bayn_research.experiments.run_alpha43 stage "$WORK"
baynpy -m bayn_research.experiments.alpha43_colab "$WORK"
baynpy -m bayn_research.experiments.run_alpha43 formal "$WORK"
baynpy -m bayn_research.experiments.run_alpha43 publish "$WORK"
```

Run the commands with the existing archive, Colab and artifact identities. Inference, all arm and phase scoring,
fresh CPCV fold paths and the stationary bootstrap require CUDA. The canonical evaluator independently replays
the CUDA targets with `defer_unquoted=True`. The recursive discovery and shadow allocator receipts are
retrospective, not capital authority. Do not open the sealed holdout.

## Measure ALPHA-50 from the next open

Use `bayn_research.studies.alpha50_forward.decide(panel, digest, checkpoint, at)` after the XNYS close and
before the next open. The frozen primary uses the original development checkpoint, with no refit or broker access.
Pass a timezone-aware timestamp and the SHA-256 of an NPZ with 440 consecutive completed sessions:

- `dates` in ISO order and `symbols` in the original `STOCKS` order followed by SPY. Resolve corporate name changes by
  issuer before building the panel.
- `bars` with adjusted open, high, low, close, volume and VWAP for every symbol. Use NaN for an entire missing bar.
- `quality` with the five point-in-time filing factors for each stock in `FACTORS` order. Follow the original filing
  availability lag. Omit SPY from this array.

The returned plan carries two separate JSON documents. Retain `plan.decision` for marking. Save
`plan.shadow_input` as strict JSON for the equity shadow runner. Both come from one inference. The input carries
the three earlier same-phase tranches, so omit `--prior-receipts-dir`. Run from `services/bayn` with one slot's
budget in dollars.

```sh
bun tools/equity-ktranche-runner/run-equity-ktranche-shadow.ts \
  --profile ALPHA-50 --require-steady-k4 --capital-budget-usd "$SLOT_USD" \
  --input "$CONTEXT" --output "$RECEIPT"
```

Retain and verify the decision, shadow input, panel digest and an independent storage timestamp before the open.
Verify that timestamp and the original bytes on readback. A timestamp passed to Python alone proves nothing.

At the close, call `mark(decisions, dates, STOCKS, bars)` with every recorded decision since inception, the
preceding session and all subsequent sessions, and aligned adjusted stock bars. Ten equal slots start in cash.
One slot rebalances at each open. The first day has at most 10% gross exposure. A missing quote defers the
affected rebalance. A missing close on a held name makes the mark unavailable. Report one-way costs and overnight
borrow separately from actual paper fills. This comparison cannot grant trading authority.

For the separate long-only comparison, save `cash_targets(plan)` before the open. It invests 99% of one slot
in positive weights in their original proportions. Its two stock controls divide the same budget equally
across available names, either within each chosen sector or across the full universe. An empty positive book
stays in cash. The sector control follows it into cash.

Call `mark_cash(plans, dates, (*STOCKS, "SPY"), bars)` with the paired documents and SPY as the last column.
Each stock book starts ten independently funded slots in cash. Each slot keeps its own gains and costs.
SPY invests 99% once at the first quoted open, so the initial market exposure differs. Report daily and cumulative
returns for each cost in basis points. All prices and fractional positions are simulated. Keep this diagnostic
separate from the frozen primary and paper ledger.

## Reproduce the Wave 4 IEX capacity audit

This standalone historical study does not replay Jev or use the sealed archive. The private report indexes the
normalized Alpaca extract, request metadata, CUDA packets, frozen selection, evaluation and independent checks.

- URI: `s3://agents-artifacts/bayn-research/2026-12-12/wave4/sleeve8-universe-expansion/report/e1da92f765073c08a3051dd99d3559374680dd2acbd3e6f999a62dd11e6baa9a.md`
- SHA-256: `e1da92f765073c08a3051dd99d3559374680dd2acbd3e6f999a62dd11e6baa9a`

Verify each digest before use. Extract the input ZIP outside Git. Run
[`iex_panel.pack`](src/bayn_research/studies/iex_panel.py) separately with `frozen=False` and `frozen=True`.
On CUDA, call [`develop`](src/bayn_research/studies/iex_capacity.py) with the development path and digest.
Save and hash its result before transferring the frozen packet. Pass the returned weights and history unchanged
to `evaluate`, then compare the two receipts with `gates`. A rerun is a reproduction, not a new holdout.

## Wave 5 W5-5: frozen macro swing growth parity

Sleeve 7B remains **NO_PROMOTION**. It missed equal-weight Calmar at both 1 and 5 bp round trip. This check
replays only `growth [0.70, 0.65]` and grants no execution authority. The fractional research fills do not
model the whole-share planner's deadband, limit collars, or settlement constraints.

Verify these private objects by SHA-256 outside the checkout:

- `s3://agents-artifacts/bayn-research/2026-12-12/wave4/sleeve7-macro-swing/sleeve7-evidence.tar.gz`
  `6ea1dc6b4b196e2b00f6ce853fe51391c9b8a9d1722b580c64ed46da3667235a`
- `s3://agents-artifacts/bayn-research/2026-12-12/wave4/sleeve7b-macro-swing-488oos/sleeve7b-continuation.tar.gz`
  `e69de05ff8840ef9bb88e8cc70dd967d19765e95ffe8911165dc457ee10233cd`
- `s3://agents-artifacts/bayn-research/2026-12-12/wave4/sleeve7b-macro-swing-488oos/oos_returns.json`
  `47ac9b0dcfeb36da67dc5bc92268a6922fe3cf114f1b3802bd6f48d245ad1eab`
- `s3://agents-artifacts/bayn-research/2026-12-12/wave5/w5-5-sleeve7b-production/cuda-parity-receipt.json`
  `82ecfd8847303ae5d1c761a4708ea6cfc2147d6f2bd9b1745f78091e198430c4`

From the repository root, replay the signed CUDA vectors against TypeScript:

```sh
BAYN_MACRO_SWING_PARITY_RECEIPT=/tmp/w5-5/cuda-parity-receipt.json \
  bun test services/bayn/src/strategy/macro-swing-growth/parity.test.ts
```

The receipt includes the normalized inputs and CUDA FP64 outputs. The test checks every weight and daily return
at 1, 5, 10, 2 and 20 bp with absolute error below `1e-12`. Signals keep their history. Accounts start in cash and
liquidate separately for 2,264 development and 488 sealed sessions. Without the receipt, CI checks the synthetic
CUDA fixture only. To verify provenance, check each archive's `SHA256SUMS` and the continuation's signed
`binding.json` against `verify.npz`. Its `cuda.py` runs that frozen model only. Do not rerun selection.

## Experiment storage

Store generated results in private content-addressed S3. Hash the final report bytes and verify the uploaded
artifact by reading it back. Use the experiment ledger for structured results and shared memory for findings.

[The archive pointer](experiment-archive.json) locates the historical study records, ledger, and cohort registry.
Use the existing artifact-store connection to materialize the archive:

```sh
uv run --directory services/bayn/research python -m bayn_research.experiments.archive --fetch
```

Pass `--archive "$ARCHIVE_ZIP"` to use a predownloaded ZIP. The command verifies the ZIP and all member bytes before creating the private cache at
`~/.cache/bayn-research/experiments`. Set `BAYN_RESEARCH_EXPERIMENTS_DIR` to use another directory outside Git.
Research tests use the materialized archive when checking historical contracts.
For a newer cohort registry, materialize the reviewed snapshot and set `BAYN_RESEARCH_COHORT_REGISTRY_SHA256`
to its published digest before running formal evaluation.

## Local Validation

Use `assert_strict_causality` with a time-major synthetic panel and a strategy callback that returns actual sized
share/unit orders before the close. A fixed target weight does not prove causality: translating it into shares using
the execution close leaks the print. Exercise dates with nonzero orders and let the verifier perturb future bars and
the close at each decision independently. Fill prices and realized returns may change; order quantities must not.

```sh
uv run --directory services/bayn/research --extra dev ruff check .
uv run --directory services/bayn/research --extra dev ruff format --check .
uv run --directory services/bayn/research --extra dev pytest tests -v
uv run --directory services/bayn/research --extra dev pytest ../colab/test_sweep_cpcv_gpu.py -v
```

The CUDA parity tests are skipped without a CUDA device. Run with both `--extra gpu` and `--extra dev`
to run the PyTorch CPU tests on a machine without CUDA.
