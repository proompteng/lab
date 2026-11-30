# Bayn Research Experiments Layout

Every research study lives in one self-contained directory under `studies/<study-id>/`. The repository check `bun run --filter @proompteng/bayn check:receipt-bindings` (and `tests/test_receipt_integrity.py`) enforces this layout mechanically on every PR.

```text
services/bayn/research/experiments/
  README.md               # This contract
  cohort-registry.json    # Global retrospective cohort registry
  ledger.jsonl            # Append-only canonical ExperimentRecord ledger
  studies/
    alpha58/
      preregistration.json
      receipt.json
      report.md
      ontology-delta.json
```

## Rules

1. **No stray root files or extra subdirectories.** Only `README.md`, `cohort-registry.json`, `ledger.jsonl`, and `studies/` may exist directly under `experiments/`.
2. **One folder per study.** Study directories must match `^alpha\d+[a-z]?$` (lowercase). Use `bayn_research.experiments.layout` helpers (`study_dir`, `preregistration_path`, `receipt_path`, `report_path`, `ontology_delta_path`, `cohort_path`) instead of hardcoding paths.
3. **Canonical artifact names only.** Allowed filenames inside `studies/<study-id>/`:
   - `preregistration.json` (or legacy `preregistration.md` / `protocol.md`)
   - `receipt.json` and its SHA-256-bound `report.md`
   - `ontology-delta.json`
   - Optional `cohort.json` and `evidence-index.json`
   - Multi-phase studies: `<phase>-receipt.json`, `<phase>-report.md`, `<phase>-ontology-delta.json`
4. **Never commit raw data, checkpoints, notebooks, or logs.** Upload heavy artifacts to `s3://agents-artifacts/bayn-research-results/<EXPERIMENT-ID>/` with SHA-256 readback.
5. **Keep Python study code modular.** Place new study-specific Python modules in a single subpackage `src/bayn_research/studies/<study-id>/` and reuse shared formal/Colab harnesses rather than scattering copy-pasted scripts into `src/bayn_research/experiments/` or `src/bayn_research/models/`.
