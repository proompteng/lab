# Bayn research agents

Follow [skills/bayn-quant-research/SKILL.md](../../../skills/bayn-quant-research/SKILL.md), the
[playground quickstart](README.md#30-second-quickstart), and the [experiments layout contract](experiments/README.md).
Run `bayn-playground context` before choosing a hypothesis, check the falsified families, and explain what new mechanism
or architectural leap justifies another test.

## Runner Environment & Fast Validation (Zero Bootstrap Waste)

The standard `agents-codex-runner` image already bakes Python 3.12, `uv`, `ruff`, `pytest`, `numpy`, `scipy`,
`scikit-learn`, `statsmodels`, `pyarrow`, `psycopg`, `jsonschema`, and `mcp`:

- **Do not run `uv sync --extra gpu` on CPU AgentRun pods.** Default `uv run --directory services/bayn/research ...`
  (including `--locked`, `--extra dev`, or running from inside `services/bayn/research`) dispatches directly to the
  baked Nix Python/Ruff environment with zero network calls. If local CPU PyTorch is needed for unit or CPU/CUDA parity
  tests, install the lightweight CPU wheel into `/tmp` (`~4s`) rather than downloading CUDA wheels into `.venv`:
  `uv pip install --target /tmp/torch-cpu --index-url https://download.pytorch.org/whl/cpu torch`.
- **Do not run bare `bun install --frozen-lockfile`.** Root `postinstall` builds unrelated workspaces and exits `127` in
  isolated runners. If Bayn TypeScript CLIs (`run-recursive-discovery.ts`, `run-meta-allocator-shadow.ts`) need
  packages, run `bun install --frozen-lockfile --ignore-scripts --filter @proompteng/bayn` (or `--no-install` when
  already present).
- **Do not run the full `@proompteng/bayn` TypeScript test/build suite for Python-only research PRs.** Run only the
  fast research gates before pushing:
  ```sh
  uv run --directory services/bayn/research --extra dev ruff check .
  uv run --directory services/bayn/research --extra dev ruff format --check .
  uv run --directory services/bayn/research --extra dev pytest tests/test_receipt_integrity.py tests/<your_tests>.py -v
  bun run --filter @proompteng/bayn check:receipt-bindings
  bunx oxfmt --check services/bayn/research/experiments/studies/<study-id>
  ```

## Experiment Structure (Mechanically Enforced)

- Store all committed study artifacts inside ONE directory `experiments/studies/<study-id>/` using canonical filenames
  (`preregistration.json`, `receipt.json`, `report.md`, `ontology-delta.json`) via `bayn_research.experiments.layout`.
  `check:receipt-bindings` fails closed on stray root files, legacy flat folders, or unrecognized filenames.
- Place new study-specific Python modules in `src/bayn_research/studies/<study-id>/` and reuse
  `bayn_research.experiments.study_harness` (`verify_colab_transport`, `verify_cuda_invariants`,
  `evaluate_canonical_gates`, `write_study_artifacts`) + `bayn_research.playground.colab_runner`
  (`wait_for_capacity_seconds=1800`) rather than copy-pasting formal/Colab retry boilerplate into
  `src/bayn_research/experiments/` or `models/`.
- Hash the final formatted bytes of `report.md` **after** running `oxfmt`, and bind that exact digest in `receipt.json`
  and `experiments/ledger.jsonl`.

## Compute & Research Guardrails

- **Big Colab GPUs only — no CPU fallback for training or sweeps, and no `turin` GPU research.** Route all heavy
  training, convex optimization, and bootstrap sweeps to dedicated Google Colab GPUs (`H100 -> G4 -> A100 HIGHMEM ->
A100 -> L4 -> T4`) with `CHUNK_BYTES = 180 * 1024` and `lease_minutes=60`. Before `create_runtime`, always call
  `list_runtimes`; if `>= 2` runtimes are active, wait and re-check instead of spamming `create_runtime`. Always delete
  your owned session and runtime in `try/finally` and verify `list_runtimes == []`. Do not run research training on
  `turin` (shared time-sliced serving GPU).
- **Zero crypto.** Liquid US equities and ETFs inside `TradingScope.lean` only.
- **Zero sealed holdout looks (`>= 2024-01-02`) and `OBSERVE` authority only.** Never export anything after `2023-12-29`
  to Colab, apply `--defer-unquoted` (RTX 2020-03-31 quote gap), filter pre-IPO `SNOW` 5m SIP prints before
  `2020-09-16`, and never relax formal gates or modify frozen receipts/capital authority.
- **4-layer compounding:** Git (`experiments/studies/<study-id>/` + `ledger.jsonl` + code/tests), content-addressed S3
  artifacts under `s3://agents-artifacts/bayn-research-results/<EXPERIMENT-ID>/`, `bayn-db` (`record_research_experiment`
  MCP when configured), and `agents_memory` / `auto_ontology` deltas. Keep packs, weights, notebooks, and logs out of Git.
