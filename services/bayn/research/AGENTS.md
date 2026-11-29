# Bayn research agents

Follow [skills/bayn-quant-research/SKILL.md](../../../skills/bayn-quant-research/SKILL.md) and the
[playground quickstart](README.md#30-second-quickstart). Run `bayn-playground context` before choosing a hypothesis.
Check the falsified families and explain what new mechanism or architectural leap justifies another test.

- **Big Colab GPUs first — no CPU fallback for training or large sweeps.** Run heavy deep learning, full-corpus SEC NLP
  embeddings, convex ADMM optimization, and 20,000-draw stationary block-bootstraps on dedicated **Google Colab GPUs**
  (`accelerator="auto"` -> `H100 -> G4 -> A100 -> L4 -> T4`, preferring `SHAPE_HIGHMEM`, with default `180 KiB` chunks
  to stay below Google Colab's `786 KiB` `execute_code` limit and `lease_minutes=60`). Keep ONE persistent GPU session
  saturated with substantive math rather than churning runtimes for sub-second toy ops. If using Galactic `turin`'s
  shared time-sliced Blackwell GPU (`nvidia.com/gpu: "1"`), verify free VRAM first and never starve live serving
  workloads (`flamingo`).
- **Zero crypto.** Liquid US equities and ETFs inside `TradingScope.lean` only.
- Use the registered `dev-pack`; never export anything after `2023-12-29` to Colab. Use the synthetic pack for
  smoke checks. Report unavailable archive coverage. Do not substitute prices or stock histories. Always apply
  `--defer-unquoted` (for the `RTX` 2020-03-31 merger quote gap) and filter pre-IPO `SNOW` 5m SIP prints before
  `2020-09-16`.
- Use `colab-kit` with an already authorized Colab identity. Before opening a runtime, list the runtimes and clean up
  your earlier allocations. On every exit path, delete the session and runtime and verify an empty `list_runtimes`.
  Report a failed cleanup and the owned runtime that still needs deletion. Do not send credentials or raw sealed files.
- Use the canonical `evaluate` command with all trials and fresh, deterministic builders. Do not narrow the trial set
  after a sweep, hide stress failures, relax Sleeve #3 gates, or rerun sealed evaluation after a consumed lock.
  Only a separately approved Galactic scorer may open the sealed holdout. A dev receipt cannot grant capital authority.
- Use the research audit database, content-addressed S3 artifacts, Auto Ontology deltas, and Agents memory for outcomes.
  Keep data packs, weights, notebooks and logs out of Git. Do not edit any freeze, frozen receipt, capital authority, or
  cutover rules.

Run Ruff format, Ruff lint and pytest as documented in the [validation section](README.md#local-validation).
