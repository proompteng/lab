# Working in lab

Complete the requested change, prove it at the requested boundary, and stop.

## Authority and workflow

- Work directly. Do not spawn subagents.
- Start new work on a `codex/` branch from fresh `origin/main` without overwriting unrelated local changes.
- Requests to build, change, fix, or ship authorize implementation, local validation, commit, push, PR, CI/review fixes,
  and merge after required gates pass. Ask before expanding scope, destructive actions, purchases, or changes to
  credential identity, destinations, or permissions.
- During an outage, a recovery request preauthorizes temporary overrides, routing to verified endpoints of the
  same service, and offline repairs after confirming ownership, isolating writers, and taking a rollback snapshot.
  Restore controls, verify client access, and report changes and risks. All other approval rules still apply.
- Keep all run output (dumps, datasets, logs, reports) outside the checkout. Store retained output in private artifact
  storage, verify SHA-256 on readback, and commit only the URI and digest.
- Stage explicit owned paths (never `git add -A` in a dirty checkout). Do not post `@codex review` or poll CI/review
  loops. Squash merge with `gh pr merge <n> --squash -R proompteng/lab` without `--delete-branch` in shared worktrees.

## Engineering judgment

- Make the smallest complete, readable change. Hard-migrate callers and delete replaced paths instead of keeping
  compatibility layers unless explicitly requested.
- Fix root causes at the owning boundary. Never hide failures with silent fallbacks, fabricated data, disabled checks,
  or weaker assertions.
- Follow [docs/documentation-authority.md](docs/documentation-authority.md) when sources disagree: live source/GitOps
  and runtime readback outrank prose.

## Infrastructure and release boundary

- Normal production releases flow exclusively through reviewed `main` merge -> CI image build -> Kargo promotion
  (`kargo/<stage>`) -> Argo CD reconciliation; see [docs/release-automation.md](docs/release-automation.md). Never
  bypass with manual SHA/digest bump PRs, release branches, or direct `kubectl apply`.
- Confirm the Kubernetes context and pass explicit `-n <namespace>` to `kubectl`; never print tokens. In Coder without a
  context, configure `in-cluster` from `/var/run/secrets/kubernetes.io/serviceaccount/{token,ca.crt,namespace}`.
