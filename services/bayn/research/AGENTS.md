# Bayn research agents

Follow the [playground quickstart](README.md#30-second-quickstart). Run `bayn-playground context` before choosing a
hypothesis. Check the falsified families and explain what new evidence or mechanism justifies another test.

- Use the registered `dev-pack`; never export anything after `2023-12-29` to Colab. Use the synthetic pack for
  smoke checks. Report unavailable archive coverage. Do not substitute prices or stock histories.
- Use `colab-kit` with an already authorized Colab identity. Before opening a runtime, list the runtimes and clean up
  your earlier allocations. On every exit path, delete the session and runtime and verify an empty `list_runtimes`.
  Report a failed cleanup and the owned runtime that still needs deletion. Do not send credentials or raw sealed files.
- Use the canonical `evaluate` command with all trials and fresh, deterministic builders. Do not narrow the trial set
  after a sweep, hide stress failures, relax Sleeve #3 gates, or rerun sealed evaluation after a consumed lock.
  Only a separately approved Galactic scorer may open the sealed holdout. A dev receipt cannot grant capital authority.
- Use the research audit database, content-addressed S3 artifacts and Agents memory for outcomes. Keep data packs,
  weights, notebooks and logs out of Git. Do not edit any freeze, frozen receipt, capital authority, or cutover rules.

Run Ruff format, Ruff lint and pytest as documented in the [validation section](README.md#local-validation).
