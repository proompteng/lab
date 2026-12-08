# Working in lab

Complete the requested change, prove it at the requested boundary, and stop.

## Keep it simple

- Make the smallest complete, readable change. Clever compression is not simplicity.
- Reuse repository code and conventions first, then platform or standard-library features, then installed dependencies.
  Add dependencies, infrastructure, abstractions, and configuration only for a concrete current requirement.
- Keep one implementation. Hard-migrate callers and remove the replaced path. Preserve compatibility only when
  explicitly requested.
- Prefer deletion and direct code. Future flexibility and hypothetical scale do not justify more complexity.
- Optimize the core workflow for its users and maintainers. Extra options must improve that workflow.
- Preserve correctness, security, accessibility, and data. Remove your temporary resources when finished.
- Keep all run output outside the checkout, including JSON/JSONL dumps, datasets, logs, and reports. Store retained
  output in the owning private artifact bucket. Verify SHA-256 on readback. Commit only the artifact URI and digest.

## Scope and authority

- Work directly. Do not spawn subagents.
- Keep application-specific content in its owning repository. Shared infrastructure documentation must stay focused
  on the infrastructure without importing unrelated application details from other repositories.
- Requests to build, change, fix, or ship authorize implementation, validation, commit, push, PR, CI and review fixes,
  and merge after required gates pass. Respect narrower limits such as local-only, draft-only, or do-not-deploy.
  Investigation, review, explanation, and planning requests authorize findings unless the user also requests changes.
- Authorization persists across turns. Resolve routine choices from the repository and conversation. Ask only when
  missing information changes the outcome or authority to act, and continue independent work while waiting.
- Ask before expanding scope, unrequested destructive actions, purchases, or changes to credential identity,
  destinations, or permissions. An authorized rollout includes renewing an expired credential for the same verified
  account through its existing secret-sync path. Prepare the reviewable work before any required approval.
- Match completion to the requested outcome. A routine source change ends at reviewed merge. Requests to move or
  migrate workloads, deploy, roll out, recover, or verify live behavior authorize the corresponding rollout and runtime
  proof. Do not stop at merge while that requested outcome remains unfinished.
- The merge boundary prevents unrequested monitoring, not completion of an authorized rollout. Check CI, Kargo, Argo,
  and live state only as needed to deliver the requested outcome; do not turn waiting into the task.
- Preserve unfinished requirements when the user adds feedback. Answer side questions and resume unless redirected.
  Do not turn completion into another cleanup, audit, or monitoring task.

Explicit user instructions take precedence over repository and skill guidance, subject to system and developer
constraints. Read applicable instructions along the path to files you change and the owning component's README.
`AGENTS.override.md` takes precedence over `AGENTS.md` in the same directory; more specific instructions govern their
paths. Use skills when they help. If a skill blocks authorized work, check existing authorization before asking; if a
conflict remains, link and quote the exact instruction and explain its effect.

## Establish enough evidence to act

1. Inspect the provided checkout's branch, commit, and dirty files. Preserve unrelated work. Do not create another
   worktree or repository copy unless requested. Continue an assigned branch; start new work on `codex/` from fresh
   `origin/main`, or local `main` when no remote is configured, without overwriting local changes.
2. Identify expected behavior, the responsible code path, affected callers and contracts, and the validation needed
   to prove the change. Inspect or run the system to settle factual questions before asking the user. Keep a short
   plan only when dependent steps need tracking.
3. Use `rg` and `rg --files` for focused discovery. Batch independent reads and bound outputs to the question.
   Prefer a small rerunnable tool to repetitive, error-prone manual work. Begin implementation once the affected
   files and validation path are clear; expand investigation only when evidence exposes an unresolved question.
4. Use source and configuration for intended behavior, runtime readback for deployed behavior, and
   [documentation authority](docs/documentation-authority.md) when sources disagree. Historical designs, memory,
   search indexes, and health indicators alone do not establish current correctness.

Before substantial investigation or implementation, retrieve focused context:

```sh
bun run context:retrieve --query "<task and identifiers>" --repository proompteng/lab --limit 3
```

This combines bounded code excerpts and durable notes. The CLI checks Atlas against the checkout commit; use Git and
`rg` when the code snapshot is stale or unavailable. Verify note claims against current source or live behavior.
Unavailable sources are non-blocking. Save durable context only when
explicitly requested; never save secrets, personal data, raw logs, or transient status.

For indexed production `main`, use:

```sh
bun run atlas:code-search --query "<query>" --repository proompteng/lab --limit 10
```

Trust results only when relevant, without degradation, and matching the requested commit verified against fresh
`origin/main`, or local `main` without a remote. Otherwise use them as navigation leads. Follow
[Atlas's verification contract](docs/atlas/README.md), report contradictions, and use Git and `rg` for branch changes.

## Make the responsible change

- Trace a defect through its callers and fix the cause in the owning code path. Remove changes whose hypotheses the
  evidence disproves.
- Model valid states before control flow. Derive values from one source of truth instead of synchronizing copies.
  Keep mutable state local and collapse layers that only forward calls.
- Parse external inputs at trust boundaries and derive internal types from authoritative schemas. Retain useful
  error context.
- Give independent writers separate state; use atomic updates or one owner when sharing is required. Reconcile
  uncertain outcomes before retrying side effects.
- Update affected callers, configuration, documentation, tests, and generated contracts together.
- Handle failure paths. Do not hide failures with fabricated data, silent fallbacks, disabled checks, or weaker
  assertions. Keep secrets and personal data out of logs and committed artifacts.
- Follow the configured formatter and linter. TypeScript uses [.oxfmtrc.json](.oxfmtrc.json) and
  [.oxlintrc.json](.oxlintrc.json); Go uses `gofmt`, Python uses Ruff, and other languages use the owning component's
  tooling.
- For UI work, compose existing Tailwind and shadcn components with zinc colors, responsive layouts, and accessible
  interaction states. Add shadcn components through its CLI; do not modify base components. Forms use Zod,
  `zodResolver`, and inline validation errors.
- Edit generator inputs, then regenerate outputs. Use the owning package manager for lockfiles. Do not hand-edit
  `dist/`, `build/`, `_generated`, generated routes, or dependency lockfiles.
- Comments explain non-obvious reasons. Document deliberate limits and the condition that would require a different
  design.

## Prove the result

- Capture expected behavior before a refactor. Reproduce defects when practical and add regression coverage that
  fails before the fix and passes afterward. Test the real failure pattern and affected callers. If automation is
  impractical, give the reason and exact manual evidence.
- Run the smallest meaningful checks for affected behavior and failure paths, plus required component and CI checks.
  Documentation and low-impact edits need relevant validation, not tests that restate the edit.
- Inspect the final files and diff. Keep unrelated and unnecessary generated changes out of the patch. Repeat or
  broaden checks only after a change, failure, or unresolved concern justifies it.
- Separate product failures from missing dependencies, denied network operations, and unavailable environments.
  Report what passed, what failed, and what remains unverified. A blocked check has not passed.
- Measure performance against a representative baseline. Change one variable at a time and report only observed
  improvements, with their limits.
- For authorized deployment, migration, recovery, or live verification, verify the exact remote commit, required CI,
  deployed revision/image, and requested live behavior. Argo `Synced`/`Healthy` and readiness endpoints establish infrastructure
  state; exercise the product behavior before claiming the release is complete.

## Code Review Rules

Flag actionable defects introduced by the change, including broken contracts, authorization errors, data loss, and
exposed secrets or personal data. Prioritize correctness, safety, and expected load, then tests, performance, and
simplicity. Verify findings against connected code and a concrete trigger and consequence. Treat automated review
comments as claims to check. Leave formatting and lint enforcement to configured tools. Keep findings within the
requested scope.

## Deliver through the existing gates

- Use Conventional Commits and matching PR titles, `<type>(<scope>): <summary>`. Stage explicit owned paths. Check the
  staged diff for run output before committing. Never use `git add -A` in a dirty shared checkout.
- Build PR descriptions from [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md). Describe final
  behavior and actual validation, fill retained sections, and remove placeholders.
- Validate locally before pushing. Inspect required gates for the current PR commit at the delivery decision and fix
  required failures. Do not wait for optional checks or sit in CI/review polling loops with status-only updates.
  Continue independent authorized work while checks run. If only pending required gates remain, use auto-merge when
  available and report the exact pending gate; do not spend the turn watching jobs or claim completion prematurely.
- Let automatic Codex review run. Do not post `@codex review` or repeatedly poll for review signals. Verify actionable
  findings, fix them, add focused evidence, and push before replying and resolving. A fix push does not require a new
  review cycle; unresolved actionable findings block merge.
- Use GitHub native stacks for dependent PRs. Verify parent relationships with `gh stack view`, keep each layer
  independently reviewable and green, and publish with `gh stack submit --auto --open` when authorized.
- Squash with `gh pr merge <number> --squash -R proompteng/lab`, or `gh stack merge --yes --squash` for a green stack.
  Do not delete branches used by shared worktrees. Confirm a completed merge once; report a deferred merge as pending.
  Stop at the requested outcome, continuing an authorized rollout or migration when it remains unfinished.

## Repository tools and entry points

Use `nix develop` for the pinned toolchain and `toolchain-doctor` when versions differ. Read [flake.nix](flake.nix),
[package.json](package.json), and component manifests for current pins and scripts. Use `bun install` when dependencies
are needed. Run these commands from the repository root with root-relative `<paths>`, selecting only relevant checks:

```sh
bun run --filter <workspace> <script>
bunx oxfmt --check <paths>
bunx oxlint --config .oxlintrc.json <paths>
bun run --filter @proompteng/backend codegen
bun run proto:generate
bun run lint:argocd
```

Run component-only commands from their documented directory. Run Go tests inside the affected module; root `go.work`
does not make `go test ./services/...` cover every module.

| Work                              | Start here                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Apps, services, shared packages   | `apps/`, `services/`, `packages/`; owning README and manifest                                               |
| Convex                            | `packages/backend/`                                                                                         |
| Build and deployment helpers      | [packages/scripts/README.md](packages/scripts/README.md)                                                    |
| Operational documentation         | [docs/README.md](docs/README.md)                                                                            |
| Talos/Omni and cluster operations | [devices/galactic/README.md](devices/galactic/README.md)                                                    |
| Image delivery                    | [docs/release-automation.md](docs/release-automation.md)                                                    |
| AgentRuns                         | [creation guide](docs/agents/agentrun-creation-guide.md), [CRD specification](docs/agents/crd-yaml-spec.md) |
| Temporal                          | [skills/temporal/SKILL.md](skills/temporal/SKILL.md)                                                        |
| Autonomous project execution      | [skills/autonomous-agents/SKILL.md](skills/autonomous-agents/SKILL.md)                                      |

## Infrastructure contracts

Read deployment, bootstrap, and reseal scripts before running them. Run OpenTofu and Ansible only from an explicitly
selected, currently owned stack. Record rollout order, impact, and recovery for infrastructure changes; render and
validate manifests before an authorized apply.

- Normal deployments use committed CI/CD and GitOps. Direct cluster mutation requires explicit authorization or an
  authorized emergency procedure. Do not deploy from a worktree or use legacy direct-cluster helpers for releases.
- An authorized rollout includes manual Argo CD syncs of reviewed, committed desired state without another approval.
  Verify the target, exact revision, live diff, and required CI before syncing. Limit root/ApplicationSet syncs to the
  affected resources. For Kargo-managed applications, verify the eligible image, selected Freight, and the authorized
  Stage's generated `kargo/<stage>` commit. Sync only that commit and preserve Kargo metadata and existing automation
  and retention settings.
  Scope expansion, unrequested destructive pruning, and credential or permission changes still require approval.
- Kargo owns application image promotion. Follow [release automation](docs/release-automation.md) for artifact
  eligibility, enrollment, promotion, evidence, and recovery. The path is reviewed `main` merge, successful immutable
  image publication, Warehouse/Freight, exact automatic Stage promotion, generated `kargo/<stage>`, Argo reconciliation,
  workload rollout, and live proof. Do not bypass gates with SHA/digest bumps, release branches, deployment PRs,
  release automerge, direct `kubectl` deployment, or operator-created/retagged image aliases.
- Preserve the release contract's OCI annotations, immutable and run-qualified tags, and external `analysis`/`bilig`
  exceptions. CI receipts come from the selected image's annotations. Multi-image receipt builders withhold every
  discoverable Kargo alias until all images, terminal validation, and artifact uploads succeed; preparation tags must
  remain excluded from Warehouse discovery.
- Git owns desired state. Kargo Freight, Stage, and `kargo/<stage>` record promotion. ApplicationSet must preserve the
  Kargo branch and deployment metadata; recover a recreated Application by re-promoting its current Freight. New
  targets need a main-only immutable build, Warehouse, Stage, exact automatic policy, and authorized-stage annotation.
  Promotion must update the configured renderer's source inputs, with rendered output verified against the digest.
  Retained post-deploy workflows follow the exact Kargo branch and Stage-written paths; manual dispatch is diagnostic.
  Use the owning `<project>-release` namespace for promotion evidence and `argocd` for Application evidence.
- Bayn uses the same Kargo image-delivery path. Its native activation hook and trading runtime retain account,
  strategy, grant, reconciliation, and order-risk enforcement; image promotion does not grant live capital authority.
- Confirm the Kubernetes context and pass an explicit namespace to `kubectl`. On authorization failures, verify
  identity and follow the [access runbook](docs/runbooks/galactic-kubernetes-access.md) without silently changing
  credentials or targets. If Coder has no context, configure `in-cluster` from its mounted service account files at
  `/var/run/secrets/kubernetes.io/serviceaccount/{token,ca.crt,namespace}` and
  `https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT}`. Verify with `kubectl -n <ns> auth whoami`; never print tokens.
- Use Helm 3 through `nix develop` for `kustomize build --enable-helm`; Helm 4 is unsupported here. Applications under
  `argocd/applications/**` must not render `Namespace` objects. ApplicationSet owns them through `CreateNamespace=true`
  and `managedNamespaceMetadata`. Delete upstream namespace manifests from rendered output with `$patch: delete`, and
  prevent live namespace pruning.
- Talos `machine.files[].path` entries must be unique. Validate the full configuration before an authorized apply.
  Avoid deprecated Kubernetes/KubeVirt fields or feature gates without a documented requirement.
- AgentRun task text belongs in the ImplementationSpec or inline implementation. `parameters.prompt` overrides are
  rejected. Follow the creation guide's VCS and service-account contracts, use top-level `spec.ttlSecondsAfterFinished`,
  and verify the controller's rendered `run.json.prompt` and required contract keys after creation.

## Communication and maintenance

Lead updates with the result, decision, or blocker in plain language. Explain user impact and evidence; omit routine
narration and filler. Final responses state what changed, the validation result, and any remaining blocker; link
relevant files and distinguish implemented, tested, pushed, merged, and deployed claims.

Keep this file focused on repository-wide decisions and constraints. Put component procedures in their owning docs and
link them here. Encode mechanical rules in types, tests, generators, or existing lint; keep prose for decisions these
cannot enforce. Verify changes against fresh `main` so a rewrite does not discard newer contracts. Model and reasoning
settings belong in runtime configuration, not application defaults changed by this guide.

Instruction scoping follows [Codex AGENTS.md guidance](https://learn.chatgpt.com/docs/agent-configuration/agents-md),
consulted 2026-09-10. Repository policies above are local choices.
