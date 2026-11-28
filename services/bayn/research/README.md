# Bayn Offline ML Quant Research (`bayn-research`)

First-class Python/PyTorch/CUDA/Triton quantitative alpha research package for Bayn. All autonomous `codex-agent` and `google-agent` alpha studies build reusable kernels, feature transforms, purged CPCV validators, and versioned experiment ledger entries here rather than scattering loose scripts in `/tmp` or `services/bayn/tools/`.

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

### 3. Record Experiment Outcome in the Append-Only Ledger

Every substantive research run appends one canonical JSON line to `services/bayn/research/experiments/ledger.jsonl` via `bayn_research.experiments.record_experiment(...)`:

- Required fields: `experiment_id`, `date`, `git_commit`, `compute_target`, `hypothesis`, `universe`, `dev_cpcv_pbo`, `dev_dsr`, `holdout_cost_surface`, `corr_vs_b0`, `corr_vs_macro_v3`, `verdict` (`"PROMOTED"` or `"NO_PROMOTION"`), and `artifact_sha256`.
- Seeded with verified institutional memory from `ALPHA-5A` (Macro V3, `PROMOTED`), `ALPHA-5B` (Stepped `PASSIVE_NBBO`, `PROMOTED`), and `ALPHA-6` / `ALPHA-7` / `ALPHA-8` (`NO_PROMOTION`).

### 4. Single Sealed Holdout Check & Production Compilation

Only candidates that clear dev CPCV PBO, DSR, plateau stability, cost resilience, and decorrelation vs `B0`/`Macro V3`/`F4`/`O1` earn a single sealed holdout check on Galactic (`2024-01-02` onward). Winning rules are compiled into pure, deterministic TypeScript under `services/bayn/src/strategy/<sleeve>/` with colocated unit tests—never loaded from Python or JSON at runtime.

## Local Validation

```sh
uv run --directory services/bayn/research --extra dev ruff check .
uv run --directory services/bayn/research --extra dev ruff format --check .
uv run --directory services/bayn/research --extra dev pytest tests -v
uv run --directory services/bayn/research --extra dev pytest ../colab/test_sweep_cpcv_gpu.py -v
```
