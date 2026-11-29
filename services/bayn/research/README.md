# Bayn Offline ML Quant Research (`bayn-research`)

First-class Python/PyTorch/CUDA/Triton quantitative alpha research package for Bayn. All autonomous `codex-agent`, `google-agent`, and `anypi-agent` alpha studies build reusable kernels, feature transforms, purged CPCV validators, and versioned experiment ledger entries here rather than scattering loose scripts in `/tmp` or `services/bayn/tools/`.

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
  -> versioned experiment receipt in services/bayn/research/experiments/ledger.jsonl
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

Every substantive research run persists its verified record via `bayn_research.experiments.record_experiment(...)`:

- Set `BAYN_RESEARCH_DATABASE_URL` (or pass `database_url=...`, `artifact_s3_uri="s3://..."`) to upsert directly into PostgreSQL `public.research_experiments` (queried concurrently via Auto Ontology without Git merge contention on `ledger.jsonl`). When no database target is configured, `record_experiment(...)` falls back to local JSONL recording for offline tests.
- Required fields: `experiment_id`, `date`, `git_commit`, `compute_target`, `hypothesis`, `universe`, `dev_cpcv_pbo`, `dev_dsr`, `holdout_cost_surface`, `corr_vs_b0`, `corr_vs_macro_v3`, `verdict` (`"PROMOTED"` or `"NO_PROMOTION"`), and `artifact_sha256`.
- Seeded with verified institutional memory from `ALPHA-5A` through `ALPHA-16`.

### 4. Single Sealed Holdout Check & Production Compilation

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

Start at the study revision cited in the [report](experiments/reports/alpha14-codex-ml-ontology.md).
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

## Local Validation

```sh
uv run --directory services/bayn/research --extra dev ruff check .
uv run --directory services/bayn/research --extra dev ruff format --check .
uv run --directory services/bayn/research --extra dev pytest tests -v
uv run --directory services/bayn/research --extra dev pytest ../colab/test_sweep_cpcv_gpu.py -v
```

The CUDA parity tests are skipped without a CUDA device. Run with both `--extra gpu` and `--extra dev`
to run the PyTorch CPU tests on a machine without CUDA.
